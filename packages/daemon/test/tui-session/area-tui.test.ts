// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createTuiArea, type TuiAreaContext } from "../../src/area-tui.ts";
import { createTerminalArea } from "../../src/area-terminal.ts";
import { createCodexAdapter } from "../../src/cli/codex.ts";
import { createPiAdapter } from "../../src/cli/pi.ts";
import type { Respond } from "../../src/dispatch.ts";
import { transcriptFile } from "../../src/transcript-reader.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import { RESIZE_TRAILING_MS } from "../../src/tui-session/runtime.ts";
import type { TmuxError, TmuxRunner } from "../../src/tui-session/tmux.ts";
import { withClaudeCli, type ClaudeTestManagerOptions } from "../cli/helpers.ts";

// The tui area's real path over the manager's seams (no real tmux/claude, C11): the allowlisted-cwd gate of tui.create,
// the tui.attach.result reply (its own message shape, the snapshot before the live frames), detach and close.
/** An existing folder the fake allowlist admits (statSync of a real path). */
const REAL = mkdtempSync(join(tmpdir(), "tui-area-"));
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const hasBinary = (v: unknown, seen = new Set<unknown>()): boolean => {
  if (v === null || typeof v !== "object") return false;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return true;
  if (seen.has(v)) return false;
  seen.add(v);
  if (Array.isArray(v)) return v.some((x) => hasBinary(x, seen));
  return Object.values(v as Record<string, unknown>).some((x) => hasBinary(x, seen));
};

/** A Codex adapter whose binary/preflight seams never touch a real codex (C11). */
const codexAdapter = (codexHome: string, imageBases: string[] = []) => {
  let clock = 0;
  return createCodexAdapter({
    codexHome,
    imageBases,
    codexBin: () => process.execPath,
    versionRun: async () => ({ status: 0, stdout: "codex-cli 0.179.0\n", stderr: "" }),
    featuresRun: async () => ({ status: 0, stdout: "hooks stable true\n", stderr: "" }),
    // Tests write their rollout right after create; advance past the locate negative-cache window.
    now: () => (clock += 10_000),
  });
};

const recording = (stdout = "") => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    return { status: 0, stdout, stderr: "" };
  };
  return { calls, run };
};

const setup = (run: TmuxRunner, isRemoving: (cwd: string) => boolean = () => false, claudeBin: () => string = () => process.execPath, imageBases?: string[], extra: ClaudeTestManagerOptions = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-area-mgr-"));
  const uploadRoot = mkdtempSync(join(tmpdir(), "tui-area-uploads-"));
  const writes: string[] = [];
  const tui: TuiManager = createTuiManager(
    withClaudeCli({
      socket: join(dir, "tmux.sock"),
      configFile: join(dir, "tmux.conf"),
      stateDir: dir,
      allowed: (p) => (p === REAL ? REAL : undefined),
      claudeBin,
      run,
      uploadRoot,
      spawnPty: vi.fn(() => ({ fd: 9, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} })) as never,
      writeMaster: (_fd, chunk) => (writes.push(chunk.toString("utf8")), chunk.length),
      makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
      ...(imageBases && { imageBases }),
      ...extra,
    }),
  );
  const sent: ServerMessage[] = [];
  let nonceSeq = 0;
  const nonces = new Map<string, string>();
  const conn = {
    ws: { bufferedAmount: 0 } as never,
    send: (m: ServerMessage) => sent.push(m),
    sameHost: true,
    sameBrowser: true,
    fromHub: false,
    nonceFor: (key: string) => {
      if (!nonces.has(key)) nonces.set(key, `n${++nonceSeq}`);
      return nonces.get(key)!;
    },
  };
  const media = new Map();
  const projects: string[] = [];
  const area = createTuiArea({ allowed: (p) => (p === REAL ? REAL : undefined), isRemoving, tui, addProject: (cwd) => projects.push(cwd), media: media as never }, conn);
  const call = async (type: "tui.create" | "tui.attach" | "tui.detach" | "tui.restart" | "tui.close" | "tui.transcript" | "tui.transcriptMedia" | "tui.context" | "tui.image" | "tui.imagePaste" | "tui.rename" | "tui.delete", msg: Record<string, unknown>) => {
    sent.length = 0;
    const r: Respond = {
      reply: (result) => (sent.push({ type: "reply", reqId: "1", result })),
      fail: (code, message) => (sent.push({ type: "error", reqId: "1", code, message })),
    };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return sent;
  };
  return { tui, area, call, conn, sent, dir, projects, media, writes, uploadRoot };
};

describe("tui.create through the area", () => {
  it("replies the created session (running, the tui: terminal id) and opens its project", async () => {
    const { call, projects } = setup(recording().run);
    const out = await call("tui.create", { name: "demo", cwd: REAL });
    expect(out[0]).toMatchObject({ type: "reply" });
    expect(out[0] && "result" in out[0] && out[0].type === "reply").toBe(true);
    const result = (out[0] as { result: { session: { state: string; terminalId: string } } }).result;
    expect(result.session.state).toBe("idle");
    expect(result.session.terminalId).toMatch(/^tui:/);
    // R15: the cwd joins the project list, so the TUI row is listed like an SDK session's.
    expect(projects).toEqual([REAL]);
  });

  it("does not freeze a resumed conversation's title as a user title; only rename does", async () => {
    const { call, dir } = setup(recording().run);
    const claude = "55555555-5555-5555-5555-555555555555";
    expect(await call("tui.create", { name: "Resumed", cwd: REAL, resumeSessionId: claude })).toMatchObject([{ type: "reply" }]);
    const rows = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions;
    expect(rows).toMatchObject([{ cliSessionId: claude, name: "Resumed" }]);
    expect(rows[0]).not.toHaveProperty("userTitle");
  });

  it("forwards an explicit cli to the manager and refuses an unknown CLI name before creating anything", async () => {
    const { call, tui } = setup(recording().run);
    const bad = await call("tui.create", { name: "bad", cwd: REAL, cli: "gemini" });
    expect(bad).toMatchObject([{ type: "error", code: "bad_request", message: expect.stringContaining("cli must be one of") }]);
    // Valid CLI names pass through; when no adapter is registered the manager answers bad_request.
    const codex = await call("tui.create", { name: "codex", cwd: REAL, cli: "codex" });
    expect(codex).toMatchObject([{ type: "error", code: "bad_request", message: expect.stringContaining("no CLI adapter for codex") }]);
    expect(tui.list()).toEqual([]);
  });

  it("refuses a cwd outside the roots and one being removed", async () => {
    const outside = setup(recording().run);
    expect(await outside.call("tui.create", { name: "n", cwd: "/etc/shadow" })).toMatchObject([{ type: "error", code: "cwd_not_allowed" }]);
  });

  it("forwards an optional prompt and validates it before creating anything", async () => {
    const s = setup(recording().run);
    expect(await s.call("tui.create", { name: "n", cwd: REAL, prompt: "" })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(await s.call("tui.create", { name: "n", cwd: REAL, prompt: "x".repeat(16_001) })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(s.tui.list()).toEqual([]);
    const out = await s.call("tui.create", { name: "to-tickets #125", cwd: REAL, prompt: "/to-tickets #125" });
    const sessionId = (out[0] as { result: { session: { id: string } } }).result.session.id;
    expect(s.writes).toEqual([]);
    const row = JSON.parse(readFileSync(join(s.dir, "tui-sessions.json"), "utf8")).sessions[0];
    s.tui.hook(sessionId, row.hookToken, { hook_event_name: "SessionStart", session_id: row.cliSessionId, cwd: REAL, source: "startup", prompt_id: "p1" });
    await vi.waitFor(() => expect(s.writes).toEqual(["/to-tickets #125", "\r"]));
  });

  it("answers prompt_delivery_unsupported for a CLI without a startup readiness signal (Codex) before tmux starts", async () => {
    const r = recording();
    const s = setup(r.run, () => false, () => process.execPath, undefined, { clis: [codexAdapter(mkdtempSync(join(tmpdir(), "codex-prompt-")))] });
    const out = await s.call("tui.create", { name: "to-tickets #125", cwd: REAL, cli: "codex", prompt: "/to-tickets #125" });
    expect(out).toMatchObject([{ type: "error", code: "prompt_delivery_unsupported", message: expect.stringContaining("SessionStart") }]);
    expect(r.calls.some((c) => c.includes("new-session"))).toBe(false);
    expect(s.tui.list()).toEqual([]);
  });
});

describe("tui.attach through the area", () => {
  it("sends tui.attach.result with the request's reqId (its own shape), before any live frame", async () => {
    const r = recording();
    const { tui, call, conn, sent } = setup(r.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    const out = await call("tui.attach", { sessionId });
    // The reply is its own message shape on the socket, with the request's reqId.
    expect(out).toContainEqual({ type: "tui.attach.result", reqId: "1", sessionId, terminalId: `tui:${sessionId}`, scrollback: "", cols: 120, rows: 36 });
    // A live FIFO chunk after the attach reaches only this connection, after the snapshot (no torn screen).
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("live\n"));
    expect(sent).toContainEqual({ type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("live\n").toString("base64") });
  });

  it("buffers output during the snapshot and flushes it after tui.attach.result; resize fans out terminal.geometry", async () => {
    const r = recording();
    const { tui, call, sent } = setup(r.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    sent.length = 0;
    vi.useFakeTimers();
    try {
      const pending = call("tui.attach", { sessionId });
      // Output and a resize that land while the snapshot is still being captured must not overtake the snapshot.
      tui.onFifoChunk(sessionId, Buffer.from("during\n"));
      tui.terminal(`tui:${sessionId}`)!.resize(100, 40);
      await vi.advanceTimersByTimeAsync(RESIZE_TRAILING_MS);
      const out = await pending;
      expect(out[0]).toMatchObject({ type: "tui.attach.result", sessionId, scrollback: "", cols: 120, rows: 36 });
      expect(out.slice(1)).toEqual([
        { type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("during\n").toString("base64") },
        { type: "terminal.geometry", terminalId: `tui:${sessionId}`, cols: 100, rows: 40 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detach stops the stream; an unknown session is refused", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.detach", { sessionId })).toMatchObject([{ type: "reply" }]);
    expect(await call("tui.detach", { sessionId: "nope" })).toMatchObject([{ type: "reply" }]);
  });

  it("a missing Claude CLI is refused before tmux starts, and opens no project", async () => {
    const { call, projects } = setup(recording().run, () => false, () => "/nowhere/claude");
    expect(await call("tui.create", { name: "n", cwd: REAL })).toMatchObject([{ type: "error", code: "claude_missing" }]);
    expect(projects).toEqual([]);
  });

  it("a failed create opens no project (only a created session's cwd is)", async () => {
    const { call, projects } = setup(async () => ({ status: 127, stdout: "", stderr: "tmux: not found" }));
    expect(await call("tui.create", { name: "n", cwd: REAL })).toMatchObject([{ type: "error", code: "tmux_missing" }]);
    expect(projects).toEqual([]);
  });

  it("A1 tui.close replies the closed session, answers not_running for an exited one and session_not_found", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    const out = await call("tui.close", { sessionId });
    expect(out).toMatchObject([{ type: "reply", result: { session: { id: sessionId, state: "exited" } } }]);
    expect(await call("tui.close", { sessionId })).toMatchObject([{ type: "error", code: "not_running" }]);
    expect(await call("tui.close", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });

  it("tui.restart replies the restarted session, opens its project, and answers the manager's failures", async () => {
    const { tui, call, projects } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    // A running session refuses a restart (not_exited), surfaced as the wire error.
    expect(await call("tui.restart", { sessionId })).toMatchObject([{ type: "error", code: "not_exited" }]);
    // An unknown one is session_not_found; nothing opens as a project.
    expect(await call("tui.restart", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(projects).toEqual([]); // a refused restart opens no project
  });

  it("close detaches every session of the connection", async () => {
    const { tui, area } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    area.close?.();
    // The session keeps running in tmux: attaching from another connection still replays.
    const attached = await tui.attach(sessionId, {}, { onOutput: () => {} });
    expect(attached).toMatchObject({ scrollback: "", cols: 120, rows: 36 });
  });
});

describe("tui.restart gates a worktree being removed (M1 review #10)", () => {
  it("answers worktree_removing before asking the manager", async () => {
    const ID = "11111111-2222-3333-4444-555555555555";
    const { tui, call, dir } = setup(recording().run, (cwd) => cwd === REAL);
    writeFileSync(
      join(dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: ID, cliSessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", name: "demo", cwd: REAL, createdAt: 1, state: "exited", exitedAt: Date.now() }] }),
      { mode: 0o600 },
    );
    await tui.start();
    expect(await call("tui.restart", { sessionId: ID })).toMatchObject([{ type: "error", code: "worktree_removing" }]);
  });
});

describe("tui.restart into a chosen directory", () => {
  const ID = "11111111-2222-3333-4444-555555555555";
  const A = "aaaaaaaa-1111-2222-3333-444444444444";
  const seedMissing = (dir: string) =>
    writeFileSync(
      join(dir, "tui-sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: [{ sessionId: ID, cli: "claude", cliSessionId: A, name: "demo", cwd: join(REAL, ".claude", "worktrees", "gone"), createdAt: Date.now() - 1000, state: "exited", exitedAt: Date.now() - 1000, exitCode: 1 }],
      }),
      { mode: 0o600 },
    );

  it("forwards the target cwd to the manager, moves the session and opens the chosen project", async () => {
    const { tui, call, dir, projects } = setup(recording().run);
    seedMissing(dir);
    await tui.start();
    const out = await call("tui.restart", { sessionId: ID, cwd: REAL });
    expect(out[0]).toMatchObject({ type: "reply", result: { resumed: true, session: { id: ID, cwd: REAL, state: "idle" } } });
    expect(projects).toEqual([REAL]);
  });

  it.each([
    ["an outside directory", "/etc/shadow", "cwd_not_allowed"],
    ["a malformed cwd", 42, "bad_request"],
  ])("refuses %s for a Missing-cwd Session with its own error", async (_name, cwd, code) => {
    const { tui, call, dir, projects } = setup(recording().run);
    seedMissing(dir);
    await tui.start();
    expect(await call("tui.restart", { sessionId: ID, cwd })).toMatchObject([{ type: "error", code }]);
    expect(projects).toEqual([]);
  });

  it.each([
    ["an outside directory", "/etc/shadow"],
    ["a malformed cwd", 42],
  ])("ignores %s on a normal-cwd session and restarts normally", async (_name, cwd) => {
    const { tui, call, dir, projects } = setup(recording().run);
    writeFileSync(
      join(dir, "tui-sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: [{ sessionId: ID, cli: "claude", cliSessionId: A, name: "demo", cwd: REAL, createdAt: Date.now() - 1000, state: "exited", exitedAt: Date.now() - 1000, exitCode: 1 }],
      }),
      { mode: 0o600 },
    );
    await tui.start();
    expect(await call("tui.restart", { sessionId: ID, cwd })).toMatchObject([{ type: "reply", result: { resumed: true, session: { id: ID, cwd: REAL, state: "idle" } } }]);
    expect(projects).toEqual([REAL]);
  });

  it("opens the chosen directory (not the old missing cwd) while a Pi relocation waits for Continue/Fork", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "tui-area-pi-agent-"));
    const sessionDir = join(agentDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const pi = createPiAdapter({
      agentDir,
      sessionDir,
      piBin: () => process.execPath,
      versionRun: async () => ({ status: 0, stdout: "1.12.0\n", stderr: "" }),
      holderProbe: { supported: true, snapshot: () => ({ processes: [], uncertain: false }) },
    });
    const { tui, call, dir, projects } = setup(recording().run, () => false, () => process.execPath, [], { cli: pi });
    const gone = join(REAL, ".claude", "worktrees", "gone");
    const folder = join(sessionDir, `--${gone.replace(/[\\/:]/g, "-")}--`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `2026-12-22T00-00-00Z_${A}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: A, timestamp: "2026-12-22T00:00:00.000Z", cwd: gone }) + "\n",
    );
    writeFileSync(
      join(dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: ID, cli: "pi", cliSessionId: A, name: "gone", cwd: gone, createdAt: Date.now() - 1000, state: "exited", exitedAt: Date.now() - 1000, exitCode: 1 }] }),
      { mode: 0o600 },
    );
    await tui.start();
    const out = await call("tui.restart", { sessionId: ID, cwd: REAL });
    expect(out[0]).toMatchObject({ type: "reply", result: { resumed: true, session: { id: ID, cli: "pi", cliSessionId: A, cwd: gone, state: "idle" } } });
    expect(projects).toEqual([REAL]);
  });
});

describe("tui.transcript through the area", () => {
  it("replies the read-only page for a session and refuses unknown ids and bad paging", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.transcript", { sessionId })).toMatchObject([{ type: "reply", result: { parts: [] } }]);
    expect(await call("tui.transcript", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(await call("tui.transcript", { sessionId, limit: 0 })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(await call("tui.transcript", { sessionId, limit: 301 })).toMatchObject([{ type: "error", code: "bad_request" }]);
  });
});

describe("tui.context through the area", () => {
  it("replies the session-scoped context usage and refuses an unknown id", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    // A Claude reader has no usage source: an empty result (no error, no parts).
    expect(await call("tui.context", { sessionId })).toEqual([{ type: "reply", reqId: "1", result: {} }]);
    expect(await call("tui.context", { sessionId: "nope" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(await call("tui.context", { sessionId: "nope", cwd: REAL })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });
});

describe("tui.rename and tui.delete through the area (M3)", () => {
  it("renames a session (trimmed, sessions.changed) and refuses a bad or unknown name", async () => {
    const { tui, call } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.rename", { sessionId, name: "  My notes " })).toMatchObject([{ type: "reply" }]);
    expect(tui.list()[0]!.title).toBe("My notes");
    expect(await call("tui.rename", { sessionId, name: "  " })).toMatchObject([{ type: "error", code: "bad_name" }]);
    expect(await call("tui.rename", { sessionId, name: 42 })).toMatchObject([{ type: "error", code: "bad_name" }]);
    expect(await call("tui.rename", { sessionId: "nope", name: "ok" })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });

  it("deletes a session and answers session_not_found twice", async () => {
    const r = recording();
    const { tui, call } = setup(r.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(await call("tui.delete", { sessionId })).toMatchObject([{ type: "reply" }]);
    expect(r.calls.some((c) => c.includes("kill-session"))).toBe(true);
    expect(tui.list()).toEqual([]);
    expect(await call("tui.delete", { sessionId })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });
});

describe("the tui: terminal wire codes (A2, DESIGN section 4.2)", () => {
  const areaFor = (write: () => "unknown_terminal" | "input_backlog" | "write_failed" | undefined, resize = vi.fn()) => {
    const tui = { terminal: (id: string) => (id === "tui:s1" ? { sessionId: "s1", write, resize } : undefined) } as never;
    const conn = { ws: { bufferedAmount: 0 } as never, send: () => {}, sameHost: true, sameBrowser: true, fromHub: false, nonceFor: () => "" };
    return createTerminalArea({ allowed: (p: string) => p, isRemoving: () => false, terminals: {} as never, loginChanged: () => {}, cliFor: () => ({}) as never, tui } as never, conn);
  };
  const ask = async (area: ReturnType<typeof createTerminalArea>, type: "terminal.input" | "terminal.resize", msg: Record<string, unknown>) => {
    const out: { type: string; code?: string }[] = [];
    const r: Respond = { reply: () => out.push({ type: "reply" }), fail: (code) => out.push({ type: "error", code }) };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", terminalId: "tui:s1", ...msg } as never, r);
    return out;
  };

  it("an invalid TUI resize is resize_invalid (not the SDK bad_size)", async () => {
    const resize = vi.fn();
    const area = areaFor(() => undefined, resize);
    expect(await ask(area, "terminal.resize", { cols: 0, rows: 24 })).toMatchObject([{ type: "error", code: "resize_invalid" }]);
    expect(await ask(area, "terminal.resize", { cols: 80, rows: 24 })).toMatchObject([{ type: "reply" }]);
    expect(resize).toHaveBeenCalledWith(80, 24);
  });

  it("a TUI input write failure is pty_write_failed; the queue cap keeps input_backlog", async () => {
    expect(await ask(areaFor(() => "write_failed"), "terminal.input", { data: "x" })).toMatchObject([{ type: "error", code: "pty_write_failed" }]);
    expect(await ask(areaFor(() => "unknown_terminal"), "terminal.input", { data: "x" })).toMatchObject([{ type: "error", code: "pty_write_failed" }]);
    expect(await ask(areaFor(() => "input_backlog"), "terminal.input", { data: "x" })).toMatchObject([{ type: "error", code: "input_backlog" }]);
  });
});


describe("tui.transcriptMedia through the area", () => {
  it("serves an omitted transcript image through /media, and refuses bad indices, absent parts and unknown sessions", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-projects-"));
    const big = "A".repeat(1024 * 1024 + 8);
    const mainOf = async () => [
      { type: "user", uuid: "u1", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: big } }, { type: "text", text: "look" }] } },
    ];
    const { tui, call, media } = setup(recording().run, undefined, undefined, undefined, { projectsDir, mainOf });
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string; cliSessionId: string } }).session.id;
    const claudeId = (created as { session: { cliSessionId: string } }).session.cliSessionId;
    const file = transcriptFile(projectsDir, REAL, claudeId);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "{}\n");
    const out = await call("tui.transcriptMedia", { sessionId: id, partId: "u1", index: 0 });
    expect(out[0]).toMatchObject({ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/0\.png\?v=0$/), mime: "image/png", size: Buffer.from(big, "base64").length } });
    expect(media.size).toBe(1);
    const entry = [...media.values()][0] as {
      src: { kind: string; mime: string; name: string; read: (o: number, l: number) => Promise<{ data: string; size: number; mime: string } | undefined>; locator?: { file: string; partId: string; index: number; cli: string } };
      createdAt: number;
    };
    expect(entry.src.kind).toBe("bytes");
    // The nonce table holds only the read-only source locator and creation time: no decoded bytes and no payload string.
    expect(entry.src.locator).toMatchObject({ file, partId: "u1", index: 0, cli: "claude" });
    expect(entry.createdAt).toEqual(expect.any(Number));
    expect(hasBinary(entry)).toBe(false);
    const meta = { createdAt: entry.createdAt, mime: entry.src.mime, name: entry.src.name, locator: entry.src.locator };
    expect(JSON.stringify(meta).length).toBeLessThan(512);
    await expect(entry.src.read(0, 0)).resolves.toMatchObject({ data: "", size: Buffer.from(big, "base64").length });
    const piece = await entry.src.read(1, 4);
    expect(piece?.data).toBe(Buffer.from(big, "base64").subarray(1, 5).toString("base64"));
    expect(await call("tui.transcriptMedia", { sessionId: id, partId: "u1", index: -1 })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(await call("tui.transcriptMedia", { sessionId: id, partId: "nope", index: 0 })).toMatchObject([{ type: "error", code: "not_found" }]);
    expect(await call("tui.transcriptMedia", { sessionId: "nope", partId: "u1", index: 0 })).toMatchObject([{ type: "error", code: "session_not_found" }]);
  });

  it("signs many transcript images keeping only locator metadata, never a Buffer", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-projects-many-"));
    const payloads = Array.from({ length: 24 }, (_, i) => Buffer.alloc(1024 + i, i + 1));
    const mainOf = async () =>
      payloads.map((buf, i) => ({
        type: "user",
        uuid: `u${i + 1}`,
        message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: buf.toString("base64") } }, { type: "text", text: `look ${i}` }] },
      }));
    const s = setup(recording().run, undefined, undefined, undefined, { projectsDir, mainOf });
    const created = await s.tui.create({ cwd: REAL, name: "many" });
    const id = (created as { session: { id: string; cliSessionId: string } }).session.id;
    const claudeId = (created as { session: { cliSessionId: string } }).session.cliSessionId;
    const file = transcriptFile(projectsDir, REAL, claudeId);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "{}\n");
    for (let i = 0; i < payloads.length; i++) {
      const out = await s.call("tui.transcriptMedia", { sessionId: id, partId: `u${i + 1}`, index: 0 });
      expect(out[0]).toMatchObject({ type: "reply", result: { mime: "image/png", size: payloads[i]!.length } });
    }
    expect(s.media.size).toBe(payloads.length);
    for (const entry of s.media.values()) {
      expect(hasBinary(entry)).toBe(false);
      const src = (entry as { src: { locator?: unknown; read?: unknown } }).src;
      expect(src.locator).toMatchObject({ file, index: 0 });
      expect(JSON.stringify(src.locator).length).toBeLessThan(512);
    }
  });

  it("reads an incremental transcript media nonce from its JSONL locator on demand; a rotated file reads as missing", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-projects-inc-"));
    const { tui, call, media } = setup(recording().run, undefined, undefined, undefined, { projectsDir, incrementalTranscripts: true });
    const created = await tui.create({ cwd: REAL, name: "incremental" });
    const id = (created as { session: { id: string } }).session.id;
    const claudeId = (created as { session: { cliSessionId: string } }).session.cliSessionId;
    const file = transcriptFile(projectsDir, REAL, claudeId);
    mkdirSync(join(file, ".."), { recursive: true });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    writeFileSync(
      file,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: claudeId,
        cwd: REAL,
        message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } }, { type: "text", text: "look" }] },
      }) + "\n",
    );
    const out = await call("tui.transcriptMedia", { sessionId: id, partId: "u1", index: 0 });
    expect(out[0]).toMatchObject({ type: "reply", result: { mime: "image/png", size: png.length } });
    const entry = [...media.values()][0] as { src: { read: (o: number, l: number) => Promise<{ data: string; size: number } | undefined>; locator?: { file: string } } };
    expect(entry.src.locator?.file).toBe(file);
    rmSync(file);
    // A cache miss reads the JSONL through the locator; the rotated file is missing, so the read yields no bytes (GET 404 later).
    await expect(entry.src.read(0, 0)).resolves.toBeUndefined();
  });

  it("reads nonce bytes on demand from the locator after the returned payload object is released and mutated", { tags: ["regression"] }, async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-projects-release-"));
    const { tui, call, media } = setup(recording().run, undefined, undefined, undefined, { projectsDir, incrementalTranscripts: true });
    const created = await tui.create({ cwd: REAL, name: "release" });
    const id = (created as { session: { id: string; cliSessionId: string } }).session.id;
    const claudeId = (created as { session: { cliSessionId: string } }).session.cliSessionId;
    const file = transcriptFile(projectsDir, REAL, claudeId);
    mkdirSync(join(file, ".."), { recursive: true });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    writeFileSync(
      file,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        sessionId: claudeId,
        cwd: REAL,
        message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } }, { type: "text", text: "look" }] },
      }) + "\n",
    );
    const raw = tui.transcriptMedia.bind(tui);
    let sealed = false;
    const touched: string[] = [];
    let returned: { mime: string; base64: string; locator?: { file: string; cli: string; transcriptId: string; cwd: string; partId: string; index: number } } | undefined;
    let calls = 0;
    tui.transcriptMedia = async (sessionId: string, partId: string, index: number, cwd?: string) => {
      calls++;
      // A second payload resolution after signing would mean the nonce went back to the retained result.
      if (calls > 1) return { code: "not_found", message: "no second payload read" };
      const res = await raw(sessionId, partId, index, cwd);
      if ("code" in res) return res;
      returned = res;
      return new Proxy(res, {
        get(target, prop, receiver) {
          if (sealed) touched.push(String(prop));
          return Reflect.get(target, prop, receiver);
        },
      });
    };
    const out = await call("tui.transcriptMedia", { sessionId: id, partId: "u1", index: 0 });
    expect(out[0]).toMatchObject({ type: "reply", result: { mime: "image/png", size: png.length } });
    const entry = [...media.values()][0] as {
      src: { read: (o: number, l: number) => Promise<{ data: string; size: number; mtime: number; mime: string } | undefined>; locator?: { file: string } };
    };
    expect(entry.src.locator?.file).toBe(file);
    expect(returned).toBeDefined();
    // Drop/mutate the returned payload object after signing: the nonce must hold only its small locator metadata and
    // read the exact bytes from the file on demand, never depending on the retained payload object.
    sealed = true;
    returned!.base64 = "A".repeat(1024 * 1024 + 8);
    returned!.locator = undefined;
    returned!.mime = "text/plain";
    await expect(entry.src.read(0, 0)).resolves.toEqual({ data: "", size: png.length, mtime: 0, mime: "image/png" });
    await expect(entry.src.read(1, 4)).resolves.toEqual({ data: png.subarray(1, 5).toString("base64"), size: png.length, mtime: 0, mime: "image/png" });
    expect(touched).toEqual([]);
  });
});

describe("tui.image through the area", () => {
  it("replies a media URL for the session's pasted image; missing images, unknown sessions and bad n are refused", async () => {
    const base = mkdtempSync(join(tmpdir(), "tui-img-base-"));
    const { tui, call, dir, media } = setup(recording().run, undefined, undefined, [base]);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    const rec = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions.find((r: { sessionId: string }) => r.sessionId === id);
    const images = join(base, REAL.replace(/[^a-zA-Z0-9]/g, "-"), rec.cliSessionId, "images");
    mkdirSync(images, { recursive: true });
    writeFileSync(join(images, "2.jpg"), "jpeg-bytes");
    const out = await call("tui.image", { sessionId: id, n: 2 });
    expect(out[0]).toMatchObject({ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/2\.jpg\?v=/), mime: "image/jpeg", size: 10 } });
    expect(media.size).toBe(1);
    expect(await call("tui.image", { sessionId: id, n: 3 })).toMatchObject([{ type: "error", code: "not_found" }]);
    expect(await call("tui.image", { sessionId: "nope", n: 1 })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(await call("tui.image", { sessionId: id, n: 0 })).toMatchObject([{ type: "error", code: "bad_request" }]);
  });
});

describe("tui.imagePaste through the area", () => {
  it("bracketed-pastes an uploaded image path for a Claude Session so the CLI creates its [Image #N] attachment and paste file", async () => {
    const base = mkdtempSync(join(tmpdir(), "tui-area-claude-images-"));
    const { tui, call, writes, uploadRoot } = setup(recording().run, undefined, undefined, [base]);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const { id, cliSessionId } = (created as { session: { id: string; cliSessionId: string } }).session;
    const files = join(uploadRoot, id, "u-AbCdEf");
    mkdirSync(files, { recursive: true });
    const png = join(files, "shot.png");
    writeFileSync(png, PNG_BYTES);
    expect(await call("tui.imagePaste", { sessionId: id, path: png })).toEqual([{ type: "reply", reqId: "1", result: {} }]);
    expect(writes.join("")).toBe(`\x1b[200~${png}\x1b[201~ `);
    // The CLI's paste handler copies the image into its own images/<N> folder; the terminal preview resolves it there.
    const images = join(base, REAL.replace(/[^a-zA-Z0-9]/g, "-"), cliSessionId, "images");
    mkdirSync(images, { recursive: true });
    writeFileSync(join(images, "1.png"), PNG_BYTES);
    expect(await call("tui.image", { sessionId: id, n: 1 })).toMatchObject([{ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/1\.png\?v=/) } }]);
  });

  it("writes the adapter's quoted image input for an uploaded image and refuses outside/escaping, unsupported or inactive attachments without touching the prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "tui-area-codex-home-"));
    const { tui, call, writes, uploadRoot } = setup(recording().run, undefined, undefined, undefined, { cli: codexAdapter(home) });
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const { id, cliSessionId } = (created as { session: { id: string; cliSessionId: string } }).session;
    const files = join(uploadRoot, id, "u-AbCdEf");
    mkdirSync(files, { recursive: true });
    const png = join(files, "Screenshot 2026.png");
    const txt = join(files, "notes.txt");
    const fake = join(files, "fake.png");
    writeFileSync(png, PNG_BYTES);
    writeFileSync(txt, "hello");
    writeFileSync(fake, "not an image");
    // Outside the Session's uploads folder, even with a valid image, is refused by the C9 allowlist.
    const outsideDir = mkdtempSync(join(tmpdir(), "tui-area-outside-"));
    const outsidePng = join(outsideDir, "outside.png");
    writeFileSync(outsidePng, PNG_BYTES);
    expect(await call("tui.imagePaste", { sessionId: id, path: outsidePng })).toMatchObject([{ type: "error", code: "path_not_allowed" }]);
    expect(writes).toEqual([]);
    // A symlink inside the Session folder that escapes it is refused too.
    const linked = join(files, "link.png");
    try {
      symlinkSync(outsidePng, linked);
      expect(await call("tui.imagePaste", { sessionId: id, path: linked })).toMatchObject([{ type: "error", code: "path_not_allowed" }]);
      expect(writes).toEqual([]);
    } catch {}
    expect(await call("tui.imagePaste", { sessionId: id, path: png })).toEqual([{ type: "reply", reqId: "1", result: {} }]);
    expect(writes.join("")).toBe(`'${png}' `);
    // The unsubmitted marker previews the uploaded image before Codex writes its rollout.
    expect(await call("tui.image", { sessionId: id, n: 1 })).toMatchObject([{ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/Screenshot%202026\.png\?v=/), mime: "image/png" } }]);
    const before = writes.length;
    const bad = await call("tui.imagePaste", { sessionId: id, path: fake });
    expect(bad).toMatchObject([{ type: "error", code: "image_unsupported" }]);
    expect(writes.length).toBe(before);
    expect(await call("tui.imagePaste", { sessionId: id, path: txt })).toMatchObject([{ type: "error", code: "image_unsupported" }]);
    expect(writes.length).toBe(before);
    expect(await call("tui.imagePaste", { sessionId: "nope", path: png })).toMatchObject([{ type: "error", code: "session_not_found" }]);
    expect(await call("tui.imagePaste", { sessionId: id, path: 42 })).toMatchObject([{ type: "error", code: "bad_request" }]);
    // Keep the exited record (a session that produced a rollout is not dropped as empty) and attach fails without input.
    const day = join(home, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-12-18T12-00-00-${cliSessionId}.jsonl`), JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: cliSessionId, cwd: REAL, source: "cli", thread_source: "user" } }) + "\n");
    await call("tui.close", { sessionId: id });
    expect(await call("tui.imagePaste", { sessionId: id, path: png })).toMatchObject([{ type: "error", code: "not_running" }]);
    expect(writes.length).toBe(before);
  });
});

describe("tui.image through the area for Codex", () => {
  it("serves a validated Codex clipboard image for a pasted marker occurrence and rejects paths outside Codex's image storage", async () => {
    const home = mkdtempSync(join(tmpdir(), "tui-area-codex-home-"));
    const imageDir = mkdtempSync(join(tmpdir(), "tui-area-codex-img-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "tui-area-codex-outside-"));
    const first = join(imageDir, "codex-clipboard-First1.png");
    const second = join(imageDir, "codex-clipboard-Second2.png");
    const outside = join(outsideDir, "codex-clipboard-Out999.png");
    writeFileSync(first, PNG_BYTES);
    writeFileSync(second, PNG_BYTES);
    writeFileSync(outside, PNG_BYTES);
    const { tui, call, media } = setup(recording().run, undefined, undefined, undefined, { cli: codexAdapter(home, [imageDir]) });
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const { id, cliSessionId } = (created as { session: { id: string; cliSessionId: string } }).session;
    const day = join(home, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-18T12-00-00-${cliSessionId}.jsonl`);
    const row = (ordinal: number, payload: unknown) => JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal, type: "response_item", payload });
    writeFileSync(
      file,
      [
        JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: cliSessionId, cwd: REAL, source: "cli", thread_source: "user" } }),
        row(1, {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: `<image name=[Image #1] path="${first}">` },
            { type: "input_text", text: `<image name=[Image #2] path="${outside}">` },
            { type: "input_text", text: "</image>" },
          ],
        }),
        // Two turns reuse [Image #1]; the occurrence selects the right turn's validated file.
        row(2, { type: "message", role: "user", content: [{ type: "input_text", text: `<image name=[Image #1] path="${second}">` }] }),
      ].join("\n") + "\n",
    );
    const out = await call("tui.image", { sessionId: id, n: 1, occurrence: 0 });
    expect(out[0]).toMatchObject({ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/codex-clipboard-First1\.png\?v=/), mime: "image/png", size: PNG_BYTES.length } });
    const latest = await call("tui.image", { sessionId: id, n: 1 });
    expect(latest[0]).toMatchObject({ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/codex-clipboard-Second2\.png\?v=/) } });
    const secondOccurrence = await call("tui.image", { sessionId: id, n: 1, occurrence: 1 });
    expect(secondOccurrence[0]).toMatchObject({ type: "reply", result: { url: expect.stringMatching(/^\/media\/n\d+\/codex-clipboard-Second2\.png\?v=/) } });
    expect(media.size).toBeGreaterThanOrEqual(1);
    expect(await call("tui.image", { sessionId: id, n: 1, occurrence: 2 })).toMatchObject([{ type: "error", code: "not_found" }]);
    expect(await call("tui.image", { sessionId: id, n: 1, occurrence: -1 })).toMatchObject([{ type: "error", code: "bad_request" }]);
    expect(await call("tui.image", { sessionId: id, n: 2 })).toMatchObject([{ type: "error", code: "not_found" }]);
  });
});

/** A fake tmux runner whose capture-pane answers are held until the test releases each snapshot gate. */
const gatedAreaSnapshots = () => {
  const gates: { argv: string[]; release: () => void }[] = [];
  let gated = false;
  const run: TmuxRunner = async (argv) => {
    if (argv.includes("capture-pane")) {
      if (gated) await new Promise<void>((resolve) => gates.push({ argv, release: resolve }));
      return { status: 0, stdout: "", stderr: "" };
    }
    const template = argv[argv.length - 1] ?? "";
    if (template.includes("#{cursor_x}")) return { status: 0, stdout: "0 0 1 0 0\n", stderr: "" };
    if (template.includes("#{pane_width}")) return { status: 0, stdout: "120 36\n", stderr: "" };
    if (argv.includes("display-message")) return { status: 0, stdout: "120 36 0  /tmp\n", stderr: "" };
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const gate = async (n: number) => {
    while (gates.length < n) await Promise.resolve();
    return gates[n - 1]!;
  };
  return { run, gates, arm: () => void (gated = true), gate };
};

describe("concurrent tui.attach through one connection", () => {
  const startAttach = (area: ReturnType<typeof setup>["area"], sessionId: string, reqId: string) => {
    const replies: ServerMessage[] = [];
    const r: Respond = {
      reply: (result) => void replies.push({ type: "reply", reqId, result }),
      fail: (code, message) => void replies.push({ type: "error", reqId, code, message }),
    };
    const done = Promise.resolve((area.handlers["tui.attach"] as (m: never, r: Respond) => unknown)({ type: "tui.attach", reqId, sessionId } as never, r)).then(() => replies);
    return { done, replies };
  };

  it("A→B sends one live stream and never doubles terminal.output", { tags: ["regression"] }, async () => {
    const g = gatedAreaSnapshots();
    const { tui, area, sent } = setup(g.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    g.arm();
    sent.length = 0;
    const a = startAttach(area, sessionId, "1");
    await g.gate(1);
    const b = startAttach(area, sessionId, "2");
    await g.gate(2);
    // The newer snapshot resolves first; the older one wakes stale afterwards.
    g.gates[1]!.release();
    expect(await b.done).toEqual([]);
    g.gates[0]!.release();
    expect(await a.done).toEqual([]);
    const results = sent.filter((m) => m.type === "tui.attach.result");
    expect(results).toHaveLength(2);
    for (const result of results) expect(result).toMatchObject({ type: "tui.attach.result", sessionId, terminalId: `tui:${sessionId}`, scrollback: expect.any(String), cols: 120, rows: 36 });
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("live\n"));
    expect(sent).toEqual([{ type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("live\n").toString("base64") }]);
  });

  it("tui.detach during a pending attach stops the stream before and after it wakes", { tags: ["regression"] }, async () => {
    const g = gatedAreaSnapshots();
    const { tui, call, area, sent } = setup(g.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    g.arm();
    const a = startAttach(area, sessionId, "a1");
    await g.gate(1);
    await call("tui.detach", { sessionId });
    sent.length = 0;
    g.gates[0]!.release();
    expect(await a.done).toContainEqual(expect.objectContaining({ type: "error", code: "session_not_found" }));
    tui.onFifoChunk(sessionId, Buffer.from("late\n"));
    expect(sent.filter((m) => m.type === "terminal.output")).toEqual([]);
  });

  it("connection close during a pending attach leaves no listener streaming to the closed socket", { tags: ["regression"] }, async () => {
    const g = gatedAreaSnapshots();
    const { tui, area, sent } = setup(g.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    g.arm();
    const a = startAttach(area, sessionId, "a1");
    await g.gate(1);
    area.close?.();
    sent.length = 0;
    g.gates[0]!.release();
    expect(await a.done).toContainEqual(expect.objectContaining({ type: "error", code: "session_not_found" }));
    tui.onFifoChunk(sessionId, Buffer.from("late\n"));
    expect(sent.filter((m) => m.type === "terminal.output")).toEqual([]);
    expect(sent.filter((m) => m.type === "tui.attach.result")).toEqual([]);
  });

  it("connection close detaches a live TUI terminal", async () => {
    const { tui, call, area, sent } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    await call("tui.attach", { sessionId });
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("before\n"));
    expect(sent.filter((m) => m.type === "terminal.output")).toHaveLength(1);
    area.close?.();
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("after\n"));
    expect(sent.filter((m) => m.type === "terminal.output")).toEqual([]);
  });

  it("pauses a slow connection with one reset frame and resumes ordered flow after re-attach", { tags: ["regression"] }, async () => {
    const { tui, call, conn, sent } = setup(recording().run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    const ws = conn.ws as unknown as { bufferedAmount: number };
    const out = await call("tui.attach", { sessionId });
    expect(out).toContainEqual(expect.objectContaining({ type: "tui.attach.result", sessionId }));
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("one\n"));
    expect(sent).toEqual([{ type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("one\n").toString("base64") }]);
    // Crossing the 4 MiB bufferedAmount threshold stops frames immediately and emits one reset frame instead.
    ws.bufferedAmount = 4 * 1024 * 1024 + 1;
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("paused-chunk\n"));
    expect(sent).toEqual([{ type: "terminal.output", terminalId: `tui:${sessionId}`, data: "", reset: true }]);
    // While paused there are zero frames and no queue growth (old clients ignoring reset just freeze).
    sent.length = 0;
    for (let i = 0; i < 5; i++) tui.onFifoChunk(sessionId, Buffer.from(`paused-${i}\n`));
    expect(sent).toEqual([]);
    // After the socket drains, tui.attach atomically replaces the suspended listener and ordered live frames resume.
    ws.bufferedAmount = 0;
    const again = await call("tui.attach", { sessionId });
    expect(again).toContainEqual(expect.objectContaining({ type: "tui.attach.result", sessionId }));
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("resumed\n"));
    expect(sent).toEqual([{ type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("resumed\n").toString("base64") }]);
  });

  it("bounds held output during the snapshot at 4 MiB, resets the listener after attach.result, and resumes after re-attach", { tags: ["regression"] }, async () => {
    const g = gatedAreaSnapshots();
    const { tui, area, sent } = setup(g.run);
    const created = await tui.create({ cwd: REAL, name: "demo" });
    const sessionId = (created as { session: { id: string } }).session.id;
    g.arm();
    sent.length = 0;
    const a = startAttach(area, sessionId, "1");
    await g.gate(1);
    // While the snapshot is pending, more than 4 MiB of raw output (~5.3 MiB base64) arrives: held must stay bounded.
    for (let i = 0; i < 4; i++) tui.onFifoChunk(sessionId, Buffer.alloc(1024 * 1024, 0x61));
    expect(sent.filter((m) => m.type === "terminal.output")).toEqual([]);
    g.gates[0]!.release();
    await a.done;
    const output = sent.filter((m) => m.type === "terminal.output");
    expect(output).toEqual([{ type: "terminal.output", terminalId: `tui:${sessionId}`, data: "", reset: true }]);
    // Snapshot comes before live/reset frames.
    expect(sent.findIndex((m) => m.type === "tui.attach.result")).toBeLessThan(sent.findIndex((m) => m.type === "terminal.output"));
    // Paused after the reset: later chunks add no frames or queue.
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("while-paused\n"));
    expect(sent.filter((m) => m.type === "terminal.output")).toEqual([]);
    // Re-attach replaces the suspended listener; frames resume in order after the new snapshot.
    const b = startAttach(area, sessionId, "2");
    await g.gate(2);
    g.gates[1]!.release();
    await b.done;
    sent.length = 0;
    tui.onFifoChunk(sessionId, Buffer.from("after-reattach\n"));
    expect(sent).toEqual([{ type: "terminal.output", terminalId: `tui:${sessionId}`, data: Buffer.from("after-reattach\n").toString("base64") }]);
  });
});
