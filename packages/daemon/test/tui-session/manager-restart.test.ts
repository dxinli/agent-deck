// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import type { ServerMessage } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createPiAdapter } from "../../src/cli/pi.ts";
import { PI_HOLDER_SESSION_ENV } from "../../src/cli/pi-holders.ts";
import { projectFolder } from "../../src/transcript-reader.ts";
import { createTuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TuiMeta } from "../../src/tui-session/registry.ts";
import { SEVEN_DAYS, tmuxNameOf } from "../../src/tui-session/reconcile.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { withClaudeCli, type ClaudeTestManagerOptions } from "../cli/helpers.ts";

// Restart of an exited TUI Session (DESIGN section 5, R1): a new tmux session under the same Session ID, its resume
// target from transcript reality (never the stale metadata), a fresh id for "new conversation". Only an exited session
// restarts; the old runtime's listeners are dropped so the web re-attaches on the running frame.

const ID = "11111111-2222-3333-4444-555555555555";
const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";
const C = "cccccccc-1111-2222-3333-444444444444";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tui-restart-root-")));
const NOW = 100 * SEVEN_DAYS;
/** The row is newer than the 7-day prune (it just exited). */
const RECENT = NOW - 60_000;

const tmux = (sessions: string[] = []) => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: sessions.join("\n"), stderr: "" };
    if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
    if (argv.includes("kill-session")) return sessions.includes(argv[argv.indexOf("-t") + 1]!) ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "can't find session" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
};

const setup = (o: ClaudeTestManagerOptions = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-restart-"));
  const broadcasts: ServerMessage[] = [];
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const manager = createTuiManager(
    withClaudeCli({
      socket: join(dir, "tmux.sock"),
      configFile: join(dir, "tmux.conf"),
      stateDir: dir,
      projectsDir: join(dir, "projects"),
      claudeDir: join(dir, "claude"),
      allowed: () => ROOT,
      claudeBin: () => process.execPath,
      run: tmux().run,
      broadcast: (m) => broadcasts.push(m),
      spawnPty: vi.fn(() => pty) as never,
      writeMaster: () => 0,
      makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
      now: () => NOW,
      ...o,
    }),
  );
  const registry = join(dir, "tui-sessions.json");
  // The M2 hookToken is covered by registry.test.ts / manager-hooks.test.ts; these M1 row assertions compare the metadata.
  const rows = (): TuiMeta[] =>
    JSON.parse(readFileSync(registry, "utf8")).sessions.map((r: TuiMeta) => {
      delete r.hookToken;
      return r;
    });
  const seed = (sessions: TuiMeta[]) => writeFileSync(registry, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  const projectsDir = join(dir, "projects");
  /** A transcript of `id` in `cwd` (ROOT by default), mtime now (the newest) unless `ageMs`. */
  const transcript = (id: string, ageMs = 0, cwd = ROOT) => {
    const folder = join(projectsDir, projectFolder(cwd));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${id}.jsonl`);
    writeFileSync(file, "{}");
    if (ageMs) {
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(file, t, t);
    }
    return file;
  };
  return { manager, dir, broadcasts, pty, registry, rows, seed, projectsDir, transcript };
};

const meta = (o: Partial<TuiMeta> = {}): TuiMeta => ({ sessionId: ID, cli: "claude", cliSessionId: A, name: "demo", cwd: ROOT, createdAt: RECENT, state: "exited", exitedAt: RECENT, exitCode: 1, ...o });

const PI_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PI_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** A Pi-adapter manager fixture with a read-only Pi v3 transcript writer and its persisted hook token. */
const piSetup = (o: { run?: TmuxRunner; addProject?: (cwd: string) => void } = {}) => {
  const agentDir = mkdtempSync(join(tmpdir(), "tui-restart-pi-agent-"));
  const sessionDir = join(agentDir, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const adapter = createPiAdapter({
    agentDir,
    sessionDir,
    piBin: () => process.execPath,
    versionRun: async () => ({ status: 0, stdout: "1.12.0\n", stderr: "" }),
    holderProbe: { supported: true, snapshot: () => ({ processes: [], uncertain: false }) },
  });
  const s = setup({ cli: adapter, ...(o.run && { run: o.run }), ...(o.addProject && { addProject: o.addProject }) });
  const writeTranscript = (id: string, cwd: string, text = "pi prompt") => {
    const folder = join(sessionDir, `--${cwd.replace(/[\\/:]/g, "-")}--`);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `2026-12-22T00-00-00Z_${id}.jsonl`);
    writeFileSync(
      file,
      [
        { type: "session", version: 3, id, timestamp: "2026-12-22T00:00:00.000Z", cwd },
        { type: "message", id: "u1", parentId: null, timestamp: "2026-12-22T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    return file;
  };
  const hookToken = (sessionId = ID) =>
    (JSON.parse(readFileSync(s.registry, "utf8")) as { sessions: { sessionId: string; hookToken?: string }[] }).sessions.find((r) => r.sessionId === sessionId)?.hookToken!;
  return { ...s, adapter, agentDir, sessionDir, writeTranscript, hookToken };
};

describe("restart()", () => {
  it("refuses a running session (not_exited) and an unknown one (session_not_found)", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: ROOT, name: "live" });
    const id = (created as { session: { id: string } }).session.id;
    expect(await s.manager.restart(id)).toEqual({ code: "not_exited", message: expect.any(String) });
    expect(await s.manager.restart("nope")).toEqual({ code: "session_not_found", message: expect.any(String) });
  });

  it("loads a legacy cliSessionId record as claude and resumes the same conversation", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.transcript(A);
    // Pre-GH-50 persisted shape: no cli tag and the old cliSessionId key.
    writeFileSync(
      s.registry,
      JSON.stringify({ version: 1, sessions: [{ sessionId: ID, claudeSessionId: A, name: "legacy", cwd: ROOT, createdAt: RECENT, state: "exited", exitedAt: RECENT, exitCode: 1 }] }),
      { mode: 0o600 },
    );
    await s.manager.start();
    const row = s.manager.list().find((r) => r.id === ID)!;
    expect(row).toMatchObject({ cli: "claude", cliSessionId: A, state: "exited" });
    expect(row.capabilities.create).toEqual({ supported: true });
    const restarted = await s.manager.restart(ID);
    expect(restarted).toMatchObject({ session: { id: ID, cli: "claude", cliSessionId: A }, resumed: true });
    const start = t.calls.find((c) => c.includes("new-session"))!;
    expect(start[start.length - 1]).toContain("--resume");
    expect(start[start.length - 1]).toContain(A);
    expect(s.rows()[0]).toMatchObject({ cli: "claude", cliSessionId: A });
    expect(s.rows()[0]).not.toHaveProperty("claudeSessionId");
  });

  it("never resumes a conversation another TUI session already runs, even without a holder file", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    const OTHER = "22222222-3333-4444-5555-666666666666";
    // Two rows: this one owns A, the sibling owns B and is the newer transcript.
    s.transcript(A, 5_000);
    s.transcript(B); // newest, but the sibling session's own conversation
    s.seed([meta(), meta({ sessionId: OTHER, cliSessionId: B, name: "sibling", createdAt: RECENT - 1_000 })]);
    await s.manager.start();
    await s.manager.restart(ID);
    const start = t.calls.find((c) => c.includes("new-session"))!;
    const script = start[start.length - 1]!;
    expect(script).not.toContain(B);
    expect(s.rows().find((r) => r.sessionId === ID)!.cliSessionId).toBe(A);
    // The sibling keeps its conversation.
    expect(s.rows().find((r) => r.sessionId === OTHER)!.cliSessionId).toBe(B);
  });

  it("refuses a cwd that is gone or outside the roots", async () => {
    const s = setup();
    s.transcript(A, 0, join(ROOT, "removed"));
    s.seed([meta({ cwd: join(ROOT, "removed") })]);
    await s.manager.start();
    expect(await s.manager.restart(ID)).toMatchObject({ code: "cwd_not_allowed" });
  });

  it("restarts a Missing-cwd Session into the chosen directory and moves its record there (Claude)", async () => {
    const t = tmux();
    const target = mkdtempSync(join(ROOT, "chosen-"));
    const gone = join(ROOT, "gone-worktree");
    const s = setup({ run: t.run });
    s.transcript(A, 0, gone);
    s.seed([meta({ cwd: gone })]);
    await s.manager.start();
    const restarted = await s.manager.restart(ID, { cwd: target });
    expect(restarted).toMatchObject({ resumed: true, session: { id: ID, cwd: target, state: "idle" } });
    expect(s.rows()[0]).toMatchObject({ cwd: target, cliSessionId: A, state: "running" });
    const start = t.calls.find((c) => c.includes("new-session"))!;
    expect(start[start.indexOf("-c") + 1]).toBe(target);
    const script = start[start.length - 1]!;
    expect(script).toContain(`cd `);
    expect(script).toContain(target);
    expect(script).toContain("--resume");
    expect(script).toContain(A);
    expect(script).not.toContain(gone);

    // Later restarts work normally without asking for a directory again.
    await s.manager.closeSession(ID);
    const again = await s.manager.restart(ID);
    expect(again).toMatchObject({ resumed: true, session: { cwd: target } });
    const last = t.calls.filter((c) => c.includes("new-session")).at(-1)!;
    expect(last[last.indexOf("-c") + 1]).toBe(target);
    expect(last[last.length - 1]).toContain("cd ");
    expect(last[last.length - 1]).toContain(target);
    expect(last[last.length - 1]).toContain("--resume");
  });

  it("refuses an invalid target directory for a Missing-cwd Session and leaves its row exited", async () => {
    const t = tmux();
    const gone = join(ROOT, "gone-invalid");
    const outside = mkdtempSync(join(tmpdir(), "tui-restart-outside-"));
    const s = setup({ run: t.run, allowed: (p) => (p === ROOT ? ROOT : undefined) });
    s.transcript(A, 0, gone);
    s.seed([meta({ cwd: gone })]);
    await s.manager.start();
    expect(await s.manager.restart(ID, { cwd: join(ROOT, "no-such-dir") })).toMatchObject({ code: "cwd_not_allowed" });
    expect(await s.manager.restart(ID, { cwd: outside })).toMatchObject({ code: "cwd_not_allowed" });
    expect(t.calls.some((c) => c.includes("new-session"))).toBe(false);
    expect(s.rows()[0]).toMatchObject({ cwd: gone, state: "exited" });
  });

  it("refuses to move a Missing-cwd Session whose conversation an external CLI holds", async () => {
    const t = tmux();
    let held = false;
    const s = setup({
      run: t.run,
      transcript: {
        newestFor: async () => A,
        newestHeldFor: async () => undefined,
        heldBy: async () => held,
        heldByAny: async (_cwd, id) => held && id === A,
      },
    });
    const gone = join(ROOT, "held-gone");
    const target = mkdtempSync(join(ROOT, "held-target-"));
    s.transcript(A, 0, gone);
    s.seed([meta({ cwd: gone })]);
    await s.manager.start();
    held = true;
    expect(await s.manager.restart(ID, { cwd: target })).toMatchObject({ code: "session_running" });
    expect(t.calls.some((c) => c.includes("new-session"))).toBe(false);
    expect(s.rows()[0]).toMatchObject({ cwd: gone, state: "exited" });
  });

  it("a live pane's own CLI holder repairs a record another session's drift pointed at one conversation", async () => {
    const t = tmux([tmuxNameOf(ID)]);
    // The live pane's pid is 4242; its holder file names B, but the record was drifted to A.
    const s = setup({
      run: async (argv) => {
        if (argv.includes("display-message") && argv[argv.length - 1] === "#{pane_pid}") return { status: 0, stdout: "4242\n", stderr: "" };
        if (argv.includes("display-message")) return { status: 0, stdout: `0  ${ROOT} claude\n`, stderr: "" };
        return t.run(argv);
      },
      transcript: {
        newestFor: async () => undefined,
        newestHeldFor: async () => undefined,
        heldBy: async () => true,
        heldByAny: async () => false,
        holderOfPid: (pid) => (pid === 4242 ? { cliSessionId: B, sdk: false } : undefined),
      },
    });
    s.seed([meta({ state: "running", exitedAt: undefined, exitCode: undefined })]);
    await s.manager.start();
    expect(s.rows()[0]!.cliSessionId).toBe(B);
  });

  it("a live pane whose holder names a continued-in source follows the fork to the new transcript", { tags: ["regression"] }, async () => {
    const t = tmux([tmuxNameOf(ID)]);
    // Like the real background fork: the pane's CLI still holds the finalized source A, and A continues into B.
    const s = setup({
      run: async (argv) => {
        if (argv.includes("display-message") && argv[argv.length - 1] === "#{pane_pid}") return { status: 0, stdout: "4242\n", stderr: "" };
        if (argv.includes("display-message")) return { status: 0, stdout: `0  ${ROOT} claude\n`, stderr: "" };
        return t.run(argv);
      },
      transcript: {
        newestFor: async () => B,
        newestHeldFor: async () => B,
        heldBy: async () => true,
        heldByAny: async () => false,
        holderOfPid: (pid) => (pid === 4242 ? { cliSessionId: A, sdk: false } : undefined),
        continuedIn: async (_cwd, id) => (id === A ? B : undefined),
      },
    });
    s.transcript(A);
    s.transcript(B);
    s.seed([meta({ state: "running", exitedAt: undefined, exitCode: undefined })]);
    await s.manager.start();
    expect(s.rows()[0]!.cliSessionId).toBe(B);
  });

  it("an exited restored row follows a continued-in fork to the new transcript", { tags: ["regression"] }, async () => {
    const s = setup({
      transcript: {
        newestFor: async () => B,
        newestHeldFor: async () => undefined,
        heldBy: async () => false,
        heldByAny: async () => false,
        continuedIn: async (_cwd, id) => (id === A ? B : undefined),
      },
    });
    s.transcript(A);
    s.transcript(B);
    s.seed([meta()]);
    await s.manager.start();
    expect(s.rows()[0]!.cliSessionId).toBe(B);
  });

  it("drops an exited row whose conversation a live CLI holds at startup", async () => {
    const s = setup({
      transcript: {
        newestFor: async () => A,
        newestHeldFor: async () => A,
        heldBy: async () => true,
        // A terminal `claude -r` (or another daemon's SDK session) holds the conversation.
        heldByAny: async (_cwd, id) => id === A,
      },
    });
    s.seed([meta()]);
    await s.manager.start();
    // The conversation now belongs to the live external CLI; the exited TUI row must not hide it (I1/I2/I5).
    expect(s.rows()).toEqual([]);
    expect(s.manager.list()).toEqual([]);
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
  });

  it("keeps an exited row whose own closing process still holds its conversation", { tags: ["regression"] }, async () => {
    let seen: { tuiSessionId?: string; pid?: number } | undefined;
    const s = setup({
      transcript: {
        newestFor: async () => A,
        newestHeldFor: async () => undefined,
        heldBy: async () => false,
        // A just-closed Pi session's own managed process can outlive its pane for a moment; its stable TUI Session
        // marker is passed as `exclude`, so it is not an external CLI taking the conversation over.
        heldByAny: async (_cwd, id, exclude) => {
          seen = exclude;
          return id === A && exclude?.tuiSessionId !== ID;
        },
      },
    });
    s.seed([meta()]);
    await s.manager.start();
    expect(seen?.tuiSessionId).toBe(ID);
    expect(s.rows().map((r) => r.sessionId)).toEqual([ID]);
    expect(s.manager.list().map((r) => r.id)).toEqual([ID]);
  });

  it("drops an exited row when a live external CLI starts driving its conversation later", { tags: ["regression"] }, async () => {
    let held = false;
    const s = setup({
      driftMs: 25,
      transcript: {
        newestFor: async () => A,
        newestHeldFor: async () => A,
        heldBy: async () => held,
        heldByAny: async (_cwd, id) => held && id === A,
      },
    });
    s.seed([meta()]);
    await s.manager.start();
    expect(s.manager.list()).toHaveLength(1);
    // A terminal `claude -r` resumes the conversation while the daemon runs.
    held = true;
    await vi.waitFor(() => expect(s.manager.list()).toEqual([]), { timeout: 2_000 });
    expect(s.rows()).toEqual([]);
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
  });

  it("keeps an exited row whose own tmux pane is still alive even when a live CLI holds its conversation", async () => {
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: `120 36 0 0 ${ROOT}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = setup({
      run,
      transcript: {
        newestFor: async () => A,
        newestHeldFor: async () => undefined,
        heldBy: async () => false,
        heldByAny: async (_cwd, id) => id === A,
      },
    });
    s.seed([meta()]);
    await s.manager.start();
    expect(s.manager.list().find((r) => r.id === ID)?.cliSessionId).toBe(A);
    expect(s.rows()).toHaveLength(1);
  });

  it("resumes the newest transcript, keeps the Session ID, clears the tombstone, and broadcasts idle at the prompt", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.transcript(A); // the stored conversation: the row survives the startup sweep
    s.seed([meta()]);
    await s.manager.start(); // reconciles the exited row (tmux absent)
    s.transcript(A, 2_000); // the old conversation
    s.transcript(B); // /clear's new conversation (newest)
    const result = await s.manager.restart(ID);
    expect(result).toMatchObject({ session: { id: ID, state: "idle", cwd: ROOT }, resumed: true });
    const newSession = t.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.indexOf("-s") + 1]).toBe(tmuxNameOf(ID));
    expect(newSession[newSession.length - 1]).toContain(`--resume`);
    expect(newSession[newSession.length - 1]).toContain(B);
    expect(newSession[newSession.length - 1]).not.toContain("--session-id");
    // The record: same Session ID, the reconciled Claude Session ID, running, no tombstone fields. The old title goes
    // back to the folder name: it named the conversation the row just left, not the one it now resumes.
    expect(s.rows()).toEqual([{ sessionId: ID, cli: "claude", cliSessionId: B, previousCliSessionIds: [A], name: basename(ROOT), cwd: ROOT, createdAt: RECENT, state: "running" }]);
    expect(s.rows()[0]!.state).toBe("running");
    expect(s.rows()[0]!.exitCode).toBeUndefined();
    expect(t.calls.some((c) => c.includes("pipe-pane") && c.includes("-o"))).toBe(true);
    expect(s.broadcasts.filter((m) => m.type === "tui.state" && (m as { state: string }).state === "idle")).toHaveLength(1);
    // The running frame first (the pane re-attaches on it), then the list refresh.
    const tail = s.broadcasts.slice(-2).map((m) => m.type);
    expect(tail).toEqual(["tui.state", "sessions.changed"]);
    // The xterm pane can attach to the restarted runtime.
    expect(await s.manager.attach(ID, {}, { onOutput: () => {} })).toHaveProperty("scrollback");
  });

  it("a Resume that follows the newest transcript to another conversation does not keep its title", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.transcript(A); // the row's own conversation: the row survives the startup sweep
    s.seed([meta({ name: "Old title" })]);
    await s.manager.start();
    s.transcript(A, 2_000); // the conversation the row leaves
    s.transcript(B); // another terminal conversation touched after this row was created
    await s.manager.restart(ID);
    // The title named the conversation the row left; the new one has not named the row yet.
    expect(s.rows()[0]).toMatchObject({ cliSessionId: B, name: basename(ROOT) });
  });

  it("a user-set title survives a Resume onto another conversation", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.transcript(A);
    s.seed([meta({ name: "My session", userTitle: true })]);
    await s.manager.start();
    s.transcript(A, 2_000);
    s.transcript(B);
    await s.manager.restart(ID);
    expect(s.rows()[0]).toMatchObject({ cliSessionId: B, name: "My session", userTitle: true });
  });

  it("a Resume of the same conversation keeps its title", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.transcript(A);
    s.seed([meta({ name: "demo" })]);
    await s.manager.start();
    expect(await s.manager.restart(ID)).toMatchObject({ resumed: true });
    expect(s.rows()[0]).toMatchObject({ cliSessionId: A, name: "demo" });
  });

  it("fresh starts a new Claude conversation (--session-id), not a resume", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    s.transcript(A); // the row survives the startup sweep; `fresh` ignores it
    s.seed([meta()]);
    await s.manager.start();
    s.transcript(B);
    const result = await s.manager.restart(ID, { fresh: true });
    expect(result).toMatchObject({ resumed: false });
    const claudeId = (result as { session: { cliSessionId?: string } }).session;
    const newSession = t.calls.find((c) => c.includes("new-session"))!;
    expect(newSession[newSession.length - 1]).toContain("--session-id");
    expect(newSession[newSession.length - 1]).not.toContain("--resume");
    expect(s.rows()[0]!.cliSessionId).not.toBe(B);
    expect(claudeId).toBeTruthy();
  });

  it("a stale tombstone is killed before the new session starts", async () => {
    const t = tmux([tmuxNameOf(ID)]);
    const s = setup({ run: t.run });
    s.transcript(A); // the stored conversation: the row survives the startup sweep
    s.seed([meta()]);
    await s.manager.start(); // the dead-pane cleanup kills it; restart kills again defensively
    s.transcript(B);
    await s.manager.restart(ID);
    const kill = t.calls.findIndex((c) => c.includes("kill-session"));
    const start = t.calls.findIndex((c) => c.includes("new-session"));
    expect(kill).toBeGreaterThanOrEqual(0);
    expect(kill).toBeLessThan(start);
  });

  it("a stored id with no transcript refuses the Resume and leaves the row exited", async () => {
    const t = tmux();
    const s = setup({ run: t.run });
    const file = s.transcript(A); // a real conversation at exit: the row survives the startup sweep
    s.seed([meta()]);
    await s.manager.start();
    rmSync(file); // the transcript disappears after the exit (e.g. an external cleanup)
    // Resume never starts a new conversation on its own.
    expect(await s.manager.restart(ID)).toMatchObject({ code: "no_transcript" });
    expect(t.calls.some((c) => c.includes("new-session"))).toBe(false);
    expect(s.rows()[0]!.state).toBe("exited");
    expect(s.broadcasts.filter((m) => m.type === "tui.state")).toEqual([]);
  });

  it("a failed restart leaves the row exited and kills its half-built tmux session", async () => {
    const t = tmux();
    const s = setup({
      run: async (argv) => (argv.includes("new-session") ? { status: 1, stdout: "", stderr: "boom" } : t.run(argv)),
    });
    s.transcript(A); // a resumable conversation: the failure below is tmux's, not a missing transcript
    s.seed([meta()]);
    await s.manager.start();
    expect(await s.manager.restart(ID)).toMatchObject({ code: "tmux_failed" });
    expect(s.manager.list()[0]!.state).toBe("exited");
    expect(s.rows()[0]!.state).toBe("exited");
  });
});

describe("restart never resumes another live CLI's conversation", () => {
  it("resumes its own conversation even when its just-exited managed process is still visible", { tags: ["regression"] }, async () => {
    const t = tmux();
    const s = setup({
      run: t.run,
      transcript: {
        newestFor: async () => A,
        newestHeldFor: async () => undefined,
        heldBy: async () => false,
        heldByAny: async (_cwd, id, exclude) => id === A && exclude?.tuiSessionId !== ID,
      },
    });
    s.transcript(A);
    s.seed([meta()]);
    await s.manager.start();
    expect(await s.manager.restart(ID)).toMatchObject({ resumed: true });
    const cmd = t.calls.find((c) => c.includes("new-session"))!;
    expect(cmd[cmd.length - 1]).toContain("--resume");
    expect(cmd[cmd.length - 1]).toContain(A);
  });

  it("an SDK-held newer transcript in the folder is skipped; the stored TUI conversation resumes", async () => {
    const t = tmux();
    const s = setup({
      run: t.run,
      transcript: {
        newestFor: async () => B,
        newestHeldFor: async () => B,
        heldBy: async () => false,
        // An SDK session started elsewhere holds B: it is not this pane's conversation.
        heldByAny: async (_cwd: string, id: string) => id === B,
      },
    });
    s.seed([meta()]);
    await s.manager.start();
    s.transcript(A, 2_000);
    s.transcript(B); // newer, but another CLI holds it
    await s.manager.restart(ID);
    const cmd = t.calls.find((c) => c.includes("new-session"))!;
    expect(cmd[cmd.length - 1]).toContain("--resume");
    expect(cmd[cmd.length - 1]).toContain(A);
    expect(cmd[cmd.length - 1]).not.toContain(B);
    expect(s.rows()[0]!.cliSessionId).toBe(A);
  });
});

describe("restart() a Missing-cwd Pi Session", () => {
  it("launches the transcript jsonl absolute path and moves the record only after Pi continues in the chosen directory", async () => {
    const t = tmux();
    const target = mkdtempSync(join(ROOT, "pi-chosen-continue-"));
    const gone = join(ROOT, "gone-pi-continue");
    const added: string[] = [];
    const s = piSetup({ run: t.run, addProject: (cwd) => added.push(cwd) });
    const file = s.writeTranscript(PI_A, gone, "continue prompt");
    s.seed([meta({ cli: "pi", cliSessionId: PI_A, cwd: gone, name: basename(gone) })]);
    await s.manager.start();

    const restarted = await s.manager.restart(ID, { cwd: target });
    expect(restarted).toMatchObject({ resumed: true, session: { id: ID, cli: "pi", cliSessionId: PI_A, cwd: gone, state: "idle" } });
    const start = t.calls.find((c) => c.includes("new-session"))!;
    expect(start[start.indexOf("-c") + 1]).toBe(target);
    const script = start[start.length - 1]!;
    expect(script).toContain("cd ");
    expect(script).toContain(target);
    expect(script).toContain("--session ");
    expect(script).toContain(file);
    expect(script).toMatch(/--session\s+.*\.jsonl/);
    expect(script).not.toContain("--session-id");
    expect(script).toContain(`export ${PI_HOLDER_SESSION_ENV}='${PI_A}'`);
    // The record has not moved yet: Pi first shows its native Continue / Fork / Cancel prompt.
    expect(s.rows()[0]).toMatchObject({ cwd: gone, cliSessionId: PI_A, name: basename(gone), state: "running" });
    expect(added).toContain(target);
    expect(added).not.toContain(gone);

    // Pi chose "Continue in D": a startup SessionStart with the same conversation id and hook cwd D.
    expect(s.manager.hook(ID, s.hookToken(), { type: "session_start", reason: "startup", sessionId: PI_A, sessionFile: file, cwd: target })).toBe("ok");
    await vi.waitFor(() => expect(s.rows()[0]).toMatchObject({ cwd: target, cliSessionId: PI_A, name: basename(target), state: "running" }));
    expect(s.rows()[0]).not.toHaveProperty("previousCliSessionIds");
    expect(s.manager.list().find((r) => r.id === ID)).toMatchObject({ cwd: target, cliSessionId: PI_A, state: "idle" });
    // The transcript still finds its history by cliSessionId across directories (header cwd is the old one).
    expect(await s.manager.transcript(ID)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "continue prompt" })]) });
  });

  it("switches to the forked conversation on Pi's Fork choice, keeping the old id as previous and the same TUI Session row", async () => {
    const t = tmux();
    const target = mkdtempSync(join(ROOT, "pi-chosen-fork-"));
    const gone = join(ROOT, "gone-pi-fork");
    const s = piSetup({ run: t.run });
    const oldFile = s.writeTranscript(PI_A, gone, "old prompt");
    s.seed([meta({ cli: "pi", cliSessionId: PI_A, cwd: gone, name: basename(gone) })]);
    await s.manager.start();
    await s.manager.restart(ID, { cwd: target });

    // Pi forked into D: a new conversation id and transcript (header cwd = D), reported as the startup SessionStart.
    const newFile = s.writeTranscript(PI_B, target, "forked prompt");
    expect(s.manager.hook(ID, s.hookToken(), { type: "session_start", reason: "startup", sessionId: PI_B, sessionFile: newFile, cwd: target })).toBe("ok");
    expect(s.rows()).toHaveLength(1);
    expect(s.manager.list()).toHaveLength(1);
    await vi.waitFor(() => expect(s.rows()[0]).toMatchObject({ cwd: target, cliSessionId: PI_B, previousCliSessionIds: [PI_A], name: basename(target), state: "running" }));
    expect(s.manager.list().find((r) => r.id === ID)).toMatchObject({ cwd: target, cliSessionId: PI_B, state: "idle" });
    expect(s.manager.conversationIds().has(PI_A)).toBe(true);
    expect(s.manager.conversationIds().has(PI_B)).toBe(true);
    // The old conversation still belongs to this TUI Session (the same rule as /new and /fork).
    expect(await s.manager.create({ cwd: target, name: "old", cli: "pi", resumeSessionId: PI_A })).toMatchObject({ code: "session_owned" });
    // The transcript page reads the forked conversation.
    expect(await s.manager.transcript(ID)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "forked prompt" })]) });
    expect(oldFile).toContain(`_${PI_A}.jsonl`);

    // Later normal restarts resume the new conversation id in the new directory.
    await s.manager.closeSession(ID);
    const again = await s.manager.restart(ID);
    expect(again).toMatchObject({ resumed: true, session: { cwd: target, cliSessionId: PI_B, state: "idle" } });
    const script = t.calls.filter((c) => c.includes("new-session")).at(-1)!.at(-1)!;
    expect(script).toContain("--session ");
    expect(script).toContain(PI_B);
    expect(script).not.toContain(newFile);
  });

  it("keeps the record exited with its id and cwd unchanged when Pi's choice is cancelled", async () => {
    let paneDead = false;
    const target = mkdtempSync(join(ROOT, "pi-chosen-cancel-"));
    const gone = join(ROOT, "gone-pi-cancel");
    const calls: string[][] = [];
    const run: TmuxRunner = async (argv) => {
      calls.push(argv);
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" };
      if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
      if (argv.includes("display-message")) {
        const tpl = argv[argv.length - 1] ?? "";
        if (tpl.startsWith("#{window_width}")) return { status: 0, stdout: paneDead ? `120 36 1 0 ${target}\n` : `120 36 0  ${target}\n`, stderr: "" };
        if (tpl === "#{pane_pid}") return { status: 0, stdout: "4242\n", stderr: "" };
        return { status: 0, stdout: `0  ${target} pi\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = piSetup({ run });
    const oldFile = s.writeTranscript(PI_A, gone, "cancel prompt");
    const before = readFileSync(oldFile, "utf8");
    s.seed([meta({ cli: "pi", cliSessionId: PI_A, cwd: gone, name: basename(gone) })]);
    await s.manager.start();
    await s.manager.restart(ID, { cwd: target });
    expect(s.manager.list().find((r) => r.id === ID)).toMatchObject({ cwd: gone, cliSessionId: PI_A, state: "idle" });

    // Pi's Cancel exits the process before loading the extension: no SessionStart/SessionEnd hook, just the pane ending.
    paneDead = true;
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === ID)?.state).toBe("exited"), { timeout: 3_000 });
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject({ cwd: gone, cliSessionId: PI_A, state: "exited" });
    expect(s.rows()[0]).not.toHaveProperty("previousCliSessionIds");
    expect(s.rows()[0]!.cliSessionId).toBe(PI_A);
    expect(readFileSync(oldFile, "utf8")).toBe(before);
    // The exited row still reads its transcript by id across directories.
    expect(await s.manager.transcript(ID)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "cancel prompt" })]) });
  });

  it("keeps a normal-cwd Pi resume on the conversation id without a relocation or deferred move", async () => {
    const t = tmux();
    const s = piSetup({ run: t.run });
    const file = s.writeTranscript(PI_A, ROOT, "normal prompt");
    s.seed([meta({ cli: "pi", cliSessionId: PI_A, cwd: ROOT, name: "normal" })]);
    await s.manager.start();
    const restarted = await s.manager.restart(ID);
    expect(restarted).toMatchObject({ resumed: true, session: { id: ID, cli: "pi", cliSessionId: PI_A, cwd: ROOT, state: "idle" } });
    expect(s.rows()[0]).toMatchObject({ cwd: ROOT, cliSessionId: PI_A, state: "running" });
    const script = t.calls.find((c) => c.includes("new-session"))!.at(-1)!;
    expect(script).toContain("--session ");
    expect(script).toContain(PI_A);
    expect(script).not.toContain(file);
    expect(script).not.toContain("--session-id");
  });
});

describe("create() adopting a Missing-cwd External Pi conversation", () => {
  it("launches the transcript jsonl path in the chosen directory and keeps the conversation on Continue", async () => {
    const t = tmux();
    const target = mkdtempSync(join(ROOT, "pi-ext-continue-"));
    const gone = join(ROOT, "gone-pi-ext-continue");
    const s = piSetup({ run: t.run });
    const file = s.writeTranscript(PI_A, gone, "external continue prompt");
    const created = await s.manager.create({ cwd: target, name: "Gone external", cli: "pi", resumeSessionId: PI_A });
    const sessionId = (created as { session: { id: string } }).session.id;
    expect(created).toMatchObject({ session: { id: sessionId, cli: "pi", cliSessionId: PI_A, cwd: target, state: "idle" } });
    const start = t.calls.find((c) => c.includes("new-session"))!;
    expect(start[start.indexOf("-c") + 1]).toBe(target);
    const script = start[start.length - 1]!;
    expect(script).toContain("cd ");
    expect(script).toContain(target);
    expect(script).toContain("--session ");
    expect(script).toContain(file);
    expect(script).not.toContain("--session-id");
    expect(script).toContain(`export ${PI_HOLDER_SESSION_ENV}='${PI_A}'`);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject({ sessionId, cwd: target, cliSessionId: PI_A, state: "running" });

    // Pi chose "Continue in D": a startup SessionStart with the same conversation id still open in the old file.
    expect(s.manager.hook(sessionId, s.hookToken(sessionId), { type: "session_start", reason: "startup", sessionId: PI_A, sessionFile: file, cwd: target })).toBe("ok");
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject({ sessionId, cwd: target, cliSessionId: PI_A, state: "running" });
    expect(s.rows()[0]).not.toHaveProperty("previousCliSessionIds");
    expect(s.manager.list().find((r) => r.id === sessionId)).toMatchObject({ cwd: target, cliSessionId: PI_A, state: "idle" });
    expect(await s.manager.transcript(sessionId)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "external continue prompt" })]) });
  });

  it("switches to the forked conversation on Pi's Fork choice, keeping the old id as previous and the same TUI Session row", async () => {
    const t = tmux();
    const target = mkdtempSync(join(ROOT, "pi-ext-fork-"));
    const gone = join(ROOT, "gone-pi-ext-fork");
    const s = piSetup({ run: t.run });
    s.writeTranscript(PI_A, gone, "external old prompt");
    const created = await s.manager.create({ cwd: target, name: "Gone external", cli: "pi", resumeSessionId: PI_A });
    const sessionId = (created as { session: { id: string } }).session.id;

    // Pi forked into D: a new conversation id and transcript (header cwd = D), reported as the startup SessionStart.
    const newFile = s.writeTranscript(PI_B, target, "external forked prompt");
    expect(s.manager.hook(sessionId, s.hookToken(sessionId), { type: "session_start", reason: "startup", sessionId: PI_B, sessionFile: newFile, cwd: target })).toBe("ok");
    expect(s.rows()).toHaveLength(1);
    expect(s.manager.list()).toHaveLength(1);
    await vi.waitFor(() => expect(s.rows()[0]).toMatchObject({ sessionId, cwd: target, cliSessionId: PI_B, previousCliSessionIds: [PI_A], name: basename(target), state: "running" }));
    expect(s.manager.list().find((r) => r.id === sessionId)).toMatchObject({ cwd: target, cliSessionId: PI_B, state: "idle" });
    expect(s.manager.conversationIds().has(PI_A)).toBe(true);
    expect(s.manager.conversationIds().has(PI_B)).toBe(true);
    expect(await s.manager.create({ cwd: target, name: "old", cli: "pi", resumeSessionId: PI_A })).toMatchObject({ code: "session_owned" });
    expect(await s.manager.transcript(sessionId)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "external forked prompt" })]) });
  });

  it("leaves a clean exited record unchanged when Pi's choice is cancelled", async () => {
    let paneDead = false;
    const target = mkdtempSync(join(ROOT, "pi-ext-cancel-"));
    const gone = join(ROOT, "gone-pi-ext-cancel");
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" };
      if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN", stderr: "" };
      if (argv.includes("display-message")) {
        const tpl = argv[argv.length - 1] ?? "";
        if (tpl.startsWith("#{window_width}")) return { status: 0, stdout: paneDead ? `120 36 1 0 ${target}\n` : `120 36 0 0 ${target}\n`, stderr: "" };
        if (tpl === "#{pane_pid}") return { status: 0, stdout: "4242\n", stderr: "" };
        return { status: 0, stdout: `0  ${target} pi\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const s = piSetup({ run });
    const oldFile = s.writeTranscript(PI_A, gone, "external cancel prompt");
    const before = readFileSync(oldFile, "utf8");
    const created = await s.manager.create({ cwd: target, name: "Gone external", cli: "pi", resumeSessionId: PI_A });
    const sessionId = (created as { session: { id: string } }).session.id;

    // Pi's Cancel exits the process before loading the extension: no SessionStart/SessionEnd hook, just the pane ending.
    paneDead = true;
    await vi.waitFor(() => expect(s.manager.list().find((r) => r.id === sessionId)?.state).toBe("exited"), { timeout: 3_000 });
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject({ sessionId, cwd: target, cliSessionId: PI_A, state: "exited" });
    expect(s.rows()[0]).not.toHaveProperty("pendingRelocation");
    expect(s.rows()[0]).not.toHaveProperty("previousCliSessionIds");
    expect(readFileSync(oldFile, "utf8")).toBe(before);
    expect(await s.manager.transcript(sessionId)).toMatchObject({ parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "external cancel prompt" })]) });
  });
});
