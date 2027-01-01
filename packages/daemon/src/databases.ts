// Databases discovery (ADR-0036/ADR-0048): Machine host services, Docker containers and Project configs of this daemon's machine
// (the Hub or a Side). The external environment (host probe, protocol probe, Docker, Tailscale watcher, relay, endpoint file)
// is injected once on createDaemon; real implementations are the defaults.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import type {
  DatabaseKind,
  DatabaseScanState,
  DatabaseSource,
  DataSourceDescriptor,
  DockerScanState,
  MachinePlatform,
} from "@agent-deck/protocol";
import { DEFAULT_SERVICE_PORTS, KNOWN_PORTS, credentialHint, envKind, envMap, formatAddress, imageKind, sourceDetail, type DatabaseSourceDetail } from "./databases-detect.ts";
import { defaultReadText, hostCredentialHint, scanProjects, type ProjectScanResult } from "./databases-projects.ts";
import { cliCandidates, startTcpServe } from "./tailscale.ts";

export type HostListener = { host: string; port: number };
export type HostProbeResult =
  | { status: "supported"; platform: MachinePlatform; listeners: HostListener[] }
  | { status: "unsupported"; platform: MachinePlatform };

export type DatabaseProbeOptions = { timeoutMs: number };
export type DatabaseProbe = (host: string, port: number, opts: DatabaseProbeOptions) => Promise<DatabaseKind | undefined>;

export type TailscaleTcpWatcher = { stop(): Promise<void> };
export type LoopbackRelay = { close(): Promise<void> };
/** Where one Data endpoint connection goes: a target on this Hub, or a source on a Side through its pipe (ADR-0048). */
export type RelayTarget = { host: string; port: number } | { side: string; sourceKey: string };
/** Streams one Hub endpoint client connection through the Side pipe to a source on that Side (ADR-0048). */
export type RelaySideConnect = (side: string, sourceKey: string, client: Socket) => Promise<void>;

/** The single external-environment seam of the Databases feature (ADR-0036). Every member is optional; real defaults apply. */
export type DatabasesEnvironment = {
  hostProbe: () => Promise<HostProbeResult>;
  probe: DatabaseProbe;
  dockerExec: (args: string[]) => Promise<{ stdout: string }>;
  tailscaleTcp: (port: number, targetPort: number) => TailscaleTcpWatcher;
  relay: (port: number, target: () => Promise<RelayTarget | undefined>, connectSide?: RelaySideConnect) => Promise<LoopbackRelay>;
  endpointFile: string;
  /** Whether Tailscale TCP endpoints are enabled (`--tailscale` or Launcher saved Tailscale). */
  tailscaleEnabled: boolean;
  /** The Hub's tailnet hostname, used in Data endpoint addresses and DSNs. */
  tailscaleHostname?: string;
  /** The Tailscale CLI resolved by preflight; unset: the first OS candidate. */
  tailscaleCli?: string;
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
    // PostgreSQL: SSLRequest (length 8, code 80877103) -> exactly one byte 'S' or 'N'.
    // A longer reply (e.g. an SSH banner starting with 'S') is not PostgreSQL.
    attempt("postgres", (s) => s.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])), (_s, b) => (b.length === 1 && (b[0] === 0x53 || b[0] === 0x4e) ? "postgres" : undefined));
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

export type DockerInspectContainer = {
  Name?: string;
  State?: { Running?: boolean };
  Config?: { Image?: string; Env?: string[]; Labels?: Record<string, string> };
  NetworkSettings?: { Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> };
};

export type DatabaseScanSnapshot = {
  machine: DatabaseScanState;
  projects: DatabaseScanState;
  sources: DatabaseSource[];
  details: Map<string, SourceDetail>;
  docker: DockerScanDetail[];
  projectCwds: string[];
};

function descriptionName(source: DatabaseSource): string | undefined {
  return source.service ?? source.name;
}

export function databaseDescriptor(source: DatabaseSource, detail: SourceDetail): Omit<DataSourceDescriptor, "endpoint"> {
  return {
    sourceKey: source.key,
    kind: source.kind,
    ...(source.engine ? { engine: source.engine } : {}),
    ...(descriptionName(source) ? { name: descriptionName(source) } : {}),
    host: source.host,
    port: source.port,
    ...(detail.user ? { user: detail.user } : {}),
    ...(detail.password !== undefined && { password: detail.password }),
    ...(detail.database ? { database: detail.database } : {}),
    ...(detail.vhost ? { vhost: detail.vhost } : {}),
  };
}

/** Map Docker's (possibly IPv6 or wildcard) HostIp to the loopback address reachable from the Hub. */
function dockerHost(ip: string | undefined): string {
  if (!ip || ip === "0.0.0.0" || ip === "::") return "127.0.0.1";
  return ip;
}

/** Identify a container's kind from image, compose service, known env names, container ports and published host ports. */
function identifyKind(container: DockerInspectContainer, ports: { container: number; host: string; port: number }[]): DatabaseKind | undefined {
  const fromImage = imageKind(container.Config?.Image);
  if (fromImage) return fromImage;
  const fromCompose = imageKind(container.Config?.Labels?.["com.docker.compose.service"]);
  if (fromCompose) return fromCompose;
  const fromEnv = envKind(envMap(container.Config?.Env));
  if (fromEnv) return fromEnv;
  const fromContainerPorts = [
    ...new Set(ports.map((p) => KNOWN_PORTS[p.container]).filter((kind): kind is DatabaseKind => kind !== undefined)),
  ];
  if (fromContainerPorts.length === 1) return fromContainerPorts[0];
  const fromHostPorts = [
    ...new Set(ports.map((p) => KNOWN_PORTS[p.port]).filter((kind): kind is DatabaseKind => kind !== undefined)),
  ];
  if (fromHostPorts.length === 1) return fromHostPorts[0];
  return undefined;
}

/** Pick the published port that belongs to the service's default port, then published container ports, then any published port. */
function selectPort(kind: DatabaseKind, ports: { container: number; host: string; port: number }[]): { container: number; host: string; port: number } | undefined {
  const wanted = DEFAULT_SERVICE_PORTS[kind];
  const candidates = kind === "rabbitmq" ? ports.filter((p) => p.container !== 15672) : ports;
  return (
    candidates.find((p) => p.container === wanted) ??
    candidates.find((p) => p.port === wanted) ??
    candidates.find((p) => KNOWN_PORTS[p.container] === kind) ??
    candidates.find((p) => KNOWN_PORTS[p.port] === kind) ??
    candidates[0]
  );
}

type InspectedContainer = { name: string; container: DockerInspectContainer; published: { container: number; host: string; port: number }[] };

type DockerScanDetail = {
  source: DatabaseSource;
  kind: DatabaseKind;
  detail: SourceDetail;
  published: { container: number; host: string; port: number }[];
};

function parseContainer(raw: unknown): InspectedContainer | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const container = raw[0] as DockerInspectContainer;
  if (container.State?.Running === false) return undefined;
  const name = (container.Name ?? "").replace(/^\/+/, "").trim();
  if (!name) return undefined;
  const published: { container: number; host: string; port: number }[] = [];
  for (const [key, bindings] of Object.entries(container.NetworkSettings?.Ports ?? {})) {
    const containerPort = Number(key.split("/")[0]);
    if (!Number.isInteger(containerPort)) continue;
    for (const binding of bindings ?? []) {
      const hostPort = Number(binding.HostPort);
      if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) continue;
      published.push({ container: containerPort, host: dockerHost(binding.HostIp), port: hostPort });
    }
  }
  return { name, container, published };
}

function buildDockerSource(inspected: InspectedContainer, kind: DatabaseKind): { source: DatabaseSource; detail: SourceDetail } {
  const { name, container, published } = inspected;
  const selected = selectPort(kind, published);
  const labels = container.Config?.Labels ?? {};
  const composeProject = labels["com.docker.compose.project"]?.trim();
  const composeService = labels["com.docker.compose.service"]?.trim();
  const key = composeProject && composeService ? `compose:${composeProject}:${composeService}` : `docker:${name}`;
  const env = envMap(container.Config?.Env);
  const detail = sourceDetail(kind, env);
  const hint = credentialHint(kind, env);
  const missingPassword = hint.hasPassword === false;
  if (!selected) {
    return {
      source: {
        key,
        kind,
        status: "unreachable",
        reason: "no_published_port",
        host: "127.0.0.1",
        port: DEFAULT_SERVICE_PORTS[kind],
        address: "unpublished",
        name,
        ...hint,
      },
      detail,
    };
  }
  return {
    source: {
      key,
      kind,
      status: missingPassword ? "missing_credentials" : "reachable",
      host: selected.host,
      port: selected.port,
      address: formatAddress(selected.host, selected.port),
      name,
      ...hint,
    },
    detail,
  };
}

function dockerFailure(error: unknown): DockerScanState {
  const err = error as { code?: string; message?: string };
  const message = err?.message ?? String(error);
  if (err?.code === "ENOENT") return { status: "not_installed", error: "Docker CLI was not found. Install Docker or add it to PATH, then Refresh." };
  if (/permission denied|got permission|access denied/i.test(message)) {
    return { status: "permission", error: "Permission denied for Docker. Add your user to the docker group or make the Docker socket accessible, then Refresh." };
  }
  if (/cannot connect|is the docker daemon running|failed to connect|connection refused|docker daemon/i.test(message)) {
    return { status: "not_running", error: "Docker is not running. Start Docker, then Refresh." };
  }
  const detail = message.trim().replace(/[.。]+$/, "") || "Docker discovery failed";
  return { status: "error", error: `${detail}. Refresh after checking Docker.` };
}

/** Discover running Docker containers; any Docker failure is isolated from host-service results. */
async function scanDockerDetailed(env: Pick<DatabasesEnvironment, "dockerExec" | "probe">): Promise<{ sources: DockerScanDetail[]; docker: DockerScanState }> {
  let names: string[];
  try {
    const ps = await env.dockerExec(["ps", "--filter", "status=running", "--format", "{{.Names}}"]);
    names = [...new Set(ps.stdout.split(/\r?\n/).map((line) => line.split(",")[0]!.trim()).filter(Boolean))];
  } catch (e) {
    return { sources: [], docker: dockerFailure(e) };
  }
  const inspections = await mapLimit(names, PROBE_CONCURRENCY, async (name) => {
    try {
      const out = await env.dockerExec(["inspect", name]);
      const parsed = parseContainer(JSON.parse(out.stdout));
      return parsed ? { name, parsed } : { name, skipped: true as const };
    } catch {
      return { name, failed: true as const };
    }
  });
  const warnings = inspections.filter((item) => "failed" in item).map((item) => `Could not inspect container ${item.name}. Refresh after checking Docker permissions.`);
  const parsedContainers = inspections.flatMap((item) => ("parsed" in item && item.parsed ? [item.parsed] : []));
  const kinds = await mapLimit(parsedContainers, PROBE_CONCURRENCY, async (parsed) => {
    let kind = identifyKind(parsed.container, parsed.published);
    if (!kind) {
      for (const port of parsed.published) {
        try {
          kind = await withTimeout(env.probe(port.host, port.port, { timeoutMs: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS + 100);
        } catch {
          kind = undefined;
        }
        if (kind) break;
      }
    }
    if (!kind) return undefined;
    const built = buildDockerSource(parsed, kind);
    return { source: built.source, detail: built.detail, kind, published: parsed.published };
  });
  kinds.sort((a, b) => a.source.key.localeCompare(b.source.key));
  return { sources: kinds, docker: warnings.length ? { status: "ok", warnings } : { status: "ok" } };
}

type SourceDetail = DatabaseSourceDetail;

function dedupe(sources: DatabaseSource[]): DatabaseSource[] {
  const rank = (source: DatabaseSource) => (source.status === "reachable" ? 2 : source.status === "missing_credentials" ? 1 : 0);
  const byKey = new Map<string, DatabaseSource>();
  for (const source of sources) {
    const existing = byKey.get(source.key);
    if (!existing || rank(source) > rank(existing)) byKey.set(source.key, source);
  }
  const seenAddresses = new Set<string>();
  const out: DatabaseSource[] = [];
  const ordered = [...byKey.values()].sort((a, b) => rank(b) - rank(a));
  for (const source of ordered) {
    const active = source.status === "reachable" || source.status === "missing_credentials";
    if (active && seenAddresses.has(source.address)) continue;
    out.push(source);
    if (active) seenAddresses.add(source.address);
  }
  return out;
}

function loopbackTarget(host: string, port: number): { host: string; port: number } {
  return { host: host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host, port };
}

/** Host listeners on a port a running Docker container already publishes are the same service (also across ::1 / 127.0.0.1 wildcard mappings). */
function isDockerPublished(docker: DockerScanDetail[], source: DatabaseSource): boolean {
  const isLoopback = (host: string) => host === "127.0.0.1" || host === "::1";
  return docker.some(
    (item) =>
      item.kind === source.kind &&
      item.published.some((p) => p.port === source.port && (p.host === source.host || (isLoopback(p.host) && isLoopback(source.host)))),
  );
}

/** The actual target of a source right now: live Docker published port or host listener; undefined when unavailable. */
export async function resolveSourceTarget(
  env: Pick<DatabasesEnvironment, "hostProbe" | "probe" | "dockerExec">,
  projectCwds: string[],
  sourceKey: string,
  readText = defaultReadText,
): Promise<{ host: string; port: number } | undefined> {
  if (sourceKey.startsWith("host:")) {
    const kind = sourceKey.split(":")[1];
    const port = Number(sourceKey.split(":")[2]);
    if (!kind || !Number.isInteger(port)) return undefined;
    try {
      const listeners = await env.hostProbe();
      if (listeners.status !== "supported") return undefined;
      const match = listeners.listeners.find((l) => l.port === port);
      if (!match) return undefined;
      const probed = await withTimeout(env.probe(match.host, match.port, { timeoutMs: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS + 100);
      return probed === kind ? loopbackTarget(match.host, match.port) : undefined;
    } catch {
      return undefined;
    }
  }
  if (sourceKey.startsWith("docker:") || sourceKey.startsWith("compose:")) {
    const docker = await scanDockerDetailed(env);
    const found = docker.sources.find((item) => item.source.key === sourceKey);
    if (!found) {
      // A compose source may be known only by its Project config while the container is running under another key.
      const snapshot = await scanDatabases(env, projectCwds, readText);
      const source = snapshot.sources.find((item) => item.key === sourceKey);
      if (!source || source.status === "not_running" || source.status === "unsupported" || source.status === "unreachable") return undefined;
      return loopbackTarget(source.host, source.port);
    }
    const selected = selectPort(found.kind, found.published);
    return selected ? loopbackTarget(selected.host, selected.port) : undefined;
  }
  if (sourceKey.startsWith("project:")) {
    const snapshot = await scanDatabases(env, projectCwds, readText);
    const found = snapshot.sources.find((source) => source.key === sourceKey);
    if (!found || found.status === "not_running" || found.status === "unsupported" || found.status === "unreachable") return undefined;
    return loopbackTarget(found.host, found.port);
  }
  return undefined;
}

async function scanMachineDetailed(env: Pick<DatabasesEnvironment, "hostProbe" | "probe" | "dockerExec">): Promise<{
  state: DatabaseScanState;
  sources: DatabaseSource[];
  docker: DockerScanDetail[];
}> {
  let result: HostProbeResult;
  try {
    result = await env.hostProbe();
  } catch (e) {
    return { state: { status: "error", error: e instanceof Error ? e.message : String(e), sources: [] }, sources: [], docker: [] };
  }
  if (result.status === "unsupported") return { state: { status: "unsupported", platform: result.platform, sources: [] }, sources: [], docker: [] };
  const [found, docker] = await Promise.all([
    mapLimit(result.listeners.slice(0, MAX_LISTENERS), PROBE_CONCURRENCY, async ({ host, port }) => {
      const kind = await withTimeout(env.probe(host, port, { timeoutMs: PROBE_TIMEOUT_MS }), PROBE_TIMEOUT_MS + 100);
      if (!kind) return undefined;
      const source: DatabaseSource = { key: `host:${kind}:${port}`, kind, status: "reachable", host, port, address: `${host}:${port}` };
      return source;
    }),
    scanDockerDetailed(env),
  ]);
  found.sort((a, b) => a.kind.localeCompare(b.kind) || a.port - b.port);
  const dSources = docker.sources.map((item) => item.source);
  const hostSources = found.filter((source) => !isDockerPublished(docker.sources, source));
  const sources = dedupe([...dSources, ...hostSources]);
  return { state: { status: "ok", platform: result.platform, sources, docker: docker.docker }, sources, docker: docker.sources };
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One full scan: Machine + Projects, with source details kept out of the list result. */
export async function scanDatabases(
  env: Pick<DatabasesEnvironment, "hostProbe" | "probe" | "dockerExec">,
  projectCwds: string[] = [],
  readText = defaultReadText,
): Promise<DatabaseScanSnapshot> {
  const machine = await scanMachineDetailed(env);
  const runningCompose = new Map<string, DatabaseSource>();
  for (const source of machine.sources) if (source.key.startsWith("compose:")) runningCompose.set(source.key, source);
  const projects: ProjectScanResult = await scanProjects(projectCwds, runningCompose, readText);
  const machineSources = machine.state.sources.map((source) => {
    if (source.key.startsWith("host:")) {
      const hint = hostCredentialHint(projects.projectConfigs.get(`${source.kind}:${source.port}`) ?? []);
      if (hint) return { ...source, ...hint };
    }
    return source;
  });
  const machineState = { ...machine.state, sources: machineSources };
  const details = new Map<string, SourceDetail>();
  for (const item of machine.docker) details.set(item.source.key, item.detail);
  for (const [key, detail] of projects.details) details.set(key, detail);
  for (const source of machineSources) {
    if (!source.key.startsWith("host:")) continue;
    const configs = projects.projectConfigs.get(`${source.kind}:${source.port}`) ?? [];
    if (configs.length !== 1) continue;
    const detail = projects.details.get(configs[0]!.key);
    if (detail) details.set(source.key, detail);
  }
  return { machine: machineState, projects: projects.state, sources: [...machineSources, ...projects.state.sources], details, docker: machine.docker, projectCwds };
}

export function resolveDatabasesEnvironment(dataDir: string, partial?: Partial<DatabasesEnvironment>): DatabasesEnvironment {
  const tailscaleTcp =
    partial?.tailscaleTcp ??
    (partial?.tailscaleCli
      ? (port: number, targetPort: number) =>
          startTcpServe({ cli: partial.tailscaleCli!, port, targetPort, spawn, log: (line) => console.error(line), platform: process.platform })
      : defaultTailscaleTcp);
  return {
    hostProbe: partial?.hostProbe ?? (() => defaultHostProbe()),
    probe: partial?.probe ?? defaultProbe,
    dockerExec: partial?.dockerExec ?? defaultDockerExec,
    tailscaleTcp,
    relay: partial?.relay ?? defaultRelay,
    endpointFile: partial?.endpointFile ?? `${dataDir}/data-endpoints.json`,
    tailscaleEnabled: partial?.tailscaleEnabled ?? false,
    ...(partial?.tailscaleHostname ? { tailscaleHostname: partial.tailscaleHostname } : {}),
    ...(partial?.tailscaleCli ? { tailscaleCli: partial.tailscaleCli } : {}),
  };
}

/** Tailscale options threaded from `main.ts` (CLI `--tailscale` or saved Launcher Tailscale) into the Databases seam. */
export function databasesTailscaleOptions(o: { tailscale?: boolean; hostname?: string }): Pick<DatabasesEnvironment, "tailscaleEnabled" | "tailscaleHostname"> {
  return {
    tailscaleEnabled: o.tailscale === true,
    ...(o.tailscale === true && o.hostname ? { tailscaleHostname: o.hostname } : {}),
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

/** Loopback TCP relay for a Data endpoint: every new connection resolves the source's current target and pipes both ways (Hub-local TCP or through the Side pipe). */
export const defaultRelay: DatabasesEnvironment["relay"] = (port, target, connectSide) =>
  new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    let closed = false;
    const track = (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.once("error", () => {});
    };
    const server = createServer((client) => {
      track(client);
      void target()
        .then(async (t) => {
          if (closed || client.destroyed) return void client.destroy();
          if (!t) return void client.destroy();
          if ("side" in t) {
            if (!connectSide) return void client.destroy();
            try {
              await connectSide(t.side, t.sourceKey, client);
            } catch {
              client.destroy();
            }
            return;
          }
          const upstream = connect(t.port, t.host);
          track(upstream);
          if (closed || client.destroyed) return void upstream.destroy();
          upstream.once("close", () => client.destroy());
          client.once("close", () => upstream.destroy());
          client.pipe(upstream);
          upstream.pipe(client);
        })
        .catch(() => client.destroy());
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      resolve({
        close: () =>
          new Promise<void>((done) => {
            closed = true;
            server.close(() => done());
            for (const s of sockets) s.destroy();
          }),
      }),
    );
  });
