// Databases discovery (ADR-0035): Hub-local Machine host services and, later, Project configs.
// The external environment (host probe, protocol probe, Docker, Tailscale watcher, relay, endpoint file, clock) is injected
// once on createDaemon; real implementations are the defaults. `databases.list` only runs the host scan.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import type { DatabaseKind, DatabaseScanState, DatabaseSource, DatabasesListResult, MachinePlatform } from "@agent-deck/protocol";
import { cliCandidates, startTcpServe } from "./tailscale.ts";

export type HostListener = { host: string; port: number };
export type HostProbeResult =
  | { status: "supported"; platform: MachinePlatform; listeners: HostListener[] }
  | { status: "unsupported"; platform: MachinePlatform };

export type DatabaseProbeOptions = { timeoutMs: number };
export type DatabaseProbe = (host: string, port: number, opts: DatabaseProbeOptions) => Promise<DatabaseKind | undefined>;

export type TailscaleTcpWatcher = { stop(): Promise<void> };
export type LoopbackRelay = { close(): Promise<void> };

/** The single external-environment seam of the Databases feature (ADR-0035). Every member is optional; real defaults apply. */
export type DatabasesEnvironment = {
  hostProbe: () => Promise<HostProbeResult>;
  probe: DatabaseProbe;
  dockerExec: (args: string[]) => Promise<{ stdout: string }>;
  tailscaleTcp: (port: number, targetPort: number) => TailscaleTcpWatcher;
  relay: (port: number, target: () => Promise<{ host: string; port: number } | undefined>) => Promise<LoopbackRelay>;
  endpointFile: string;
  clock: () => number;
};

export const PROBE_TIMEOUT_MS = 400;
export const PROBE_CONCURRENCY = 8;
const MAX_LISTENERS = 512;

/** Parse Linux `/proc/net/tcp` and `tcp6` text into LISTEN listeners, wildcard addresses mapped to loopback. */
export function parseProcNetTcp(tcp: string, tcp6 = ""): HostListener[] {
  const lists = new Map<number, HostListener>();
  for (const text of [tcp, tcp6]) {
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== "0A") continue;
      const [addrHex, portHex] = cols[1]!.split(":");
      const port = Number.parseInt(portHex ?? "", 16);
      if (!Number.isInteger(port) || port < 1 || port > 65535 || lists.has(port)) continue;
      const host = listenHost(addrHex ?? "");
      if (!host) continue;
      lists.set(port, { host, port });
      if (lists.size >= MAX_LISTENERS) break;
    }
    if (lists.size >= MAX_LISTENERS) break;
  }
  return [...lists.values()];
}

/** Linux / WSL host TCP listeners from /proc/net/tcp{,6}; other platforms report unsupported. */
export async function defaultHostProbe(platform: NodeJS.Platform = process.platform, read: (file: string) => Promise<string> = (file) => readFile(file, "utf8")): Promise<HostProbeResult> {
  if (platform !== "linux") return { status: "unsupported", platform: platform as MachinePlatform };
  const readOrEmpty = async (file: string) => {
    try {
      return await read(file);
    } catch {
      return "";
    }
  };
  return { status: "supported", platform: "linux", listeners: parseProcNetTcp(await readOrEmpty("/proc/net/tcp"), await readOrEmpty("/proc/net/tcp6")) };
}

/** Wildcard listeners connect through loopback; concrete IPv4/IPv6 addresses stay as they are. */
function listenHost(hex: string): string | undefined {
  if (hex.length === 8) {
    const bytes = hex.match(/../g)!.map((b) => Number.parseInt(b, 16));
    const ip = bytes.reverse().join(".");
    return ip === "0.0.0.0" ? "127.0.0.1" : ip;
  }
  if (hex.length === 32) {
    const groups = hex.match(/.{8}/g)!.map((g) => g.match(/../g)!.reverse().join(""));
    if (groups.every((g) => g === "00000000")) return "::1";
    const joined = groups.join("");
    const parts: string[] = [];
    for (let i = 0; i < joined.length; i += 4) parts.push(joined.slice(i, i + 4).replace(/^0+/, "") || "0");
    const mapped = /^0000:0000:0000:0000:0000:ffff:([0-9a-f]{4})$/.exec(parts.join(":"));
    if (mapped) {
      const ip = [0, 2, 4, 6].map((i) => Number.parseInt(mapped[1]!.slice(i, i + 2), 16)).reverse();
      return ip.join(".") === "0.0.0.0" ? "127.0.0.1" : ip.join(".");
    }
    return parts.join(":");
  }
  return undefined;
}

/** Bounded protocol handshake across all five engines. undefined means not a supported database listener. */
export async function defaultProbe(host: string, port: number, opts: DatabaseProbeOptions = { timeoutMs: PROBE_TIMEOUT_MS }): Promise<DatabaseKind | undefined> {
  const timeoutMs = Math.max(1, opts.timeoutMs);
  return new Promise((resolve) => {
    const sockets: Socket[] = [];
    let settled = false;
    const finish = (kind: DatabaseKind | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of sockets) s.destroy();
      resolve(kind);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    const attempt = (kind: DatabaseKind, onConnect: (socket: Socket) => void, onData: (socket: Socket, buffer: Buffer) => DatabaseKind | undefined) => {
      const socket = connect(port, host);
      sockets.push(socket);
      let buffer = Buffer.alloc(0);
      socket.once("connect", () => {
        if (!settled) onConnect(socket);
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
        if (onData(socket, buffer) === kind) finish(kind);
      });
      socket.once("error", () => {});
      socket.once("close", () => {});
    };
    // PostgreSQL: SSLRequest (length 8, code 80877103) -> single 'S' or 'N'.
    attempt("postgres", (s) => s.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])), (_s, b) => (b.length >= 1 && (b[0] === 0x53 || b[0] === 0x4e) ? "postgres" : undefined));
    // MySQL / MariaDB: unsolicited server greeting (header seq 0, protocol version 10).
    attempt("mysql", () => {}, (_s, b) => (b.length >= 5 && b[3] === 0 && b[4] === 0x0a ? "mysql" : undefined));
    // Redis: inline PING -> +PONG.
    attempt("redis", (s) => s.write("PING\r\n"), (_s, b) => (b.toString("ascii").startsWith("+PONG") ? "redis" : undefined));
    // MongoDB: OP_MSG { hello: 1, $db: "admin" } -> BSON reply with ok / isMaster.
    attempt("mongodb", (s) => s.write(mongoHello()), (_s, b) => (mongoReplyOk(b) ? "mongodb" : undefined));
    // RabbitMQ: unsolicited AMQP 0-9-1 protocol header.
    attempt("rabbitmq", () => {}, (_s, b) => (b.length >= 8 && b.subarray(0, 4).toString("ascii") === "AMQP" && b[4] === 0 && b[5] === 0 && b[6] === 9 && b[7] === 1 ? "rabbitmq" : undefined));
  });
}

/** OP_MSG carrying the `hello` command (BSON: { hello: 1, $db: "admin" }). */
function mongoHello(): Buffer {
  const int32 = (key: string, value: number) => {
    const k = Buffer.from(`${key}\0`, "utf8");
    const out = Buffer.alloc(1 + k.length + 4);
    out[0] = 0x10;
    k.copy(out, 1);
    out.writeInt32LE(value, 1 + k.length);
    return out;
  };
  const string = (key: string, value: string) => {
    const k = Buffer.from(`${key}\0`, "utf8");
    const v = Buffer.from(`${value}\0`, "utf8");
    const out = Buffer.alloc(1 + k.length + 4 + v.length);
    out[0] = 0x02;
    k.copy(out, 1);
    out.writeInt32LE(v.length, 1 + k.length);
    v.copy(out, 1 + k.length + 4);
    return out;
  };
  const elements = [int32("hello", 1), string("$db", "admin")];
  const doc = Buffer.alloc(4 + elements.reduce((n, e) => n + e.length, 0) + 1);
  doc.writeInt32LE(doc.length, 0);
  let at = 4;
  for (const e of elements) {
    e.copy(doc, at);
    at += e.length;
  }
  doc[at] = 0;
  const msg = Buffer.alloc(16 + 4 + 1 + doc.length);
  msg.writeInt32LE(msg.length, 0);
  msg.writeInt32LE(1, 4);
  msg.writeInt32LE(0, 8);
  msg.writeInt32LE(2013, 12);
  msg.writeInt32LE(0, 16);
  msg[20] = 0;
  doc.copy(msg, 21);
  return msg;
}

/** The BSON document of an OP_MSG or OP_REPLY reply reports ok: 1 / isMaster: true / isWritablePrimary: true. */
function mongoReplyOk(buffer: Buffer): boolean {
  if (buffer.length < 21) return false;
  const opCode = buffer.readInt32LE(12);
  let start: number;
  if (opCode === 2013) start = 21;
  else if (opCode === 1) start = 36;
  else return false;
  if (buffer.length < start + 5) return false;
  const docLen = buffer.readInt32LE(start);
  if (docLen < 5 || start + docLen > buffer.length) return false;
  let at = start + 4;
  const end = start + docLen - 1;
  while (at < end) {
    const type = buffer[at++]!;
    const keyEnd = buffer.indexOf(0, at);
    if (keyEnd < 0 || keyEnd >= end) return false;
    const key = buffer.subarray(at, keyEnd).toString("utf8");
    at = keyEnd + 1;
    if (type === 0x01) {
      if (at + 8 > end) return false;
      const value = buffer.readDoubleLE(at);
      at += 8;
      if (["ok", "ismaster", "isWritablePrimary"].includes(key) && value !== 0) return true;
    } else if (type === 0x10) {
      if (at + 4 > end) return false;
      const value = buffer.readInt32LE(at);
      at += 4;
      if (["ok", "ismaster", "isWritablePrimary"].includes(key) && value !== 0) return true;
    } else if (type === 0x08) {
      if (at + 1 > end) return false;
      const value = buffer[at++]!;
      if (["ok", "ismaster", "isWritablePrimary"].includes(key) && value !== 0) return true;
    } else if (type === 0x12) {
      if (at + 8 > end) return false;
      const value = buffer.readBigInt64LE(at);
      at += 8;
      if (["ok", "ismaster", "isWritablePrimary"].includes(key) && value !== 0n) return true;
    } else if (type === 0x02 || type === 0x0e) {
      if (at + 4 > end) return false;
      const len = buffer.readInt32LE(at);
      at += 4 + len;
    } else if (type === 0x03 || type === 0x04) {
      if (at + 4 > end) return false;
      const len = buffer.readInt32LE(at);
      at += len;
    } else if (type === 0x05) {
      if (at + 5 > end) return false;
      const len = buffer.readInt32LE(at);
      at += 5 + len;
    } else if (type === 0x07) {
      at += 12;
    } else if (type === 0x06 || type === 0x0a) {
      // undefined / null: no payload
    } else {
      return false;
    }
  }
  return false;
}

/** Run `fn` over `items` with at most `limit` in flight. Individual failures are dropped. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R | undefined>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      try {
        const r = await fn(item);
        if (r !== undefined) out.push(r);
      } catch {
        // A failed port never breaks the rest of the scan.
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** Scan the Hub's Machine host listeners once. Unsupported hosts report their platform; scan failures are readable. */
export async function scanMachine(env: Pick<DatabasesEnvironment, "hostProbe" | "probe">): Promise<DatabaseScanState> {
  let result: HostProbeResult;
  try {
    result = await env.hostProbe();
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : String(e), sources: [] };
  }
  if (result.status === "unsupported") return { status: "unsupported", platform: result.platform, sources: [] };
  const found = await mapLimit(result.listeners.slice(0, MAX_LISTENERS), PROBE_CONCURRENCY, async ({ host, port }) => {
    const kind = await withTimeout(env.probe(host, port, { timeoutMs: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS + 100);
    if (!kind) return undefined;
    const source: DatabaseSource = { key: `host:${kind}:${port}`, kind, status: "reachable", host, port, address: `${host}:${port}` };
    return source;
  });
  found.sort((a, b) => a.kind.localeCompare(b.kind) || a.port - b.port);
  return { status: "ok", platform: result.platform, sources: found };
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The `databases.list` reply. Projects stay an empty section until Project discovery lands. */
export async function listDatabases(env: Pick<DatabasesEnvironment, "hostProbe" | "probe">): Promise<DatabasesListResult> {
  const machine = await scanMachine(env);
  return { machine, projects: { status: "ok", sources: [] } };
}

export function resolveDatabasesEnvironment(dataDir: string, partial?: Partial<DatabasesEnvironment>): DatabasesEnvironment {
  return {
    hostProbe: partial?.hostProbe ?? (() => defaultHostProbe()),
    probe: partial?.probe ?? defaultProbe,
    dockerExec: partial?.dockerExec ?? defaultDockerExec,
    tailscaleTcp: partial?.tailscaleTcp ?? defaultTailscaleTcp,
    relay: partial?.relay ?? defaultRelay,
    endpointFile: partial?.endpointFile ?? `${dataDir}/data-endpoints.json`,
    clock: partial?.clock ?? (() => Date.now()),
  };
}

/** Runs a Docker CLI command (used by Docker discovery in a later ticket; default is the real binary). */
export const defaultDockerExec: DatabasesEnvironment["dockerExec"] = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c) => (stdout += String(c)));
    child.stderr?.on("data", (c) => (stderr += String(c)));
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve({ stdout }) : reject(Object.assign(new Error(stderr.trim() || `docker exited with code ${code}`), { code: "docker_failed" }))));
  });

/** Foreground `tailscale serve --tcp=<port> tcp://127.0.0.1:<targetPort>` watcher (real default). */
export const defaultTailscaleTcp: DatabasesEnvironment["tailscaleTcp"] = (port, targetPort) =>
  startTcpServe({ cli: cliCandidates(process.platform, process.env)[0]!, port, targetPort, spawn, log: (line) => console.error(line), platform: process.platform });

/** Loopback TCP relay for a Data endpoint: every new connection resolves the source's current target and pipes both ways. */
export const defaultRelay: DatabasesEnvironment["relay"] = (port, target) =>
  new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      sockets.add(client);
      client.on("close", () => sockets.delete(client));
      client.on("error", () => {});
      void target().then(
        (t) => {
          if (!t) return void client.destroy();
          const upstream = connect(t.port, t.host);
          sockets.add(upstream);
          upstream.on("close", () => {
            sockets.delete(upstream);
            client.destroy();
          });
          upstream.on("error", () => client.destroy());
          client.pipe(upstream);
          upstream.pipe(client);
        },
        () => client.destroy(),
      );
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      resolve({
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      }),
    );
  });
