// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ServerMessage } from "@agent-deck/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectFolder, transcriptFile } from "../../src/transcript-reader.ts";
import { createHookEndpoint } from "../../src/tui-hooks/endpoint.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import type { TranscriptProbe } from "../../src/tui-session/transcript-probe.ts";
import { SEVEN_DAYS, tmuxNameOf } from "../../src/tui-session/reconcile.ts";
import { withClaudeCli, type ClaudeTestManagerOptions } from "../cli/helpers.ts";

// M2 integration through the manager's seams (no real tmux/claude, C11): the settings/token lifecycle, hook-driven state,
// the display-only card, /clear adoption, hook health, reconcile re-injection, pruning and the read-only transcript title.

const REAL = mkdtempSync(join(tmpdir(), "tui-hooks-real-"));
const NEW = "12345678-1234-1234-1234-123456789abc";
const OLD = "abcdefab-1234-1234-1234-123456789abc";
const BASE = "http://127.0.0.1:4401";

const recording = (stdout = "", onCall?: (argv: string[]) => void) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    onCall?.(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    return { status: 0, stdout, stderr: "" };
  };
  return { calls, run };
};

const aliveTmux = (onCall?: (argv: string[]) => void) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    onCall?.(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: `${tmuxNameOf("11111111-2222-3333-4444-555555555555")}\n`, stderr: "" };
    if (argv.includes("display-message")) return { status: 0, stdout: `0  ${REAL} claude\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
};

const managers: TuiManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
});

const setup = (o: ClaudeTestManagerOptions = {}) => {
  const dir = (o.stateDir as string | undefined) ?? mkdtempSync(join(tmpdir(), "tui-hooks-mgr-"));
  const broadcasts: ServerMessage[] = [];
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: vi.fn() };
  const base = { url: BASE as string | undefined };
  const mgr = createTuiManager(
    withClaudeCli({
      socket: join(dir, "tmux.sock"),
      configFile: join(dir, "tmux.conf"),
      stateDir: dir,
      projectsDir: join(dir, "projects"),
      allowed: () => REAL,
      claudeBin: () => process.execPath,
      run: recording().run,
      broadcast: (m) => broadcasts.push(m),
      spawnPty: vi.fn(() => pty) as never,
      writeMaster: () => 0,
      makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
      hookBase: () => base.url,
      hooksDir: join(dir, "settings"),
      hookHealthMs: 50,
      now: () => 1_000_000,
      ...o,
    }),
  );
  managers.push(mgr);
  const registry = () => JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions as Record<string, unknown>[];
  const row = () => registry()[0]!;
  const settingsPath = (id: string) => join(dir, "settings", `${id}.json`);
  const seed = (sessions: unknown[]) => writeFileSync(join(dir, "tui-sessions.json"), JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  return { mgr, dir, broadcasts, registry, row, settingsPath, seed, base, pty };
};

const meta = (o: Record<string, unknown> = {}) => ({ sessionId: "11111111-2222-3333-4444-555555555555", cliSessionId: OLD, name: basename(REAL), cwd: REAL, createdAt: 1_000, state: "running", ...o });

/** A created session and its id/token. */
const created = async (s: ReturnType<typeof setup>) => {
  const r = await s.mgr.create({ cwd: REAL, name: basename(REAL) });
  const id = (r as { session: { id: string } }).session.id;
  return { id, token: String(s.row()["hookToken"]) };
};

const payload = (kind: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: kind, session_id: OLD, cwd: REAL, prompt_id: "p1", ...extra });

/** One user JSONL record of a transcript fixture. */
const userText = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });
const userTextAt = (uuid: string, text: string, cwd = REAL) => JSON.stringify({ type: "user", uuid, cwd, message: { role: "user", content: text } });
const readJsonl = async (ref: { file: string }) =>
  readFileSync(ref.file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** Writes `<projects>/<folder>/<id>.jsonl` and returns its path. */
const writeTranscript = (dir: string, id: string, lines: string[]) => {
  const file = transcriptFile(join(dir, "projects"), REAL, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return file;
};
const probeOf = (id: () => string, floors: number[] = [], holderStatus?: () => "busy" | "waiting" | "idle" | undefined): TranscriptProbe => ({
  newestFor: async (_cwd, floor) => (floor !== undefined && floors.push(floor), id()),
  newestHeldFor: async (_cwd, floor) => (floor !== undefined && floors.push(floor), id()),
  // The pane's CLI holds the conversation it is really in: after a /clear the stored id is no longer held.
  heldBy: async (_cwd, held) => held === id(),
  heldByAny: async () => false,
  ...(holderStatus && { holderStatus }),
});

describe("settings and token lifecycle", () => {
  it("writes the 0600 settings before new-session and starts the CLI with --settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-hooks-order-"));
    const settingsDir = join(dir, "settings");
    let presentAtStart = false;
    const r = recording("", (argv) => {
      if (argv.includes("new-session")) presentAtStart = existsSync(settingsDir) && readdirSync(settingsDir).some((n) => n.endsWith(".json"));
    });
    const s = setup({ run: r.run, hooksDir: settingsDir });
    const { id, token } = await created(s);
    expect(presentAtStart).toBe(true);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const file = join(settingsDir, `${id}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(settingsDir).mode & 0o777).toBe(0o700);
    const newSession = r.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.length - 1]).toContain("--settings");
    expect(newSession[newSession.length - 1]).toContain(file);
    const settings = JSON.parse(readFileSync(file, "utf8"));
    expect(settings.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: "command", async: true, timeout: 10 });
    expect(settings.hooks.PermissionRequest[0].hooks[0]).toMatchObject({ type: "http", url: `${BASE}/api/hooks/${id}/${token}`, timeout: 5 });
    expect(settings.hooks.SessionEnd[0].hooks[0]).toMatchObject({ timeout: 1 });
    // The token is persisted for a restart, never in the row the list exposes.
    expect(s.row()["hookToken"]).toBe(token);
    expect(s.mgr.list()[0]).not.toHaveProperty("hookToken");
  });

  it("a settings write failure still creates the session, with hooks degraded (C6)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-hooks-broken-"));
    writeFileSync(join(dir, "settings"), "not a directory");
    const s = setup({ hooksDir: join(dir, "settings") });
    const { id } = await created(s);
    expect(s.mgr.list().map((r) => r.id)).toContain(id);
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded")).toBe(true);
    expect(s.row()["hookToken"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reconcile fills a missing token and hooksReady re-injects with the current port and sweeps orphans", async () => {
    const s = setup({ run: aliveTmux().run });
    s.base.url = undefined; // the server has not listened yet
    s.seed([meta()]);
    await s.mgr.start();
    expect(s.row()["hookToken"]).toMatch(/^[0-9a-f]{64}$/);
    const file = s.settingsPath(String(s.row()["sessionId"]));
    expect(existsSync(file)).toBe(false); // no base before listen
    s.base.url = BASE;
    s.mgr.hooksReady();
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));
    const settings = JSON.parse(readFileSync(file, "utf8"));
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].url).toBe(`${BASE}/api/hooks/${s.row()["sessionId"]}/${s.row()["hookToken"]}`);
    // An orphan settings file (a pruned session) is removed; the shared script stays.
    writeFileSync(join(s.dir, "settings", `${NEW}.json`), "{}", { mode: 0o600 });
    s.mgr.hooksReady();
    await vi.waitFor(() => expect(existsSync(s.settingsPath(NEW))).toBe(false));
  });

  it("hooksReady before the reconcile never sweeps the records' settings (the observed restart data loss)", async () => {
    // A2 found this: the listening event fired while start() was still probing tmux; hooksReady saw an empty record map
    // and sweepSettings deleted every live session's settings file.
    const s = setup();
    const id = "11111111-2222-3333-4444-555555555555";
    s.seed([meta({ sessionId: id, hookToken: "a".repeat(64) })]);
    mkdirSync(join(s.dir, "settings"), { recursive: true, mode: 0o700 });
    writeFileSync(s.settingsPath(id), "{}", { mode: 0o600 });
    s.mgr.hooksReady();
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(s.settingsPath(id))).toBe(true);
  });

  it("prune removes the pruned session's settings file (the transcript is never touched)", async () => {
    const s = setup();
    const id = "99999999-8888-7777-6666-555555555555";
    s.seed([meta({ sessionId: id, state: "exited", exitedAt: 1 - SEVEN_DAYS, createdAt: 1 - SEVEN_DAYS })]);
    mkdirSync(join(s.dir, "settings"), { recursive: true, mode: 0o700 });
    writeFileSync(s.settingsPath(id), "{}", { mode: 0o600 });
    await s.mgr.start();
    expect(s.registry()).toEqual([]);
    expect(existsSync(s.settingsPath(id))).toBe(false);
  });
});

describe("list transcript existence", () => {
  it("refreshes after a hook adopts the transcript path or a transcript read sees the file", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const own = String(s.row()["cliSessionId"]);
    expect(s.mgr.list().find((r) => r.id === id)?.transcript).toBe(false);
    const file = writeTranscript(s.dir, own, [userText("u1", "KEEP ME")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: own, transcript_path: file, source: "startup" }));
    expect(s.mgr.list().find((r) => r.id === id)?.transcript).toBe(true);
  });

  it("SessionEnd exit and delete clear a pending activity-coalesced tui.state timer", async () => {
    const s = setup();
    const { id, token } = await created(s);
    vi.useFakeTimers();
    try {
      const states = () => s.broadcasts.filter((m) => m.type === "tui.state") as { state: string; activity?: string }[];
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
      s.mgr.hook(id, token, payload("UserPromptSubmit"));
      s.broadcasts.length = 0;
      s.mgr.hook(id, token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "echo one" } }));
      s.mgr.hook(id, token, payload("SessionEnd", { session_id: OLD, reason: "other" }));
      expect(states()).toContainEqual(expect.objectContaining({ sessionId: id, state: "exited" }));
      const afterExit = states().length;
      vi.advanceTimersByTime(100);
      expect(states()).toHaveLength(afterExit);
    } finally {
      s.mgr.close();
      vi.useRealTimers();
    }
    const d = setup();
    const second = await created(d);
    vi.useFakeTimers();
    try {
      const states = () => d.broadcasts.filter((m) => m.type === "tui.state") as { state: string }[];
      d.mgr.hook(second.id, second.token, payload("SessionStart", { session_id: OLD, source: "startup" }));
      d.mgr.hook(second.id, second.token, payload("UserPromptSubmit"));
      d.broadcasts.length = 0;
      d.mgr.hook(second.id, second.token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "echo one" } }));
      await d.mgr.delete(second.id);
      vi.advanceTimersByTime(100);
      expect(states()).toEqual([]);
    } finally {
      d.mgr.close();
      vi.useRealTimers();
    }
  });
});

describe("tui.state broadcast coalescing", () => {
  it("broadcasts state changes immediately, coalesces activity-only changes within 100ms, and still reaches unattached sessions", async () => {
    const s = setup();
    const { id, token } = await created(s);
    vi.useFakeTimers();
    try {
      const states = () =>
        s.broadcasts.filter((m) => m.type === "tui.state") as { type: "tui.state"; sessionId: string; state: string; attached?: boolean; activity?: string; hooks?: string }[];
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
      s.mgr.hook(id, token, payload("UserPromptSubmit"));
      s.broadcasts.length = 0;
      s.mgr.hook(id, token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "echo one" } }));
      s.mgr.hook(id, token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "echo two" } }));
      s.mgr.hook(id, token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Read", tool_input: { file_path: "/x" } }));
      expect(states()).toEqual([]);
      vi.advanceTimersByTime(99);
      expect(states()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(states()).toHaveLength(1);
      expect(states()[0]).toMatchObject({ sessionId: id, state: "running", attached: false, hooks: "ok", activity: "Read: /x" });
      // A state change broadcasts at once (0 ms) and cancels a pending activity frame.
      s.broadcasts.length = 0;
      s.mgr.hook(id, token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "echo three" } }));
      s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash", tool_input: { command: "echo three" } }));
      expect(states()).toContainEqual(expect.objectContaining({ state: "needs_input" }));
      expect(states().every((f) => f.state === "needs_input")).toBe(true);
      vi.advanceTimersByTime(100);
      expect(states().filter((f) => f.state === "running")).toEqual([]);
      // Turn end (Stop -> idle) broadcasts immediately too.
      s.broadcasts.length = 0;
      s.mgr.hook(id, token, payload("Stop", { prompt_id: "p1" }));
      expect(states()).toContainEqual(expect.objectContaining({ state: "idle" }));
    } finally {
      s.mgr.close();
      vi.useRealTimers();
    }
  });
});

describe("hook-driven state", () => {
  it("SessionStart adopts the hook's Claude Session ID and marks the channel healthy", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    expect(s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "startup" }))).toBe("ok");
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW));
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "idle", activity: "started", hooks: "ok" }));
  });

  it("PermissionRequest opens only a display-only card; PostToolUse resolves it as allow", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    expect(s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch /tmp/x" } }))).toBe("ok");
    const open = s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string; tool: string; summary: string; input: unknown } };
    expect(open.card).toMatchObject({ tool: "Bash", summary: "Bash: touch /tmp/x", input: { command: "touch /tmp/x" } });
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", state: "needs_input" }));
    expect(s.mgr.list()[0]!.state).toBe("needs_input");

    s.mgr.hook(id, token, payload("PostToolUse", { tool_name: "Bash", tool_input: { command: "touch /tmp/x" }, tool_use_id: "t1" }));
    expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: open.card.cardId, decision: "allow" });
    expect(s.mgr.list()[0]!.state).toBe("running");
  });

  it("a real SessionEnd exits and closes an open card; Stop is idle and a late PreToolUse is ignored", async () => {
    const s = setup();
    const { id, token } = await created(s);
    // A real conversation: the exited row is kept (an empty one would be dropped).
    writeTranscript(s.dir, String(s.row()["cliSessionId"]), [userText("u1", "KEEP ME")]);
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash" }));
    const card = (s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string } }).card;
    s.mgr.hook(id, token, payload("SessionEnd", { session_id: String(s.row()["cliSessionId"]), reason: "other" }));
    expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: card.cardId, decision: "timeout" });
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", state: "exited" }));
    expect(s.mgr.list()[0]!.state).toBe("exited");

    const t = setup();
    const c = await created(t);
    t.mgr.hook(c.id, c.token, payload("Stop", { prompt_id: "p1" }));
    t.broadcasts.length = 0;
    t.mgr.hook(c.id, c.token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash", tool_input: { command: "late" } }));
    expect(t.broadcasts.filter((m) => m.type === "tui.state")).toEqual([]);
    expect(t.mgr.list()[0]!.state).toBe("idle");
  });

  it("a turn the CLI ended without a Stop (Esc) settles to idle from the CLI's own status, past a short grace", async () => {
    let clock = 1_000_000;
    let status: "busy" | "waiting" | "idle" | undefined = "busy";
    const s = setup({ run: aliveTmux().run, now: () => clock, cliIdleGraceMs: 100, transcript: probeOf(() => OLD, [], () => status) });
    const { id, token } = await created(s);
    expect(s.mgr.hook(id, token, payload("UserPromptSubmit"))).toBe("ok");
    expect(s.mgr.list()[0]!.state).toBe("running");

    // An idle read right after the prompt is the holder's own `busy` write still in flight: the grace holds it.
    status = "idle";
    await new Promise((r) => setTimeout(r, 1_100));
    expect(s.mgr.list()[0]!.state).toBe("running");

    // A dialog is not the prompt, and no status at all (an older CLI) is no signal either: both stay running.
    clock += 100;
    for (const next of ["waiting", undefined] as const) {
      status = next;
      await new Promise((r) => setTimeout(r, 1_100));
      expect(s.mgr.list()[0]!.state, String(next)).toBe("running");
    }

    // Esc: the CLI is back at its prompt and never sends a Stop. The next poll ends the turn.
    status = "idle";
    s.broadcasts.length = 0;
    await vi.waitFor(() => expect(s.mgr.list()[0]!.state).toBe("idle"), { timeout: 2_500 });
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", state: "idle" }));
    // The late async PreToolUse of the settled turn cannot spin the tab again.
    s.mgr.hook(id, token, payload("PreToolUse", { prompt_id: "p1", tool_name: "Bash" }));
    expect(s.mgr.list()[0]!.state).toBe("idle");
  });

  it("SessionEnd shows the row exited immediately while the 5 s grace still serves a snapshot-shaped attach", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const cli = String(s.row()["cliSessionId"]);
    writeTranscript(s.dir, cli, [userText("u1", "KEEP ME")]);
    s.broadcasts.length = 0;
    expect(s.mgr.hook(id, token, payload("SessionEnd", { session_id: cli, reason: "other" }))).toBe("ok");
    expect(s.mgr.list().find((r) => r.id === id)!.state).toBe("exited");
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "exited" }));
    // During the exit grace window an attach still gets the session's screen/geometry shape (never session_not_found).
    const attached = await s.mgr.attach(id, {}, { onOutput: () => {} });
    expect(attached).toMatchObject({ scrollback: expect.any(String), cols: 120, rows: 36, flush: expect.any(Function) });
    if (!("code" in attached)) attached.flush();
  });

  it("SessionEnd's exit grace attach does not subscribe to the live stream", { tags: ["regression"] }, async () => {
    const s = setup();
    const { id, token } = await created(s);
    const cli = String(s.row()["cliSessionId"]);
    writeTranscript(s.dir, cli, [userText("u1", "KEEP ME")]);
    expect(s.mgr.hook(id, token, payload("SessionEnd", { session_id: cli, reason: "other" }))).toBe("ok");
    expect(s.mgr.list().find((r) => r.id === id)!.state).toBe("exited");
    const frames: string[] = [];
    const attached = await s.mgr.attach(id, {}, { onOutput: (d) => frames.push(d) });
    expect(attached).toMatchObject({ scrollback: expect.any(String), cols: 120, rows: 36, flush: expect.any(Function) });
    if (!("code" in attached)) attached.flush();
    // The list says exited: a new attach must not become a live subscriber that streams future output.
    s.mgr.onFifoChunk(id, Buffer.from("late-output"));
    expect(frames).toEqual([]);
  });

  it("SubagentStop during a parent turn does not look idle or deliver a prompt (prompt gate and idle settlement agree)", { tags: ["regression"] }, async () => {
    const writes: string[] = [];
    const s = setup({
      hookBase: () => BASE,
      writeMaster: (_fd, chunk) => (writes.push(chunk.toString("utf8")), chunk.length),
    });
    const createdSession = await s.mgr.create({ cwd: REAL, name: basename(REAL) });
    const id = (createdSession as { session: { id: string } }).session.id;
    const token = String(s.row()["hookToken"]);
    expect(s.mgr.hook(id, token, payload("SessionStart", { source: "startup" }))).toBe("ok");
    expect(s.mgr.hook(id, token, payload("UserPromptSubmit"))).toBe("ok");
    expect(s.mgr.hook(id, token, payload("SubagentStop"))).toBe("ok");
    expect(s.mgr.list().find((r) => r.id === id)!.state).toBe("running");
    expect(s.mgr.sendPrompt(id, "next")).toMatchObject({ code: "session_not_idle" });
    expect(writes).toEqual([]);
    // Once the parent turn actually ends, the session is idle and a prompt is accepted again.
    expect(s.mgr.hook(id, token, payload("Stop"))).toBe("ok");
    expect(s.mgr.list().find((r) => r.id === id)!.state).toBe("idle");
    expect(s.mgr.sendPrompt(id, "next")).toBeUndefined();
    await vi.waitFor(() => expect(writes).toEqual(["next", "\r"]));
  });

  it("/clear does not exit: SessionStart source=clear adopts the new id, resets the title and signals the transcript", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("SessionEnd", { reason: "clear" }));
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(false);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "clear" }));
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW));
    expect(s.mgr.list()[0]!.state).toBe("idle");
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id }), { timeout: 500 });
  });

  it("coalesces hook-path transcript.changed into one 50 ms trailing frame per session and clears it on close", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      const { id, token } = await created(s);
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
      s.broadcasts.length = 0;
      const changes = () => s.broadcasts.filter((m) => m.type === "transcript.changed" && m.sessionId === id);
      // Three hook changes inside one 50 ms window produce no frame yet and one frame when the window ends.
      for (let i = 0; i < 3; i++) s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "clear" }));
      await vi.advanceTimersByTimeAsync(49);
      expect(changes()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(changes()).toHaveLength(1);
      // A later change opens a new window.
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "clear" }));
      await vi.advanceTimersByTimeAsync(50);
      expect(changes()).toHaveLength(2);
      // Closing the manager clears the pending timer: no frame after close.
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "clear" }));
      s.mgr.close();
      await vi.advanceTimersByTimeAsync(100);
      expect(changes()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a pending hook transcript.changed frame when the session exits", async () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      const { id, token } = await created(s);
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
      s.broadcasts.length = 0;
      const changes = () => s.broadcasts.filter((m) => m.type === "transcript.changed" && m.sessionId === id);
      s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "clear" }));
      s.mgr.hook(id, token, payload("SessionEnd", { reason: "other" }));
      await vi.advanceTimersByTimeAsync(100);
      expect(changes()).toHaveLength(0);
      expect(s.mgr.list().find((r) => r.id === id)!.state).toBe("exited");
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers a replaced conversation as previous and drift cannot pull it back", async () => {
    // A stale holder may still report the old conversation as the newest held one; once the record switched to NEW,
    // OLD belongs to its history and must not be adopted back or listed as an External row.
    const probe: TranscriptProbe = {
      newestFor: async () => OLD,
      newestHeldFor: async () => OLD,
      heldBy: async () => false,
      heldByAny: async () => false,
    };
    const s = setup({ transcript: probe, driftMs: 25, mainOf: readJsonl });
    const { id, token } = await created(s);
    const initial = String(s.row()["cliSessionId"]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }));
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "new" }));
    await vi.waitFor(() => {
      expect(s.row()["cliSessionId"]).toBe(NEW);
      expect(s.row()["previousCliSessionIds"]).toEqual([initial, OLD]);
    });
    expect([...s.mgr.conversationIds()].sort()).toEqual([initial, OLD, NEW].sort());
    await new Promise((r) => setTimeout(r, 80));
    expect(s.mgr.list()[0]!.cliSessionId).toBe(NEW);
    expect(s.row()["cliSessionId"]).toBe(NEW);
  });

  it("rejects a wrong token and an unknown session without touching state", async () => {
    const s = setup();
    const { id } = await created(s);
    expect(s.mgr.hook(id, "b".repeat(64), payload("Stop"))).toBe("unauthorized");
    expect(s.mgr.hook("00000000-0000-0000-0000-000000000000", "a".repeat(64), payload("Stop"))).toBe("not_found");
  });

  it("degrades after the health window without a hook, then a hook restores ok", async () => {
    const s = setup({ hookHealthMs: 20 });
    const { id, token } = await created(s);
    await vi.waitFor(() => expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded")).toBe(true), { timeout: 1_000 });
    // Claude has no hook-trust prompt: its degraded frames never carry the Codex-only trust flag.
    const degraded = s.broadcasts.find((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded") as Record<string, unknown>;
    expect(degraded).not.toHaveProperty("hookTrust");
    s.mgr.hook(id, token, payload("Stop"));
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "ok")).toBe(true);
  });

  it("a running session restored from the registry does not degrade while idle after a daemon restart", async () => {
    const token = "a".repeat(64);
    const s = setup({ run: aliveTmux().run, hookHealthMs: 20 });
    s.seed([meta({ hookToken: token })]);
    await s.mgr.start();
    s.mgr.hooksReady();
    await new Promise((r) => setTimeout(r, 80));
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded")).toBe(false);
    // The hook channel still works: the next event marks it healthy.
    const id = String(s.row()["sessionId"]);
    s.mgr.hook(id, token, payload("UserPromptSubmit"));
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, hooks: "ok" }));
  });
});

describe("transcript request and title", () => {
  const userText = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });

  it("serves the read-only page and derives the title from the first human prompt", async () => {
    const s = setup({ mainOf: async (ref) => readFileSync(ref.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) });
    const { id } = await created(s);
    const claude = String(s.row()["cliSessionId"]);
    const file = transcriptFile(join(s.dir, "projects"), REAL, claude);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${userText("u1", "Fix the sidebar title")}\n${JSON.stringify({ type: "assistant", uuid: "a1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }] } })}\n`, { mode: 0o600 });
    const page = await s.mgr.transcript(id);
    expect(page).toMatchObject({ parts: [expect.objectContaining({ type: "user_text" }), expect.objectContaining({ type: "assistant_text" })] });
    expect((page as { title?: string }).title).toBe("Fix the sidebar title");
    expect(s.mgr.list()[0]!.title).toBe("Fix the sidebar title");
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
    // A bad page is refused; an unknown session is session_not_found.
    expect(await s.mgr.transcript(id, { limit: 0 })).toMatchObject({ code: "bad_request" });
    expect(await s.mgr.transcript("nope")).toMatchObject({ code: "session_not_found" });
    // Claude has no context usage source: the query answers empty, and an unknown session is still session_not_found.
    expect(await s.mgr.context(id)).toEqual({});
    expect(await s.mgr.context("nope")).toMatchObject({ code: "session_not_found" });
  });

  it("reads the transcript with the incremental file reader when configured for production", async () => {
    const s = setup({ incrementalTranscripts: true });
    const { id } = await created(s);
    const own = String(s.row()["cliSessionId"]);
    const file = transcriptFile(join(s.dir, "projects"), REAL, own);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Incremental title" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    const page = await s.mgr.transcript(id);
    expect(page).toMatchObject({ parts: [expect.objectContaining({ type: "user_text" }), expect.objectContaining({ type: "assistant_text" })] });
    expect((page as { title?: string }).title).toBe("Incremental title");
    expect(s.mgr.list()[0]!.title).toBe("Incremental title");
  });
});

// Review findings (M2 review): a fresh session must never adopt an older conversation/title; hookless drift must
// invalidate the old file; the card TTL, token persistence, attached overlay and create/sweep race are manager-level.
describe("M2 review findings", () => {
  it("a fresh session never adopts an older conversation or its title from the same cwd", async () => {
    const s = setup({ transcript: probeOf(() => OLD), mainOf: readJsonl });
    // An old transcript sits in the same project folder (another conversation) and the probe claims it is newest.
    writeTranscript(s.dir, OLD, [userText("o1", "OLD CONVERSATION")]);
    const { id } = await created(s);
    const own = String(s.row()["cliSessionId"]);
    expect(own).not.toBe(OLD);
    // The expected file does not exist yet: an empty page, no adoption, no title.
    expect(await s.mgr.transcript(id)).toEqual({ parts: [], transcriptId: own });
    expect(s.row()["cliSessionId"]).toBe(own);
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    // The 1 s transcript poll must not adopt it either.
    await new Promise((r) => setTimeout(r, 1_200));
    expect(s.row()["cliSessionId"]).toBe(own);
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    // Once the CLI writes this session's own file, its title is adopted.
    writeTranscript(s.dir, own, [userText("u1", "OWN PROMPT")]);
    const page = await s.mgr.transcript(id);
    expect((page as { title?: string }).title).toBe("OWN PROMPT");
    expect(s.mgr.list()[0]!.title).toBe("OWN PROMPT");
  });

  it("a SessionStart that changes the conversation resets an adopted title until the new one names it", async () => {
    const s = setup({ mainOf: readJsonl });
    const { id, token } = await created(s);
    const first = String(s.row()["cliSessionId"]);
    writeTranscript(s.dir, first, [userText("u1", "FIRST TITLE")]);
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("FIRST TITLE");
    expect(s.mgr.list()[0]!.title).toBe("FIRST TITLE");
    const next = writeTranscript(s.dir, NEW, [userText("u2", "SECOND TITLE")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, transcript_path: next, source: "resume" }));
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW));
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL)); // the old conversation's title does not stick
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("SECOND TITLE");
    expect(s.mgr.list()[0]!.title).toBe("SECOND TITLE");
  });

  it("a hookless /clear drift clears the old path/title and broadcasts transcript.changed", async () => {
    let current = OLD;
    const floors: number[] = [];
    const s = setup({ transcript: probeOf(() => current, floors), driftMs: 25, mainOf: readJsonl });
    const { id, token } = await created(s);
    const oldFile = writeTranscript(s.dir, OLD, [userText("u1", "OLD TITLE")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, transcript_path: oldFile, source: "startup" }));
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("OLD TITLE");
    expect(s.mgr.list()[0]!.title).toBe("OLD TITLE");
    writeTranscript(s.dir, NEW, [userText("u2", "NEW TITLE")]);
    current = NEW;
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW), { timeout: 2_000 });
    // The M1 floor (createdAt - 60 s) is applied to the drift fallback.
    expect(floors.every((f) => f === 1_000_000 - 60_000)).toBe(true);
    expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id });
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    // The panel now reads the new file, not the stale path.
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("NEW TITLE");
    expect(s.mgr.list()[0]!.title).toBe("NEW TITLE");
  });

  it("a restored adopted title is reset by a hookless drift too (the flag is runtime-only)", async () => {
    // A daemon restart restores `name` but not `titleAdopted`: the drift must still recognize the title as adopted.
    const fixed = "11111111-2222-3333-4444-555555555555";
    let current = OLD;
    const s = setup({ run: aliveTmux().run, transcript: probeOf(() => current), driftMs: 25, mainOf: readJsonl });
    s.seed([meta({ sessionId: fixed, cliSessionId: OLD, name: "OLD TITLE" })]);
    writeTranscript(s.dir, OLD, [userText("o1", "OLD TITLE")]);
    await s.mgr.start();
    writeTranscript(s.dir, NEW, [userText("n1", "NEW TITLE")]);
    current = NEW;
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW), { timeout: 2_000 });
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
    expect(((await s.mgr.transcript(fixed)) as { title?: string }).title).toBe("NEW TITLE");
    expect(s.mgr.list()[0]!.title).toBe("NEW TITLE");
  });

  it("a continued-in fork moves the row to the new transcript even while its old CLI still holds the source", { tags: ["regression"] }, async () => {
    let continued = false;
    const s = setup({
      transcript: {
        newestFor: async () => OLD,
        newestHeldFor: async () => NEW,
        // The pane's CLI still holds the finalized source after the background job forked it.
        heldBy: async () => true,
        heldByAny: async () => false,
        continuedIn: async (_cwd, id) => (continued && id === OLD ? NEW : undefined),
      },
      driftMs: 25,
      mainOf: readJsonl,
    });
    const { id, token } = await created(s);
    const oldFile = writeTranscript(s.dir, OLD, [userText("u1", "OLD TITLE")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, transcript_path: oldFile, source: "startup" }));
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(OLD));
    writeTranscript(s.dir, NEW, [userText("u2", "NEW TITLE")]);
    continued = true;
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW), { timeout: 2_000 });
    expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id });
    // The panel now reads the continuation's file, not the finalized source.
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("NEW TITLE");
  });

  it("the display-only card expires after its TTL as timeout and keeps needs_input (the TUI dialog may still be open)", async () => {
    const s = setup({ cardTtlMs: 30 });
    const { id, token } = await created(s);
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch /tmp/x" } }));
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "permission.resolved", decision: "timeout" })), { timeout: 1_000 });
    expect(s.mgr.list()[0]!.state).toBe("needs_input");
  });

  it("a persisted hookToken survives a restart and the settings reuse it", async () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const token = "b".repeat(64);
    const s = setup({ run: aliveTmux().run });
    s.seed([meta({ sessionId: id, hookToken: token })]);
    await s.mgr.start();
    s.mgr.hooksReady();
    await vi.waitFor(() => expect(existsSync(s.settingsPath(id))).toBe(true));
    expect(s.row()["hookToken"]).toBe(token);
    expect(JSON.parse(readFileSync(s.settingsPath(id), "utf8")).hooks.Stop[0].hooks[0].url).toBe(`${BASE}/api/hooks/${id}/${token}`);
  });

  it("a hook-driven tui.state keeps the attached overlay while a client is attached", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const owner = {};
    await s.mgr.attach(id, owner, { onOutput: () => {} });
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("UserPromptSubmit"));
    const frames = s.broadcasts.filter((m) => m.type === "tui.state") as { attached?: boolean }[];
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.attached === true)).toBe(true);
    s.mgr.detach(id, owner);
    s.broadcasts.length = 0;
    s.mgr.hook(id, token, payload("Stop"));
    expect((s.broadcasts.find((m) => m.type === "tui.state") as { attached?: boolean } | undefined)?.attached).toBe(false);
  });

  it("the real manager and endpoint compose: 401 for a wrong token, 404 for an unknown session, 200 otherwise", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const endpoint = createHookEndpoint({ hook: (sid, t, p) => s.mgr.hook(sid, t, p), sameMachine: () => true });
    const server = createServer((req, res) => {
      if (!endpoint(req, res)) res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const status = (sid: string, t: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: `/api/hooks/${sid}/${t}`, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
          res.on("error", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end('{"hook_event_name":"Stop"}');
      });
    try {
      expect(await status(id, "c".repeat(64))).toBe(401);
      expect(await status("00000000-0000-0000-0000-000000000000", token)).toBe(404);
      expect(await status(id, token)).toBe(200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("a reconcile sweep does not delete the settings of a create still in flight", async () => {
    let first = true;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("new-session") && first) {
        first = false;
        await gate;
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const pending = s.mgr.create({ cwd: REAL, name: basename(REAL) });
    await vi.waitFor(() => expect(readdirSync(join(s.dir, "settings")).some((n) => n.endsWith(".json"))).toBe(true));
    // The registry is still empty here: a sweep that ignores in-flight creates would delete that file.
    await s.mgr.start();
    release();
    const created = await pending;
    expect(created).not.toHaveProperty("code");
    const id = (created as { session: { id: string } }).session.id;
    expect(existsSync(s.settingsPath(id))).toBe(true);
  });
});

// M3 (ticket #8, R1/R13/R15): a user title wins over the Transcript's, and delete kills tmux + clears the record,
// settings and FIFO while the Transcript stays untouched (C5).
describe("rename", () => {
  it("a user title is trimmed, persisted with its flag, and the Transcript's title never overrides it", async () => {
    const s = setup({ mainOf: readJsonl });
    const { id, token } = await created(s);
    expect(await s.mgr.rename(id, "  Release notes  ")).toBeUndefined();
    expect(s.mgr.list()[0]!.title).toBe("Release notes");
    expect(s.row()).toMatchObject({ name: "Release notes", userTitle: true });
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
    // The session's own transcript names it: adopted titles no longer apply.
    const own = String(s.row()["cliSessionId"]);
    writeTranscript(s.dir, own, [userText("u1", "PROMPT TITLE")]);
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("PROMPT TITLE");
    expect(s.mgr.list()[0]!.title).toBe("Release notes");
    // A /clear starts a new conversation: the user title survives it too.
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "clear" }));
    expect(s.mgr.list()[0]!.title).toBe("Release notes");
    expect(s.row()).toMatchObject({ name: "Release notes", userTitle: true });
  });

  it("refuses an empty, over-long or unknown target", async () => {
    const s = setup();
    const { id } = await created(s);
    expect(await s.mgr.rename(id, "   ")).toMatchObject({ code: "bad_name" });
    expect(await s.mgr.rename(id, "x".repeat(201))).toMatchObject({ code: "bad_name" });
    expect(await s.mgr.rename("00000000-0000-0000-0000-000000000000", "ok")).toMatchObject({ code: "session_not_found" });
    expect(s.mgr.list()[0]!.title).toBe(basename(REAL));
  });
});

describe("delete", () => {
  it("kills the tmux session, clears the record, settings and FIFO, and never touches the Transcript", async () => {
    const r = recording();
    const s = setup({ run: r.run, mainOf: readJsonl });
    const { id } = await created(s);
    const own = String(s.row()["cliSessionId"]);
    const transcript = writeTranscript(s.dir, own, [userText("u1", "KEEP ME")]);
    const before = readFileSync(transcript, "utf8");
    const fifo = join(s.dir, "tui", `${id}.fifo`);
    expect(existsSync(fifo)).toBe(true);
    expect(existsSync(s.settingsPath(id))).toBe(true);
    // The manager stores the runtime's `detach` callback (the fixture's live source), not the listener's own.
    let frames = 0;
    expect(await s.mgr.attach(id, {}, { onOutput: () => (frames += 1) })).toHaveProperty("scrollback");
    expect(await s.mgr.delete(id)).toBeUndefined();
    const kill = r.calls.find((c) => c.includes("kill-session"));
    expect(kill?.[kill.indexOf("-t") + 1]).toBe(tmuxNameOf(id));
    expect(s.mgr.list()).toEqual([]);
    expect(s.registry()).toEqual([]);
    expect(existsSync(fifo)).toBe(false);
    expect(existsSync(s.settingsPath(id))).toBe(false);
    // C5: the Claude Code transcript is read-only: it stays byte for byte.
    expect(readFileSync(transcript, "utf8")).toBe(before);
    // No runtime is left behind the deleted id: a FIFO chunk reaches no listener and its PTY was stopped.
    const pty = s.pty;
    s.mgr.onFifoChunk(id, Buffer.from("late\n"));
    expect(frames).toBe(0);
    expect(pty.kill).toHaveBeenCalled();
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed", deleted: id });
    expect(await s.mgr.attach(id, {}, { onOutput: () => {} })).toMatchObject({ code: "session_not_found" });
  });

  it("deletes a running session too (no stop-first rule) and refuses an unknown one", async () => {
    const s = setup();
    const { id } = await created(s);
    expect(s.mgr.list()[0]!.state).toBe("idle");
    expect(await s.mgr.delete(id)).toBeUndefined();
    expect(await s.mgr.delete(id)).toMatchObject({ code: "session_not_found" });
  });

  it("hides the deleted TUI conversation from adoption and drops the dismissal once the CLI cleans the transcript", async () => {
    const s = setup({ housekeepingMs: 20 });
    const { id } = await created(s);
    const own = String(s.row()["cliSessionId"]);
    const transcript = writeTranscript(s.dir, own, [userTextAt("u1", "KEEP ME")]);
    const before = readFileSync(transcript, "utf8");
    expect(await s.mgr.delete(id)).toBeUndefined();
    expect(s.mgr.dismissedConversationIds().has(own)).toBe(true);
    expect(readFileSync(transcript, "utf8")).toBe(before);
    expect(await s.mgr.create({ cwd: REAL, name: "back", resumeSessionId: own })).toMatchObject({ code: "session_deleted" });
    expect(await s.mgr.transcript(own, {}, REAL)).toMatchObject({ code: "session_not_found" });
    await new Promise((r) => setTimeout(r, 60));
    expect(s.mgr.dismissedConversationIds().has(own)).toBe(true);
    // The CLI's own cleanup removes the transcript: the daemon's periodic check drops the stale dismissal.
    rmSync(transcript);
    await vi.waitFor(() => expect(s.mgr.dismissedConversationIds().has(own)).toBe(false));
  });

  it("hides an external conversation on Delete, refuses adoption, and drops the dismissal once the CLI cleans the transcript", async () => {
    const s = setup({ housekeepingMs: 20 });
    const ext = "eeeeeeee-1111-2222-3333-444444444444";
    const transcript = writeTranscript(s.dir, ext, [userTextAt("u1", "external prompt")]);
    const before = readFileSync(transcript, "utf8");
    expect(await s.mgr.delete(ext)).toBeUndefined();
    expect(s.mgr.dismissedConversationIds().has(ext)).toBe(true);
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed", deleted: ext });
    expect(readFileSync(transcript, "utf8")).toBe(before);
    expect(await s.mgr.create({ cwd: REAL, name: "adopt", resumeSessionId: ext })).toMatchObject({ code: "session_deleted" });
    expect(await s.mgr.transcript(ext, {}, REAL)).toMatchObject({ code: "session_not_found" });
    rmSync(transcript);
    await vi.waitFor(() => expect(s.mgr.dismissedConversationIds().has(ext)).toBe(false));
  });

  it("housekeeping drops an exited TUI record once the CLI removes its transcript", async () => {
    const s = setup({ housekeepingMs: 20 });
    const { id } = await created(s);
    const own = String(s.row()["cliSessionId"]);
    const transcript = writeTranscript(s.dir, own, [userTextAt("u1", "conversation")]);
    await s.mgr.closeSession(id);
    expect(s.mgr.list().find((r) => r.id === id)?.state).toBe("exited");
    rmSync(transcript);
    await vi.waitFor(() => expect(s.mgr.list().some((r) => r.id === id)).toBe(false));
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed", deleted: id });
  });

  it("persists dismissed conversations across a manager restart until the CLI removes the transcript", async () => {
    const s = setup({ housekeepingMs: 20 });
    const ext = "dddddddd-1111-2222-3333-444444444444";
    const transcript = writeTranscript(s.dir, ext, [userTextAt("u1", "external prompt")]);
    expect(await s.mgr.delete(ext)).toBeUndefined();
    s.mgr.close();
    const later = setup({ stateDir: s.dir, housekeepingMs: 20 });
    await later.mgr.start();
    expect(later.mgr.dismissedConversationIds().has(ext)).toBe(true);
    rmSync(transcript);
    await vi.waitFor(() => expect(later.mgr.dismissedConversationIds().has(ext)).toBe(false));
  });

  it("a failed tmux kill keeps a live session: still attachable, still polled, settings kept (review MUST-FIX 1)", async () => {
    let dead = false;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("kill-session")) return { status: 1, stdout: "", stderr: "boom" };
      if (argv.includes("display-message")) return { status: 0, stdout: dead ? "120 36 1 0" : `120 36 0  ${REAL} claude\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    const { id } = await created(s);
    // A real conversation: the poll's later exit keeps the row (an empty one would be dropped).
    writeTranscript(s.dir, String(s.row()["cliSessionId"]), [userText("u1", "KEEP ME")]);
    let frames = 0;
    const attached = await s.mgr.attach(id, {}, { onOutput: () => (frames += 1) });
    expect(attached).toHaveProperty("scrollback");
    if (!("code" in attached)) attached.flush();
    expect(await s.mgr.delete(id)).toMatchObject({ code: "delete_failed" });
    expect(s.mgr.list()[0]!.id).toBe(id);
    expect(s.mgr.list()[0]!.state).toBe("idle");
    expect(existsSync(s.settingsPath(id))).toBe(true);
    // The runtime was never dropped: the Attach PTY streams and a new tab can still attach (no zombie row).
    s.mgr.onFifoChunk(id, Buffer.from("live\n"));
    expect(frames).toBe(1);
    expect(await s.mgr.attach(id, {}, { onOutput: () => {} })).toHaveProperty("scrollback");
    // Its poll still observes the pane: a dead pane marks it exited (the row is not left running forever).
    dead = true;
    await vi.waitFor(() => expect(s.mgr.list()[0]!.state).toBe("exited"), { timeout: 5_000, interval: 100 });
  });

  it("a cleanup failure after the kill does not fail or half-apply the delete: record, settings and FIFO go (review SHOULD-FIX 3)", async () => {
    const s = setup();
    const { id } = await created(s);
    // Both cleanup paths now throw: a non-empty folder where the FIFO and the settings file were (removeSettings'
    // rmSync is non-recursive). The delete must still drop the record first and succeed (best-effort cleanup).
    const fifo = join(s.dir, "tui", `${id}.fifo`);
    rmSync(fifo, { force: true });
    mkdirSync(fifo, { recursive: true });
    writeFileSync(join(fifo, "x"), "x");
    const settings = s.settingsPath(id);
    rmSync(settings, { force: true });
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "x"), "x");
    expect(await s.mgr.delete(id)).toBeUndefined();
    expect(s.mgr.list()).toEqual([]);
    expect(s.registry()).toEqual([]);
    expect(existsSync(settings)).toBe(true); // cleanup could not remove it; the delete still applied
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed", deleted: id });
  });

  it("a lifecycle action during an in-flight restart queues and runs after it (GH-17)", async () => {
    const ID = "11111111-2222-3333-4444-555555555555";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let restarting = false;
    let newSessionEntered!: () => void;
    const entered = new Promise<void>((r) => (newSessionEntered = r));
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      // new-session of the restart stalls until the queued delete is asked.
      if (argv.includes("new-session") && restarting) {
        newSessionEntered();
        await gate;
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({ run });
    s.seed([{ sessionId: ID, cliSessionId: NEW, name: "demo", cwd: REAL, createdAt: 1_000, state: "exited", exitedAt: 2_000 }]);
    writeTranscript(s.dir, NEW, [userText("u1", "RESUME ME")]); // a resumable conversation
    await s.mgr.start();
    restarting = true;
    const restart = s.mgr.restart(ID);
    await entered;
    let deleteSettled = false;
    const deleting = s.mgr.delete(ID);
    deleting.then(() => (deleteSettled = true));
    await Promise.resolve();
    await Promise.resolve();
    // The same-key delete waits behind the restart instead of racing it.
    expect(deleteSettled).toBe(false);
    release();
    const outcome = await restart;
    expect(outcome).toMatchObject({ session: { id: ID, state: "idle" } });
    expect(s.mgr.list().map((r) => r.id)).toEqual([ID]);
    // The queued delete then removes the restarted record: no restart path can resurrect it.
    expect(await deleting).toBeUndefined();
    expect(s.mgr.list()).toEqual([]);
    expect(s.registry()).toEqual([]);
    expect(existsSync(join(s.dir, "tui", `${ID}.fifo`))).toBe(false);
  });
});

describe("the prompt state", () => {
  const stateOf = (m: TuiManager, id: string) => m.list().find((r) => r.id === id)?.state;

  it("a fresh runtime is idle at its prompt (no spinner while a session starts)", async () => {
    const s = setup({ idleAfterMs: 25 });
    const { id } = await created(s);
    expect(stateOf(s.mgr, id)).toBe("idle");
  });

  it("a late SessionStart leaves the pane idle; it never turns a prompt into running", async () => {
    const s = setup({ idleAfterMs: 25 });
    const { id, token } = await created(s);
    expect(s.mgr.hook(id, token, payload("SessionStart", { source: "startup" }))).toBe("ok");
    expect(stateOf(s.mgr, id)).toBe("idle");
  });

  it("a prompt makes the session running and the fallback never cuts a turn short", async () => {
    const s = setup({ idleAfterMs: 25 });
    const { id, token } = await created(s);
    s.mgr.hook(id, token, payload("SessionStart", { source: "startup" }));
    s.mgr.hook(id, token, payload("UserPromptSubmit"));
    expect(stateOf(s.mgr, id)).toBe("running");
    await new Promise((r) => setTimeout(r, 80));
    expect(stateOf(s.mgr, id)).toBe("running");
  });

  it("a late SessionStart during a turn does not hide the turn", async () => {
    const s = setup({ idleAfterMs: 25 });
    const { id, token } = await created(s);
    s.mgr.hook(id, token, payload("UserPromptSubmit"));
    s.mgr.hook(id, token, payload("SessionStart", { source: "startup" }));
    expect(stateOf(s.mgr, id)).toBe("running");
  });
});

describe("an external TUI row's transcript", () => {
  it("reads the transcript from the row's cwd when no agent-deck record exists", async () => {
    const s = setup({ mainOf: readJsonl });
    const ext = "eeeeeeee-1111-2222-3333-444444444444";
    writeTranscript(s.dir, ext, [userText("u1", "hello from a terminal")]);
    const page = await s.mgr.transcript(ext, {}, REAL);
    expect(page).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text" })]) });
    // Without a cwd there is nothing to find (an unknown TUI session).
    expect(await s.mgr.transcript(ext, {})).toMatchObject({ code: "session_not_found" });
  });
});

// Title provenance regression: a transcript's AI-generated title is not a user title. Continue in TUI carries the
// transcript's derived title, never freezes it, and /clear re-derives from the new conversation. A legacy row whose
// userTitle was frozen from an AI title is repaired at startup, while a genuine custom title keeps userTitle.
describe("title provenance", { tags: ["regression"] }, () => {
  const EXT = "eeeeeeee-1111-2222-3333-444444444444";
  const NEXT = "ffffffff-1111-2222-3333-444444444444";
  const AI_ROW = (title: string) => JSON.stringify({ type: "ai-title", aiTitle: title });
  const CUSTOM_ROW = (title: string) => JSON.stringify({ type: "custom-title", customTitle: title });

  it("a Continue in TUI adoption of an AI-titled conversation is not frozen as a user title across /clear", async () => {
    const s = setup({ mainOf: readJsonl });
    writeTranscript(s.dir, EXT, [userText("u1", "old conversation prompt"), AI_ROW("Old AI title")]);
    const created = await s.mgr.create({ cwd: REAL, name: "Old AI title", resumeSessionId: EXT });
    expect(created).toHaveProperty("session");
    const id = (created as { session: { id: string } }).session.id;
    expect(s.mgr.list().find((r) => r.id === id)?.title).toBe("Old AI title");
    expect(s.row()).not.toHaveProperty("userTitle");

    // /clear moves the pane to a new conversation: the old conversation's title must not stick.
    const token = String(s.row()["hookToken"]);
    const file = writeTranscript(s.dir, NEXT, [userText("n1", "new conversation prompt"), AI_ROW("New AI title")]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEXT, transcript_path: file, source: "clear" }));
    expect(s.mgr.list().find((r) => r.id === id)?.title).toBe(basename(REAL));
    expect(((await s.mgr.transcript(id)) as { title?: string }).title).toBe("New AI title");
    expect(s.mgr.list().find((r) => r.id === id)?.title).toBe("New AI title");
    expect(s.row()).not.toHaveProperty("userTitle");

    // The old conversation stays readable as an external row with its own AI title.
    expect(((await s.mgr.transcript(EXT, {}, REAL)) as { title?: string }).title).toBe("Old AI title");
  });

  it("repairs a legacy userTitle frozen from an AI title, keeping genuine custom titles", async () => {
    const s = setup({ mainOf: readJsonl });
    const A1 = "aaaaaaaa-1111-2222-3333-444444444444";
    const OLD = "bbbbbbbb-1111-2222-3333-444444444444";
    const A2 = "cccccccc-1111-2222-3333-444444444444";
    const S1 = "11111111-2222-3333-4444-555555555555";
    const S2 = "22222222-3333-4444-5555-666666666666";
    const row = (uuid: string, sessionId: string, content: string) => JSON.stringify({ type: "user", uuid, cwd: REAL, sessionId, message: { role: "user", content } });
    writeTranscript(s.dir, A1, [row("u1", A1, "first prompt"), AI_ROW("New AI title")]);
    writeTranscript(s.dir, OLD, [row("u2", OLD, "old prompt"), AI_ROW("Old frozen title")]);
    writeTranscript(s.dir, A2, [row("u3", A2, "custom prompt"), CUSTOM_ROW("Custom title")]);
    s.seed([
      meta({ sessionId: S1, cliSessionId: A1, name: "Old frozen title", userTitle: true }),
      meta({ sessionId: S2, cliSessionId: A2, name: "Custom title", userTitle: true }),
    ]);
    await s.mgr.start();
    const rows = s.registry();
    expect(rows.find((r) => r.sessionId === S1)).toMatchObject({ cliSessionId: A1, name: "New AI title" });
    expect(rows.find((r) => r.sessionId === S1)).not.toHaveProperty("userTitle");
    expect(rows.find((r) => r.sessionId === S2)).toMatchObject({ cliSessionId: A2, name: "Custom title", userTitle: true });
  });
});

describe("tui.create prompt delivery and workflow metadata (ADR-0046)", () => {
  const flushWrites = () => {
    const writes: string[] = [];
    const writeMaster = (_fd: number, chunk: Buffer) => (writes.push(chunk.toString("utf8")), chunk.length);
    return { writes, writeMaster };
  };

  it("waits for SessionStart readiness, holds the prompt while a dialog blocks, then delivers it once at an idle prompt", async () => {
    const { writes, writeMaster } = flushWrites();
    const s = setup({ writeMaster, hookBase: () => BASE });
    const created = await s.mgr.create({ cwd: REAL, name: "to-tickets #125", prompt: "/to-tickets #125" });
    const id = (created as { session: { id: string } }).session.id;
    expect(s.mgr.list()[0]).toMatchObject({ id, title: "to-tickets #125", state: "idle" });
    expect(writes).toEqual([]);
    // Initial idle is not readiness: Stop/Notification do not deliver the queued prompt.
    expect(s.mgr.hook(id, s.row()["hookToken"] as string, payload("Stop"))).toBe("ok");
    expect(writes).toEqual([]);
    // A blocking dialog (permission/trust) before readiness: still nothing written.
    expect(s.mgr.hook(id, s.row()["hookToken"] as string, payload("PermissionRequest", { tool_name: "Bash" }))).toBe("ok");
    expect(s.mgr.list()[0]!.state).toBe("needs_input");
    expect(writes).toEqual([]);
    // SessionStart is the readiness signal, but the open dialog keeps the base state running: no write yet.
    expect(s.mgr.hook(id, s.row()["hookToken"] as string, payload("SessionStart", { session_id: OLD, source: "startup" }))).toBe("ok");
    expect(writes).toEqual([]);
    // Once the user resolves the dialog and the CLI sits idle at its prompt, the prompt is typed once with Enter.
    expect(s.mgr.hook(id, s.row()["hookToken"] as string, payload("Stop"))).toBe("ok");
    expect(s.mgr.list()[0]!.state).toBe("idle");
    await vi.waitFor(() => expect(writes).toEqual(["/to-tickets #125", "\r"]));
    // Later Stop/Notification events do not deliver it again.
    s.mgr.hook(id, s.row()["hookToken"] as string, payload("Stop"));
    s.mgr.hook(id, s.row()["hookToken"] as string, payload("Notification", { notification_type: "idle_prompt" }));
    await vi.waitFor(() => expect(writes).toEqual(["/to-tickets #125", "\r"]));
  });

  it("sends a same-session prompt only when the Session is running and ready-idle, and refuses busy, not-ready or exited Sessions", async () => {
    const { writes, writeMaster } = flushWrites();
    const s = setup({ writeMaster, hookBase: () => BASE });
    const created = await s.mgr.create({ cwd: REAL, name: "Login Flow" });
    const id = (created as { session: { id: string } }).session.id;
    const token = String(s.row()["hookToken"]);
    // Fresh idle is not readiness yet: nothing may be typed into a startup/trust dialog.
    expect(s.mgr.sendPrompt(id, "publish notes")).toMatchObject({ code: "session_not_idle" });
    expect(writes).toEqual([]);
    // SessionStart marks the CLI ready; at its idle prompt a same-session prompt is written once with Enter.
    expect(s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }))).toBe("ok");
    expect(s.mgr.sendPrompt(id, "publish notes")).toBeUndefined();
    await vi.waitFor(() => expect(writes).toEqual(["publish notes", "\r"]));
    // A permission card / needs_input refuses the prompt.
    expect(s.mgr.hook(id, token, payload("PermissionRequest", { tool_name: "Bash" }))).toBe("ok");
    expect(s.mgr.list()[0]!.state).toBe("needs_input");
    expect(s.mgr.sendPrompt(id, "again")).toMatchObject({ code: "session_not_idle" });
    await vi.waitFor(() => expect(writes).toEqual(["publish notes", "\r"]));
    expect(s.mgr.hook(id, token, payload("Stop"))).toBe("ok");
    expect(s.mgr.list()[0]!.state).toBe("idle");
    // A running turn refuses the prompt too.
    expect(s.mgr.hook(id, token, payload("UserPromptSubmit"))).toBe("ok");
    expect(s.mgr.list()[0]!.state).toBe("running");
    expect(s.mgr.sendPrompt(id, "again")).toMatchObject({ code: "session_not_idle" });
    await vi.waitFor(() => expect(writes).toEqual(["publish notes", "\r"]));
    // An exited Session and an unknown id have explicit errors; bad prompts are rejected before touching the terminal.
    expect(await s.mgr.closeSession(id)).toMatchObject({ session: { state: "exited" } });
    expect(s.mgr.sendPrompt(id, "again")).toMatchObject({ code: "not_running" });
    expect(s.mgr.sendPrompt("00000000-0000-0000-0000-000000000000", "again")).toMatchObject({ code: "session_not_found" });
    expect(s.mgr.sendPrompt(id, "")).toMatchObject({ code: "bad_request" });
  });

  it("writes prompt text and Enter in separate PTY writes so Claude never inserts a trailing newline", async () => {
    const { writes, writeMaster } = flushWrites();
    const s = setup({ writeMaster, promptEnterDelayMs: 40, hookBase: () => BASE });
    const created = await s.mgr.create({ cwd: REAL, name: "Prompt" });
    const id = (created as { session: { id: string } }).session.id;
    s.mgr.hook(id, String(s.row()["hookToken"]), payload("SessionStart", { session_id: OLD, source: "startup" }));
    expect(s.mgr.sendPrompt(id, "  do\nthe  thing\r")).toBeUndefined();
    expect(writes).toEqual(["do the thing"]);
    await new Promise((r) => setTimeout(r, 80));
    expect(writes).toEqual(["do the thing", "\r"]);
  });

  it("reports input_backlog when a same-session prompt cannot be written yet", async () => {
    const writes: string[] = [];
    const writeMaster = (_fd: number, _chunk: Buffer) => 0;
    const s = setup({ writeMaster, hookBase: () => BASE });
    const created = await s.mgr.create({ cwd: REAL, name: "Login Flow" });
    const id = (created as { session: { id: string } }).session.id;
    const token = String(s.row()["hookToken"]);
    expect(s.mgr.hook(id, token, payload("SessionStart", { session_id: OLD, source: "startup" }))).toBe("ok");
    // Fill the Attach PTY queue to its 1 MiB cap: the same-session prompt surfaces input_backlog instead of dropping it.
    const big = "x".repeat(1_048_570);
    expect(s.mgr.terminal(`tui:${id}`)!.write(big)).toBeUndefined();
    expect(s.mgr.sendPrompt(id, "publish notes")).toMatchObject({ code: "input_backlog" });
    expect(writes).toEqual([]);
  });

  it("retries a prompt write after input_backlog until the terminal queue drains", async () => {
    const writes: string[] = [];
    let drain = false;
    const writeMaster = (_fd: number, chunk: Buffer) => {
      if (!drain) return 0;
      writes.push(chunk.toString("utf8"));
      return chunk.length;
    };
    const s = setup({ writeMaster, promptRetryMs: 80, hookBase: () => BASE });
    const created = await s.mgr.create({ cwd: REAL, name: "to-tickets #125", prompt: "/to-tickets #125" });
    const id = (created as { session: { id: string } }).session.id;
    // Fill the Attach PTY queue to the 1 MiB cap: the prompt's write is refused with input_backlog.
    const big = "x".repeat(1_048_570);
    expect(s.mgr.terminal(`tui:${id}`)!.write(big)).toBeUndefined();
    expect(s.mgr.hook(id, s.row()["hookToken"] as string, payload("SessionStart", { session_id: OLD, source: "startup" }))).toBe("ok");
    // Nothing delivered yet (backlogged); the prompt stays pending and is retried after the queue drains.
    expect(writes.filter((w) => w.includes("/to-tickets #125"))).toEqual([]);
    drain = true;
    await vi.waitFor(() => expect(writes.join("")).toContain("/to-tickets #125\r"), { timeout: 2_000 });
    expect(writes.slice(-2)).toEqual(["/to-tickets #125", "\r"]);
  });

  it("persists workflow metadata on the Session record, survives restart and disappears with the Session", async () => {
    const s = setup();
    const { id } = await created(s);
    const meta = {
      action: "to-tickets" as const,
      stage: "to-tickets" as const,
      target: { kind: "spec" as const, key: "scratch:login-flow" },
      targetKey: "scratch:login-flow",
      expected: "new-ticket" as const,
      baseline: { ticketIds: ["login-flow/01"] },
      startedAt: 1_000,
    };
    expect(s.mgr.setWorkflow(id, meta)).toBe(true);
    expect(s.mgr.setWorkflow("00000000-0000-0000-0000-000000000000", meta)).toBe(false);
    expect(s.row()["workflow"]).toEqual(meta);
    expect(s.mgr.list()[0]!.workflow).toEqual({ action: "to-tickets", target: meta.target, targetKey: meta.targetKey, expected: "new-ticket" });
    expect(s.mgr.workflowRuns()).toEqual([{ sessionId: id, cwd: REAL, workflow: meta }]);

    // A restarted daemon restores the metadata from the registry and rebuilds the monitor view.
    s.mgr.close();
    const liveRun: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("list-sessions")) return { status: 0, stdout: `${tmuxNameOf(id)}\n`, stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: `0  ${REAL} claude\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const restarted = setup({ stateDir: s.dir, run: liveRun });
    await restarted.mgr.start();
    expect(restarted.mgr.workflowRuns()).toEqual([{ sessionId: id, cwd: REAL, workflow: meta }]);
    expect(restarted.mgr.list().find((r) => r.id === id)?.workflow).toEqual({ action: "to-tickets", target: meta.target, targetKey: meta.targetKey, expected: "new-ticket" });

    // Deleting the Session removes its run metadata.
    expect(await restarted.mgr.delete(id)).toBeUndefined();
    expect(restarted.mgr.workflowRuns()).toEqual([]);
    expect(restarted.mgr.list()).toEqual([]);
  });

  it("keeps an exited Workflow Session row (and its metadata) even when it produced no transcript", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-workflow-empty-"));
    const s = setup({ projectsDir, hookBase: () => BASE });
    const { id } = await created(s);
    s.mgr.setWorkflow(id, { action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" }, targetKey: "scratch:login-flow", expected: "new-ticket" });
    expect(await s.mgr.closeSession(id)).toMatchObject({ session: { id, state: "exited" } });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.mgr.list()).toContainEqual(expect.objectContaining({ id, state: "exited", workflow: expect.objectContaining({ action: "to-tickets" }) }));
    expect(s.mgr.workflowRuns()).toHaveLength(1);
  });
});

describe("registry commit modes and bounded previous conversations", () => {
  it("coalesces non-critical hook metadata inside the 100ms window instead of writing synchronously in the hook", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const initial = String(s.row()["cliSessionId"]);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "startup" }));
    // The in-memory row switched immediately; the disk row is still the previous snapshot inside the coalescing window.
    expect(s.mgr.list().find((r) => r.id === id)?.cliSessionId).toBe(NEW);
    expect(s.row()["cliSessionId"]).toBe(initial);
    await vi.waitFor(() => expect(s.row()["cliSessionId"]).toBe(NEW));
  });

  it("graceful close flushes pending non-critical metadata", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "startup" }));
    expect(s.row()["cliSessionId"]).not.toBe(NEW);
    s.mgr.close();
    expect(s.row()["cliSessionId"]).toBe(NEW);
  });

  it("a structural operation flushes pending metadata and is on disk before it resolves", async () => {
    const s = setup();
    const { id, token } = await created(s);
    s.mgr.hook(id, token, payload("SessionStart", { session_id: NEW, source: "startup" }));
    expect(s.row()["cliSessionId"]).not.toBe(NEW);
    const closed = await s.mgr.closeSession(id);
    expect(closed).toMatchObject({ session: { id, state: "exited" } });
    expect(s.row()).toMatchObject({ sessionId: id, cliSessionId: NEW, state: "exited" });
  });

  it("caps previousCliSessionIds at the last 512 complete ids across switches, persistence and restart", async () => {
    const s = setup();
    const { id, token } = await created(s);
    const initial = String(s.row()["cliSessionId"]);
    const ids = Array.from({ length: 520 }, (_, i) => `${(i + 1).toString(16).padStart(8, "0")}-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`);
    for (const next of ids) expect(s.mgr.hook(id, token, payload("SessionStart", { session_id: next, source: "new" }))).toBe("ok");
    const expected = [initial, ...ids.slice(0, -1)].slice(-512);
    expect(expected).toHaveLength(512);
    expect(s.mgr.list().find((r) => r.id === id)?.cliSessionId).toBe(ids[519]);
    const owned = s.mgr.conversationIds();
    expect(owned.has(ids[519])).toBe(true);
    expect(owned.has(expected[0]!)).toBe(true);
    expect(owned.has(expected[511]!)).toBe(true);
    expect(owned.has(initial)).toBe(false);
    expect(owned.size).toBe(513);
    // Ownership conflict detection still refuses a conversation inside the 512 window.
    expect(await s.mgr.create({ cwd: REAL, name: "dup", resumeSessionId: expected[0]! })).toMatchObject({ code: "session_owned" });

    // Graceful shutdown flushes the capped array; a restarted manager restores it from disk.
    writeTranscript(s.dir, ids[519]!, [userText("u1", "KEEP ME")]);
    s.mgr.close();
    expect(s.row()["previousCliSessionIds"]).toEqual(expected);
    const restarted = setup({
      stateDir: s.dir,
      run: async (argv) => (argv[1] === "-V" ? { status: 0, stdout: "tmux 3.4\n", stderr: "" } : { status: 0, stdout: "", stderr: "" }),
    });
    await restarted.mgr.start();
    expect(restarted.mgr.list().find((r) => r.id === id)?.cliSessionId).toBe(ids[519]);
    const restored = restarted.mgr.conversationIds();
    expect(restored.size).toBe(513);
    for (const prev of [expected[0]!, expected[511]!]) expect(restored.has(prev)).toBe(true);
    expect(restored.has(initial)).toBe(false);
  });
});
