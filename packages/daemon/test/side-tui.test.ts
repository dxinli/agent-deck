// @module-tag user-visible
// Side TUI Sessions (ADR-0048): Hub routes tui.* by path/ownership, handles tui.attach.result as the special reply of a
// forwarded tui.attach, resolves tui:<sessionId> terminals by (side, sessionId), stamps streaming frames with their Side,
// and keeps Hub-local TUI Sessions unchanged when Sides are configured.
import { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { CLI_CAPABILITY_KEYS, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type PushPayload, type ServerMessage, type SessionListItem } from "@agent-deck/protocol";
import { createProjects } from "../src/projects.ts";
import { createSecrets } from "../src/secrets.ts";
import { createDaemon } from "../src/server.ts";
import { createTerminals, nodePtyRoot, type Terminals } from "../src/terminals.ts";
import { createSettings } from "../src/settings.ts";
import { createRouter, createSides, runSide, wslSide, type SideProcess } from "../src/sides.ts";
import type { TuiListener, TuiManager, TuiSessionRow } from "../src/tui-session/manager.ts";

const dir = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const webRoot = dir("web-");
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const capabilities = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as SessionListItem["capabilities"];

/** The fake TUI manager (no tmux/CLI, C11): records calls, keeps attached listeners and lets a test emit output/geometry. */
function fakeTui(prefix: string) {
  const calls: string[] = [];
  const rows: SessionListItem[] = [];
  const listeners = new Map<string, Map<object, TuiListener>>();
  const fixture = {
    transcript: { parts: [] } as unknown,
    prompts: { epoch: "", reset: true, prompts: [] } as unknown,
    context: {} as unknown,
    image: undefined as { path: string; root: string } | undefined,
    transcriptMedia: undefined as { mime: string; base64: string } | undefined,
    createError: undefined as { code: string; message: string } | undefined,
    restartError: undefined as { code: string; message: string } | undefined,
  };
  const rowOf = (id: string, cwd: string, name: string): SessionListItem => ({ id, cwd, state: "running", terminalId: `tui:${id}`, title: name, lastActivity: 0, transcript: false, cli: "claude", cliSessionId: id, capabilities });
  const addRow = (id: string, cwd: string, name: string) => (rows.push(rowOf(id, cwd, name)), rows[rows.length - 1]!);
  let seq = 0;
  const mgr = {
    create: async ({ cwd, name, resumeSessionId }: { cwd: string; name: string; resumeSessionId?: string }) => {
      if (fixture.createError) return fixture.createError;
      const row = addRow(`${prefix}-${++seq}`, cwd, name);
      calls.push(`create:${row.id}:${cwd}:${name}${resumeSessionId ? `:resume=${resumeSessionId}` : ""}`);
      return { session: row };
    },
    attach: async (sessionId: string, owner: object, l: TuiListener) => {
      calls.push(`attach:${sessionId}`);
      const row = rows.find((r) => r.id === sessionId);
      if (!row) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const map = listeners.get(sessionId) ?? new Map<object, TuiListener>();
      listeners.set(sessionId, map);
      map.set(owner, l);
      return {
        scrollback: Buffer.from("side screen\n").toString("base64"),
        cols: 100,
        rows: 40,
        flush: () => l.onOutput(Buffer.from("after-snapshot\n").toString("base64")),
      };
    },
    detach: (sessionId: string, owner: object) => {
      calls.push(`detach:${sessionId}`);
      listeners.get(sessionId)?.delete(owner);
    },
    detachAll: (owner: object) => {
      calls.push("detachAll");
      for (const map of listeners.values()) map.delete(owner);
    },
    terminal: (id: string) => {
      if (!id.startsWith("tui:")) return undefined;
      const sessionId = id.slice(4);
      if (!rows.some((r) => r.id === sessionId)) return undefined;
      calls.push(`terminal:${id}`);
      return { sessionId, write: (data: string): undefined => (calls.push(`input:${data}`), undefined), resize: (cols: number, rowsN: number) => void calls.push(`resize:${cols}x${rowsN}`) };
    },
    list: () => rows as TuiSessionRow[],
    conversationIds: () => new Set(rows.map((r) => r.cliSessionId!).filter(Boolean)),
    dismissedConversationIds: () => new Set<string>(),
    hook: () => "ok",
    transcript: async (sessionId: string) => (calls.push(`transcript:${sessionId}`), fixture.transcript),
    prompts: async (sessionId: string) => (calls.push(`prompts:${sessionId}`), fixture.prompts),
    context: async (sessionId: string) => (calls.push(`context:${sessionId}`), fixture.context),
    transcriptMedia: async (sessionId: string, partId: string, index: number) => (calls.push(`transcriptMedia:${sessionId}:${partId}:${index}`), fixture.transcriptMedia ?? { code: "not_found", message: "no image" }),
    image: (sessionId: string, n: number, occurrence?: number) => (calls.push(`image:${sessionId}:${n}${occurrence !== undefined ? `:${occurrence}` : ""}`), fixture.image ?? { code: "not_found", message: "no image" }),
    attachImage: (sessionId: string, path: string) => {
      calls.push(`imagePaste:${sessionId}:${path}`);
      return undefined;
    },
    hooksReady: () => {},
    sessionCwd: (id: string) => rows.find((r) => r.id === id)?.cwd,
    start: async () => {},
    ready: Promise.resolve(),
    restart: async (sessionId: string, o?: { fresh?: boolean; cwd?: string }) => {
      calls.push(`restart:${sessionId}${o?.cwd ? `:${o.cwd}` : ""}`);
      if (fixture.restartError) return fixture.restartError;
      const row = rows.find((r) => r.id === sessionId);
      if (!row) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (row.state !== "exited") return { code: "not_exited", message: `TUI session ${sessionId} is running; close it inside the terminal instead` };
      row.state = "running";
      if (o?.cwd) row.cwd = o.cwd;
      return { session: row, resumed: !o?.fresh };
    },
    closeSession: async (sessionId: string) => {
      calls.push(`close:${sessionId}`);
      const row = rows.find((r) => r.id === sessionId);
      if (!row) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (row.state !== "running") return { code: "not_running", message: `TUI session ${sessionId} is not running` };
      row.state = "exited";
      return { session: row };
    },
    rename: (sessionId: string, name: string) => {
      calls.push(`rename:${sessionId}:${name}`);
      const row = rows.find((r) => r.id === sessionId);
      if (!row) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const title = name.trim();
      if (!title || title.length > 200) return { code: "bad_name", message: "name must be 1 to 200 characters" };
      row.title = title;
      return undefined;
    },
    delete: async (sessionId: string) => {
      calls.push(`delete:${sessionId}`);
      const i = rows.findIndex((r) => r.id === sessionId);
      if (i < 0) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      rows.splice(i, 1);
      return undefined;
    },
    onFifoChunk: () => {},
    close: () => {},
    closeProcess: () => {},
  };
  return {
    mgr: mgr as unknown as TuiManager,
    calls,
    rows,
    fixture,
    seed: (id: string, cwd: string, name = "Side seeded") => addRow(id, cwd, name),
    emitOutput: (sessionId: string, text: string) => {
      const map = listeners.get(sessionId);
      if (!map) throw new Error(`no listener for ${sessionId}`);
      for (const l of map.values()) l.onOutput(Buffer.from(text).toString("base64"));
    },
    emitResize: (sessionId: string, cols: number, rowsN: number) => {
      const map = listeners.get(sessionId);
      if (!map) throw new Error(`no listener for ${sessionId}`);
      for (const l of map.values()) l.onResize?.(cols, rowsN);
    },
  };
}

/** A Side daemon in this process, wired like the attach server: frames written by the Hub are recorded in `frames`. */
function inProcessTuiSide(root: string, tui: ReturnType<typeof fakeTui>, extra: Partial<Parameters<typeof createDaemon>[0]> = {}) {
  const side = createDaemon({
    webRoot,
    token: "",
    roots: [root],
    projectsDir: dir("side-projects-"),
    claudeDir: dir("side-claude-"),
    codexHome: dir("side-codex-"),
    piAgentDir: dir("side-pi-"),
    privateDir: dir("side-state-"),
    appSettings: createSettings(),
    projects: createProjects(),
    tui: tui.mgr,
    ...extra,
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const frames: string[] = [];
  stdin.on("data", (d) => frames.push(String(d)));
  const host = runSide({ ready: { schema: [2, 2], version: "1.0.0", startedBy: "attach" }, input: stdin, output: stdout, accept: side.accept, onEnd: () => exit.emit("exit", 0) });
  const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => stdin.end(), on: (e, l) => exit.on(e, l) };
  return { proc, side, frames, push: host.push };
}

/** A Side that speaks the frame protocol by hand: `onMsg` may send any server message frame with `write`. */
function scriptedSide(onMsg: (m: { type: string; reqId: string } & Record<string, unknown>, io: { write(m: ServerMessage): void; reply(result: unknown): void }) => void) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const frames: string[] = [];
  let buf = "";
  let c = 0;
  stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
  const write = (m: ServerMessage) => stdout.write(JSON.stringify({ c, m }) + "\n");
  stdin.on("data", (d) => {
    buf += d;
    const parts = buf.split("\n");
    buf = parts.pop()!;
    for (const line of parts) {
      if (!line) continue;
      const f = JSON.parse(line) as { c: number; o?: unknown; m?: { type: string; reqId: string } & Record<string, unknown> };
      if (f.m) {
        frames.push(line);
        onMsg(f.m, { write, reply: (result) => write({ type: "reply", reqId: f.m!.reqId, result }) });
      } else if (f.c && f.o) c = f.c;
      else if (f.c && typeof f.c === "number") c = f.c;
    }
  });
  return {
    proc: { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: (e: "exit", l: (code: number | null) => void) => exit.on(e, l) } satisfies SideProcess,
    frames,
    c: () => c,
  };
}

/** A Side pipe that opens a virtual connection per Hub router and lets the test send one broadcast line to every connection. */
function broadcastSide() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const conns: number[] = [];
  let buf = "";
  stdout.write(JSON.stringify({ ready: true, schema: [2, 2], version: "1.0.0" }) + "\n");
  stdin.on("data", (d) => {
    buf += d;
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const line of lines) {
      if (!line) continue;
      const f = JSON.parse(line) as { c?: unknown; o?: unknown };
      if (typeof f.c === "number" && f.o !== undefined) conns.push(f.c);
    }
  });
  const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
  return { proc, conns, broadcast: (mRaw: string) => conns.forEach((c) => stdout.write(`{"c":${c},"m":${mRaw}}\n`)) };
}

const closeAll: (() => void)[] = [];
afterEach(() => {
  for (const f of closeAll.splice(0).reverse()) f();
});

async function startHub(sides: ReturnType<typeof createSides>, localTui = fakeTui("local"), localTerminals?: Terminals, extra: Partial<Parameters<typeof createDaemon>[0]> = {}) {
  const root = dir("hub-roots-");
  const hub = createDaemon({ webRoot, token, roots: [root], projects: createProjects(), sides, tui: localTui.mgr, ...(localTerminals && { terminals: localTerminals }), ...extra });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
  const { port } = hub.address() as AddressInfo;
  closeAll.push(() => void hub.close());
  return { hub, port, localTui, root };
}

type FakePty = {
  fd: number;
  _socket: { destroyed: boolean };
  file: string;
  resizes: { cols: number; rows: number }[];
  killed: number;
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  emit(data: string): void;
  read(): string;
};

/** A fake node-pty set for daemon tests: input goes to a temp file, output is emitted by the test, resize/kill are recorded. */
function fakeTerminals() {
  const dirPath = dir("pty-");
  const ptys: FakePty[] = [];
  const fds: number[] = [];
  let n = 0;
  const spawn = () => {
    const file = join(dirPath, `pt-${++n}`);
    const fd = openSync(file, "w+");
    fds.push(fd);
    let dataCb: ((d: string) => void) | undefined;
    let exitCb: ((e: { exitCode: number }) => void) | undefined;
    const pty: FakePty = {
      fd,
      _socket: { destroyed: false },
      file,
      resizes: [],
      killed: 0,
      onData(cb) {
        dataCb = cb;
      },
      onExit(cb) {
        exitCb = cb;
      },
      resize(cols, rows) {
        pty.resizes.push({ cols, rows });
      },
      kill() {
        pty.killed++;
        queueMicrotask(() => exitCb?.({ exitCode: 0 }));
      },
      emit(data) {
        dataCb?.(data);
      },
      read() {
        return readFileSync(file, "utf8");
      },
    };
    ptys.push(pty);
    return pty;
  };
  const terminals = createTerminals(nodePtyRoot(), "linux", spawn as never);
  return {
    terminals,
    ptys,
    close() {
      for (const fd of fds)
        try {
          closeSync(fd);
        } catch {
          // already closed
        }
    },
  };
}

async function client(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token], { origin: `http://127.0.0.1:${port}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise<void>((resolve, reject) => (ws.once("open", () => resolve()), ws.once("error", reject)));
  closeAll.push(() => ws.close());
  const waitFor = (pred: (m: ServerMessage) => boolean, timeoutMs = 4000) =>
    new Promise<ServerMessage>((resolve, reject) => {
      const started = Date.now();
      const t = setInterval(() => {
        const m = inbox.find(pred) as ServerMessage | undefined;
        if (m) (clearInterval(t), resolve(m));
        else if (Date.now() - started > timeoutMs) (clearInterval(t), reject(new Error("timed out waiting for a message")));
      }, 5);
    });
  const reqId = () => Math.random().toString(36).slice(2);
  const request = async (msg: object): Promise<ServerMessage & { reqId: string }> => {
    const id = reqId();
    ws.send(JSON.stringify({ ...msg, reqId: id }));
    return (await waitFor((m) => (m.type === "reply" || m.type === "error") && "reqId" in m && m.reqId === id)) as ServerMessage & { reqId: string };
  };
  const attach = async (sessionId: string): Promise<ServerMessage & { reqId: string }> => {
    const id = reqId();
    ws.send(JSON.stringify({ type: "tui.attach", sessionId, reqId: id }));
    return (await waitFor((m) => (m.type === "tui.attach.result" || m.type === "reply" || m.type === "error") && "reqId" in m && m.reqId === id)) as ServerMessage & { reqId: string };
  };
  return { ws, inbox, waitFor, request, attach };
}

describe("Side broadcasts to multiple browsers", () => {
  it("delivers a Side broadcast with identical JSON content to every connected browser", async () => {
    const side = broadcastSide();
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    await sides.start("wsl:Ubuntu");
    const { port } = await startHub(sides);
    const a = await client(port);
    const b = await client(port);
    await vi.waitFor(() => expect(side.conns.length).toBe(2));
    side.broadcast(JSON.stringify({ type: "transcript.changed", sessionId: "s1" }));
    const ma = await a.waitFor((m) => m.type === "transcript.changed");
    const mb = await b.waitFor((m) => m.type === "transcript.changed");
    expect(ma).toEqual(mb);
    expect(ma).toMatchObject({ type: "transcript.changed", sessionId: "s1", side: "wsl:Ubuntu" });
  });

  it("serializes a Side broadcast once for all target browser sockets", async () => {
    const side = broadcastSide();
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    await sides.start("wsl:Ubuntu");
    const { port } = await startHub(sides);
    const a = await client(port);
    const b = await client(port);
    await vi.waitFor(() => expect(side.conns.length).toBe(2));
    const marker = "serialize-once-marker-7f3a";
    const spy = vi.spyOn(JSON, "stringify");
    try {
      side.broadcast(`{"type":"transcript.changed","sessionId":"${marker}"}`);
      const ma = await a.waitFor((m) => m.type === "transcript.changed" && (m as { sessionId?: string }).sessionId === marker);
      const mb = await b.waitFor((m) => m.type === "transcript.changed" && (m as { sessionId?: string }).sessionId === marker);
      expect(ma).toEqual(mb);
      const serialized = spy.mock.results.map((r) => r.value).filter((v): v is string => typeof v === "string" && v.includes(marker) && v.includes('"side":"wsl:Ubuntu"'));
      expect(serialized).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Side TUI create / attach / terminal routing (daemon WebSocket + in-process Side)", () => {
  it("creates a session on the Side by cwd, attaches it, forwards terminal input/resize and streams output/geometry with the source Side", async () => {
    const sideRoot = dir("side-root-");
    const sideTui = fakeTui("side");
    const side = inProcessTuiSide(sideRoot, sideTui);
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    const { port, localTui } = await startHub(sides);
    const c = await client(port);

    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    // The Side owns the project cwd: tui.create routes by path without an explicit side.
    expect(await c.request({ type: "project.open", cwd: sideRoot, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });

    const created = await c.request({ type: "tui.create", name: "Side work", cwd: sideRoot });
    expect(created).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    const createdSession = (created as unknown as { result: { session: SessionListItem } }).result.session;
    expect(createdSession.id).toBe("side-1");
    expect(createdSession.cwd).toBe(sideRoot);
    expect(sideTui.calls).toContainEqual(`create:side-1:${sideRoot}:Side work`);
    expect(localTui.calls.some((x) => x.startsWith("create:"))).toBe(false);
    expect(sides.sessionSide.get("side-1")).toBe("wsl:Ubuntu");
    // A per-Side list claims its Session IDs to that Side; the user-visible UUID stays the same.
    sides.sessionSide.delete("side-1");
    const listed = (await c.request({ type: "session.list", side: "wsl:Ubuntu" })) as { result: { sessions: SessionListItem[] } };
    expect(listed.result.sessions.map((s) => s.id)).toContain("side-1");
    expect(sides.sessionSide.get("side-1")).toBe("wsl:Ubuntu");
    // The forwarded request carries no `side` field (already routed to the owning Side).
    const forwardedFrames = side.frames.flatMap((chunk) => chunk.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { m?: Record<string, unknown> }));
    expect(forwardedFrames.some((f) => f.m?.type === "tui.create")).toBe(true);
    expect(forwardedFrames.filter((f) => f.m).every((f) => !("side" in f.m!))).toBe(true);

    const attached = await c.attach("side-1");
    expect(attached.type).toBe("tui.attach.result");
    expect(attached).toMatchObject({
      type: "tui.attach.result",
      sessionId: "side-1",
      terminalId: "tui:side-1",
      scrollback: Buffer.from("side screen\n").toString("base64"),
      cols: 100,
      rows: 40,
      side: "wsl:Ubuntu",
    });
    expect(sideTui.calls).toContain("attach:side-1");
    // The flush after the attach result reached the browser as a live frame, with its source Side.
    const early = await c.waitFor((m) => m.type === "terminal.output" && m.terminalId === "tui:side-1");
    expect(early).toMatchObject({ type: "terminal.output", terminalId: "tui:side-1", data: Buffer.from("after-snapshot\n").toString("base64"), side: "wsl:Ubuntu" });
    // attach.result precedes the output frames the flush emits.
    expect(c.inbox.indexOf(attached as never)).toBeLessThan(c.inbox.indexOf(early as never));

    // tui:<sessionId> input/resize resolve by (side, sessionId) without a pre-registered terminalSide entry.
    expect(sides.terminalSide.get("tui:side-1")).toBeUndefined();
    expect(await c.request({ type: "terminal.input", terminalId: "tui:side-1", data: "x" })).toMatchObject({ type: "reply" });
    expect(await c.request({ type: "terminal.resize", terminalId: "tui:side-1", cols: 120, rows: 40 })).toMatchObject({ type: "reply" });
    expect(sideTui.calls).toContain("input:x");
    expect(sideTui.calls).toContain("resize:120x40");
    expect(localTui.calls.filter((x) => x.startsWith("terminal:") || x.startsWith("input:"))).toEqual([]);

    // Streaming frames from the Side carry its source Side.
    sideTui.emitOutput("side-1", "live output\n");
    const live = await c.waitFor((m) => m.type === "terminal.output" && m.data === Buffer.from("live output\n").toString("base64"));
    expect(live).toMatchObject({ type: "terminal.output", side: "wsl:Ubuntu" });
    sideTui.emitResize("side-1", 132, 44);
    const geo = await c.waitFor((m) => m.type === "terminal.geometry" && m.terminalId === "tui:side-1");
    expect(geo).toMatchObject({ type: "terminal.geometry", terminalId: "tui:side-1", cols: 132, rows: 44, side: "wsl:Ubuntu" });

    // Detach is session-scoped too.
    expect(await c.request({ type: "tui.detach", sessionId: "side-1" })).toMatchObject({ type: "reply" });
    expect(sideTui.calls).toContain("detach:side-1");

    // Reconnect: a new browser connection attaches again through the Hub.
    const beforeAttach = sideTui.calls.filter((x) => x === "attach:side-1").length;
    c.ws.close();
    const c2 = await client(port);
    const reattached = await c2.attach("side-1");
    expect(reattached).toMatchObject({ type: "tui.attach.result", sessionId: "side-1", side: "wsl:Ubuntu" });
    expect(sideTui.calls.filter((x) => x === "attach:side-1").length).toBe(beforeAttach + 1);
  });

  it("lazily looks up an unlisted Side session via session.ids and routes its tui: terminal to that Side", async () => {
    const sideRoot = dir("side-root-");
    const sideTui = fakeTui("lazy");
    sideTui.seed("lazy-1", sideRoot);
    const side = inProcessTuiSide(sideRoot, sideTui);
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    const { port, localTui } = await startHub(sides);
    const c = await client(port);
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    // No project.open / session.list / tui.create was sent: the Hub does not know this session ID yet.
    expect(sides.sessionSide.get("lazy-1")).toBeUndefined();
    const attached = await c.attach("lazy-1");
    expect(attached).toMatchObject({ type: "tui.attach.result", sessionId: "lazy-1", side: "wsl:Ubuntu" });
    expect(sides.sessionSide.get("lazy-1")).toBe("wsl:Ubuntu");
    expect(await c.request({ type: "terminal.input", terminalId: "tui:lazy-1", data: "y" })).toMatchObject({ type: "reply" });
    expect(sideTui.calls).toContain("input:y");
    expect(localTui.calls).toEqual([]);
  });

  it("opens a Side session from a per-Side list lookup (deep link) without listing or touching the Hub's own list", async () => {
    const sideRoot = dir("side-root-");
    const sideTui = fakeTui("deep");
    sideTui.seed("deep-1", sideRoot, "Deep link");
    const side = inProcessTuiSide(sideRoot, sideTui);
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    const { port, localTui } = await startHub(sides);
    const c = await client(port);
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    // The Hub's local list does not contain the Side session; the browser looks it up on the ready Side's list.
    const local = (await c.request({ type: "session.list" })) as { result: { sessions: SessionListItem[] } };
    expect(local.result.sessions.map((s) => s.id)).not.toContain("deep-1");
    const lookup = (await c.request({ type: "session.list", side: "wsl:Ubuntu" })) as { result: { sessions: SessionListItem[] } };
    expect(lookup.result.sessions.map((s) => s.id)).toContain("deep-1");
    expect(sides.sessionSide.get("deep-1")).toBe("wsl:Ubuntu");
    // Attach and terminal input route to the owning Side after the lookup.
    const attached = await c.attach("deep-1");
    expect(attached).toMatchObject({ type: "tui.attach.result", sessionId: "deep-1", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "terminal.input", terminalId: "tui:deep-1", data: "d" })).toMatchObject({ type: "reply" });
    expect(sideTui.calls).toContain("attach:deep-1");
    expect(sideTui.calls).toContain("input:d");
    expect(localTui.calls).toEqual([]);
  });

  it("reports side_conflict for a contested session ID on tui.attach (two Sides list the same ID)", async () => {
    const rootA = dir("side-a-");
    const rootB = dir("side-b-");
    const tuiA = fakeTui("a");
    const tuiB = fakeTui("b");
    tuiA.seed("dup-1", rootA);
    tuiB.seed("dup-1", rootB);
    const sideA = inProcessTuiSide(rootA, tuiA);
    const sideB = inProcessTuiSide(rootB, tuiB);
    const sides = createSides({
      targets: [wslSide("Ubuntu"), wslSide("Debian")],
      spawn: (id) => (id === "wsl:Ubuntu" ? sideA.proc : sideB.proc),
      posixLocal: true,
      discoverMs: 0,
      discover: async () => [],
    });
    closeAll.push(() => sides.close());
    const { port } = await startHub(sides);
    const c = await client(port);
    await c.request({ type: "side.start", side: "wsl:Ubuntu" });
    await c.request({ type: "side.start", side: "wsl:Debian" });
    const refused = await c.attach("dup-1");
    expect(refused).toMatchObject({ type: "error", code: "side_conflict" });
    expect(tuiA.calls.some((x) => x.startsWith("attach:"))).toBe(false);
    expect(tuiB.calls.some((x) => x.startsWith("attach:"))).toBe(false);
    expect(await c.request({ type: "terminal.input", terminalId: "tui:dup-1", data: "x" })).toMatchObject({ type: "error", code: "side_conflict" });
  });

  it("clears sessionSide when a Side disconnects and lazily resolves the session again after reconnect", async () => {
    const sideRoot = dir("side-tui-reconnect-");
    const spawned: { side: ReturnType<typeof inProcessTuiSide>; tui: ReturnType<typeof fakeTui> }[] = [];
    const makeSide = (seed: boolean) => {
      const tui = fakeTui("side");
      if (seed) tui.seed("side-1", sideRoot, "Reconnected");
      const side = inProcessTuiSide(sideRoot, tui);
      const entry = { side, tui };
      spawned.push(entry);
      return entry;
    };
    const sides = createSides({
      targets: [wslSide("Ubuntu")],
      spawn: () => makeSide(spawned.length > 0).side.proc,
      posixLocal: true,
      discoverMs: 0,
      discover: async () => [],
      reconnectMs: [150, 150, 150],
    });
    closeAll.push(() => sides.close());
    const { port } = await startHub(sides);
    const c = await client(port);
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    const created = await c.request({ type: "tui.create", name: "R", cwd: sideRoot, side: "wsl:Ubuntu" });
    expect(created).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    const sessionId = (created as unknown as { result: { session: { id: string } } }).result.session.id;
    expect(sessionId).toBe("side-1");
    expect(sides.sessionSide.get(sessionId)).toBe("wsl:Ubuntu");
    expect(sides.cwdSide.get(sideRoot)).toBe("wsl:Ubuntu");
    spawned[0]!.side.proc.kill();
    await vi.waitFor(() => expect(sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("reconnecting"));
    expect(sides.sessionSide.get(sessionId)).toBeUndefined();
    expect(sides.cwdSide.get(sideRoot)).toBeUndefined();
    await vi.waitFor(() => expect(spawned.length).toBe(2), { timeout: 4000 });
    await vi.waitFor(() => expect(sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("ready"), { timeout: 4000 });
    // No list or explicit side on the attach: the Hub resolves the session lazily on the reconnected Side.
    const attached = await c.attach(sessionId);
    expect(attached).toMatchObject({ type: "tui.attach.result", sessionId, side: "wsl:Ubuntu" });
    expect(sides.sessionSide.get(sessionId)).toBe("wsl:Ubuntu");
    expect(spawned[1]!.tui.calls).toContain(`attach:${sessionId}`);
  });
});

describe("tui.attach.result handling and Side event routing (Hub router seam)", () => {
  async function routerSetup(
    onMsg: Parameters<typeof scriptedSide>[0],
    local?: {
      localCall?: (m: { reqId: string; type: string }) => ServerMessage;
      isLocalSession?: (id: string) => Promise<boolean>;
      onSend?: (m: ServerMessage) => void;
      stagingMaxBytes?: number;
    },
  ) {
    const side = scriptedSide(onMsg);
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    await sides.start("wsl:Ubuntu");
    const sent: ServerMessage[] = [];
    const localCalls: unknown[] = [];
    const router = createRouter({
      sides,
      send: (m) => (local?.onSend?.(m), sent.push(m)),
      local: async (m) => void localCalls.push(m),
      localCall: async (m) => local?.localCall?.(m as never) ?? { type: "reply", reqId: m.reqId, result: {} },
      isLocalSession: local?.isLocalSession ?? (async () => false),
      ...(local?.stagingMaxBytes !== undefined && { stagingMaxBytes: local.stagingMaxBytes }),
    });
    closeAll.push(() => (router.close(), sides.close()));
    return { side, sides, router, sent, localCalls };
  }
  const writeFrames = (side: ReturnType<typeof scriptedSide>, frames: ServerMessage[]) => {
    side.proc.stdout.write(frames.map((m) => JSON.stringify({ c: side.c(), m })).join("\n") + "\n");
  };
  const outputOf = (sent: ServerMessage[], terminalId: string) =>
    sent
      .filter((m): m is Extract<ServerMessage, { type: "terminal.output" }> => m.type === "terminal.output" && m.terminalId === terminalId && (m as { reset?: unknown }).reset !== true)
      .map((m) => Buffer.from(m.data, "base64").toString());

  it("accepts tui.attach.result for a forwarded tui.attach: validates, clears the pending request, claims the session and stamps the Side", async () => {
    const { side, sides, router, sent } = await routerSetup((m, io) => {
      if (m.type === "tui.attach") {
        io.write({ type: "tui.attach.result", reqId: m.reqId, sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 120, rows: 36 });
      }
    });
    await router.handle({ type: "tui.attach", sessionId: "s1", side: "wsl:Ubuntu", reqId: "a1" } as never);
    await expect.poll(() => sent.find((m) => m.type === "tui.attach.result")).toMatchObject({ type: "tui.attach.result", reqId: "a1", sessionId: "s1", terminalId: "tui:s1", side: "wsl:Ubuntu" });
    expect(sides.sessionSide.get("s1")).toBe("wsl:Ubuntu");
    // The forwarded request was cleaned: a second attach result for the same reqId is ignored.
    const count = sent.length;
    side.proc.stdout.write(JSON.stringify({ c: side.c(), m: { type: "tui.attach.result", reqId: "a1", sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 1, rows: 1 } }) + "\n");
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.length).toBe(count);
  });

  it("forwards a tui.attach error to the browser and cleans the pending request", async () => {
    const { side, router, sent } = await routerSetup((m, io) => {
      if (m.type === "tui.attach") io.write({ type: "error", reqId: m.reqId, code: "session_not_found", message: "no such session" });
    });
    await router.handle({ type: "tui.attach", sessionId: "s1", side: "wsl:Ubuntu", reqId: "e1" } as never);
    await expect.poll(() => sent.find((m) => m.type === "error")).toMatchObject({ type: "error", reqId: "e1", code: "session_not_found" });
    const count = sent.length;
    side.proc.stdout.write(JSON.stringify({ c: side.c(), m: { type: "tui.attach.result", reqId: "e1", sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 120, rows: 36 } }) + "\n");
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.length).toBe(count);
  });

  it("refuses an unusable attach result (wrong terminal id or session, bad geometry) and cleans the pending request", async () => {
    for (const bad of [
      { type: "tui.attach.result", sessionId: "s1", terminalId: "tui:other", scrollback: "", cols: 120, rows: 36 },
      { type: "tui.attach.result", sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 0, rows: 36 },
      { type: "tui.attach.result", sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 120, rows: 1.5 },
      { type: "tui.attach.result", sessionId: "s2", terminalId: "tui:s2", scrollback: "", cols: 120, rows: 36 },
      { type: "tui.attach.result", sessionId: "", terminalId: "tui:", scrollback: "", cols: 120, rows: 36 },
    ]) {
      const { side, sides, router, sent } = await routerSetup((m, io) => {
        if (m.type === "tui.attach") io.write({ ...bad, reqId: m.reqId } as ServerMessage);
      });
      await router.handle({ type: "tui.attach", sessionId: "s1", side: "wsl:Ubuntu", reqId: "bad1" } as never);
      await expect.poll(() => sent.find((m) => m.type === "error")).toMatchObject({ type: "error", reqId: "bad1", code: "bad_side_reply" });
      expect(sent.some((m) => m.type === "tui.attach.result")).toBe(false);
      expect(sides.sessionSide.get("s1")).toBeUndefined();
      expect(sides.sessionSide.get("s2")).toBeUndefined();
      // Cleaned: a later valid result for the same reqId is ignored.
      const count = sent.length;
      side.proc.stdout.write(JSON.stringify({ c: side.c(), m: { type: "tui.attach.result", reqId: "bad1", sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 120, rows: 36 } }) + "\n");
      await new Promise((r) => setTimeout(r, 25));
      expect(sent.length).toBe(count);
    }
  });

  it("refuses an attach result claiming a session that is local or owned by another Side (side_conflict), without forwarding", async () => {
    const { side, sides, router, sent } = await routerSetup(
      (m, io) => {
        if (m.type === "tui.attach") io.write({ type: "tui.attach.result", reqId: m.reqId, sessionId: "local-s", terminalId: "tui:local-s", scrollback: "", cols: 120, rows: 36 });
      },
      { isLocalSession: async (id) => id === "local-s" },
    );
    await router.handle({ type: "tui.attach", sessionId: "local-s", side: "wsl:Ubuntu", reqId: "c1" } as never);
    await expect.poll(() => sent.find((m) => m.type === "error")).toMatchObject({ type: "error", reqId: "c1", code: "side_conflict" });
    expect(sent.some((m) => m.type === "tui.attach.result")).toBe(false);
    expect(sides.sessionSide.get("local-s")).toBeUndefined();
    expect(side.frames.length).toBeGreaterThan(0);
  });

  it("stamps Side streaming events with their Side and drops events for a session another Side owns", async () => {
    const { side, sides, router, sent } = await routerSetup(() => {});
    sent.length = 0; // drop the router's attach notification (the Hub's own)
    sides.sessionSide.set("other-s", "wsl:Debian");
    const emit = async (m: ServerMessage) => {
      side.proc.stdout.write(JSON.stringify({ c: side.c(), m }) + "\n");
      await new Promise((r) => setTimeout(r, 20));
    };
    await emit({ type: "terminal.output", terminalId: "tui:s1", data: "eA==" });
    await emit({ type: "terminal.geometry", terminalId: "tui:s1", cols: 100, rows: 40 });
    await emit({ type: "tui.state", sessionId: "s1", state: "needs_input", activity: "Bash: ls", hooks: "degraded" });
    await emit({ type: "permission", sessionId: "s1", card: { cardId: "c1", tool: "Bash", summary: "Bash: ls", requestedAt: 1 } });
    await emit({ type: "permission.resolved", sessionId: "s1", cardId: "c1", decision: "allow" });
    await emit({ type: "transcript.changed", sessionId: "s1" });
    await emit({ type: "sessions.changed" });
    await emit({ type: "sessions.changed", deleted: "other-s" });
    // Events for a session owned by another Side are not forwarded (no cross-talk).
    await emit({ type: "terminal.output", terminalId: "tui:other-s", data: "eA==" });
    await emit({ type: "tui.state", sessionId: "other-s", state: "needs_input" });
    const events = sent.filter((m) => m.type !== "sessions.changed" || m.side === "wsl:Ubuntu");
    expect(events.filter((m) => m.type === "terminal.output")).toMatchObject([{ type: "terminal.output", terminalId: "tui:s1", side: "wsl:Ubuntu" }]);
    expect(events.find((m) => m.type === "terminal.geometry")).toMatchObject({ side: "wsl:Ubuntu" });
    expect(events.find((m) => m.type === "tui.state" && m.sessionId === "s1")).toMatchObject({ sessionId: "s1", state: "needs_input", activity: "Bash: ls", hooks: "degraded", side: "wsl:Ubuntu" });
    expect(events.find((m) => m.type === "permission")).toMatchObject({ sessionId: "s1", side: "wsl:Ubuntu" });
    expect(events.find((m) => m.type === "permission.resolved")).toMatchObject({ sessionId: "s1", cardId: "c1", decision: "allow", side: "wsl:Ubuntu" });
    expect(events.find((m) => m.type === "transcript.changed")).toMatchObject({ sessionId: "s1", side: "wsl:Ubuntu" });
    expect(events.filter((m) => m.type === "sessions.changed" && m.side === "wsl:Ubuntu").length).toBeGreaterThanOrEqual(2);
    // The deleted frame of another Side's session is stripped of `deleted` but still names the forwarding Side.
    expect(sent.some((m) => m.type === "sessions.changed" && m.deleted === "other-s")).toBe(false);
    expect(sent.filter((m) => m.type === "sessions.changed").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  });

  it("resolves tui:<sessionId> terminal input/resize by session ownership, including lazy session.ids lookup and contested refusal", async () => {
    const { side, sides, router, sent, localCalls } = await routerSetup((m, io) => {
      if (m.type === "session.ids") return io.reply({ ids: ["lazy-s"] });
      if (m.type === "terminal.input" || m.type === "terminal.resize") return io.reply({});
      io.reply({});
    });
    sides.sessionSide.set("owned-s", "wsl:Ubuntu");
    await router.handle({ type: "terminal.input", terminalId: "tui:owned-s", data: "x", reqId: "i1" } as never);
    await expect.poll(() => sent.find((m) => (m as { reqId?: string }).reqId === "i1")).toMatchObject({ type: "reply" });
    await router.handle({ type: "terminal.resize", terminalId: "tui:owned-s", cols: 120, rows: 40, reqId: "r1" } as never);
    await expect.poll(() => sent.find((m) => (m as { reqId?: string }).reqId === "r1")).toMatchObject({ type: "reply" });
    expect(side.frames.join("")).toContain('"type":"terminal.input"');
    expect(side.frames.join("")).toContain('"type":"terminal.resize"');
    expect(localCalls).toEqual([]);

    // An unlisted session ID is looked up through session.ids before forwarding.
    await router.handle({ type: "terminal.input", terminalId: "tui:lazy-s", data: "y", reqId: "i2" } as never);
    await expect.poll(() => sides.sessionSide.get("lazy-s")).toBe("wsl:Ubuntu");
    await expect.poll(() => sent.find((m) => (m as { reqId?: string }).reqId === "i2")).toMatchObject({ type: "reply" });

    // A contested session belongs to no Side: refused, never sent to either local or the Side.
    sides.contest("dup-s", ["wsl:Ubuntu"]);
    const before = side.frames.length;
    await router.handle({ type: "terminal.input", terminalId: "tui:dup-s", data: "z", reqId: "i3" } as never);
    expect(sent.find((m) => (m as { reqId?: string }).reqId === "i3")).toMatchObject({ type: "error", code: "side_conflict" });
    expect(side.frames.length).toBe(before);
    expect(localCalls).toEqual([]);
  });

  it("keeps Hub-local tui.create, tui.attach and tui: terminal input local when Sides are configured", async () => {
    const localCwd = "/tmp/hub-local-project";
    const { side, router, sent, localCalls } = await routerSetup(
      (m, io) => {
        if (m.type === "session.list") io.reply({ sessions: [], projects: [] });
        else io.reply({});
      },
      {
        localCall: (m) => ({ type: "reply", reqId: m.reqId, result: m.type === "session.list" ? { sessions: [], projects: [localCwd], recentProjects: [] } : {} }),
        isLocalSession: async (id) => id === "local-s",
      },
    );
    // The local list marks its cwd local first (GH-320), so a Side can never claim it and tui.create routes to the Hub.
    await router.handle({ type: "session.list", reqId: "l1" } as never);
    await router.handle({ type: "tui.create", name: "local", cwd: localCwd, reqId: "l2" } as never);
    await router.handle({ type: "tui.attach", sessionId: "local-s", reqId: "l3" } as never);
    await router.handle({ type: "terminal.input", terminalId: "tui:local-s", data: "x", reqId: "l4" } as never);
    expect(localCalls.map((m) => (m as { type: string }).type)).toEqual(["tui.create", "tui.attach", "terminal.input"]);
    expect(side.frames.join("")).not.toContain('"type":"tui.create"');
    expect(side.frames.join("")).not.toContain('"type":"tui.attach"');
    expect(side.frames.join("")).not.toContain('"type":"terminal.input"');
    expect(sent.some((m) => m.type === "error")).toBe(false);
  });

  it("delivers terminal frames and attach results without waiting for another session's slow claim, keeping order", async () => {
    let releaseA!: (local: boolean) => void;
    const slowA = new Promise<boolean>((resolve) => (releaseA = resolve));
    const { side, sides, router, sent } = await routerSetup(() => {}, { isLocalSession: (id) => (id === "A" ? slowA : Promise.resolve(false)) });
    sides.sessionSide.set("B", "wsl:Ubuntu");
    await router.handle({ type: "tui.create", name: "A", cwd: "/a", side: "wsl:Ubuntu", reqId: "cA" } as never);
    await router.handle({ type: "tui.attach", sessionId: "C", side: "wsl:Ubuntu", reqId: "cC" } as never);
    sent.length = 0;
    writeFrames(side, [
      { type: "reply", reqId: "cA", result: { session: { id: "A", cwd: "/a" } } },
      { type: "terminal.output", terminalId: "tui:B", data: Buffer.from("B1").toString("base64") },
      { type: "tui.attach.result", reqId: "cC", sessionId: "C", terminalId: "tui:C", scrollback: "", cols: 80, rows: 24 },
      { type: "terminal.output", terminalId: "tui:C", data: Buffer.from("C1").toString("base64") },
      { type: "terminal.output", terminalId: "tui:B", data: Buffer.from("B2").toString("base64") },
    ]);
    await vi.waitFor(
      () => {
        expect(outputOf(sent, "tui:B")).toEqual(["B1", "B2"]);
        expect(sent.some((m) => m.type === "tui.attach.result" && m.sessionId === "C")).toBe(true);
        expect(outputOf(sent, "tui:C")).toEqual(["C1"]);
      },
      { timeout: 1000 },
    );
    // replyA's slow claim has not resolved yet: B and C were not blocked by it.
    expect(sent.some((m) => m.type === "reply" && (m as { reqId?: string }).reqId === "cA")).toBe(false);
    const attachAt = sent.findIndex((m) => m.type === "tui.attach.result" && m.sessionId === "C");
    const c1At = sent.findIndex((m) => m.type === "terminal.output" && m.terminalId === "tui:C");
    expect(attachAt).toBeGreaterThanOrEqual(0);
    expect(c1At).toBeGreaterThan(attachAt);
    expect(sides.sessionSide.get("C")).toBe("wsl:Ubuntu");
    releaseA(false);
    await vi.waitFor(() => expect(sent.some((m) => m.type === "reply" && (m as { reqId?: string }).reqId === "cA")).toBe(true));
    expect(sides.sessionSide.get("A")).toBe("wsl:Ubuntu");
  });

  it("delivers every (side, terminal) output in Side send order under interleaved slow claims", async () => {
    const resolvers = new Map<string, (local: boolean) => void>();
    const { side, router, sent } = await routerSetup(() => {}, {
      isLocalSession: (id) => new Promise<boolean>((resolve) => resolvers.set(id, resolve)),
    });
    sent.length = 0;
    const out = (text: string, terminalId: string): ServerMessage => ({ type: "terminal.output", terminalId, data: Buffer.from(text).toString("base64") });
    writeFrames(side, [out("X1", "tui:X"), out("Y1", "tui:Y"), out("X2", "tui:X"), out("Y2", "tui:Y"), out("X3", "tui:X"), out("Y3", "tui:Y")]);
    await vi.waitFor(() => expect(resolvers.has("X") && resolvers.has("Y")).toBe(true));
    expect(outputOf(sent, "tui:X")).toEqual([]);
    expect(outputOf(sent, "tui:Y")).toEqual([]);
    resolvers.get("Y")!(false);
    await vi.waitFor(() => expect(outputOf(sent, "tui:Y")).toEqual(["Y1", "Y2", "Y3"]));
    expect(outputOf(sent, "tui:X")).toEqual([]);
    resolvers.get("X")!(false);
    await vi.waitFor(() => expect(outputOf(sent, "tui:X")).toEqual(["X1", "X2", "X3"]));
    expect(sent.filter((m) => m.type === "terminal.output" && (m.terminalId === "tui:X" || m.terminalId === "tui:Y")).length).toBe(6);
  });

  it("bounds staged terminal frames, drops a torn prefix and recovers through an attach snapshot then live output", async () => {
    let releaseZ!: (local: boolean) => void;
    const slowZ = new Promise<boolean>((resolve) => (releaseZ = resolve));
    const { side, sides, router, sent } = await routerSetup(() => {}, {
      isLocalSession: (id) => (id === "Z" ? slowZ : Promise.resolve(false)),
      stagingMaxBytes: 100,
    });
    sent.length = 0;
    await router.handle({ type: "tui.attach", sessionId: "Z", side: "wsl:Ubuntu", reqId: "attZ" } as never);
    const chunk = (n: number) => Buffer.alloc(60, 65 + n).toString("base64");
    writeFrames(side, [
      { type: "terminal.output", terminalId: "tui:Z", data: chunk(0) },
      { type: "terminal.output", terminalId: "tui:Z", data: chunk(1) },
      { type: "terminal.output", terminalId: "tui:Z", data: chunk(2) },
    ]);
    await vi.waitFor(() => expect(sent.some((m) => (m as { reset?: unknown }).reset === true)).toBe(true));
    const resets = sent.filter((m) => (m as { reset?: unknown }).reset === true);
    expect(resets).toHaveLength(1);
    expect(resets[0]).toMatchObject({ type: "terminal.output", terminalId: "tui:Z", data: "", side: "wsl:Ubuntu" });
    expect(outputOf(sent, "tui:Z")).toEqual([]);
    releaseZ(false);
    await vi.waitFor(() => expect(sides.sessionSide.get("Z")).toBe("wsl:Ubuntu"));
    expect(outputOf(sent, "tui:Z")).toEqual([]);
    writeFrames(side, [
      { type: "tui.attach.result", reqId: "attZ", sessionId: "Z", terminalId: "tui:Z", scrollback: Buffer.from("snap").toString("base64"), cols: 80, rows: 24 },
      { type: "terminal.output", terminalId: "tui:Z", data: Buffer.from("live").toString("base64") },
    ]);
    await vi.waitFor(() => expect(outputOf(sent, "tui:Z")).toEqual(["live"]));
    const attachAt = sent.findIndex((m) => m.type === "tui.attach.result" && m.sessionId === "Z");
    const liveAt = sent.findIndex((m) => m.type === "terminal.output" && m.terminalId === "tui:Z" && (m as { reset?: unknown }).reset !== true);
    expect(attachAt).toBeGreaterThanOrEqual(0);
    expect(liveAt).toBeGreaterThan(attachAt);
  });

  it("keeps the Side message tail alive when a handler throws", async () => {
    let threw = false;
    const { side, router, sent } = await routerSetup(() => {}, {
      onSend: (m) => {
        if (!threw && m.type === "reply" && (m as { reqId?: string }).reqId === "boom") {
          threw = true;
          throw new Error("boom");
        }
      },
    });
    sent.length = 0;
    await router.handle({ type: "terminal.input", terminalId: "t1", side: "wsl:Ubuntu", data: "x", reqId: "boom" } as never);
    await router.handle({ type: "terminal.input", terminalId: "t1", side: "wsl:Ubuntu", data: "y", reqId: "ok" } as never);
    writeFrames(side, [
      { type: "reply", reqId: "boom", result: {} },
      { type: "reply", reqId: "ok", result: {} },
    ]);
    await vi.waitFor(() => expect(sent.some((m) => m.type === "reply" && (m as { reqId?: string }).reqId === "ok")).toBe(true));
    expect(threw).toBe(true);
  });

  it("cleans terminalSide on terminal close and on a same-cwd list reconcile, keeping other cwds", async () => {
    let created = 0;
    const { sides, router, sent } = await routerSetup((m, io) => {
      if (m.type === "terminal.create") {
        const cwd = (m as { cwd?: string }).cwd;
        io.reply({ terminal: { id: `${cwd === "/proj" ? "proj" : "other"}-${++created}`, title: "Terminal" } });
      } else if (m.type === "terminal.list") io.reply({ terminals: [] });
      else io.reply({});
    });
    sent.length = 0;
    await router.handle({ type: "terminal.create", cwd: "/proj", cols: 80, rows: 24, side: "wsl:Ubuntu", reqId: "c1" } as never);
    await vi.waitFor(() => expect(sides.terminalSide.get("proj-1")).toBe("wsl:Ubuntu"));
    await router.handle({ type: "terminal.create", cwd: "/other", cols: 80, rows: 24, side: "wsl:Ubuntu", reqId: "c2" } as never);
    await vi.waitFor(() => expect(sides.terminalSide.get("other-2")).toBe("wsl:Ubuntu"));
    // A list for /proj proves proj-1 gone but says nothing about the terminal learned under /other.
    await router.handle({ type: "terminal.list", cwd: "/proj", side: "wsl:Ubuntu", reqId: "l1" } as never);
    await vi.waitFor(() => expect(sides.terminalSide.get("proj-1")).toBeUndefined());
    expect(sides.terminalSide.get("other-2")).toBe("wsl:Ubuntu");
    // terminal.close cleans the mapping on its successful reply even without a terminal.exit event.
    await router.handle({ type: "terminal.create", cwd: "/proj", cols: 80, rows: 24, side: "wsl:Ubuntu", reqId: "c3" } as never);
    await vi.waitFor(() => expect(sides.terminalSide.get("proj-3")).toBe("wsl:Ubuntu"));
    await router.handle({ type: "terminal.close", terminalId: "proj-3", side: "wsl:Ubuntu", reqId: "cl1" } as never);
    await vi.waitFor(() => expect(sides.terminalSide.get("proj-3")).toBeUndefined());
    expect(sides.terminalSide.get("other-2")).toBe("wsl:Ubuntu");
  });
});

describe("Side TUI session lifecycle, transcript, media, push and settings (daemon + in-process Side)", () => {
  async function setup(sideRoot = dir("side-root-"), extraSides: Partial<Parameters<typeof createSides>[0]> = {}, extraHub: Partial<Parameters<typeof createDaemon>[0]> = {}) {
    const sideTui = fakeTui("side");
    const side = inProcessTuiSide(sideRoot, sideTui);
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [], ...extraSides });
    closeAll.push(() => sides.close());
    const started = await startHub(sides, fakeTui("local"), undefined, extraHub);
    const c = await client(started.port);
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    await c.request({ type: "project.open", cwd: sideRoot, side: "wsl:Ubuntu" });
    return { sideRoot, sideTui, side, frames: side.frames, push: side.push, sides, ...started, c };
  }
  const sideMessages = (frames: string[]) =>
    frames
      .join("")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const f = JSON.parse(line) as { m?: { type?: string; [k: string]: unknown } };
          return f.m ? [f.m] : [];
        } catch {
          return [];
        }
      });

  it("restarts, closes, renames and deletes a Side session, including Missing-cwd resume and clear error codes", async () => {
    const { sideRoot, sideTui, c } = await setup();
    const row = sideTui.seed("life-1", sideRoot, "Lifecycle");
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });

    expect(await c.request({ type: "tui.close", sessionId: row.id })).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(sideTui.calls).toContain("close:life-1");
    expect(await c.request({ type: "tui.close", sessionId: row.id })).toMatchObject({ type: "error", code: "not_running", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "tui.rename", sessionId: row.id, name: "Renamed on Side" })).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "tui.rename", sessionId: row.id, name: "   " })).toMatchObject({ type: "error", code: "bad_name", side: "wsl:Ubuntu" });
    expect(((await c.request({ type: "session.list", side: "wsl:Ubuntu" })) as { result: { sessions: SessionListItem[] } }).result.sessions.find((s) => s.id === row.id)?.title).toBe("Renamed on Side");
    expect(await c.request({ type: "tui.restart", sessionId: row.id })).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(sideTui.calls).toContain("restart:life-1");
    expect(await c.request({ type: "tui.restart", sessionId: row.id })).toMatchObject({ type: "error", code: "not_exited", side: "wsl:Ubuntu" });

    // Missing-cwd Session: the Side validates the target directory against its own roots and moves the record there.
    const gone = join(sideRoot, "gone");
    const target = join(sideRoot, "moved");
    mkdirSync(target);
    const missing = sideTui.seed("missing-1", gone, "Missing");
    missing.state = "exited";
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "tui.restart", sessionId: missing.id, cwd: target })).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { session: { cwd: target, state: "running" } } });
    expect(sideTui.calls).toContain(`restart:missing-1:${target}`);
    const missing2 = sideTui.seed("missing-2", join(sideRoot, "gone-2"), "Missing two");
    missing2.state = "exited";
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "tui.restart", sessionId: missing2.id, cwd: "/outside/roots" })).toMatchObject({ type: "error", code: "cwd_not_allowed", side: "wsl:Ubuntu" });
    expect(await c.request({ type: "tui.delete", sessionId: row.id })).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(sideTui.calls).toContain("delete:life-1");
    expect(await c.request({ type: "tui.delete", sessionId: row.id })).toMatchObject({ type: "error", code: "session_not_found", side: "wsl:Ubuntu" });
  });

  it("resumes an External conversation on the Side through tui.create (resumeSessionId) and forwards its error codes", async () => {
    const { sideRoot, sideTui, c } = await setup();
    const ext = sideTui.seed("ext-1", sideRoot, "Ext");
    Object.assign(ext, { external: true, terminalId: undefined, state: "exited", cli: "codex", cliSessionId: "ext-1" });
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const created = await c.request({ type: "tui.create", name: "Ext", cwd: sideRoot, cli: "codex", resumeSessionId: "ext-1", side: "wsl:Ubuntu" });
    expect(created).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(sideTui.calls).toContain(`create:side-1:${sideRoot}:Ext:resume=ext-1`);
    sideTui.fixture.createError = { code: "no_transcript", message: "no transcript of that conversation in this folder" };
    expect(await c.request({ type: "tui.create", name: "Ext", cwd: sideRoot, cli: "codex", resumeSessionId: "ext-2", side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "no_transcript", side: "wsl:Ubuntu" });
  });

  it("reads Transcript, TranscriptPrompts and Context on the Side and forwards their results with the source Side", async () => {
    const { sideRoot, sideTui, c, localTui } = await setup();
    const row = sideTui.seed("tx-1", sideRoot, "Transcripts");
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    sideTui.fixture.transcript = { parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }] };
    sideTui.fixture.prompts = { transcriptId: "t1", epoch: "e1", reset: true, prompts: [{ id: "u1", text: "hello", answer: "hi" }] };
    sideTui.fixture.context = { contextUsage: { totalTokens: 12, maxTokens: 100, percentage: 12 } };
    const transcript = await c.request({ type: "tui.transcript", sessionId: row.id, cwd: sideRoot });
    expect(transcript).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { parts: [{ id: "u1", text: "hello" }] } });
    const prompts = await c.request({ type: "tui.transcriptPrompts", sessionId: row.id, cwd: sideRoot });
    expect(prompts).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { reset: true, prompts: [{ id: "u1" }] } });
    const context = await c.request({ type: "tui.context", sessionId: row.id, cwd: sideRoot });
    expect(context).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { contextUsage: { totalTokens: 12 } } });
    expect(sideTui.calls).toEqual(expect.arrayContaining(["transcript:tx-1", "prompts:tx-1", "context:tx-1"]));
    expect(localTui.calls).toEqual([]);
    // A Side failure code is forwarded with its Side.
    sideTui.fixture.transcript = { code: "session_not_found", message: "no TUI session tx-1" };
    expect(await c.request({ type: "tui.transcript", sessionId: row.id, cwd: sideRoot })).toMatchObject({ type: "error", code: "session_not_found", side: "wsl:Ubuntu" });
  });

  it("re-signs tui.image and tui.transcriptMedia URLs and proxies their bytes through the Hub /media", async () => {
    const { sideRoot, sideTui, c, port } = await setup();
    const assets = join(sideRoot, "assets");
    mkdirSync(assets);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]);
    const file = join(assets, "shot.png");
    writeFileSync(file, png);
    sideTui.fixture.image = { path: file, root: assets };
    sideTui.fixture.transcriptMedia = { mime: "image/png", base64: png.toString("base64") };
    const row = sideTui.seed("media-1", sideRoot, "Media");
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });

    const image = await c.request({ type: "tui.image", sessionId: row.id, n: 1, occurrence: 0 });
    expect(image).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { mime: "image/png", size: png.length } });
    const imageUrl = (image as unknown as { result: { url: string } }).result.url;
    expect(imageUrl).toMatch(/^\/media\/[0-9a-f]{32}\//);
    const got = await fetch(`http://127.0.0.1:${port}${imageUrl}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await got.arrayBuffer())).toEqual(png);

    const media = await c.request({ type: "tui.transcriptMedia", sessionId: row.id, partId: "u1", index: 0 });
    expect(media).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { mime: "image/png", size: png.length } });
    const mediaUrl = (media as unknown as { result: { url: string } }).result.url;
    expect(mediaUrl).toMatch(/^\/media\/[0-9a-f]{32}\//);
    const gotMedia = await fetch(`http://127.0.0.1:${port}${mediaUrl}`);
    expect(gotMedia.status).toBe(200);
    expect(Buffer.from(await gotMedia.arrayBuffer())).toEqual(png);
  });

  it("uploads a Session image on the Side and attaches it with tui.imagePaste using that Side path", async () => {
    const { sideRoot, sideTui, c } = await setup();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const row = sideTui.seed("11111111-2222-3333-4444-555555555555", sideRoot, "Upload");
    await c.request({ type: "session.list", side: "wsl:Ubuntu" });
    const uploaded = await c.request({ type: "fs.upload", sessionId: row.id, name: "shot.png", data: png.toString("base64") });
    expect(uploaded).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    const path = (uploaded as unknown as { result: { path: string } }).result.path;
    expect(path).toContain("shot.png");
    expect(existsSync(path)).toBe(true);
    expect(await c.request({ type: "tui.imagePaste", sessionId: row.id, path })).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(sideTui.calls).toContain(`imagePaste:${row.id}:${path}`);
    // A draft upload (new-session tab) routes by its project cwd to the Side that owns it.
    const draft = await c.request({ type: "fs.upload", draft: "a".repeat(64), cwd: sideRoot, name: "draft.png", data: png.toString("base64") });
    expect(draft).toMatchObject({ type: "reply", side: "wsl:Ubuntu" });
    expect(existsSync((draft as unknown as { result: { path: string } }).result.path)).toBe(true);
  });

  it("forwards a Side push with the source Side and lets a Side push for another Side's session be dropped", async () => {
    const pushes: PushPayload[] = [];
    const { push, sides } = await setup(dir("side-root-"), { onPush: (p) => pushes.push(p) });
    const pid = "push-1";
    sides.sessionSide.set(pid, "wsl:Ubuntu");
    push({ sessionId: pid, title: "Side ping", body: "Needs input" });
    await expect.poll(() => pushes.length).toBe(1);
    expect(pushes[0]).toEqual({ sessionId: pid, title: "Side ping", body: "Needs input", side: "wsl:Ubuntu" });
    push({ sessionId: pid, title: "Side ping", body: "Needs input", side: "ssh:other" });
    await expect.poll(() => pushes.length).toBe(2);
    expect(pushes[1]?.side).toBe("wsl:Ubuntu");
    // A push for a session another Side owns is not forwarded.
    sides.sessionSide.set("other-1", "ssh:box");
    push({ sessionId: "other-1", title: "Wrong", body: "owner" });
    await new Promise((r) => setTimeout(r, 40));
    expect(pushes).toHaveLength(2);
  });

  it("syncs non-secret settings and the Side's own project overrides (no Hub accounts) and resyncs on settings.project", async () => {
    const appSettings = createSettings();
    appSettings.set({
      claude: { account: "hub-secret-account" },
      codex: { account: "hub-codex-account" },
      sessions: { defaultCli: "codex" },
      notifications: { desktop: false },
      projects: { overrides: { "wsl:Ubuntu": { "/srv/ubuntu": { cli: "claude", account: "hub-secret-account", history: { enabled: false } } }, local: { "/hub": { cli: "codex" } } } },
    });
    const { frames, c } = await setup(dir("side-root-"), {}, { appSettings, secrets: createSecrets() });
    const patches = () => sideMessages(frames).filter((m) => m.type === "settings.set").map((m) => m.patch as Record<string, unknown>);
    await expect.poll(() => patches().length).toBeGreaterThan(0);
    const first = patches().at(-1)!;
    expect(first).toMatchObject({ sessions: { defaultCli: "codex" }, notifications: { desktop: false }, projects: { overrides: { local: { "/srv/ubuntu": { cli: "claude", history: { enabled: false } } } } } });
    expect(first).not.toHaveProperty("claude");
    expect(first).not.toHaveProperty("codex");
    expect(first).not.toHaveProperty("launcher");
    expect(first).not.toHaveProperty("editor");
    expect(JSON.stringify(first)).not.toContain("hub-secret-account");
    expect(JSON.stringify(first)).not.toContain("hub-codex-account");
    await c.request({ type: "settings.project", side: "wsl:Ubuntu", cwd: "/srv/ubuntu", overrides: { cli: "codex", history: { enabled: false } } });
    await expect.poll(() => patches().length).toBeGreaterThan(1);
    expect((patches().at(-1)!.projects as { overrides: { local: Record<string, unknown> } }).overrides.local["/srv/ubuntu"]).toEqual({ cli: "codex", history: { enabled: false } });
  });
});

describe("Side Shell Terminals (daemon WebSocket + in-process Side)", () => {
  const startSide = (root: string, tui: ReturnType<typeof fakeTui>, terms: ReturnType<typeof fakeTerminals>) => {
    const side = inProcessTuiSide(root, tui, { terminals: terms.terminals });
    closeAll.push(() => terms.close());
    return side;
  };

  it("creates, lists, attaches, inputs, resizes, streams and closes a Side shell terminal, stamped with its Side", async () => {
    const sideRoot = dir("side-shell-");
    const sideTui = fakeTui("side");
    const sideTerms = fakeTerminals();
    const side = startSide(sideRoot, sideTui, sideTerms);
    const hubTerms = fakeTerminals();
    closeAll.push(() => hubTerms.close());
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    const { port, root: hubRoot } = await startHub(sides, fakeTui("local"), hubTerms.terminals);
    const c = await client(port);
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });

    const created = (await c.request({ type: "terminal.create", cwd: sideRoot, cols: 80, rows: 24, side: "wsl:Ubuntu" })) as any;
    expect(created).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { terminal: { title: "Terminal 1", side: "wsl:Ubuntu" } } });
    const id = created.result.terminal.id as string;
    expect(sides.terminalSide.get(id)).toBe("wsl:Ubuntu");
    expect(sideTerms.ptys).toHaveLength(1);
    expect(hubTerms.ptys).toHaveLength(0);
    // The forwarded request carries no side (the Side knows itself).
    const forwarded = side.frames.flatMap((chunk) => chunk.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { m?: Record<string, unknown> }));
    expect(forwarded.filter((f) => f.m).every((f) => !("side" in f.m!))).toBe(true);

    expect(await c.request({ type: "terminal.list", cwd: sideRoot, side: "wsl:Ubuntu" })).toMatchObject({
      type: "reply",
      side: "wsl:Ubuntu",
      result: { terminals: [{ id, title: "Terminal 1", side: "wsl:Ubuntu" }] },
    });
    expect(await c.request({ type: "terminal.attach", terminalId: id, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply", result: { buffer: "" } });
    expect(await c.request({ type: "terminal.input", terminalId: id, data: "echo hi\n", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    await vi.waitFor(() => expect(sideTerms.ptys[0]!.read()).toBe("echo hi\n"));
    expect(await c.request({ type: "terminal.resize", terminalId: id, cols: 120, rows: 40, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    expect(sideTerms.ptys[0]!.resizes).toEqual([{ cols: 120, rows: 40 }]);

    sideTerms.ptys[0]!.emit("side shell output\n");
    expect(await c.waitFor((m) => m.type === "terminal.output" && m.terminalId === id)).toMatchObject({
      type: "terminal.output",
      terminalId: id,
      data: "side shell output\n",
      side: "wsl:Ubuntu",
    });

    // The Hub-local list stays local: no Side terminal leaks into it and the reply is not side-stamped.
    const local = (await c.request({ type: "terminal.list", cwd: hubRoot })) as any;
    expect(local).toMatchObject({ type: "reply", result: { terminals: [] } });
    expect(local).not.toHaveProperty("side");
    expect(hubTerms.ptys).toHaveLength(0);

    expect(await c.request({ type: "terminal.close", terminalId: id, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    expect(await c.waitFor((m) => m.type === "terminal.exit" && m.terminalId === id)).toMatchObject({ type: "terminal.exit", terminalId: id, exitCode: 0, side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(sides.terminalSide.get(id)).toBeUndefined());
    expect(((await c.request({ type: "terminal.list", cwd: sideRoot, side: "wsl:Ubuntu" })) as any).result.terminals).toEqual([]);
  });

  it("keeps Hub-local Shell Terminals local when Sides are configured", async () => {
    const sideRoot = dir("side-shell-local-");
    const sideTui = fakeTui("side");
    const sideTerms = fakeTerminals();
    const side = startSide(sideRoot, sideTui, sideTerms);
    const hubTerms = fakeTerminals();
    closeAll.push(() => hubTerms.close());
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => side.proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    const { port, root: hubRoot } = await startHub(sides, fakeTui("local"), hubTerms.terminals);
    const c = await client(port);
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    side.frames.length = 0;

    const created = (await c.request({ type: "terminal.create", cwd: hubRoot, cols: 80, rows: 24 })) as any;
    expect(created).toMatchObject({ type: "reply", result: { terminal: { title: "Terminal 1" } } });
    expect(created).not.toHaveProperty("side");
    expect(created.result.terminal).not.toHaveProperty("side");
    const id = created.result.terminal.id as string;
    expect(hubTerms.ptys).toHaveLength(1);
    expect(sideTerms.ptys).toHaveLength(0);
    expect(side.frames.join("")).not.toContain('"type":"terminal.create"');
    expect(await c.request({ type: "terminal.list", cwd: hubRoot })).toMatchObject({ type: "reply", result: { terminals: [{ id, title: "Terminal 1" }] } });
    expect(await c.request({ type: "terminal.attach", terminalId: id })).toMatchObject({ type: "reply", result: { buffer: "" } });
    expect(await c.request({ type: "terminal.input", terminalId: id, data: "local\n" })).toMatchObject({ type: "reply" });
    await vi.waitFor(() => expect(hubTerms.ptys[0]!.read()).toBe("local\n"));
    expect(await c.request({ type: "terminal.resize", terminalId: id, cols: 90, rows: 30 })).toMatchObject({ type: "reply" });
    expect(hubTerms.ptys[0]!.resizes).toEqual([{ cols: 90, rows: 30 }]);
    hubTerms.ptys[0]!.emit("hub output\n");
    const out = await c.waitFor((m) => m.type === "terminal.output" && m.terminalId === id);
    expect(out).toMatchObject({ type: "terminal.output", terminalId: id, data: "hub output\n" });
    expect(out).not.toHaveProperty("side");
    expect(await c.request({ type: "terminal.close", terminalId: id })).toMatchObject({ type: "reply" });
    const exit = await c.waitFor((m) => m.type === "terminal.exit" && m.terminalId === id);
    expect(exit).not.toHaveProperty("side");
    expect(side.frames.join("")).not.toContain('"type":"terminal.');
  });

  it("refuses unknown and offline Sides with clear errors instead of falling back to the Hub", async () => {
    const hubTerms = fakeTerminals();
    closeAll.push(() => hubTerms.close());
    const sides = createSides({ targets: [wslSide("Ubuntu")], spawn: () => scriptedSide(() => ({})).proc, posixLocal: true, discoverMs: 0, discover: async () => [] });
    closeAll.push(() => sides.close());
    const { port, root: hubRoot } = await startHub(sides, fakeTui("local"), hubTerms.terminals);
    const c = await client(port);

    // A Hub-local terminal exists and is untouched by the refused Side requests.
    const local = (await c.request({ type: "terminal.create", cwd: hubRoot, cols: 80, rows: 24 })) as any;
    expect(local).toMatchObject({ type: "reply" });
    const localId = local.result.terminal.id as string;
    expect(hubTerms.ptys).toHaveLength(1);

    const requests = [
      { type: "terminal.create", cwd: hubRoot, cols: 80, rows: 24 },
      { type: "terminal.list", cwd: hubRoot },
      { type: "terminal.attach", terminalId: "missing-terminal" },
      { type: "terminal.detach", terminalId: "missing-terminal" },
      { type: "terminal.input", terminalId: "missing-terminal", data: "x" },
      { type: "terminal.resize", terminalId: "missing-terminal", cols: 80, rows: 24 },
      { type: "terminal.close", terminalId: "missing-terminal" },
    ];
    // The configured WSL side is offline: every request is refused with side_not_ready (never routed to the Hub).
    for (const msg of requests) expect(await c.request({ ...msg, side: "wsl:Ubuntu" }), msg.type).toMatchObject({ type: "error", code: "side_not_ready" });
    // An unknown Side is refused with unknown_side even when the cwd is inside the Hub's own roots.
    for (const msg of requests) expect(await c.request({ ...msg, side: "wsl:Nope" }), msg.type).toMatchObject({ type: "error", code: "unknown_side" });
    expect(hubTerms.ptys).toHaveLength(1);
    expect(sides.terminalSide.has(localId)).toBe(false);
    expect(await c.request({ type: "terminal.list", cwd: hubRoot })).toMatchObject({ type: "reply", result: { terminals: [{ id: localId }] } });
  });

  it("re-lists and streams Side Shell Terminals again after the Side reconnects, with no stale terminal ownership", async () => {
    const sideRoot = dir("side-shell-reconnect-");
    const spawned: { proc: SideProcess; terms: ReturnType<typeof fakeTerminals> }[] = [];
    const makeSide = () => {
      const terms = fakeTerminals();
      const side = startSide(sideRoot, fakeTui(`side-${spawned.length + 1}`), terms);
      const entry = { proc: side.proc, terms };
      spawned.push(entry);
      return entry;
    };
    const sides = createSides({
      targets: [wslSide("Ubuntu")],
      spawn: () => makeSide().proc,
      posixLocal: true,
      discoverMs: 0,
      discover: async () => [],
      reconnectMs: [150, 150, 150],
    });
    closeAll.push(() => sides.close());
    const hubTerms = fakeTerminals();
    closeAll.push(() => hubTerms.close());
    const { port } = await startHub(sides, fakeTui("local"), hubTerms.terminals);
    const c = await client(port);
    expect(await c.request({ type: "side.start", side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    expect(spawned).toHaveLength(1);

    const createdA = (await c.request({ type: "terminal.create", cwd: sideRoot, cols: 80, rows: 24, side: "wsl:Ubuntu" })) as any;
    const idA = createdA.result.terminal.id as string;
    expect(await c.request({ type: "terminal.attach", terminalId: idA, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });

    // Drop the Side pipe: the configured Side reconnects (offline window, then a fresh Side daemon).
    expect(sides.terminalSide.get(idA)).toBe("wsl:Ubuntu");
    spawned[0]!.proc.kill();
    await vi.waitFor(() => expect(sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("reconnecting"));
    expect(sides.terminalSide.get(idA)).toBeUndefined();
    expect(await c.request({ type: "terminal.list", cwd: sideRoot, side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "side_not_ready" });
    await vi.waitFor(() => expect(spawned.length).toBe(2), { timeout: 4000 });
    await vi.waitFor(async () => expect(await c.request({ type: "terminal.list", cwd: sideRoot, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" }), { timeout: 4000 });
    expect(sides.list().find((s) => s.id === "wsl:Ubuntu")?.state).toBe("ready");
    // The fresh Side has no terminals yet; the old terminal is refused there, never resolved on the Hub.
    expect(((await c.request({ type: "terminal.list", cwd: sideRoot, side: "wsl:Ubuntu" })) as any).result.terminals).toEqual([]);
    expect(await c.request({ type: "terminal.attach", terminalId: idA, side: "wsl:Ubuntu" })).toMatchObject({ type: "error", code: "unknown_terminal" });
    expect(hubTerms.ptys).toHaveLength(0);

    const createdB = (await c.request({ type: "terminal.create", cwd: sideRoot, cols: 80, rows: 24, side: "wsl:Ubuntu" })) as any;
    expect(createdB).toMatchObject({ type: "reply", side: "wsl:Ubuntu", result: { terminal: { side: "wsl:Ubuntu" } } });
    const idB = createdB.result.terminal.id as string;
    expect(await c.request({ type: "terminal.attach", terminalId: idB, side: "wsl:Ubuntu" })).toMatchObject({ type: "reply" });
    spawned[1]!.terms.ptys[0]!.emit("after reconnect\n");
    expect(await c.waitFor((m) => m.type === "terminal.output" && m.terminalId === idB)).toMatchObject({
      type: "terminal.output",
      terminalId: idB,
      data: "after reconnect\n",
      side: "wsl:Ubuntu",
    });
  });
});
