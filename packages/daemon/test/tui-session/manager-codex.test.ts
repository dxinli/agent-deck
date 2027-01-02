// @module-tag user-visible
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import type { ServerMessage } from "@agent-deck/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliAdapter } from "../../src/cli/adapter.ts";
import { createClaudeAdapter } from "../../src/cli/claude.ts";
import { createCodexAdapter } from "../../src/cli/codex.ts";
import { CODEX_HOOK_EVENTS } from "../../src/cli/codex-hooks.ts";
import { CODEX_MISSING_HINT } from "../../src/codex-bin.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import { tmuxNameOf } from "../../src/tui-session/reconcile.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";

// Codex TUI Sessions through the real manager (GH-51, GH-52): adapter registry selection and defaults, preflight
// failures that never break Claude, late CLI Session ID discovery from lock/rollout files, /clear adoption, hook
// injection/state/Permission Card/turn/Interrupt/health/cleanup, lifecycle create/attach/input/resize/output/close/
// rename/delete/restart and daemon-restart reconcile (fake tmux/PTY, no codex).

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const ID2 = "bbbbbbbb-1111-2222-3333-444444444444";
const CHILD = "cccccccc-1111-2222-3333-444444444444";
const REC = "dddddddd-1111-2222-3333-444444444444";

// Recorded /new session from real codex-cli 0.179.0: the old thread and the
// fresh thread started by /new, sanitized (paths replaced) into the Codex fixture home.
const NEW_THREAD_FIXTURE = fileURLToPath(new URL("../fixtures/codex/new-thread", import.meta.url));
const NEW_THREAD_OLD = "01a29daa-0bcd-77c1-8682-a7414f808aa5";
const NEW_THREAD_NEW = "01a29daa-43bd-7291-977f-720c32345dd0";
const RECORDED_ROLLOUTS = {
  old: `sessions/2026/12/22/rollout-2026-12-22T20-11-36-${NEW_THREAD_OLD}.jsonl`,
  new: `sessions/2026/12/22/rollout-2026-12-22T20-11-51-${NEW_THREAD_NEW}.jsonl`,
} as const;
const recordedRollout = (codexHome: string, cwd: string, which: "old" | "new", mtime: number) => {
  const rel = RECORDED_ROLLOUTS[which];
  const file = join(codexHome, rel);
  mkdirSync(join(codexHome, "sessions", "2026", "12", "22"), { recursive: true });
  writeFileSync(file, readFileSync(join(NEW_THREAD_FIXTURE, rel), "utf8").replaceAll("/repo/new-thread", cwd));
  utimesSync(file, mtime / 1000, mtime / 1000);
  return { id: which === "old" ? NEW_THREAD_OLD : NEW_THREAD_NEW, file };
};
const writeRecordedIndex = (codexHome: string) => {
  writeFileSync(join(codexHome, "session_index.jsonl"), readFileSync(join(NEW_THREAD_FIXTURE, "session_index.jsonl"), "utf8"));
};

const closers: (() => void)[] = [];
afterEach(() => {
  for (const f of closers.splice(0)) f();
  vi.useRealTimers();
});

const settleAsync = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
/** Advance fake timers in transcript-poll steps until the condition holds (bounded; no real sleeps). */
const tickUntil = async (cond: () => boolean, steps = 60, stepMs = 15) => {
  for (let i = 0; i < steps; i++) {
    if (cond()) return;
    await vi.advanceTimersByTimeAsync(stepMs);
    await settleAsync();
  }
  expect(cond()).toBe(true);
};
const useCodexFakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

const setup = (o: {
  codexBin?: string;
  version?: string;
  features?: string;
  defaultCli?: TuiManagerOptions["defaultCli"];
  tmuxSessions?: string[];
  seed?: unknown;
  hookHealthMs?: number;
  cardTtlMs?: number;
  hooksDir?: string;
  onTmux?: (argv: string[]) => void;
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
    o.onTmux?.(argv);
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
  let codexClock = 0;
  const codex: CliAdapter = createCodexAdapter({
    codexHome,
    codexBin: () => o.codexBin ?? process.execPath,
    versionRun: async () => ({ status: 0, stdout: `${o.version ?? "codex-cli 0.179.0"}\n`, stderr: "" }),
    featuresRun: async () => ({ status: 0, stdout: o.features ?? "hooks stable true\n", stderr: "" }),
    // Manager tests write rollouts right after a session starts; advance past the locate negative-cache window so the
    // next poll performs a fresh tree walk (the codex adapter tests pin the 5s backoff itself with an injected clock).
    now: () => (codexClock += 10_000),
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
    hooksDir: o.hooksDir ?? join(dir, "hooks"),
    hookHealthMs: o.hookHealthMs ?? 50_000,
    cardTtlMs: o.cardTtlMs ?? 5_000,
    driftMs: 60_000,
    transcriptPollMs: 15,
    now: () => 1_000_000,
  });
  const registry = join(dir, "tui-sessions.json");
  if (o.seed !== undefined) writeFileSync(registry, JSON.stringify(o.seed), { mode: 0o600 });
  const writeLock = (id: string) => writeFileSync(join(codexHome, "thread-writer-locks", `${id}.lock`), "");
  const writeRollout = (id: string, opts: { cwd?: string; child?: boolean; parent?: string; mtime?: number; prompt?: string } = {}) => {
    const day = join(codexHome, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-18T00-00-00-${id}-${Math.random().toString(16).slice(2)}.jsonl`);
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id, cwd: opts.cwd ?? cwd, thread_source: opts.child ? "subagent" : "user", source: "cli", ...(opts.parent && { parent_thread_id: opts.parent }) } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: opts.prompt ?? "hello" }] } } }),
      ].join("\n") + "\n",
    );
    if (opts.mtime !== undefined) utimesSync(file, opts.mtime / 1000, opts.mtime / 1000);
    return file;
  };
  const newSessionCmds = () => tmuxCalls.filter((c) => c.includes("new-session")).map((c) => c[c.length - 1] ?? "");
  const registryRows = () => JSON.parse(readFileSync(registry, "utf8")).sessions as { cli?: string; cliSessionId: string; sessionId: string; cwd: string; state: string; hookToken?: string }[];
  const hooksDir = o.hooksDir ?? join(dir, "hooks");
  const markerPath = (id: string) => join(hooksDir, `codex-${id}.json`);
  const hooksJsonPath = join(codexHome, "hooks.json");
  const hookTokenOf = (id: string) => registryRows().find((r) => r.sessionId === id)?.hookToken ?? "";
  const codexPayload = (kind: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: kind, session_id: ID, cwd, turn_id: "turn-1", ...extra });
  const close = () => {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cwdB, { recursive: true, force: true });
  };
  closers.push(close);
  return { manager, cwd, cwdB, dir, codexHome, codex, claude, registry, broadcasts, tmuxCalls, newSessionCmds, registryRows, writeLock, writeRollout, markerPath, hooksJsonPath, hooksDir, hookTokenOf, codexPayload, close };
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
    expect(s.newSessionCmds()[0]).toContain("--no-daemon");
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
  it("creates a Codex session with hooks installed, discovers its CLI Session ID (lock, rollout, /clear), and persists it", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: "codex" });
    const session = createdSession(created);
    expect(session.cli).toBe("codex");
    expect(session.state).toBe("idle");
    expect(session.cliSessionId).toBeTruthy();
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: session.id, state: "idle", hooks: "unknown" }));
    const first = session.cliSessionId!;

    // Lock file before the first prompt: the startup hint updates the record and the persisted registry.
    s.writeLock(ID);
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(ID));
    await vi.waitFor(() => expect(s.registryRows().find((r) => r.sessionId === session.id)).toMatchObject({ cli: "codex", cliSessionId: ID }));

    // First prompt: the rollout exists and the row sees its transcript.
    s.writeRollout(ID, { mtime: Date.now() - 2_000 });
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === session.id)?.transcript).toBe(true));

    // /clear: a new rollout (and lock) appears; the record adopts the new conversation id.
    s.writeLock(ID2);
    s.writeRollout(ID2, { mtime: Date.now(), prompt: "after clear" });
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(ID2));
    await vi.waitFor(() => expect(s.registryRows().find((r) => r.sessionId === session.id)?.cliSessionId).toBe(ID2));
    expect(first).not.toBe(ID);
  });

  it("does not adopt rollouts that existed before create or subagent child rollouts", async () => {
    useCodexFakeTimers();
    const s = setup();
    s.writeRollout(ID, { mtime: Date.now() - 2_000 });
    const created = await s.manager.create({ cwd: s.cwd, name: "snapshot" });
    const session = createdSession(created);
    s.writeRollout(CHILD, { child: true, mtime: Date.now() });
    await vi.advanceTimersByTimeAsync(75);
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(session.cliSessionId);
  });

  it("stops late discovery after the session cwd is deleted", { tags: ["regression"] }, async () => {
    useCodexFakeTimers();
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "gone-cwd" }));
    const id = session.id;
    const initial = session.cliSessionId!;
    rmSync(s.cwd, { recursive: true, force: true });
    s.broadcasts.length = 0;
    // Both a same-path rollout (which would pass Codex's cwd check) and another cwd's lock/rollout must be ignored while
    // the record's cwd no longer exists.
    s.writeLock(ID);
    s.writeRollout(ID, { cwd: s.cwd, mtime: Date.now(), prompt: "same path" });
    s.writeLock(ID2);
    s.writeRollout(ID2, { cwd: s.cwdB, mtime: Date.now(), prompt: "elsewhere" });
    await vi.advanceTimersByTimeAsync(90);
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(initial);
    expect(s.broadcasts.some((m) => m.type === "transcript.changed" && m.sessionId === id)).toBe(false);
  });

  it("never adopts a subagent lock as the conversation, and heals a stored subagent id back to its parent thread", async () => {
    useCodexFakeTimers();
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "subagents" }));
    const id = session.id;
    s.writeLock(ID);
    s.writeRollout(ID, { mtime: Date.now() - 2_000, prompt: "main" });
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.cliSessionId === ID);
    // A subagent spawns inside the same Codex process: its lock and child rollout must not become this session's id.
    s.writeLock(CHILD);
    s.writeRollout(CHILD, { child: true, parent: ID, mtime: Date.now() });
    await vi.advanceTimersByTimeAsync(75);
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(ID);

    // A record already pointing at a subagent thread follows its parent main thread back on the next poll.
    const healed = setup({ tmuxSessions: [tmuxNameOf(REC)] });
    healed.writeLock(ID);
    healed.writeRollout(ID, { mtime: Date.now() - 2_000, prompt: "main" });
    healed.writeRollout(CHILD, { child: true, parent: ID, mtime: Date.now() });
    writeFileSync(
      join(healed.dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: CHILD, name: "sub", cwd: healed.cwd, createdAt: 900_000, state: "running", hookToken: "a".repeat(64) }] }),
      { mode: 0o600 },
    );
    await healed.manager.start();
    await tickUntil(() => healed.manager.list().find((r) => r.id === REC)?.cliSessionId === ID, 80);
  });

  it("attaches (PTY replay/input/resize), streams Live Output, renames, closes and restarts with `codex --no-daemon resume -C`, then deletes", async () => {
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
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === id)?.state).toBe("exited");

    const restarted = await s.manager.restart(id);
    expect(restarted).toMatchObject({ resumed: true, session: { id, cli: "codex", state: "idle" } });
    const resumeCmd = s.newSessionCmds().at(-1)!;
    expect(resumeCmd).toContain("--no-daemon");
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
    expect(s.newSessionCmds().at(-1)).toContain(`--no-daemon`);
    expect(s.newSessionCmds().at(-1)).toContain(`resume -C`);
    expect(s.newSessionCmds().at(-1)).toContain(ID);
  });

  it("restarts a Missing-cwd Codex session into the chosen directory with resume -C <D> <id>", async () => {
    const s = setup();
    const gone = join(s.cwd, ".claude", "worktrees", "gone");
    s.writeRollout(ID, { cwd: gone, mtime: Date.now() });
    writeFileSync(
      join(s.dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: ID, name: "moved", cwd: gone, createdAt: 900_000, state: "exited", exitedAt: 950_000, exitCode: 1 }] }),
      { mode: 0o600 },
    );
    await s.manager.start();
    const restarted = await s.manager.restart(REC, { cwd: s.cwdB });
    expect(restarted).toMatchObject({ resumed: true, session: { id: REC, cli: "codex", cliSessionId: ID, cwd: s.cwdB } });
    const newSession = s.tmuxCalls.filter((c) => c.includes("new-session")).at(-1)!;
    expect(newSession[newSession.indexOf("-c") + 1]).toBe(s.cwdB);
    const cmd = s.newSessionCmds().at(-1)!;
    expect(cmd).toContain("--no-daemon resume -C");
    expect(cmd).toContain(s.cwdB);
    expect(cmd).toContain(ID);
    expect(cmd).not.toContain(gone);
    expect(s.registryRows().find((r) => r.sessionId === REC)).toMatchObject({ cwd: s.cwdB, cliSessionId: ID });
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

  it("re-baselines late discovery on reconcile so an earlier rollout in the folder is not adopted as the current one", { tags: ["regression"] }, async () => {
    useCodexFakeTimers();
    const s = setup({ tmuxSessions: [tmuxNameOf(REC)] });
    writeFileSync(
      join(s.dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: ID, name: "live", cwd: s.cwd, createdAt: 900_000, state: "running" }] }),
      { mode: 0o600 },
    );
    // A daemon restart rebuilds the live runtime without the in-memory discover snapshot: the record's earlier
    // conversation (still in the store, same folder) must not look "fresh" and replace the id it is really in.
    s.writeRollout(ID2, { mtime: Date.now() - 10_000, prompt: "earlier conversation" });
    s.writeRollout(ID, { mtime: Date.now(), prompt: "current conversation" });
    await s.manager.start();
    await vi.advanceTimersByTimeAsync(75);
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === REC)).toMatchObject({ cliSessionId: ID, state: "idle" });
  });
});

describe("Codex hooks through the manager (GH-52)", () => {
  it("installs the 0600 marker, shared bridge and env-guarded hooks.json before new-session, and exports the session guard at launch", async () => {
    let s!: ReturnType<typeof setup>;
    let seenAtNewSession: { marker: boolean; hooks: boolean; bridge: boolean } | undefined;
    // The fake tmux observes the filesystem when new-session runs: injection must precede the CLI start.
    s = setup({
      onTmux: (argv) => {
        if (!argv.includes("new-session")) return;
        const cmd = argv[argv.length - 1] ?? "";
        const id = /export CODEX_UI_HOOK_SESSION='([^']+)'/.exec(cmd)?.[1];
        seenAtNewSession = id ? { marker: existsSync(s.markerPath(id)), hooks: existsSync(s.hooksJsonPath), bridge: existsSync(join(s.hooksDir, "codex-hook.mjs")) } : undefined;
      },
    });
    const created = await s.manager.create({ cwd: s.cwd, name: "hooks" });
    const session = createdSession(created);
    const id = session.id;
    expect(existsSync(s.markerPath(id))).toBe(true);
    expect(statSync(s.markerPath(id)).mode & 0o777).toBe(0o600);
    expect(statSync(s.hooksDir).mode & 0o777).toBe(0o700);
    expect(statSync(s.hooksJsonPath).mode & 0o777).toBe(0o600);
    const token = s.hookTokenOf(id);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(readFileSync(s.markerPath(id), "utf8"))).toEqual({ url: `http://127.0.0.1:4401/api/hooks/${id}/${token}` });
    const raw = readFileSync(s.hooksJsonPath, "utf8");
    expect(raw).not.toContain(token);
    const doc = JSON.parse(raw) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
    expect(Object.keys(doc.hooks)).toHaveLength(12);
    expect(doc.hooks.SessionStart![0]!.hooks[0]).toMatchObject({ type: "command", async: true, timeout: 10 });
    expect(String(doc.hooks.SessionStart![0]!.hooks[0]!.command)).toContain("codex-hook.mjs");
    // The launch command exports the per-session env guard (ordinary terminal codex has no such env var).
    const cmd = s.newSessionCmds()[0]!;
    expect(cmd).toContain(`export CODEX_UI_HOOK_SESSION='${id}'; `);
    expect(cmd).toContain(process.execPath);
    // The token never appears in the public row.
    expect(s.manager.list()[0]).not.toHaveProperty("hookToken");
    expect(seenAtNewSession).toEqual({ marker: true, hooks: true, bridge: true });
  });

  it("maps Codex hook payloads to Session State, Activity and the read-only Permission Card, and clears the card on PostToolUse/Stop/Interrupt", async () => {
    useCodexFakeTimers();
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "state" }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    const state = () => s.manager.list().find((r) => r.id === id)?.state;

    // SessionStart adopts the authoritative conversation id and marks the channel healthy.
    s.broadcasts.length = 0;
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: ID, source: "startup" }))).toBe("ok");
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(ID);
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "idle", activity: "started", hooks: "ok" }));

    expect(s.manager.hook(id, token, s.codexPayload("UserPromptSubmit", { session_id: ID, prompt: "hello" }))).toBe("ok");
    expect(state()).toBe("running");
    s.manager.hook(id, token, s.codexPayload("PreToolUse", { session_id: ID, tool_name: "Bash", tool_input: { command: "echo hi" } }));
    const hasActivity = (activity: string) => s.broadcasts.some((m) => m.type === "tui.state" && m.sessionId === id && (m as { activity?: string }).activity === activity);
    expect(hasActivity("Bash: echo hi")).toBe(false);
    await vi.advanceTimersByTimeAsync(99);
    await settleAsync();
    expect(hasActivity("Bash: echo hi")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settleAsync();
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "running", activity: "Bash: echo hi" }));

    // PermissionRequest opens one display-only card and needs_input; no tool_use_id on Codex.
    s.broadcasts.length = 0;
    expect(
      s.manager.hook(id, token, s.codexPayload("PermissionRequest", { session_id: ID, tool_name: "Bash", tool_input: { command: "touch /tmp/x", sandbox_permissions: "require_escalated" } })),
    ).toBe("ok");
    const open = s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string; tool: string; summary: string; input?: unknown } } | undefined;
    expect(open?.card).toMatchObject({ tool: "Bash", summary: "Bash: touch /tmp/x", input: { command: "touch /tmp/x", sandbox_permissions: "require_escalated" } });
    expect(state()).toBe("needs_input");
    // A late PreToolUse while the dialog is open keeps needs_input.
    s.manager.hook(id, token, s.codexPayload("PreToolUse", { session_id: ID, tool_name: "Bash", tool_input: { command: "touch /tmp/x" } }));
    expect(state()).toBe("needs_input");

    // PostToolUse of the same tool/input allows the card and returns to running.
    s.broadcasts.length = 0;
    s.manager.hook(id, token, s.codexPayload("PostToolUse", { session_id: ID, tool_name: "Bash", tool_input: { command: "touch /tmp/x" }, tool_use_id: "call_1" }));
    expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: open!.card.cardId, decision: "allow" });
    expect(state()).toBe("running");

    // Stop ends the turn: idle, activity cleared.
    s.broadcasts.length = 0;
    s.manager.hook(id, token, s.codexPayload("Stop", { session_id: ID }));
    expect(state()).toBe("idle");
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "idle" }));

    // Interrupt (Esc) ends the turn as idle; an open card is closed as timeout.
    s.manager.hook(id, token, s.codexPayload("UserPromptSubmit", { session_id: ID, turn_id: "turn-2" }));
    s.broadcasts.length = 0;
    s.manager.hook(id, token, s.codexPayload("PermissionRequest", { session_id: ID, turn_id: "turn-2", tool_name: "Bash", tool_input: { command: "rm x" } }));
    const card2 = s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string } };
    expect(state()).toBe("needs_input");
    s.broadcasts.length = 0;
    s.manager.hook(id, token, s.codexPayload("Interrupt", { session_id: ID, turn_id: "turn-2" }));
    expect(state()).toBe("idle");
    expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: card2.card.cardId, decision: "timeout" });

    // Subagent and compaction activity.
    s.manager.hook(id, token, s.codexPayload("SubagentStart", { session_id: ID, turn_id: "turn-3" }));
    expect(state()).toBe("running");
    // A subagent finishing during the parent turn keeps the session running (never idle while the turn is still open).
    s.manager.hook(id, token, s.codexPayload("SubagentStop", { session_id: ID, turn_id: "turn-3" }));
    await vi.advanceTimersByTimeAsync(100);
    await settleAsync();
    expect(state()).toBe("running");
    expect(hasActivity("subagent done")).toBe(true);
    s.manager.hook(id, token, s.codexPayload("PreCompact", { session_id: ID, turn_id: "turn-3", trigger: "manual" }));
    expect(hasActivity("compacting")).toBe(false);
    await vi.advanceTimersByTimeAsync(99);
    await settleAsync();
    expect(hasActivity("compacting")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await settleAsync();
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, activity: "compacting" }));
    s.manager.hook(id, token, s.codexPayload("PostCompact", { session_id: ID, turn_id: "turn-3", trigger: "manual" }));

    // SessionEnd reason=other exits; a bad token is refused.
    expect(s.manager.hook(id, token, s.codexPayload("SessionEnd", { session_id: ID, reason: "other" }))).toBe("ok");
    expect(state()).toBe("exited");
    expect(s.manager.hook(id, "b".repeat(64), s.codexPayload("Stop"))).toBe("unauthorized");
  });

  it("a /clear SessionStart adopts the new Codex conversation id and resets the transcript", async () => {
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: ID, source: "startup" }))).toBe("ok");
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(ID);
    // /clear: new session id, new transcript; the row goes back to its folder name (no adopted title yet).
    s.broadcasts.length = 0;
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: ID2, source: "clear", cwd: s.cwd }))).toBe("ok");
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(ID2);
    expect(s.manager.list().find((r) => r.id === id)?.title).toBe(basename(s.cwd));
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id }), { timeout: 500 });
  });

  it("a /new SessionStart (recorded source startup and new id) adopts the new thread, resets the title and serves the new transcript", async () => {
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "first" }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    writeRecordedIndex(s.codexHome);
    const old = recordedRollout(s.codexHome, s.cwd, "old", Date.now() - 5_000);
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: old.id, transcript_path: old.file, source: "startup" }))).toBe("ok");
    expect(await s.manager.transcript(id)).toMatchObject({
      transcriptId: old.id,
      title: "first",
      parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "first" })]),
    });
    expect(s.manager.list().find((r) => r.id === id)?.title).toBe("first");

    // Real /new on 0.179.0: the new thread's UserPromptSubmit may arrive before SessionStart (async command hooks), whose
    // source is "startup" with the new session id and transcript path (not "clear", and no SessionEnd).
    const next = recordedRollout(s.codexHome, s.cwd, "new", Date.now());
    s.broadcasts.length = 0;
    expect(s.manager.hook(id, token, s.codexPayload("UserPromptSubmit", { session_id: next.id, turn_id: "turn-new", prompt: "second", transcript_path: next.file }))).toBe("ok");
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: next.id, transcript_path: next.file, source: "startup" }))).toBe("ok");
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(next.id);
    expect(s.manager.list().find((r) => r.id === id)?.title).toBe(basename(s.cwd));
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id }), { timeout: 500 });
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });

    const page = await s.manager.transcript(id);
    expect(page).toMatchObject({ transcriptId: next.id, title: "second" });
    const userTexts = ((page as { parts: { type: string; text?: string }[] }).parts).filter((p) => p.type === "user_text").map((p) => p.text);
    expect(userTexts).toContain("second");
    expect(userTexts).not.toContain("first");
    expect(s.manager.list().find((r) => r.id === id)?.title).toBe("second");
  });

  it("discovers a /new rollout from recorded fixtures, never reverting to the old thread across polls", async () => {
    useCodexFakeTimers();
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) }));
    const id = session.id;
    writeRecordedIndex(s.codexHome);
    const old = recordedRollout(s.codexHome, s.cwd, "old", Date.now() - 5_000);
    s.writeLock(old.id);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.cliSessionId === old.id);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.title === "first");
    expect(await s.manager.transcript(id)).toMatchObject({ transcriptId: old.id, title: "first" });

    s.broadcasts.length = 0;
    const next = recordedRollout(s.codexHome, s.cwd, "new", Date.now());
    s.writeLock(next.id);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.cliSessionId === next.id);
    expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id });
    // The old rollout stays on disk and is still outside the launch snapshot; later polls must not adopt it back.
    await vi.advanceTimersByTimeAsync(75);
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(next.id);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.title === "second");
    const page = await s.manager.transcript(id);
    expect(page).toMatchObject({ transcriptId: next.id, title: "second" });
    expect(((page as { parts: { type: string; text?: string }[] }).parts).filter((p) => p.type === "user_text").map((p) => p.text)).toEqual(["second"]);
  });

  it("keeps a discovered /new lock thread, resets its title, and refetches the transcript when its rollout appears", async () => {
    useCodexFakeTimers();
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) }));
    const id = session.id;
    writeRecordedIndex(s.codexHome);
    const old = recordedRollout(s.codexHome, s.cwd, "old", Date.now() - 5_000);
    s.writeLock(old.id);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.cliSessionId === old.id);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.title === "first");

    // /new creates only the new lock until the first prompt: the old title must not stick.
    s.broadcasts.length = 0;
    s.writeLock(NEW_THREAD_NEW);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.cliSessionId === NEW_THREAD_NEW);
    expect(s.manager.list().find((r) => r.id === id)?.title).toBe(basename(s.cwd));
    expect(s.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: id });
    expect(await s.manager.transcript(id)).toEqual({ parts: [], transcriptId: NEW_THREAD_NEW });
    await vi.advanceTimersByTimeAsync(60);
    await settleAsync();
    expect(s.manager.list().find((r) => r.id === id)?.cliSessionId).toBe(NEW_THREAD_NEW);
    // Codex closes the old thread ~60 s after /new: its stale SessionEnd (old thread id) must not close this record.
    const token = s.hookTokenOf(id);
    expect(s.manager.hook(id, token, s.codexPayload("SessionEnd", { session_id: old.id, reason: "other" }))).toBe("ok");
    expect(s.manager.list().find((r) => r.id === id)?.state).not.toBe("exited");

    // First prompt: the new rollout appears; the panel gets a refetch trigger and then the new title.
    s.broadcasts.length = 0;
    const next = recordedRollout(s.codexHome, s.cwd, "new", Date.now());
    await tickUntil(() => s.broadcasts.some((m) => m.type === "transcript.changed" && m.sessionId === id), 120);
    await tickUntil(() => s.manager.list().find((r) => r.id === id)?.title === "second");
    const page = await s.manager.transcript(id);
    expect(page).toMatchObject({ transcriptId: next.id, title: "second" });
    expect(((page as { parts: { type: string; text?: string }[] }).parts).filter((p) => p.type === "user_text").map((p) => p.text)).toEqual(["second"]);
    // A SessionEnd for the conversation the record now runs still ends it.
    expect(s.manager.hook(id, token, s.codexPayload("SessionEnd", { session_id: NEW_THREAD_NEW, reason: "other" }))).toBe("ok");
    expect(s.manager.list().find((r) => r.id === id)?.state).toBe("exited");
  });

  it("the Permission Card TTL closes the card as timeout but keeps needs_input", async () => {
    const s = setup({ cardTtlMs: 30 });
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "ttl" }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    s.broadcasts.length = 0;
    s.manager.hook(id, token, s.codexPayload("PermissionRequest", { tool_name: "Bash", tool_input: { command: "echo hi" } }));
    const open = s.broadcasts.find((m) => m.type === "permission") as { card: { cardId: string } };
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual({ type: "permission.resolved", sessionId: id, cardId: open.card.cardId, decision: "timeout" }), { timeout: 1_000 });
    expect(s.manager.list().find((r) => r.id === id)?.state).toBe("needs_input");
  });

  it("hook timeout/health degrades state only and a later hook restores ok; the TUI stays unaffected", async () => {
    const s = setup({ hookHealthMs: 25 });
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "health" }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, hooks: "degraded" })), { timeout: 1_000 });
    s.broadcasts.length = 0;
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: ID, source: "startup" }))).toBe("ok");
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, hooks: "ok" }));
  });

  it("surfaces pending Codex hook trust only while hooks are degraded and untrusted, and clears it when hooks arrive", async () => {
    const s = setup({ hookHealthMs: 25 });
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "trust" }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    await vi.waitFor(() => expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, hooks: "degraded", hookTrust: "pending" })), { timeout: 1_000 });
    s.broadcasts.length = 0;
    expect(s.manager.hook(id, token, s.codexPayload("SessionStart", { session_id: ID, source: "startup" }))).toBe("ok");
    const healthy = s.broadcasts.find((m) => m.type === "tui.state" && m.sessionId === id && m.hooks === "ok") as Record<string, unknown> | undefined;
    expect(healthy).toBeTruthy();
    expect(healthy).not.toHaveProperty("hookTrust");
  });

  it("keeps a trusted idle Codex pane healthy until the first prompt, then degrades without the SessionStart hook", async () => {
    useCodexFakeTimers();
    const s = setup({ hookHealthMs: 25 });
    const snake = (event: string) => event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const trust = CODEX_HOOK_EVENTS.map((event) => `[hooks.state."${join(s.codexHome, "hooks.json")}:${snake(event)}:0:0"]\ntrusted_hash = "sha256:test"`).join("\n");
    writeFileSync(join(s.codexHome, "config.toml"), `${trust}\n`);
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "trusted" }));
    // No hook yet, but also no prompt: the pane sits idle at its input line, so no degraded frame.
    await vi.advanceTimersByTimeAsync(90);
    await settleAsync();
    expect(s.broadcasts.some((m) => m.type === "tui.state" && m.sessionId === session.id && (m as { hooks?: string }).hooks === "degraded")).toBe(false);
    // The first prompt writes the rollout; with no SessionStart hook the channel now degrades, without a trust flag.
    s.writeRollout(ID, { mtime: Date.now() });
    await tickUntil(() => s.broadcasts.some((m) => m.type === "tui.state" && m.sessionId === session.id && (m as { hooks?: string }).hooks === "degraded"), 40);
    const degraded = s.broadcasts.find((m) => m.type === "tui.state" && m.sessionId === session.id && m.hooks === "degraded") as Record<string, unknown>;
    expect(degraded).not.toHaveProperty("hookTrust");
  });

  it("re-injects hooks on restart and on reconcile/hooksReady, and cleans up the marker and hooks.json on delete", async () => {
    const s = setup();
    const session = createdSession(await s.manager.create({ cwd: s.cwd, name: "restart" }));
    const id = session.id;
    const token = s.hookTokenOf(id);
    s.writeRollout(ID, { mtime: Date.now() });
    await s.manager.closeSession(id);
    expect(await s.manager.restart(id)).toMatchObject({ resumed: true, session: { cli: "codex" } });
    // Restart re-injects the marker with the same persisted token and the current port.
    expect(JSON.parse(readFileSync(s.markerPath(id), "utf8"))).toEqual({ url: `http://127.0.0.1:4401/api/hooks/${id}/${token}` });
    expect(s.newSessionCmds().at(-1)).toContain(`export CODEX_UI_HOOK_SESSION='${id}'; `);
    expect(readFileSync(s.hooksJsonPath, "utf8")).toContain("codex-hook.mjs");

    // Delete removes the session's marker and strips our hooks.json entries (the file only held ours).
    expect(await s.manager.delete(id)).toBeUndefined();
    expect(existsSync(s.markerPath(id))).toBe(false);
    expect(existsSync(s.hooksJsonPath)).toBe(false);
  });

  it("reconcile sweeps orphan Codex markers and re-applies the hooks for restored records", async () => {
    useCodexFakeTimers();
    const s = setup({ tmuxSessions: [tmuxNameOf(REC)], hookHealthMs: 25 });
    const token = "a".repeat(64);
    writeFileSync(
      join(s.dir, "tui-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ sessionId: REC, cli: "codex", cliSessionId: ID, name: "live", cwd: s.cwd, createdAt: 900_000, state: "running", hookToken: token }] }),
      { mode: 0o600 },
    );
    mkdirSync(s.hooksDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.hooksDir, `codex-${CHILD}.json`), "{}", { mode: 0o600 });
    s.writeRollout(ID, { mtime: Date.now() });
    await s.manager.start();
    await vi.waitFor(() => expect(existsSync(s.markerPath(REC))).toBe(true));
    expect(existsSync(join(s.hooksDir, `codex-${CHILD}.json`))).toBe(false);
    expect(JSON.parse(readFileSync(s.markerPath(REC), "utf8"))).toEqual({ url: `http://127.0.0.1:4401/api/hooks/${REC}/${token}` });
    expect(existsSync(s.hooksJsonPath)).toBe(true);
    // A restored running session does not degrade while idle.
    await vi.advanceTimersByTimeAsync(90);
    await settleAsync();
    expect(s.broadcasts.some((m) => m.type === "tui.state" && (m as { hooks?: string }).hooks === "degraded")).toBe(false);
  });

  it("a hooks.json write failure still creates the session with hooks degraded and no env guard (C6)", async () => {
    const s = setup();
    mkdirSync(join(s.codexHome, "hooks.json"), { recursive: true }); // a folder where the file belongs: write fails
    const created = await s.manager.create({ cwd: s.cwd, name: "broken" });
    const session = createdSession(created);
    expect(session.state).toBe("idle");
    expect(s.broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: session.id, hooks: "degraded" }));
    expect(s.newSessionCmds()[0]).not.toContain("CODEX_UI_HOOK_SESSION");
    expect(existsSync(s.markerPath(session.id))).toBe(false);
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

  it("re-reads the title only when the transcript or index fingerprint changes", async () => {
    useCodexFakeTimers();
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) });
    const session = createdSession(created);
    const cliId = session.cliSessionId!;
    writeRolloutAt(s.codexHome, "00-00-01", cliId, rolloutLines(cliId, s.cwd, "Codex prompt"));
    await tickUntil(() => s.manager.list().find((r) => r.id === session.id)?.title === "Codex prompt");
    const reader = s.codex.transcript.reader!;
    const titleSpy = vi.spyOn(reader, "title");
    await vi.advanceTimersByTimeAsync(45);
    await settleAsync();
    expect(titleSpy).not.toHaveBeenCalled();

    const index = join(s.codexHome, "session_index.jsonl");
    writeFileSync(index, JSON.stringify({ id: cliId, thread_name: "Indexed title" }) + "\n");
    await tickUntil(() => s.manager.list().find((r) => r.id === session.id)?.title === "Indexed title");
    expect(titleSpy).toHaveBeenCalledTimes(1);
    titleSpy.mockClear();
    await vi.advanceTimersByTimeAsync(45);
    await settleAsync();
    expect(titleSpy).not.toHaveBeenCalled();

    writeFileSync(index, JSON.stringify({ id: cliId, thread_name: "Indexed title renamed" }) + "\n");
    await tickUntil(() => s.manager.list().find((r) => r.id === session.id)?.title === "Indexed title renamed");
    expect(titleSpy).toHaveBeenCalledTimes(1);
  });

  it("serves a compressed .jsonl.zst rollout through the manager, adopts its title, and leaves the file untouched", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) });
    const session = createdSession(created);
    const cliId = session.cliSessionId!;
    const day = join(s.codexHome, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-18T00-03-00-${cliId}.jsonl.zst`);
    writeFileSync(file, zstdCompressSync(Buffer.from(rolloutLines(cliId, s.cwd, "Compressed Codex prompt").join("\n") + "\n")));
    const before = statSync(file);
    const page = await s.manager.transcript(session.id);
    expect(page).toMatchObject({
      transcriptId: cliId,
      title: "Compressed Codex prompt",
      parts: [
        { type: "user_text", id: "item_u1", text: "Compressed Codex prompt" },
        { type: "tool_call", id: "call_1", toolUseId: "call_1", tool: "Bash", input: { command: "echo hi", workdir: s.cwd }, status: "done" },
        { type: "tool_result", id: "call_1:result", toolUseId: "call_1", output: "hi\n", isError: false },
        { type: "assistant_text", id: "msg_a1", text: "done" },
      ],
    });
    expect(s.manager.list().find((r) => r.id === session.id)).toMatchObject({ title: "Compressed Codex prompt", transcript: true });
    const after = statSync(file);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
  });

  it("handles a truncated rollout, an empty rollout and a missing rollout without failing the Session", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) });
    const session = createdSession(created);
    const cliId = session.cliSessionId!;
    // Missing rollout: an empty page naming the conversation, the Session stays listed.
    expect(await s.manager.transcript(session.id)).toEqual({ parts: [], transcriptId: cliId });
    expect(s.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");

    // Empty file (no session_meta yet): no crash, an empty page naming the conversation, the Session stays listed.
    const file = writeRolloutAt(s.codexHome, "00-01-00", cliId, []);
    expect(await s.manager.transcript(session.id)).toEqual({ parts: [], transcriptId: cliId });
    expect(s.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");

    // Truncated last JSON line: the complete prefix is served and the title still derives from it.
    const lines = rolloutLines(cliId, s.cwd, "partial prompt").slice(0, 6);
    writeFileSync(file, lines.join("\n") + '\n{"timestamp":"2026-12-18T11:00:04.000Z","type":"response_item","payload":{"type":"function_call","name":"exec_');
    const page = await s.manager.transcript(session.id);
    expect(page).toMatchObject({ title: "partial prompt", parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "partial prompt" }), expect.objectContaining({ type: "assistant_text", text: "done" })]) });
    expect(s.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
  });

  it("reads an external Codex conversation from its cwd without a agent-deck record", async () => {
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

  it("answers the session-scoped context query from the Codex reader cache without transcript parts, and follows turns and compaction", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: s.cwd, name: basename(s.cwd) });
    const session = createdSession(created);
    const cliId = session.cliSessionId!;
    // No rollout yet: no usage data.
    expect(await s.manager.context(session.id)).toEqual({});
    const usage = (usage: Record<string, number>) =>
      JSON.stringify({ timestamp: "2026-12-18T11:00:05.000Z", ordinal: 8, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage, model_context_window: 10000 } } });
    const file = writeRolloutAt(s.codexHome, "00-05-00", cliId, [
      ...rolloutLines(cliId, s.cwd, "context prompt"),
      JSON.stringify({ timestamp: "2026-12-18T11:00:04.000Z", ordinal: 7, type: "event_msg", payload: { type: "task_started", turn_id: "turn-1", model_context_window: 10000 } }),
      usage({ input_tokens: 900, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 25, total_tokens: 1050 }),
    ]);
    const before = statSync(file);
    const first = await s.manager.context(session.id);
    expect(first).toEqual({
      contextUsage: expect.objectContaining({
        totalTokens: 1050,
        maxTokens: 10000,
        percentage: 11,
        breakdown: { inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 },
      }),
    });
    expect(first).not.toHaveProperty("parts");
    const after = statSync(file);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);

    // A new turn's usage replaces it; compaction keeps the last usage until the next usage row arrives.
    appendFileSync(file, usage({ input_tokens: 3000, output_tokens: 200, total_tokens: 3200 }) + "\n");
    expect(await s.manager.context(session.id)).toMatchObject({ contextUsage: { totalTokens: 3200, percentage: 32, breakdown: { inputTokens: 3000, outputTokens: 200 } } });
    appendFileSync(file, JSON.stringify({ timestamp: "2026-12-18T11:00:07.000Z", ordinal: 10, type: "compacted", payload: { message: "summary", window_id: "window-1" } }) + "\n");
    expect(await s.manager.context(session.id)).toMatchObject({ contextUsage: { totalTokens: 3200 } });
    appendFileSync(file, usage({ input_tokens: 500, output_tokens: 50, total_tokens: 550 }) + "\n");
    expect(await s.manager.context(session.id)).toMatchObject({ contextUsage: { totalTokens: 550, percentage: 6 } });

    // External Codex row by cwd; without cwd it is session_not_found like the transcript.
    const ext = "eeeeeeee-1111-2222-3333-444444444444";
    writeRolloutAt(s.codexHome, "00-06-00", ext, [
      ...rolloutLines(ext, s.cwd, "external context"),
      JSON.stringify({ timestamp: "2026-12-18T11:00:04.000Z", ordinal: 7, type: "event_msg", payload: { type: "task_started", turn_id: "turn-1", model_context_window: 10000 } }),
      usage({ input_tokens: 100, output_tokens: 10, total_tokens: 110 }),
    ]);
    expect(await s.manager.context(ext, s.cwd)).toMatchObject({ contextUsage: { totalTokens: 110, percentage: 1 } });
    expect(await s.manager.context(ext)).toMatchObject({ code: "session_not_found" });
  });
});

describe("External Codex conversations and Continue in TUI (GH-55)", () => {
  const EXT = "eeeeeeee-1111-2222-3333-444444444444";
  const EXT2 = "ffffffff-1111-2222-3333-444444444444";
  const flockAvailable = !spawnSync("flock", ["--version"], { stdio: "ignore" }).error;
  const holders: ChildProcess[] = [];
  const stopHolder = async (p: ChildProcess) => {
    if (p.exitCode === null && p.signalCode === null) {
      const done = new Promise<void>((resolve) => p.once("exit", () => resolve()));
      p.kill("SIGKILL");
      await done;
    }
  };
  afterEach(async () => {
    for (const p of holders.splice(0)) await stopHolder(p);
  });
  const externalRollout = (codexHome: string, stamp: string, id: string, cwd: string, prompt: string) => {
    const day = join(codexHome, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-18T${stamp}-${id}.jsonl`);
    writeFileSync(
      file,
      [
        JSON.stringify({ timestamp: "2026-12-18T11:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id, session_id: id, cwd, source: "cli", thread_source: "user" } }),
        JSON.stringify({ timestamp: "2026-12-18T11:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "item_u1", content: [{ type: "text", text: prompt }] } } }),
        JSON.stringify({ timestamp: "2026-12-18T11:00:02.000Z", ordinal: 2, type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "msg_a1", content: [{ type: "Text", text: "done" }] } } }),
      ].join("\n") + "\n",
    );
    return file;
  };

  it("adopts a free external Codex conversation through codex --no-daemon resume -C, records cli codex, and restarts it", async () => {
    const s = setup();
    externalRollout(s.codexHome, "00-03-00", EXT, s.cwd, "terminal codex prompt");
    const created = await s.manager.create({ cwd: s.cwd, name: "Adopted", cli: "codex", resumeSessionId: EXT });
    expect(created).not.toHaveProperty("code");
    const session = createdSession(created);
    expect(session).toMatchObject({ cli: "codex", cliSessionId: EXT, state: "idle" });
    const launch = s.newSessionCmds().at(-1)!;
    expect(launch).toContain("--no-daemon");
    expect(launch).toContain(" resume -C ");
    expect(launch).toContain(EXT);
    expect(s.registryRows().find((r) => r.sessionId === session.id)).toMatchObject({ cli: "codex", cliSessionId: EXT });
    // The adopted session is a normal Codex TUI Session: hooks installed, transcript readable, owned.
    expect(existsSync(s.markerPath(session.id))).toBe(true);
    expect(await s.manager.transcript(session.id)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "terminal codex prompt" })]) });
    expect(await s.manager.create({ cwd: s.cwd, name: "again", cli: "codex", resumeSessionId: EXT })).toMatchObject({ code: "session_owned" });
    // Close and restart resume the same conversation through codex resume -C.
    expect(await s.manager.closeSession(session.id)).toMatchObject({ session: { state: "exited" } });
    const restarted = await s.manager.restart(session.id);
    expect(restarted).toMatchObject({ resumed: true, session: { cli: "codex", cliSessionId: EXT, state: "idle" } });
    expect(s.newSessionCmds().at(-1)).toContain(EXT);
  });

  it("adopts an external Codex conversation whose original cwd disappeared into the chosen directory", async () => {
    const s = setup();
    const gone = join(s.cwd, ".claude", "worktrees", "gone-wt");
    externalRollout(s.codexHome, "00-07-00", EXT, gone, "deleted worktree prompt");
    const created = await s.manager.create({ cwd: s.cwd, name: "Adopted gone", cli: "codex", resumeSessionId: EXT });
    expect(created).not.toHaveProperty("code");
    const session = createdSession(created);
    expect(session).toMatchObject({ cli: "codex", cliSessionId: EXT, cwd: s.cwd, state: "idle" });
    const launch = s.newSessionCmds().at(-1)!;
    expect(launch).toContain("cd ");
    expect(launch).toContain(s.cwd);
    expect(launch).toContain(" resume -C ");
    expect(launch).toContain(EXT);
    expect(launch).not.toContain(gone);
    const start = s.tmuxCalls.find((c) => c.includes("new-session"))!;
    expect(start[start.indexOf("-c") + 1]).toBe(s.cwd);
    expect(s.registryRows().find((r) => r.sessionId === session.id)).toMatchObject({ cli: "codex", cliSessionId: EXT, cwd: s.cwd });
    expect(await s.manager.transcript(session.id)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "deleted worktree prompt" })]) });
  });

  it("refuses adoption while a live CLI holds the conversation, and adopts once only a stale lock file remains", async () => {
    if (!flockAvailable) return;
    const s = setup();
    externalRollout(s.codexHome, "00-04-00", EXT2, s.cwd, "held prompt");
    const locksDir = join(s.codexHome, "thread-writer-locks");
    const lock = join(locksDir, `${EXT2}.lock`);
    writeFileSync(lock, "");
    chmodSync(lock, 0o444);
    const holder = spawn("flock", ["-F", lock, "sleep", "30"], { stdio: "ignore" });
    holders.push(holder);
    await vi.waitFor(() => expect(s.codex.liveHolders().has(EXT2)).toBe(true), { timeout: 5_000 });
    expect(await s.manager.create({ cwd: s.cwd, name: "held", cli: "codex", resumeSessionId: EXT2 })).toMatchObject({ code: "session_running" });
    expect(s.newSessionCmds()).toEqual([]);
    // A stale lock file left by a dead process is not a holder: adoption succeeds and the probe creates no files.
    await stopHolder(holder);
    expect(existsSync(lock)).toBe(true);
    expect(s.codex.liveHolders().has(EXT2)).toBe(false);
    const adopted = await s.manager.create({ cwd: s.cwd, name: "free now", cli: "codex", resumeSessionId: EXT2 });
    expect(adopted).toMatchObject({ session: { cli: "codex", cliSessionId: EXT2 } });
    expect(readdirSync(locksDir).sort()).toEqual([`${EXT2}.lock`]);
  });

  it("refuses adoption without a rollout; external rows cannot rename/restart/close, and Delete hides them without touching the transcript", async () => {
    const s = setup();
    expect(await s.manager.create({ cwd: s.cwd, name: "missing", cli: "codex", resumeSessionId: EXT })).toMatchObject({ code: "no_transcript" });
    const file = externalRollout(s.codexHome, "00-05-00", EXT, s.cwd, "external prompt");
    const before = statSync(file);
    expect(s.manager.rename(EXT, "nope")).toMatchObject({ code: "session_not_found" });
    expect(await s.manager.restart(EXT)).toMatchObject({ code: "session_not_found" });
    expect(await s.manager.closeSession(EXT)).toMatchObject({ code: "session_not_found" });
    expect(await s.manager.delete(EXT)).toBeUndefined();
    expect(s.manager.dismissedConversationIds().has(EXT)).toBe(true);
    expect(await s.manager.create({ cwd: s.cwd, name: "deleted", cli: "codex", resumeSessionId: EXT })).toMatchObject({ code: "session_deleted" });
    const after = statSync(file);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
  });
});
