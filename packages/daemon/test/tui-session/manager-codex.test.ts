// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliAdapter } from "../../src/cli/adapter.ts";
import { createClaudeAdapter } from "../../src/cli/claude.ts";
import { createCodexAdapter } from "../../src/cli/codex.ts";
import { CODEX_MISSING_HINT } from "../../src/codex-bin.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import { tmuxNameOf } from "../../src/tui-session/reconcile.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";

// Codex TUI Sessions through the real manager (GH-51): adapter registry selection and defaults, preflight failures
// that never break Claude, late CLI Session ID discovery from lock/rollout files, /clear adoption, lifecycle
// create/attach/input/resize/output/close/rename/delete/restart and daemon-restart reconcile (fake tmux/PTY, no codex).

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const ID2 = "bbbbbbbb-1111-2222-3333-444444444444";
const CHILD = "cccccccc-1111-2222-3333-444444444444";
const REC = "dddddddd-1111-2222-3333-444444444444";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const f of closers.splice(0)) f();
});

const setup = (o: {
  codexBin?: string;
  version?: string;
  features?: string;
  defaultCli?: TuiManagerOptions["defaultCli"];
  tmuxSessions?: string[];
  seed?: unknown;
} = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-codex-"));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tui-codex-cwd-")));
  const cwdB = realpathSync(mkdtempSync(join(tmpdir(), "tui-codex-b-")));
  const codexHome = join(dir, "codex-home");
  const projectsDir = join(dir, "projects");
  const claudeDir = join(dir, "claude");
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  mkdirSync(join(codexHome, "thread-writer-locks"), { recursive: true });
  const broadcasts: ServerMessage[] = [];
  const tmuxCalls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    tmuxCalls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: (o.tmuxSessions ?? []).join("\n") + (o.tmuxSessions?.length ? "\n" : ""), stderr: "" };
    if (argv.includes("display-message")) return { status: 0, stdout: `0  ${cwd} codex\n`, stderr: "" };
    if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const claude: CliAdapter = createClaudeAdapter({
    projectsDir,
    claudeDir,
    claudeBin: () => process.execPath,
    versionRun: async () => ({ status: 0, stdout: "2.1.285 (Claude Code)\n", stderr: "" }),
  });
  const codex: CliAdapter = createCodexAdapter({
    codexHome,
    codexBin: () => o.codexBin ?? process.execPath,
    versionRun: async () => ({ status: 0, stdout: `${o.version ?? "codex-cli 0.179.0"}\n`, stderr: "" }),
    featuresRun: async () => ({ status: 0, stdout: o.features ?? "hooks stable true\n", stderr: "" }),
  });
  const manager = createTuiManager({
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    clis: [claude, codex],
    defaultCli: o.defaultCli ?? "codex",
    allowed: (p) => (p === cwd || p === cwdB ? p : undefined),
    run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: () => 0,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    hookBase: () => "http://127.0.0.1:4401",
    hooksDir: join(dir, "hooks"),
    driftMs: 60_000,
    transcriptPollMs: 15,
    now: () => 1_000_000,
  });
  const registry = join(dir, "tui-sessions.json");
  if (o.seed !== undefined) writeFileSync(registry, JSON.stringify(o.seed), { mode: 0o600 });
  const writeLock = (id: string) => writeFileSync(join(codexHome, "thread-writer-locks", `${id}.lock`), "");
  const writeRollout = (id: string, opts: { cwd?: string; child?: boolean; mtime?: number; prompt?: string } = {}) => {
    const day = join(codexHome, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-18T00-00-00-${id}-${Math.random().toString(16).slice(2)}.jsonl`);
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id, cwd: opts.cwd ?? cwd, thread_source: opts.child ? "subagent" : "user", source: "cli" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: opts.prompt ?? "hello" }] } } }),
      ].join("\n") + "\n",
    );
    if (opts.mtime !== undefined) utimesSync(file, opts.mtime / 1000, opts.mtime / 1000);
    return file;
  };
  const newSessionCmds = () => tmuxCalls.filter((c) => c.includes("new-session")).map((c) => c[c.length - 1] ?? "");
  const registryRows = () => JSON.parse(readFileSync(registry, "utf8")).sessions as { cli?: string; cliSessionId: string; sessionId: string; state: string }[];
  const close = () => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cwdB, { recursive: true, force: true });
  };
  closers.push(close);
  return { manager, cwd, cwdB, dir, codexHome, codex, claude, registry, broadcasts, tmuxCalls, newSessionCmds, registryRows, writeLock, writeRollout, close };
};

const createdSession = (r: unknown) => (r as { session: { id: string; cli?: string; cliSessionId?: string; state: string; capabilities?: Record<string, unknown>; terminalId?: string } }).session;

describe("CLI adapter selection and defaults", () => {
  it("uses the resolved default CLI when tui.create omits cli, and the explicit adapter otherwise", async () => {
    const s = setup({ defaultCli: "codex" });
    const codex = await s.manager.create({ cwd: s.cwd, name: "default-codex" });
    const cs = createdSession(codex);
    expect(cs).toMatchObject({ cli: "codex", state: "idle", terminalId: expect.stringMatching(/^tui:/) });
    expect(cs.capabilities).toEqual(s.codex.capabilities);
    expect(s.newSessionCmds()[0]).toContain(process.execPath);
    expect(s.newSessionCmds()[0]).not.toContain(" resume ");
    expect(s.newSessionCmds()[0]).not.toContain("--session-id");

    const claude = await s.manager.create({ cwd: s.cwd, name: "explicit-claude", cli: "claude" });
    expect(createdSession(claude).cli).toBe("claude");
    expect(s.newSessionCmds()[1]).toContain("--session-id");
  });

  it("resolves the default per cwd (global setting / Project override resolver) and honors an explicit CLI choice", async () => {
    let s!: ReturnType<typeof setup>;
    s = setup({ defaultCli: (cwd) => (cwd === s.cwdB ? "codex" : "claude") });
    const fromB = createdSession(await s.manager.create({ cwd: s.cwdB, name: "default-codex" }));
    expect(fromB.cli).toBe("codex");
    const fromA = createdSession(await s.manager.create({ cwd: s.cwd, name: "default-claude" }));
    expect(fromA.cli).toBe("claude");
    const explicit = createdSession(await s.manager.create({ cwd: s.cwd, name: "explicit-codex", cli: "codex" }));
    expect(explicit.cli).toBe("codex");
    expect(s.newSessionCmds()[0]).not.toContain("--session-id");
    expect(s.newSessionCmds()[1]).toContain("--session-id");
    expect(s.newSessionCmds()[2]).not.toContain("--session-id");
  });

  it("a missing or unsupported Codex CLI refuses only Codex creation and leaves Claude working", async () => {
    const missing = setup({ codexBin: join(tmpdir(), "no-such-codex-binary") });
    const refused = await missing.manager.create({ cwd: missing.cwd, name: "codex", cli: "codex" });
    expect(refused).toMatchObject({ code: "codex_missing", message: expect.stringContaining(CODEX_MISSING_HINT) });
    expect(missing.newSessionCmds()).toEqual([]);
    expect(createdSession(await missing.manager.create({ cwd: missing.cwd, name: "claude", cli: "claude" })).cli).toBe("claude");
    expect(missing.newSessionCmds()).toHaveLength(1);

    const old = setup({ defaultCli: "codex", version: "codex-cli 0.178.0" });
    expect(await old.manager.create({ cwd: old.cwd, name: "old" })).toMatchObject({ code: "codex_version_unsupported" });
    expect(old.newSessionCmds()).toEqual([]);
    expect(createdSession(await old.manager.create({ cwd: old.cwd, name: "claude", cli: "claude" })).cli).toBe("claude");

    const noHooks = setup({ defaultCli: "codex", features: "hooks stable false\n" });
    expect(await noHooks.manager.create({ cwd: noHooks.cwd, name: "hooks" })).toMatchObject({ code: "codex_hooks_unsupported" });
    expect(noHooks.newSessionCmds()).toEqual([]);
  });
});

describe("Codex Session lifecycle and discovery", () => {
  it("creates a Codex session whose hook channel is non-blocking, discovers its CLI Session ID (lock, rollout, /clear), and persists it", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: "codex" });
    const session = createdSession(created);
    expect(session.cli).toBe("codex");
    expect(session.state).toBe("idle");
    expect(session.cliSessionId).toBeTruthy();
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: session.id, state: "idle", hooks: "degraded" }));
    const first = session.cliSessionId!;

    // Lock file before the first prompt: the startup hint updates the record and the persisted registry.
    s.writeLock(ID);
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(ID));
    expect(s.registryRows().find((r) => r.sessionId === session.id)).toMatchObject({ cli: "codex", cliSessionId: ID });

    // First prompt: the rollout exists and the row sees its transcript.
    s.writeRollout(ID, { mtime: Date.now() - 2_000 });
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === session.id)?.transcript).toBe(true));

    // /clear: a new rollout (and lock) appears; the record adopts the new conversation id.
    s.writeLock(ID2);
    s.writeRollout(ID2, { mtime: Date.now(), prompt: "after clear" });
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(ID2));
    expect(s.registryRows().find((r) => r.sessionId === session.id)?.cliSessionId).toBe(ID2);
    expect(first).not.toBe(ID);
  });

  it("does not adopt rollouts that existed before create or subagent child rollouts", async () => {
    const s = setup();
    s.writeRollout(ID, { mtime: Date.now() - 2_000 });
    const created = await s.manager.create({ cwd: s.cwd, name: "snapshot" });
    const session = createdSession(created);
    s.writeRollout(CHILD, { child: true, mtime: Date.now() });
    await new Promise((r) => setTimeout(r, 80));
    expect(s.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(session.cliSessionId);
  });

  it("attaches (PTY replay/input/resize), streams Live Output, renames, closes and restarts with `codex resume -C`, then deletes", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: "codex" });
    const session = createdSession(created);
    const id = session.id;
    expect(s.manager.rename(id, "Renamed codex")).toBeUndefined();
    expect(s.manager.list().find((r) => r.id === id)?.title).toBe("Renamed codex");

    const output: string[] = [];
    const attached = await s.manager.attach(id, {}, { onOutput: (d) => output.push(d) });
    expect(attached).toMatchObject({ cols: 120, rows: 36 });
    expect(Buffer.from((attached as { scrollback: string }).scrollback, "base64").toString("utf8")).toContain("SCREEN");
    if ("flush" in attached) attached.flush();
    const term = s.manager.terminal(`tui:${id}`)!;
    expect(term.write("hello")).toBeUndefined();
    expect(term.resize(100, 40)).toBeUndefined();
    s.manager.onFifoChunk(id, Buffer.from("live codex output"));
    expect(output).toContainEqual(Buffer.from("live codex output").toString("base64"));

    s.writeRollout(ID, { mtime: Date.now() });
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(ID));
    const closed = await s.manager.closeSession(id);
    expect(closed).toMatchObject({ session: { id, state: "exited", cli: "codex" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.manager.list().find((r) => r.id === id)?.state).toBe("exited");

    const restarted = await s.manager.restart(id);
    expect(restarted).toMatchObject({ resumed: true, session: { id, cli: "codex", state: "idle" } });
    const resumeCmd = s.newSessionCmds().at(-1)!;
    expect(resumeCmd).toContain(" resume -C ");
    expect(resumeCmd).toContain(ID);
    expect(restarted && "session" in restarted && restarted.session.cliSessionId).toBe(ID);

    expect(await s.manager.delete(id)).toBeUndefined();
    expect(s.manager.list().find((r) => r.id === id)).toBeUndefined();
  });

  it("reconciles a persisted Codex row after daemon restart and restarts it by the stored CLI Session ID", async () => {
    const s = setup({
      seed: { version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: ID, name: "restored", cwd: "", createdAt: 900_000, state: "exited", exitedAt: 950_000, exitCode: 1 }] },
    });
    // The seed's cwd is fixed after temp creation: rewrite with the real cwd.
    writeFileSync(
      join(s.dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: ID, name: "restored", cwd: s.cwd, createdAt: 900_000, state: "exited", exitedAt: 950_000, exitCode: 1 }] }),
      { mode: 0o600 },
    );
    s.writeRollout(ID, { mtime: Date.now() });
    await s.manager.start();
    expect(s.manager.list().find((r) => r.id === REC)).toMatchObject({ cli: "codex", cliSessionId: ID, state: "exited" });
    const restarted = await s.manager.restart(REC);
    expect(restarted).toMatchObject({ resumed: true, session: { cli: "codex", cliSessionId: ID } });
    expect(s.newSessionCmds().at(-1)).toContain(`resume -C`);
    expect(s.newSessionCmds().at(-1)).toContain(ID);
  });

  it("keeps a live Codex row on reconcile without launching or resuming anything", async () => {
    const s = setup({ tmuxSessions: [tmuxNameOf(REC)] });
    writeFileSync(
      join(s.dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: ID, name: "live", cwd: s.cwd, createdAt: 900_000, state: "running" }] }),
      { mode: 0o600 },
    );
    s.writeRollout(ID, { mtime: Date.now() });
    await s.manager.start();
    expect(s.manager.list().find((r) => r.id === REC)).toMatchObject({ cli: "codex", cliSessionId: ID, state: "idle" });
    expect(s.newSessionCmds()).toEqual([]);
  });
});

describe("Codex read-only transcript and titles (GH-53)", () => {
  const rolloutLines = (id: string, cwd: string, prompt: string) => [
    JSON.stringify({ timestamp: "2026-12-18T11:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id, session_id: id, cwd, source: "cli", thread_source: "user" } }),
    JSON.stringify({ timestamp: "2026-12-18T11:00:01.000Z", ordinal: 1, type: "response_item", payload: { type: "message", id: "msg_u1", role: "user", content: [{ type: "input_text", text: prompt }] } }),
    JSON.stringify({ timestamp: "2026-12-18T11:00:01.000Z", ordinal: 2, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "item_u1", content: [{ type: "text", text: prompt }] } } }),
    JSON.stringify({ timestamp: "2026-12-18T11:00:02.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "call_1", arguments: JSON.stringify({ cmd: "echo hi", workdir: cwd }) } }),
    JSON.stringify({ timestamp: "2026-12-18T11:00:02.000Z", ordinal: 4, type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "call_1", command: ["/bin/bash", "-lc", "echo hi"], cwd, status: "completed", exit_code: 0, aggregated_output: "hi\n" } } }),
    JSON.stringify({ timestamp: "2026-12-18T11:00:03.000Z", ordinal: 5, type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "msg_a1", content: [{ type: "Text", text: "done" }] } } }),
    JSON.stringify({ timestamp: "2026-12-18T11:00:03.000Z", ordinal: 6, type: "response_item", payload: { type: "message", id: "msg_a1", role: "assistant", content: [{ type: "output_text", text: "done" }] } }),
  ];
  const writeRolloutAt = (codexHome: string, stamp: string, id: string, lines: string[], tail = "\n") => {
    const day = join(codexHome, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-18T${stamp}-${id}.jsonl`);
    writeFileSync(file, lines.join("\n") + tail);
    return file;
  };

  it("serves a Codex rollout through the manager, adopts its title, and leaves the file untouched", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) });
    const session = createdSession(created);
    const cliId = session.cliSessionId!;
    const file = writeRolloutAt(s.codexHome, "00-00-00", cliId, rolloutLines(cliId, s.cwd, "Codex prompt"));
    const before = statSync(file);
    const page = await s.manager.transcript(session.id);
    expect(page).toMatchObject({
      transcriptId: cliId,
      title: "Codex prompt",
      parts: [
        { type: "user_text", id: "item_u1", text: "Codex prompt" },
        { type: "tool_call", id: "call_1", toolUseId: "call_1", tool: "Bash", input: { command: "echo hi", workdir: s.cwd }, status: "done" },
        { type: "tool_result", id: "call_1:result", toolUseId: "call_1", output: "hi\n", isError: false },
        { type: "assistant_text", id: "msg_a1", text: "done" },
      ],
    });
    expect(s.manager.list().find((r) => r.id === session.id)).toMatchObject({ title: "Codex prompt", transcript: true });
    const after = statSync(file);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
    // Bad paging is refused like the Claude reader.
    expect(await s.manager.transcript(session.id, { limit: 0 })).toMatchObject({ code: "bad_request" });
    expect(await s.manager.transcript(session.id, { before: "nope" })).toMatchObject({ code: "bad_request" });
  });

  it("handles a truncated rollout, an empty rollout and a missing rollout without failing the Session", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) });
    const session = createdSession(created);
    const cliId = session.cliSessionId!;
    // Missing rollout: an empty page, the Session stays listed.
    expect(await s.manager.transcript(session.id)).toEqual({ parts: [] });
    expect(s.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");

    // Empty file (no session_meta yet): no crash, an empty page, the Session stays listed.
    const file = writeRolloutAt(s.codexHome, "00-01-00", cliId, []);
    expect(await s.manager.transcript(session.id)).toEqual({ parts: [] });
    expect(s.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");

    // Truncated last JSON line: the complete prefix is served and the title still derives from it.
    const lines = rolloutLines(cliId, s.cwd, "partial prompt").slice(0, 6);
    writeFileSync(file, lines.join("\n") + '\n{"timestamp":"2026-12-18T11:00:04.000Z","type":"response_item","payload":{"type":"function_call","name":"exec_');
    const page = await s.manager.transcript(session.id);
    expect(page).toMatchObject({ title: "partial prompt", parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "partial prompt" }), expect.objectContaining({ type: "assistant_text", text: "done" })]) });
    expect(s.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
  });

  it("reads an external Codex conversation from its cwd without a claude-ui record", async () => {
    const s = setup();
    const ext = "eeeeeeee-1111-2222-3333-444444444444";
    writeRolloutAt(s.codexHome, "00-02-00", ext, rolloutLines(ext, s.cwd, "terminal codex prompt"));
    const page = await s.manager.transcript(ext, {}, s.cwd);
    expect(page).toMatchObject({
      title: "terminal codex prompt",
      parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "terminal codex prompt" }), expect.objectContaining({ type: "tool_call", tool: "Bash" })]),
    });
    expect(await s.manager.transcript(ext, {})).toMatchObject({ code: "session_not_found" });
  });
});
