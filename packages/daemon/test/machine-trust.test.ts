// @module-tag contract
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type MachineInfo, type ServerMessage } from "@agent-deck/protocol";
import { createProjects } from "../src/projects.ts";
import { createSettings } from "../src/settings.ts";
import { createDaemon } from "../src/server.ts";
import { SIDE_SCHEMA } from "../src/side-frame.ts";
import { createSides, runSide, wslSide, type SideProcess } from "../src/sides.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "machine-trust-")));
const dir = (...parts: string[]) => {
  const p = join(base, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};
const webRoot = dir("web");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const hubRoot = dir("hub-root");
const hubHome = dir("hub-home");
const sideARoot1 = dir("side-a-root-1");
const sideARoot2 = dir("side-a-root-2");
const sideAHome = dir("side-a-root-1", "home");
const sideBRoot = dir("side-b-root");
const sideBHome = dir("side-b-root", "home");
const outside = dir("outside");
writeFileSync(join(sideARoot1, "a-one.txt"), "a one\n");
writeFileSync(join(sideBRoot, "b-only.txt"), "b only\n");
writeFileSync(join(outside, "secret.txt"), "secret\n");

const machineHub: MachineInfo = { platform: "linux", home: hubHome, roots: [hubRoot] };
const machineA: MachineInfo = { platform: "linux", home: sideAHome, roots: [sideARoot1, sideARoot2] };
const machineB: MachineInfo = { platform: "linux", home: sideBHome, roots: [sideBRoot] };

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const sideDaemons = new Map<string, ReturnType<typeof createDaemon>>();
const sideProcs: SideProcess[] = [];

/** Every state file a Daemon may touch lives under this test's temp folder, never the real HOME/config dir. */
const daemonOptions = (tag: string, machine: MachineInfo) => ({
  webRoot,
  roots: machine.roots,
  machine,
  privateDir: dir(`private-${tag}`),
  projectsDir: dir(`projects-${tag}`),
  claudeDir: dir(`claude-${tag}`),
  codexHome: dir(`codex-${tag}`),
  piAgentDir: dir(`pi-${tag}`),
  piSessionDir: dir(`pi-session-${tag}`),
  uploadDir: dir(`uploads-${tag}`),
  historyDir: dir(`history-${tag}`),
  uploadSweepMs: 0,
  appSettings: createSettings(),
  projects: createProjects(),
  // WSL-like Side: its virtual connection counts as `sameHost` (winPath set), which must never widen whole-machine trust.
  openExternal: { run: async () => {}, editors: () => new Map(), winPath: async (p: string) => p },
});

/** A Side daemon in this process, attached to the Hub through the real `runSide` pipe (as a WSL/Docker Side would be). */
function inProcessSide(id: string, machine: MachineInfo): SideProcess {
  const tag = id.replace(/[^a-z0-9]+/gi, "-");
  const daemon = createDaemon({ ...daemonOptions(`side-${tag}`, machine), token: "" });
  sideDaemons.set(id, daemon);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = new EventEmitter();
  runSide({
    ready: { schema: SIDE_SCHEMA, version: "1.0.0", startedBy: "attach" },
    input: stdin,
    output: stdout,
    accept: daemon.accept,
    onEnd: () => exit.emit("exit", 0),
  });
  const proc: SideProcess = { stdin, stdout, stderr, kill: () => stdin.end(), on: (e, l) => exit.on(e, l) };
  sideProcs.push(proc);
  return proc;
}

const sides = createSides({
  targets: [wslSide("Alpha"), wslSide("Beta"), wslSide("Gamma")],
  spawn: (id) => {
    if (id === "wsl:Alpha") return inProcessSide(id, machineA);
    if (id === "wsl:Beta") return inProcessSide(id, machineB);
    return Promise.reject(new Error(`unexpected side ${id}`));
  },
  posixLocal: true,
  localLabel: "Linux",
  localMachine: machineHub,
});

const hub = createDaemon({
  ...daemonOptions("hub", machineHub),
  token,
  hostnames: ["remote.test"],
  sides,
});

/**
 * Listen on loopback when the environment allows bind(2). A sandbox may block it (EPERM); then the same
 * http.Server connection handler is fed an in-process duplex socket: the ws client and server still speak a
 * real WebSocket upgrade, and `sameMachine(req)` still reads the real IncomingMessage's Host header and
 * `req.socket.remoteAddress` (which a real loopback TCP socket would set to 127.0.0.1 as well).
 */
const listened = await new Promise<number | undefined>((resolve) => {
  const failed = () => resolve(undefined);
  hub.once("error", failed);
  hub.listen(0, "127.0.0.1", () => {
    hub.off("error", failed);
    resolve((hub.address() as AddressInfo).port);
  });
});
const tcp = listened !== undefined;
const port = listened ?? 43198;

/** A Duplex that HTTP and ws accept in place of a net.Socket (the parser only needs the stream plus a few no-ops). */
class TestSocket extends Duplex {
  peer?: TestSocket;
  remoteAddress: string;
  remotePort = 40000;
  constructor(remoteAddress: string) {
    super();
    this.remoteAddress = remoteAddress;
  }
  _read() {}
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (err?: Error | null) => void) {
    this.peer?.push(chunk);
    callback();
  }
  setTimeout() {
    return this;
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  address() {
    return { address: this.remoteAddress, family: "IPv4", port: this.remotePort };
  }
  destroySoon() {
    this.destroy();
  }
}

function socketPair(remoteAddress: string): [TestSocket, TestSocket] {
  const client = new TestSocket("127.0.0.1");
  const server = new TestSocket(remoteAddress);
  client.peer = server;
  server.peer = client;
  return [client, server];
}

type Browser = {
  request(msg: Record<string, unknown>): Promise<ServerMessage>;
  close(): void;
};

/** A browser WebSocket to the Hub's /ws. `host` overrides the Host header (a non-loopback name); `peer` sets a
 *  non-loopback remote address. Loopback (default) is the Host-local browser case. */
async function browser(o: { host?: string; peer?: string } = {}): Promise<Browser> {
  const hostHeader = `${o.host ?? "127.0.0.1"}:${port}`;
  const inProcess = !tcp || o.peer !== undefined;
  let clientSock: TestSocket | undefined;
  if (inProcess) {
    const [client, server] = socketPair(o.peer ?? "127.0.0.1");
    clientSock = client;
    hub.emit("connection", server);
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token], {
    origin: `http://${hostHeader}`,
    headers: { host: hostHeader },
    ...(clientSock && { createConnection: (() => clientSock) as never }),
  });
  ws.on("error", () => {});
  const pending = new Map<string, (m: ServerMessage) => void>();
  ws.on("message", (raw) => {
    const m = JSON.parse(String(raw)) as ServerMessage & { reqId?: string };
    if ((m.type === "reply" || m.type === "error") && m.reqId && pending.has(m.reqId)) {
      pending.get(m.reqId)!(m);
      pending.delete(m.reqId);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  let n = 0;
  return {
    request: (msg) =>
      new Promise<ServerMessage>((resolve) => {
        const reqId = `r${++n}`;
        pending.set(reqId, resolve);
        ws.send(JSON.stringify({ ...msg, reqId }));
      }),
    close() {
      ws.terminate();
      clientSock?.destroy();
    },
  };
}

describe.skipIf(process.platform === "win32")("machine trust seam (ADR-0015)", () => {
  beforeAll(async () => {
    const c = await browser();
    try {
      expect(await c.request({ type: "side.start", side: "wsl:Alpha" })).toMatchObject({ type: "reply" });
      expect(await c.request({ type: "side.start", side: "wsl:Beta" })).toMatchObject({ type: "reply" });
    } finally {
      c.close();
    }
  });

  const closeServer = (s: ReturnType<typeof createDaemon>) =>
    new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });

  afterAll(async () => {
    sides.close();
    for (const proc of sideProcs) proc.kill();
    for (const d of sideDaemons.values()) await closeServer(d);
    await closeServer(hub);
    rmSync(base, { recursive: true, force: true });
  });

  it("a loopback browser is Host-local: an explicit ready Side receives whole-machine trust via the Hub→Side link", async () => {
    const c = await browser();
    try {
      // The Side daemon never saw a browser socket: wholeMachine can only come from the Hub's delegated `{c,o,t}`.
      expect(await c.request({ type: "machine.info", side: "wsl:Alpha" })).toMatchObject({
        type: "reply",
        result: { side: "wsl:Alpha", wholeMachine: true, home: sideAHome, homeUsable: true, terminalUsable: true, roots: [sideARoot1, sideARoot2] },
      });

      // The whole-machine view is rooted at `/`.
      const root = (await c.request({ type: "machine.list", side: "wsl:Alpha", path: "/" })) as { type: string; result?: { path: string; entries: { path: string }[] } };
      expect(root).toMatchObject({ type: "reply", result: { path: "/" } });
      expect(root.result!.entries.length).toBeGreaterThan(0);

      // A temp directory outside the Side's roots is reachable (not just `/`).
      expect(await c.request({ type: "machine.list", side: "wsl:Alpha", path: outside })).toMatchObject({
        type: "reply",
        result: { path: outside, entries: [expect.objectContaining({ name: "secret.txt", kind: "file", path: join(outside, "secret.txt") })] },
      });

      // The Hub's own local Side is trusted for the same loopback connection.
      expect(await c.request({ type: "machine.info", side: "local" })).toMatchObject({
        type: "reply",
        result: { side: "local", wholeMachine: true, roots: [hubRoot] },
      });
    } finally {
      c.close();
    }
  });

  it("a Remote browser (non-loopback Host or peer) sees only the Side's roots and never learns whether an outside path exists", async () => {
    for (const o of [{ host: "remote.test" }, { peer: "10.0.0.7" }]) {
      const c = await browser(o);
      try {
        // A real WSL Side's virtual connection is `sameHost` for openExternal, yet wholeMachine stays false here.
        expect(await c.request({ type: "machine.info", side: "wsl:Alpha" })).toMatchObject({
          type: "reply",
          result: { side: "wsl:Alpha", wholeMachine: false, roots: [sideARoot1, sideARoot2], home: sideAHome, homeUsable: true, syntheticRoots: true },
        });

        // path: null is the synthetic Roots list: exactly this Side's allowlisted roots.
        const top = (await c.request({ type: "machine.list", side: "wsl:Alpha", path: null })) as { type: string; result: { path: null; entries: { path: string }[] } };
        expect(top).toMatchObject({ type: "reply", result: { path: null } });
        expect(top.result.entries.map((e) => e.path)).toEqual([sideARoot1, sideARoot2]);

        // A root is browsable, `/` is not.
        expect(await c.request({ type: "machine.list", side: "wsl:Alpha", path: sideARoot1 })).toMatchObject({
          type: "reply",
          result: { path: sideARoot1, entries: expect.arrayContaining([expect.objectContaining({ name: "a-one.txt", kind: "file" })]) },
        });
        expect(await c.request({ type: "machine.list", side: "wsl:Alpha", path: "/" })).toMatchObject({
          type: "error",
          code: expect.stringMatching(/path_not_allowed|bad_name/),
        });

        // Outside the roots: an existing file, an existing directory and a missing sibling all give the same refusal.
        const existingFile = (await c.request({ type: "machine.list", side: "wsl:Alpha", path: join(outside, "secret.txt") })) as { type: string; code?: string; message?: string };
        const existingDir = (await c.request({ type: "machine.list", side: "wsl:Alpha", path: outside })) as { type: string; code?: string; message?: string };
        const missing = (await c.request({ type: "machine.list", side: "wsl:Alpha", path: join(outside, "not-there.txt") })) as { type: string; code?: string; message?: string };
        for (const r of [existingFile, existingDir, missing]) expect(r).toMatchObject({ type: "error", code: "path_not_allowed" });
        const shape = (r: { message?: string }, p: string) => String(r.message).split(p).join("<path>");
        expect(shape(existingFile, join(outside, "secret.txt"))).toBe(shape(missing, join(outside, "not-there.txt")));
        expect(shape(existingDir, outside)).toBe(shape(missing, join(outside, "not-there.txt")));
        expect(missing.message).not.toMatch(/no such/i);

        // Contrast: inside the roots a missing path does report not_found (so the identical outside refusal means something).
        expect(await c.request({ type: "machine.list", side: "wsl:Alpha", path: join(sideARoot1, "missing-inside") })).toMatchObject({ type: "error", code: "not_found" });

        // The Hub's own daemon uses the same Remote classification.
        expect(await c.request({ type: "machine.info", side: "local" })).toMatchObject({
          type: "reply",
          result: { side: "local", wholeMachine: false, roots: [hubRoot] },
        });
      } finally {
        c.close();
      }
    }
  });

  it("a trust marker in the message body is ignored in both directions", async () => {
    // A Remote browser cannot forge whole-machine trust on a Side or on the Hub's own daemon.
    const remote = await browser({ host: "remote.test" });
    try {
      for (const side of ["wsl:Alpha", "local"]) {
        expect(await remote.request({ type: "machine.info", side, machineTrust: true })).toMatchObject({
          type: "reply",
          result: { wholeMachine: false },
        });
      }
      expect(await remote.request({ type: "machine.list", side: "wsl:Alpha", path: "/", machineTrust: true })).toMatchObject({ type: "error" });
      expect(await remote.request({ type: "machine.list", side: "wsl:Alpha", path: outside, machineTrust: true })).toMatchObject({
        type: "error",
        code: "path_not_allowed",
      });
    } finally {
      remote.close();
    }

    // Nor can a Host-local browser lose its real connection trust through the body.
    const local = await browser();
    try {
      expect(await local.request({ type: "machine.info", side: "wsl:Alpha", machineTrust: false })).toMatchObject({
        type: "reply",
        result: { wholeMachine: true },
      });
    } finally {
      local.close();
    }
  });

  it("machine.* routes only by the explicit Side: two Sides stay isolated, missing/unknown sides are refused, never by path", async () => {
    const c = await browser({ host: "remote.test" });
    try {
      // Two configured Sides report their own machine facts for the same browser connection.
      expect(await c.request({ type: "machine.info", side: "wsl:Alpha" })).toMatchObject({
        type: "reply",
        result: { side: "wsl:Alpha", roots: [sideARoot1, sideARoot2], home: sideAHome },
      });
      expect(await c.request({ type: "machine.info", side: "wsl:Beta" })).toMatchObject({
        type: "reply",
        result: { side: "wsl:Beta", roots: [sideBRoot], home: sideBHome, syntheticRoots: false },
      });

      // Each Side lists only its own entries; the other Side's root is outside this Side's boundary.
      const a = (await c.request({ type: "machine.list", side: "wsl:Alpha", path: sideARoot1 })) as { type: string; result: { entries: { name: string }[] } };
      expect(a).toMatchObject({ type: "reply", result: { entries: expect.arrayContaining([expect.objectContaining({ name: "a-one.txt" })]) } });
      expect(a.result.entries.some((e) => e.name === "b-only.txt")).toBe(false);
      expect(await c.request({ type: "machine.list", side: "wsl:Beta", path: sideBRoot })).toMatchObject({
        type: "reply",
        result: { entries: expect.arrayContaining([expect.objectContaining({ name: "b-only.txt" })]) },
      });
      expect(await c.request({ type: "machine.list", side: "wsl:Alpha", path: sideBRoot })).toMatchObject({ type: "error", code: "path_not_allowed" });

      // Teach the Hub that sideARoot1 belongs to Alpha (path-based routing), then show machine.* still refuses to guess.
      expect(await c.request({ type: "project.open", side: "wsl:Alpha", cwd: sideARoot1 })).toMatchObject({ type: "reply" });
      expect(await c.request({ type: "machine.list", path: sideARoot1 })).toMatchObject({
        type: "error",
        code: "bad_request",
        message: expect.stringMatching(/Side explicitly/),
      });
      expect(await c.request({ type: "machine.info" })).toMatchObject({ type: "error", code: "bad_request" });

      // Unknown and configured-but-not-ready Sides are refused, not routed to the Hub or another Side.
      expect(await c.request({ type: "machine.info", side: "wsl:NoSuchSide" })).toMatchObject({ type: "error", code: "unknown_side" });
      expect(await c.request({ type: "machine.info", side: "wsl:Gamma" })).toMatchObject({ type: "error", code: "side_not_ready" });
    } finally {
      c.close();
    }
  });

  it("a Side's virtual connection that was not granted trust gets no whole-machine access and cannot widen its trust", async () => {
    const daemon = sideDaemons.get("wsl:Beta")!;
    const input = new PassThrough();
    const output = new PassThrough();
    const frames: { c?: number; m?: ServerMessage & { reqId?: string } }[] = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        try {
          frames.push(JSON.parse(line));
        } catch {}
      }
    });
    const pipe = runSide({ ready: { schema: SIDE_SCHEMA, version: "1.0.0" }, input, output, accept: daemon.accept });
    const reply = (reqId: string) =>
      new Promise<ServerMessage>((resolve, reject) => {
        const started = Date.now();
        const t = setInterval(() => {
          const hit = frames.find((f) => f.m && (f.m.type === "reply" || f.m.type === "error") && f.m.reqId === reqId);
          if (hit) return void (clearInterval(t), resolve(hit.m!));
          if (Date.now() - started > 5000) return void (clearInterval(t), reject(new Error(`no reply for ${reqId}`)));
        }, 2);
      });
    const write = (frame: object) => input.write(JSON.stringify(frame) + "\n");
    try {
      // {c,o} with no `t`: the Hub did not delegate whole-machine trust for this virtual connection.
      write({ c: 1, o: 1 });
      write({ c: 1, m: { type: "machine.info", reqId: "v1", side: "local" } });
      expect(await reply("v1")).toMatchObject({ type: "reply", result: { side: "local", wholeMachine: false, roots: [sideBRoot] } });

      // A repeated {c,o} with `t` does not change a live connection's trust, and neither does a body marker.
      write({ c: 1, o: 1, t: true });
      write({ c: 1, m: { type: "machine.info", reqId: "v2", side: "local", machineTrust: true } });
      expect(await reply("v2")).toMatchObject({ type: "reply", result: { wholeMachine: false } });
      write({ c: 1, m: { type: "machine.list", reqId: "v3", side: "local", path: "/" } });
      expect(await reply("v3")).toMatchObject({ type: "error" });

      // Only the first {c,o} of a fresh connection decides: delegated `t` grants whole-machine access.
      write({ c: 2, o: 1, t: true });
      write({ c: 2, m: { type: "machine.info", reqId: "v4", side: "local" } });
      expect(await reply("v4")).toMatchObject({ type: "reply", result: { wholeMachine: true } });
    } finally {
      input.end();
      pipe.end();
      output.destroy();
    }
  });
});
