// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLI_CAPABILITY_KEYS, type ServerMessage, type SessionListItem } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createClaudeAdapter } from "../../src/cli/claude.ts";
import { transcriptFile } from "../../src/transcript-reader.ts";
import { createTuiManager, type TuiListener, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import { RESIZE_TRAILING_MS } from "../../src/tui-session/runtime.ts";
import type { TranscriptProbe } from "../../src/tui-session/transcript-probe.ts";
import type { TmuxError, TmuxRun, TmuxRunner } from "../../src/tui-session/tmux.ts";
import type { CliAdapter } from "../../src/cli/adapter.ts";
import { withClaudeCli, type ClaudeTestManagerOptions } from "../cli/helpers.ts";
import { tmuxNameOf } from "../../src/tui-session/reconcile.ts";

/** A transcript file of `id` in `cwd`: what the resume probe looks for. */
const writeTranscript = (projectsDir: string, cwd: string, id: string) => {
  const file = transcriptFile(projectsDir, cwd, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{}\n");
  return file;
};

/** The fake runner: records argv, answers tmux probes and canned pane text. */
const recording = (stdout = "") => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    if (argv[argv.length - 1] === "tmux" || argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    return { status: 0, stdout, stderr: "" };
  };
  return { calls, run };
};

/** A fake tmux runner whose capture-pane answers are held until the test releases each snapshot gate. */
const gatedSnapshots = () => {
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

const REAL = mkdtempSync(join(tmpdir(), "tui-real-"));
const setup = (o: ClaudeTestManagerOptions = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-mgr-"));
  const dir2 = mkdtempSync(join(tmpdir(), "tui-mgr2-"));
  const broadcasts: ServerMessage[] = [];
  const pty = {
    fd: 3,
    _socket: { destroyed: false },
    writes: [] as Buffer[],
    onData: () => {},
    onExit: (cb?: (code: number) => void) => {
      if (cb) ptyDeaths.x.push(cb);
    },
    resize: () => {},
    kill: () => {},
  };
  const ptyDeaths = { x: [] as ((code: number) => void)[] };
  const base: ClaudeTestManagerOptions = {
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    allowed: () => REAL,
    claudeBin: () => process.execPath,
    // A fake tmux by default: no create may start a real tmux server (C11); a test that records passes its own run.
    run: recording().run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: (_fd, chunk) => ((pty.writes.push(chunk), chunk.length)),
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
  };
  const mgr = createTuiManager(withClaudeCli({ ...base, ...o }));
  return { mgr, calls: recording().calls, broadcasts, pty, dir, ptyDeaths };
};

describe("tui.create sequence (DESIGN section 6.1)", () => {
  it("resumeSessionId resumes that transcript into a new TUI Session id", async () => {
    const r = recording();
    const { mgr } = setup({ run: r.run });
    const resume = "aaaaaaaa-1111-2222-3333-444444444444";
    const created = await mgr.create({ cwd: REAL, name: "resumed", resumeSessionId: resume });
    expect(created).toMatchObject({ session: { cliSessionId: resume, state: "idle" } });
    const start = r.calls.find((c) => c.includes("new-session"))!;
    const script = start[start.length - 1]!;
    expect(script).toContain("--resume");
    expect(script).toContain(resume);
    expect(script).not.toContain("--session-id");
  });

  it("resumeSessionId refuses a malformed id, an owned conversation and one another CLI holds", async () => {
    const resume = "bbbbbbbb-1111-2222-3333-444444444444";
    const plain = setup();
    expect(await plain.mgr.create({ cwd: REAL, name: "bad", resumeSessionId: "not-a-uuid" })).toMatchObject({ code: "bad_request" });
    expect(await plain.mgr.create({ cwd: REAL, name: "one", resumeSessionId: resume })).toHaveProperty("session");
    // The first session owns that conversation now.
    expect(await plain.mgr.create({ cwd: REAL, name: "two", resumeSessionId: resume })).toMatchObject({ code: "session_owned" });

    const held = setup({
      transcript: {
        newestFor: async () => undefined,
        newestHeldFor: async () => undefined,
        heldBy: async () => true,
        heldByAny: async () => true,
      },
    });
    expect(await held.mgr.create({ cwd: REAL, name: "held", resumeSessionId: "cccccccc-1111-2222-3333-444444444444" })).toMatchObject({ code: "session_running" });
  });

  it("resumeSessionId answers no_transcript when the folder has no such transcript", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-projects-"));
    const s = setup({
      projectsDir,
      transcript: {
        newestFor: async () => undefined,
        newestHeldFor: async () => undefined,
        heldBy: async () => false,
        heldByAny: async () => false,
      },
    });
    expect(await s.mgr.create({ cwd: REAL, name: "missing", resumeSessionId: "dddddddd-1111-2222-3333-444444444444" })).toMatchObject({ code: "no_transcript" });
  });

  it("resumeSessionId finds a transcript under another, deleted cwd and starts in the chosen cwd", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-projects-"));
    const r = recording();
    const { mgr } = setup({ projectsDir, run: r.run });
    const resume = "eeeeeeee-1111-2222-3333-444444444444";
    const gone = join(REAL, ".claude", "worktrees", "gone");
    const file = transcriptFile(projectsDir, gone, resume);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, sessionId: resume, cwd: gone, message: { role: "user", content: "Deleted worktree prompt" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: resume, cwd: gone, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }] } }),
      ].join("\n") + "\n",
    );
    expect(existsSync(gone)).toBe(false);
    const created = await mgr.create({ cwd: REAL, name: "fallback", resumeSessionId: resume });
    expect(created).toMatchObject({ session: { cliSessionId: resume, cwd: REAL, state: "idle", title: "Deleted worktree prompt" } });
    const start = r.calls.find((c) => c.includes("new-session"))!;
    expect(start[start.indexOf("-c") + 1]).toBe(REAL);
    const script = start[start.length - 1]!;
    expect(script).toContain("cd ");
    expect(script).toContain(REAL);
    expect(script).toContain("--resume");
    expect(script).toContain(resume);
    expect(script).not.toContain(gone);
  });

  it("runs config, new-session, mkfifo, pipe-pane, session options, capture seed, then the Attach PTY", async () => {
    const r = recording();
    const { mgr } = setup({ run: r.run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    expect(created).toMatchObject({
      session: {
        id: expect.any(String),
        cwd: REAL,
        state: "idle",
        terminalId: expect.stringMatching(/^tui:/),
        title: "demo",
      },
    });
    // A TUI row is live by the wire's own convention (an absent `live` = a process runs); it is never idle-closed (R15).
    expect((created as { session: Record<string, unknown> }).session.live).toBeUndefined();
    // The argv order: config first, the session on the private socket with the quoted start command, the FIFO and
    // pipe-pane next, session options, then the capture backfill.
    expect(r.calls.some((c) => c.includes("new-session"))).toBe(true);
    const newSession = r.calls.find((c) => c.includes("new-session"))!;
    expect(newSession.slice(0, 8)).toEqual(["tmux", "-S", expect.stringContaining("tmux.sock"), "-f", expect.stringContaining("tmux.conf"), "new-session", "-d", "-s"]);
    expect(newSession[newSession.length - 1]).toContain("exec");
    expect(newSession[newSession.length - 1]).toContain("--session-id");
    const pipe = r.calls.find((c) => c.includes("pipe-pane"))!;
    expect(pipe[pipe.length - 1]).toContain(".fifo");
    expect(r.calls.some((c) => c.includes("set"))).toBe(true);
    expect(r.calls.some((c) => c.includes("capture-pane"))).toBe(true);
  });

  it("refuses resume: \"last\" until M1 metadata exists, and answers tmux_missing", async () => {
    const { mgr } = setup();
    const refused = await mgr.create({ cwd: REAL, name: "demo", resume: "last" });
    expect(refused).toEqual({ code: "bad_request", message: expect.any(String) });
    const missing = setup({ run: async () => ({ status: 127, stdout: "", stderr: "not found" }) });
    const gone = await missing.mgr.create({ cwd: REAL, name: "demo" });
    expect(gone).toEqual({ code: "tmux_missing", message: expect.any(String) });
  });

  it("refuses a cwd outside the roots", async () => {
    const { mgr } = setup({ allowed: () => undefined });
    const gone = await mgr.create({ cwd: "/etc", name: "demo" });
    expect(gone).toEqual({ code: "cwd_not_allowed", message: expect.any(String) });
  });
});

describe("transcript cache cleanup on record deletion", () => {
  it("drops the reader cache entry when a session is deleted and when an external transcript row is deleted", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-drop-"));
    const dropped: (string | undefined)[] = [];
    const adapter = createClaudeAdapter({ claudeBin: () => process.execPath, projectsDir, incrementalTranscripts: true });
    const reader = adapter.transcript.reader!;
    const cli = {
      ...adapter,
      transcript: {
        ...adapter.transcript,
        reader: {
          ...reader,
          drop: (file?: string) => {
            dropped.push(file);
            reader.drop(file);
          },
        },
      },
    };
    const { mgr } = setup({ cli });
    const created = await mgr.create({ cwd: REAL, name: "drop-me" });
    const session = (created as { session: { id: string; cliSessionId: string } }).session;
    const file = adapter.transcript.file(REAL, session.cliSessionId);
    expect(file).toBeTruthy();
    expect(await mgr.delete(session.id)).toBeUndefined();
    expect(dropped).toContain(file);

    const extId = "eeeeeeee-1111-4222-8333-444444444444";
    const extFile = transcriptFile(projectsDir, REAL, extId);
    mkdirSync(dirname(extFile), { recursive: true });
    writeFileSync(extFile, JSON.stringify({ type: "user", uuid: "u1", cwd: REAL, message: { role: "user", content: "hi" } }) + "\n");
    expect(await mgr.delete(extId)).toBeUndefined();
    expect(dropped).toContain(extFile);
  });
});

describe("registry, attach and the tui: terminal routing", () => {
  it("a created session attaches atomically and detaches; the tmux session is not touched", async () => {
    const r = recording();
    const { mgr } = setup({ run: r.run });
    await mgr.create({ cwd: REAL, name: "demo" });
    const records = mgr.list();
    expect(records.length).toBeGreaterThanOrEqual(1);
    const id = records[0]!.id;
    const seen: string[] = [];
    const l: TuiListener = { onOutput: (d) => seen.push(d) };
    const attached = await mgr.attach(id, {}, l);
    expect(attached && "scrollback" in attached ? attached.scrollback : undefined).toBe("");
    mgr.detach(id, {});
    // terminal.id routes input and resize into the Attach PTY of that session.
    const term = mgr.terminal(`tui:${id}`);
    expect(term?.sessionId).toBe(id);
    expect(term?.write("k")).toBeUndefined();
    expect(term?.resize(80, 24)).toBeUndefined();
    expect(mgr.terminal("11111111-2222-3333-4444-555555555555")).toBeUndefined();
  });

  it("attach of an unknown session is session_not_found", async () => {
    const { mgr } = setup();
    expect(await mgr.attach("nope", {}, { onOutput: () => {} })).toEqual({ code: "session_not_found", message: expect.any(String) });
  });

  it("attach sends a fresh capture-pane screen snapshot rendered with the app's modes, not a raw ring replay", async () => {
    const run: TmuxRunner = async (argv) => {
      if (argv.includes("capture-pane")) return { status: 0, stdout: "\x1b[31mhello\x1b[0m\n\n❯ hi\n", stderr: "" };
      if (argv.some((w) => w.includes("#{cursor_x}"))) return { status: 0, stdout: "4 2 1 1 0\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    // The live stream enabled alternate screen, mouse tracking and bracketed paste; the snapshot carries them.
    mgr.onFifoChunk(id, Buffer.from("\x1b[?1049h\x1b[?1000h\x1b[?2004h"));
    const attached = await mgr.attach(id, {}, { onOutput: () => {} });
    const text = Buffer.from((attached as { scrollback: string }).scrollback, "base64").toString("utf8");
    expect(text.startsWith("\x1b[?1049h")).toBe(true);
    expect(text).toContain("\x1b[?1000h\x1b[?2004h");
    expect(text).toContain("\x1b[3;1H❯ hi");
    expect(text).toContain("\x1b[3;5H\x1b[?25h");
  });

  it("attach reports the pane size the snapshot was captured at; a resize notifies every attached listener", async () => {
    const run: TmuxRunner = async (argv) => {
      if (argv.includes("capture-pane")) return { status: 0, stdout: "hello\n", stderr: "" };
      if (argv.some((w) => w.includes("#{pane_width}"))) return { status: 0, stdout: "132 43\n", stderr: "" };
      if (argv.some((w) => w.includes("#{cursor_x}"))) return { status: 0, stdout: "0 0 1 1 0\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    const seen: string[] = [];
    const sizes: string[] = [];
    const attached = await mgr.attach(id, {}, { onOutput: () => {}, onResize: (c, r) => sizes.push(`${c}x${r}`) });
    expect(attached).toMatchObject({ cols: 132, rows: 43 });
    if (!("code" in attached)) attached.flush();
    const second = await mgr.attach(id, {}, { onOutput: (d) => seen.push(d), onResize: (c, r) => sizes.push(`${c}x${r}`) });
    if (!("code" in second)) second.flush();
    mgr.onFifoChunk(id, Buffer.from("x"));
    expect(seen).toEqual([Buffer.from("x").toString("base64")]);
    vi.useFakeTimers();
    try {
      expect(mgr.terminal(`tui:${id}`)!.resize(100, 40)).toBeUndefined();
      expect(sizes).toEqual([]);
      vi.advanceTimersByTime(RESIZE_TRAILING_MS);
      expect(sizes).toEqual(["100x40", "100x40"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a configurable held budget: snapshot-time overflow pauses with one reset frame and drops held frames", { tags: ["regression"] }, async () => {
    const g = gatedSnapshots();
    const { mgr } = setup({ run: g.run, heldMaxBytes: 8 });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    g.arm();
    const outputs: string[] = [];
    let resets = 0;
    const a = mgr.attach(id, {}, { onOutput: (d) => outputs.push(d), onReset: () => resets++ });
    await g.gate(1);
    mgr.onFifoChunk(id, Buffer.from("1234567890")); // base64 is 16 bytes: over the configured 8-byte held budget
    g.gates[0]!.release();
    const attached = await a;
    if (!("code" in attached)) attached.flush();
    expect(resets).toBe(1);
    expect(outputs).toEqual([]);
    // Paused: more output is neither delivered nor accumulated, and no reset storm follows.
    mgr.onFifoChunk(id, Buffer.from("after"));
    expect(outputs).toEqual([]);
    expect(resets).toBe(1);
  });

  it("honors a configurable listener backlog threshold and resumes ordered output after re-attach", { tags: ["regression"] }, async () => {
    const { mgr } = setup({ listenerBacklogBytes: 8 });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    const owner = {};
    let backlog = 0;
    const outputs: string[] = [];
    let resets = 0;
    const attached = await mgr.attach(id, owner, { onOutput: (d) => outputs.push(d), onReset: () => resets++, backlog: () => backlog });
    if (!("code" in attached)) attached.flush();
    backlog = 9;
    mgr.onFifoChunk(id, Buffer.from("x"));
    expect(outputs).toEqual([]);
    expect(resets).toBe(1);
    mgr.onFifoChunk(id, Buffer.from("y"));
    expect(outputs).toEqual([]);
    expect(resets).toBe(1);
    backlog = 0;
    const resumed: string[] = [];
    const again = await mgr.attach(id, owner, { onOutput: (d) => resumed.push(d), backlog: () => backlog });
    if (!("code" in again)) again.flush();
    mgr.onFifoChunk(id, Buffer.from("one\n"));
    mgr.onFifoChunk(id, Buffer.from("two\n"));
    expect(resumed).toEqual([Buffer.from("one\n").toString("base64"), Buffer.from("two\n").toString("base64")]);
  });

  it("list rows carry the state, the cwd, the terminal id and the transcript flag", async () => {
    const { mgr } = setup();
    await mgr.create({ cwd: REAL, name: "demo" });
    const row = mgr.list()[0]!;
    expect(row.state).toBe("idle");
    expect(row.cwd).toBe(REAL);
    expect(row.terminalId).toMatch(/^tui:/);
    expect(row.transcript).toBe(false);
  });
});

describe("state and teardown", () => {
  it("broadcasts tui.state idle at the prompt on create and sessions.changed once", async () => {
    const { mgr, broadcasts } = setup();
    await mgr.create({ cwd: REAL, name: "demo" });
    expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "idle")).toBe(true);
    expect(broadcasts.filter((m) => m.type === "sessions.changed").length).toBe(1);
  });

  it("close stops the pollers; it never kills tmux", async () => {
    const r = recording();
    const { mgr, pty } = setup({ run: r.run });
    await mgr.create({ cwd: REAL, name: "demo" });
    mgr.close();
    expect(pty).toBeTruthy();
    // No kill-session in the recorded commands.
    expect(r.calls.every((c) => c[1] !== "kill-session")).toBe(true);
  });

  it("A1 closeSession kills a running session, keeps the row exited (restartable, no attach) and broadcasts", async () => {
    const r = recording();
    const { mgr, broadcasts } = setup({ run: r.run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    r.calls.length = 0;
    broadcasts.length = 0;
    const closed = await mgr.closeSession(id);
    expect(closed).toMatchObject({ session: { id, state: "exited", terminalId: `tui:${id}` } });
    expect(r.calls.some((c) => c.includes("kill-session"))).toBe(true);
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "exited" }));
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "sessions.changed" }));
    // An exited record has no runtime, so a stale tab cannot attach; the record itself stays, so Restart is available.
    expect(await mgr.attach(id, {}, { onOutput: () => {} })).toMatchObject({ code: "session_not_found" });
    expect(mgr.list()).toHaveLength(1);
    expect(mgr.list()[0]!.state).toBe("exited");
    // Closing again answers not_running (the same meaning as tui.restart's not_exited, from the other side).
    expect(await mgr.closeSession(id)).toMatchObject({ code: "not_running" });
    // Restarting is unchanged: only an exited session restarts.
    expect(await mgr.restart(id)).toMatchObject({ session: { id, state: "idle" } });
  });

  it("A1 closeSession of an unknown session is session_not_found", async () => {
    const { mgr } = setup();
    expect(await mgr.closeSession("nope")).toMatchObject({ code: "session_not_found" });
  });
});

describe("the persisted registry (M1)", () => {
  // The M2 hookToken is covered by manager-hooks.test.ts; these M1 row assertions compare the metadata.
  const registryOf = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions.map((r: Record<string, unknown>) => {
      delete r.hookToken;
      return r;
    }) as Record<string, unknown>[];

  it("create saves the row 0600 with the session's ids and cwd", async () => {
    const { mgr, dir } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    expect(statSync(join(dir, "tui-sessions.json")).mode & 0o777).toBe(0o600);
    expect(registryOf(dir)).toEqual([{ sessionId: id, cli: "claude", cliSessionId: expect.any(String), name: "demo", cwd: REAL, createdAt: expect.any(Number), state: "running" }]);
  });

  it("persists the CLI tag and cliSessionId on creation and lists them with the adapter's capability flags", async () => {
    const { mgr, dir } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const session = (created as { session: SessionListItem }).session;
    expect(session.cli).toBe("claude");
    expect(session.cliSessionId).toEqual(expect.any(String));
    expect(Object.keys(session.capabilities).sort()).toEqual([...CLI_CAPABILITY_KEYS].sort());
    for (const key of CLI_CAPABILITY_KEYS) expect(session.capabilities[key], key).toMatchObject({ supported: true });
    expect(session.capabilities.commitMessage.commitMessageModelAliases).toBe(true);
    const [row] = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions;
    expect(row).toMatchObject({ cli: "claude", cliSessionId: session.cliSessionId });
    expect(row).not.toHaveProperty("claudeSessionId");
    expect(mgr.list()).toContainEqual(expect.objectContaining({ id: session.id, cli: "claude", cliSessionId: session.cliSessionId, capabilities: session.capabilities }));
  });

  it("a pane_dead exit persists state exited with its exit code; the poll's display-message reads pane_dead as 0/1", async () => {
    // Real tmux reports pane_dead as 1/0 (not true/false): the poll must see the dead pane.
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: "120 36 1 9 /repo\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir, broadcasts } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    await vi.waitFor(() => expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(true), { timeout: 3_000 });
    const [row] = registryOf(dir);
    expect(row).toMatchObject({ sessionId: id, state: "exited", exitCode: 9, exitedAt: expect.any(Number) });
    // The record is kept (a restart target): the row is still listed.
    expect(mgr.list().map((r) => r.id)).toEqual([id]);
  });

  it("a dead pane whose status is not readable yet is recorded on a later poll, with its exit code", async () => {
    // Observed in M1's manual run: polled right at the exit, tmux answered pane_dead=1 with an empty status. Recording
    // exited there lost the code; the poll must wait for it.
    let calls = 0;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) {
        calls++;
        return { status: 0, stdout: calls <= 2 ? "120 36 1  /repo\n" : "120 36 1 4 /repo\n", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir, broadcasts } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    await vi.waitFor(() => expect(registryOf(dir)[0]?.exitCode).toBe(4), { timeout: 4_000 });
    expect(registryOf(dir)[0]).toMatchObject({ sessionId: id, state: "exited", exitCode: 4 });
    expect(broadcasts.filter((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toHaveLength(1);
  });

  it("closeProcess (a signal's process exit) stops the Attach PTY of every live session and never kills tmux", async () => {
    const r = recording();
    const kills: number[] = [];
    const pty = { fd: 3, _socket: { destroyed: false }, kill: () => void kills.push(1), onData: () => {}, onExit: () => {}, resize: () => {} };
    const { mgr } = setup({ run: r.run, spawnPty: vi.fn(() => pty) as never });
    await mgr.create({ cwd: REAL, name: "demo" });
    mgr.closeProcess();
    expect(kills).toHaveLength(1);
    expect(r.calls.every((c) => !c.includes("kill-session"))).toBe(true);
  });

  it("close saves and never kills tmux", async () => {
    const r = recording();
    const { mgr, dir } = setup({ run: r.run });
    await mgr.create({ cwd: REAL, name: "demo" });
    mgr.close();
    expect(r.calls.every((c) => !c.includes("kill-session"))).toBe(true);
    expect(registryOf(dir)).toHaveLength(1);
    expect(registryOf(dir)[0]!.state).toBe("running");
    // Idempotent: a second graceful close (stopAll) and the process-exit hook must not write an empty registry.
    mgr.close();
    mgr.closeProcess();
    expect(registryOf(dir)).toHaveLength(1);
  });
});

describe("SHOULD-FIX regressions (manager)", () => {
  it("the full adeck_<sessionId> name and the capture-pane backfill seeded into the ring", async () => {
    const r = recording("BACKFILL-TEXT");
    const { mgr } = setup({ run: r.run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    // DESIGN section 7: the tmux name is the whole session id (M1's reconcile maps it unambiguously).
    expect(r.calls.some((c) => c.includes(`adeck_${id}`))).toBe(true);
    const attached = await mgr.attach(id, {}, { onOutput: () => {} });
    expect(Buffer.from((attached as { scrollback: string }).scrollback, "base64").toString("utf8")).toContain("BACKFILL-TEXT");
  });

  it("a second Attach PTY death with tmux alive keeps the session running (degraded), never falsely exited", async () => {
    const { mgr, broadcasts, ptyDeaths } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    ptyDeaths.x.forEach((cb) => cb(1));
    await new Promise((res) => setTimeout(res, 0));
    ptyDeaths.x.forEach((cb) => cb(1));
    await new Promise((res) => setTimeout(res, 10));
    expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(false);
    expect(mgr.list()[0]!.state).not.toBe("exited");
    expect(mgr.list()[0]!.id).toBe(id);
  });

  it("re-attach by the same owner replaces its listener; detach leaves none", async () => {
    const { mgr } = setup();
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    const owner = {};
    const first: string[] = [];
    const second: string[] = [];
    await mgr.attach(id, owner, { onOutput: (d) => first.push(d) });
    const attached = await mgr.attach(id, owner, { onOutput: (d) => second.push(d) });
    if (!("code" in attached)) attached.flush();
    mgr.onFifoChunk(id, Buffer.from("x"));
    expect(first).toEqual([]); // the old listener is gone
    expect(second).toEqual([Buffer.from("x").toString("base64")]);
    mgr.detach(id, owner);
    mgr.onFifoChunk(id, Buffer.from("y"));
    expect(second).toEqual([Buffer.from("x").toString("base64")]);
  });

  it("a partial failure after new-session kills the tmux session before answering the error", async () => {
    const calls: string[][] = [];
    const run: TmuxRunner = async (argv) => {
      calls.push(argv);
      // pipe-pane fails: the session exists, the FIFO does not get wired.
      if (argv.includes("pipe-pane")) return { status: 1, stdout: "", stderr: "boom" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run });
    const res = await mgr.create({ cwd: REAL, name: "demo" });
    expect(res).toMatchObject({ code: expect.any(String) });
    expect(calls.some((c) => c.includes("kill-session"))).toBe(true);
    expect(mgr.list()).toEqual([]);
  });
});

describe("M1 review regressions", () => {
  it("a signal-killed pane (no exit status ever) still exits, with an unknown code", async () => {
    // tmux 3.4 reports "80 24 1" for a signal-killed pane; waiting forever for a code would leave the row running.
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: "80 24 1\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir, broadcasts } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    await vi.waitFor(() => expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toBe(true), { timeout: 4_000 });
    const [row] = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions;
    expect(row).toMatchObject({ sessionId: id, state: "exited" });
    expect(row.exitCode).toBeUndefined();
    expect(broadcasts.filter((m) => m.type === "tui.state" && (m as { state: string }).state === "exited")).toHaveLength(1);
  });

  it("the list row carries the TUI base state for a page load (idle at the prompt, then exited)", async () => {
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("display-message")) return { status: 0, stdout: "1 0\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    expect((created as { session: { state?: string } }).session).toMatchObject({ state: "idle" });
    await vi.waitFor(() => expect(mgr.list()[0]!.state).toBe("exited"), { timeout: 4_000 });
  });
});

/** A controllable FIFO source: the test decides when a chunk arrives and when the writer ends. */
const controllableSource = () => {
  const s = {
    onChunk: undefined as ((b: Buffer) => void) | undefined,
    onEnd: undefined as ((why: string) => void) | undefined,
    start(onChunk: (b: Buffer) => void, onEnd: (why: string) => void) {
      s.onChunk = onChunk;
      s.onEnd = onEnd;
    },
    stop: () => {},
    feed(b: Buffer) {
      s.onChunk?.(b);
    },
    end(why = "eof") {
      s.onEnd?.(why);
    },
  };
  return s;
};

/** A fake Attach PTY that records its exit callbacks so the test can drive unexpected exits. */
const fakeAttachPty = () => {
  const pty = {
    fd: 3,
    _socket: { destroyed: false },
    exitCbs: [] as ((code: number) => void)[],
    writes: [] as Buffer[],
    onData: () => {},
    onExit: (cb: (code: number) => void) => {
      pty.exitCbs.push(cb);
    },
    resize: () => {},
    kill: () => {},
  };
  return pty;
};

/** A tmux runner whose pane/session is alive unless `alive()` flips false (`driverDead` overrides the pane probe). */
const livenessRun = (calls: string[][], alive: () => boolean, driverDead: () => boolean = () => !alive()): TmuxRunner => async (argv) => {
  calls.push(argv);
  if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
  if (argv.includes("has-session"))
    return alive() ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: `can't find session: ${argv[argv.indexOf("-t") + 1]}` };
  if (argv.includes("capture-pane")) return { status: 0, stdout: "SCREEN\n", stderr: "" };
  if (argv.includes("display-message")) {
    const tpl = argv[argv.length - 1] ?? "";
    if (tpl.includes("#{cursor_x}")) return { status: 0, stdout: "0 0 1 0 0\n", stderr: "" };
    if (tpl.includes("#{pane_width}")) return { status: 0, stdout: "120 36\n", stderr: "" };
    if (tpl.includes("#{pane_pid}")) return { status: 0, stdout: "4242\n", stderr: "" };
    return { status: 0, stdout: driverDead() ? "120 36 1 0 /repo\n" : `120 36 0  ${REAL} claude\n`, stderr: "" };
  }
  return { status: 0, stdout: "", stderr: "" };
};

describe("runtime liveness and polling guards", () => {
  it("FIFO/PTY retry exhaustion with tmux alive keeps the session state and listener, and re-attach restores output", { tags: ["regression"] }, async () => {
    const calls: string[][] = [];
    const sources: ReturnType<typeof controllableSource>[] = [];
    let spawns = 0;
    let pty = fakeAttachPty();
    const { mgr, broadcasts } = setup({
      run: livenessRun(calls, () => true),
      makeSource: () => {
        const s = controllableSource();
        sources.push(s);
        return s as never;
      },
      spawnPty: vi.fn(() => {
        spawns++;
        pty = fakeAttachPty();
        return pty;
      }) as never,
    });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    const seen: string[] = [];
    const attached = await mgr.attach(id, {}, { onOutput: (d) => seen.push(d) });
    if (!("code" in attached)) attached.flush();
    // PTY: first failure respawns; the second exhausts the respawn budget while tmux/pane is alive -> degraded, not exited.
    pty.exitCbs.forEach((cb) => cb(1));
    await vi.waitFor(() => expect(spawns).toBe(2));
    pty.exitCbs.forEach((cb) => cb(1));
    await vi.waitFor(() => expect(calls.filter((c) => c.includes("has-session")).length).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(mgr.list().find((r) => r.id === id)?.state).not.toBe("exited");
    expect(broadcasts.some((m) => m.type === "tui.state" && (m as { state?: string }).state === "exited")).toBe(false);
    mgr.onFifoChunk(id, Buffer.from("still live\n"));
    expect(seen).toEqual([Buffer.from("still live\n").toString("base64")]);
    // FIFO: first loss repairs and re-opens the reader; the second loss degrades while tmux/pane is alive, listener kept.
    const first = sources.at(-1)!;
    first.end("eof");
    await vi.waitFor(() => expect(sources.length).toBe(2));
    sources.at(-1)!.feed(Buffer.from("after repair\n"));
    await vi.waitFor(() => expect(seen.at(-1)).toBe(Buffer.from("after repair\n").toString("base64")));
    const second = sources.at(-1)!;
    second.end("eof");
    await vi.waitFor(() => expect(calls.filter((c) => c.includes("has-session")).length).toBeGreaterThanOrEqual(3));
    await new Promise((r) => setTimeout(r, 10));
    expect(mgr.list().find((r) => r.id === id)?.state).not.toBe("exited");
    // Re-attach returns a snapshot, rebuilds the degraded pipe, and the preserved listener keeps receiving output.
    const frames: string[] = [];
    const reattached = await mgr.attach(id, {}, { onOutput: (d) => frames.push(d) });
    expect(reattached).toHaveProperty("scrollback");
    if (!("code" in reattached)) reattached.flush();
    await vi.waitFor(() => expect(sources.length).toBe(3));
    sources.at(-1)!.feed(Buffer.from("recovered\n"));
    await vi.waitFor(() => expect(frames).toEqual([Buffer.from("recovered\n").toString("base64")]));
    expect(seen.at(-1)).toBe(Buffer.from("recovered\n").toString("base64"));
    // Never kills tmux.
    expect(calls.every((c) => !c.includes("kill-session"))).toBe(true);
  });

  it("runtime retry exhaustion enters exited only when tmux/pane is confirmed dead, and never kills tmux", async () => {
    const calls: string[][] = [];
    let alive = true;
    let spawns = 0;
    let pty = fakeAttachPty();
    const { mgr, broadcasts } = setup({
      run: livenessRun(calls, () => alive),
      makeSource: () => controllableSource() as never,
      spawnPty: vi.fn(() => {
        spawns++;
        pty = fakeAttachPty();
        return pty;
      }) as never,
    });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    pty.exitCbs.forEach((cb) => cb(0));
    await vi.waitFor(() => expect(spawns).toBe(2));
    expect(mgr.list().find((r) => r.id === id)?.state).not.toBe("exited");
    alive = false;
    pty.exitCbs.forEach((cb) => cb(1));
    await vi.waitFor(() => expect(mgr.list().find((r) => r.id === id)?.state).toBe("exited"));
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "exited" }));
    expect(calls.every((c) => !c.includes("kill-session"))).toBe(true);
  });

  it("pane_dead confirms the Driver exited even while the tmux session still exists (remain-on-exit)", async () => {
    const calls: string[][] = [];
    let paneDead = false;
    let spawns = 0;
    let pty = fakeAttachPty();
    const { mgr, broadcasts } = setup({
      run: livenessRun(calls, () => true, () => paneDead),
      makeSource: () => controllableSource() as never,
      spawnPty: vi.fn(() => {
        spawns++;
        pty = fakeAttachPty();
        return pty;
      }) as never,
    });
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const id = (created as { session: { id: string } }).session.id;
    pty.exitCbs.forEach((cb) => cb(0));
    await vi.waitFor(() => expect(spawns).toBe(2));
    paneDead = true;
    pty.exitCbs.forEach((cb) => cb(1));
    await vi.waitFor(() => expect(mgr.list().find((r) => r.id === id)?.state).toBe("exited"));
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "exited" }));
    expect(calls.every((c) => !c.includes("kill-session"))).toBe(true);
  });

  it("the 500 ms pane exit poll skips while the previous inspect has not settled", { tags: ["regression"] }, async () => {
    vi.useFakeTimers();
    try {
      const pending: ((r: TmuxRun) => void)[] = [];
      let inspectCalls = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const run: TmuxRunner = async (argv) => {
        if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
        if (argv.includes("display-message") && argv.some((w) => w.includes("#{pane_dead}"))) {
          inspectCalls++;
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            return await new Promise<TmuxRun>((res) => pending.push(res));
          } finally {
            inFlight--;
          }
        }
        return { status: 0, stdout: "", stderr: "" };
      };
      const { mgr } = setup({ run, transcriptPollMs: 1_000_000 });
      const created = await mgr.create({ cwd: REAL, name: "demo" });
      expect((created as { session?: unknown }).session).toBeDefined();
      await vi.advanceTimersByTimeAsync(500);
      expect(inspectCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(500);
      expect(inspectCalls).toBe(1); // the previous inspect is unresolved: ticks skip, never stack
      expect(maxInFlight).toBe(1);
      pending.shift()!({ status: 0, stdout: `120 36 0  ${REAL} claude\n`, stderr: "" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(inspectCalls).toBe(2);
      pending.shift()?.({ status: 0, stdout: `120 36 0  ${REAL} claude\n`, stderr: "" });
      await vi.advanceTimersByTimeAsync(0);
      mgr.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the 1 s transcript poll skips a record whose previous round has not settled", { tags: ["regression"] }, async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const pending: (() => void)[] = [];
      const claude = createClaudeAdapter({ claudeBin: () => process.execPath });
      const adapter: CliAdapter = {
        ...claude,
        discover: {
          snapshot: () => ({}),
          find: async () => {
            calls++;
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              if (calls > 1) await new Promise<void>((res) => pending.push(res));
              return undefined;
            } finally {
              inFlight--;
            }
          },
        },
      };
      const { mgr } = setup({ cli: adapter, transcriptPollMs: 1_000, run: livenessRun([], () => true) });
      await mgr.create({ cwd: REAL, name: "demo" });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1); // the create-time discovery settles immediately
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toBe(2); // round 1 hangs on discover.find
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toBe(2); // previous round pending: ticks skip instead of stacking tasks
      expect(maxInFlight).toBe(1);
      pending.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toBe(3);
      pending.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
      mgr.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

// The ticket's regression: an exited TUI record with no transcript is not a Session. The probe is the Resume probe
// (cwd newest at the creation floor, or the stored id's file), so a `/clear` conversation still counts as present.
describe("empty terminal rows disappear", { tags: ["regression"] }, () => {
  it("a session closed without a prompt is removed with its settings and FIFO, and a deleted broadcast hides the row", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-empty-projects-"));
    const { mgr, dir, broadcasts } = setup({ projectsDir, hookBase: () => "http://127.0.0.1:4401" });
    const created = await mgr.create({ cwd: REAL, name: "empty" });
    const id = (created as { session: { id: string } }).session.id;
    expect(existsSync(join(dir, "settings", `${id}.json`))).toBe(true);
    expect(existsSync(join(dir, "tui", `${id}.fifo`))).toBe(true);
    broadcasts.length = 0;
    await mgr.closeSession(id);
    await vi.waitFor(() => expect(mgr.list()).toEqual([]));
    expect(broadcasts).toContainEqual({ type: "sessions.changed", deleted: id });
    expect(existsSync(join(dir, "settings", `${id}.json`))).toBe(false);
    expect(existsSync(join(dir, "tui", `${id}.fifo`))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions).toEqual([]);
  });

  it("a session with a transcript keeps its row after exit", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-kept-projects-"));
    const { mgr, broadcasts } = setup({ projectsDir });
    const created = await mgr.create({ cwd: REAL, name: "kept" });
    const session = (created as { session: { id: string; cliSessionId: string } }).session;
    writeTranscript(projectsDir, REAL, session.cliSessionId);
    broadcasts.length = 0;
    await mgr.closeSession(session.id);
    await new Promise((r) => setTimeout(r, 100));
    expect(mgr.list().map((r) => r.id)).toEqual([session.id]);
    expect(mgr.list()[0]!.state).toBe("exited");
    expect(broadcasts.some((m) => m.type === "sessions.changed" && "deleted" in m)).toBe(false);
  });

  it("a /clear conversation counts as present (a newer transcript in the cwd keeps the row)", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-clear-projects-"));
    const { mgr } = setup({ projectsDir });
    const created = await mgr.create({ cwd: REAL, name: "cleared" });
    const id = (created as { session: { id: string } }).session.id;
    // The stored id's own file never existed; /clear left a newer conversation in the same folder.
    writeTranscript(projectsDir, REAL, "bbbbbbbb-1111-2222-3333-444444444444");
    await mgr.closeSession(id);
    await new Promise((r) => setTimeout(r, 100));
    expect(mgr.list().map((r) => r.id)).toEqual([id]);
  });

  it("never removes a record that is running again while the probe is still out", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-race-projects-"));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let entered: () => void = () => {};
    const probeInFlight = new Promise<void>((r) => (entered = r));
    const transcript: TranscriptProbe = {
      newestFor: async () => {
        entered();
        await gate;
        return undefined;
      },
      newestHeldFor: async () => undefined,
      heldBy: async () => false,
      heldByAny: async () => false,
    };
    const { mgr, broadcasts } = setup({ projectsDir, transcript });
    const created = await mgr.create({ cwd: REAL, name: "again" });
    const id = (created as { session: { id: string } }).session.id;
    await mgr.closeSession(id);
    await probeInFlight; // the exit cleanup is waiting on the (empty) transcript probe
    expect(await mgr.restart(id, { fresh: true })).toHaveProperty("session");
    broadcasts.length = 0;
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(mgr.list().map((r) => r.id)).toEqual([id]);
    expect(broadcasts.some((m) => m.type === "sessions.changed" && "deleted" in m)).toBe(false);
  });
});

describe("keyed lifecycle mutex (ADR-0051 §3)", () => {
  const makeGate = () => {
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
    return { promise, resolve, reject };
  };

  it("same TUI session lifecycle actions queue while another session's action completes in parallel", async () => {
    const ids: string[] = [];
    const entered = makeGate();
    const gate = makeGate();
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-mutex-projects-"));
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("kill-session")) {
        const target = argv[argv.indexOf("-t") + 1];
        if (ids[0] && target === tmuxNameOf(ids[0]!)) {
          entered.resolve();
          await gate.promise;
        }
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr, dir } = setup({ run, projectsDir });
    const a = await mgr.create({ cwd: REAL, name: "a" });
    const b = await mgr.create({ cwd: REAL, name: "b" });
    const idA = (a as { session: { id: string } }).session.id;
    const idB = (b as { session: { id: string } }).session.id;
    ids.push(idA, idB);
    // Keep B's row after close (a transcript keeps the exit clean).
    writeTranscript(projectsDir, REAL, (b as { session: { cliSessionId: string } }).session.cliSessionId);
    const deleting = mgr.delete(idA);
    await entered.promise;
    let queuedSettled = 0;
    const track = <T>(p: Promise<T>) => (p.then(() => queuedSettled++), p);
    const closeA = track(mgr.closeSession(idA));
    const restartA = track(mgr.restart(idA));
    const deleteA = track(mgr.delete(idA));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Every action on the held tui:<idA> key waits for the delete; a different key still runs in parallel.
    expect(queuedSettled).toBe(0);
    expect(await mgr.closeSession(idB)).toMatchObject({ session: { id: idB, state: "exited" } });
    gate.resolve();
    expect(await deleting).toBeUndefined();
    // Queued actions run strictly after the delete, against the now-gone record.
    expect(await closeA).toMatchObject({ code: "session_not_found" });
    expect(await restartA).toMatchObject({ code: "session_not_found" });
    expect(await deleteA).toMatchObject({ code: "session_not_found" });
    expect(mgr.list().map((r) => r.id)).toEqual([idB]);
    const rows = JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions as { sessionId: string; state: string }[];
    expect(rows).toEqual([expect.objectContaining({ sessionId: idB, state: "exited" })]);
  });

  it("same-key close, restart and delete queue in order and never overlap", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-mutex-order-projects-"));
    const entered = makeGate();
    const gate = makeGate();
    let targetId: string | undefined;
    let gateKill = true;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("kill-session") && gateKill && targetId && argv[argv.indexOf("-t") + 1] === tmuxNameOf(targetId)) {
        gateKill = false;
        entered.resolve();
        await gate.promise;
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run, projectsDir });
    const created = await mgr.create({ cwd: REAL, name: "order" });
    const session = (created as { session: { id: string; cliSessionId: string } }).session;
    targetId = session.id;
    writeTranscript(projectsDir, REAL, session.cliSessionId);
    const closing = mgr.closeSession(session.id);
    await entered.promise;
    let settled = 0;
    const restarting = mgr.restart(session.id);
    const deleting = mgr.delete(session.id);
    restarting.then(() => settled++);
    deleting.then(() => settled++);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(0);
    gate.resolve();
    expect(await closing).toMatchObject({ session: { id: session.id, state: "exited" } });
    expect(await restarting).toMatchObject({ session: { id: session.id, state: "idle" }, resumed: true });
    expect(await deleting).toBeUndefined();
    expect(mgr.list()).toEqual([]);
  });

  it("explicit CLI conversation adoption is keyed by cli:<id>: a concurrent resume waits, an external delete queues, and another session creates in parallel", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-mutex-cli-projects-"));
    const resume = "aaaaaaaa-1111-2222-3333-444444444444";
    writeTranscript(projectsDir, REAL, resume);
    const entered = makeGate();
    const gate = makeGate();
    let gateFirstNewSession = true;
    const run: TmuxRunner = async (argv) => {
      if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("new-session") && gateFirstNewSession) {
        gateFirstNewSession = false;
        entered.resolve();
        await gate.promise;
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const { mgr } = setup({ run, projectsDir });
    const pending = mgr.create({ cwd: REAL, name: "resume", resumeSessionId: resume });
    await entered.promise;
    let dupSettled = false;
    let deleteSettled = false;
    const dup = mgr.create({ cwd: REAL, name: "dup", resumeSessionId: resume });
    dup.then(() => (dupSettled = true));
    const del = mgr.delete(resume);
    del.then(() => (deleteSettled = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(dupSettled).toBe(false);
    expect(deleteSettled).toBe(false);
    // A fresh session uses its own TUI key and completes while the resume is still in flight.
    expect(await mgr.create({ cwd: REAL, name: "fresh" })).toHaveProperty("session");
    gate.resolve();
    expect(await pending).toMatchObject({ session: { cliSessionId: resume } });
    expect(await dup).toMatchObject({ code: "session_owned" });
    await del;
    expect(deleteSettled).toBe(true);
  });

  it("structural create/close/restart/delete are persisted before each promise resolves", async () => {
    const projectsDir = mkdtempSync(join(tmpdir(), "tui-mutex-persist-projects-"));
    const r = recording();
    const { mgr, dir } = setup({ run: r.run, projectsDir });
    const registry = () => JSON.parse(readFileSync(join(dir, "tui-sessions.json"), "utf8")).sessions as Record<string, unknown>[];
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    const session = (created as { session: { id: string; cliSessionId: string } }).session;
    writeTranscript(projectsDir, REAL, session.cliSessionId);
    expect(registry()).toEqual([expect.objectContaining({ sessionId: session.id, state: "running" })]);
    await mgr.closeSession(session.id);
    expect(registry()).toEqual([expect.objectContaining({ sessionId: session.id, state: "exited" })]);
    await mgr.restart(session.id, { fresh: true });
    expect(registry()).toEqual([expect.objectContaining({ sessionId: session.id, state: "running" })]);
    expect(await mgr.delete(session.id)).toBeUndefined();
    expect(registry()).toEqual([]);
  });
});

describe("concurrent attach atomic subscription replacement", () => {
  const createdId = async (mgr: ReturnType<typeof setup>["mgr"]) => {
    const created = await mgr.create({ cwd: REAL, name: "demo" });
    return (created as { session: { id: string } }).session.id;
  };
  const b64 = (s: string) => Buffer.from(s).toString("base64");

  it("A→B: only the latest attach stays live and output is never doubled", { tags: ["regression"] }, async () => {
    const g = gatedSnapshots();
    const { mgr, broadcasts } = setup({ run: g.run });
    const id = await createdId(mgr);
    g.arm();
    const owner = {};
    const first: string[] = [];
    const second: string[] = [];
    const a = mgr.attach(id, owner, { onOutput: (d) => first.push(d) });
    await g.gate(1);
    mgr.onFifoChunk(id, Buffer.from("held-a\n"));
    const b = mgr.attach(id, owner, { onOutput: (d) => second.push(d) });
    await g.gate(2);
    g.gates[1]!.release();
    const attachedB = await b;
    expect(attachedB).toMatchObject({ scrollback: expect.any(String), cols: 120, rows: 36, flush: expect.any(Function) });
    if (!("code" in attachedB)) attachedB.flush();
    mgr.onFifoChunk(id, Buffer.from("live-1\n"));
    expect(first).toEqual([]);
    expect(second).toEqual([b64("live-1\n")]);
    g.gates[0]!.release();
    const attachedA = await a;
    // The superseded attach still answers its protocol shape, but its listener is gone and its flush is a no-op.
    expect(attachedA).toMatchObject({ scrollback: expect.any(String), cols: 120, rows: 36, flush: expect.any(Function) });
    if (!("code" in attachedA)) attachedA.flush();
    mgr.onFifoChunk(id, Buffer.from("live-2\n"));
    expect(first).toEqual([]);
    expect(second).toEqual([b64("live-1\n"), b64("live-2\n")]);
    broadcasts.length = 0;
    mgr.detach(id, owner);
    mgr.onFifoChunk(id, Buffer.from("after-detach\n"));
    expect(second).toHaveLength(2);
    expect(first).toEqual([]);
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, attached: false }));
  });

  it("A→B→C: stale attaches waking after the latest commit never overwrite it", { tags: ["regression"] }, async () => {
    const g = gatedSnapshots();
    const { mgr } = setup({ run: g.run });
    const id = await createdId(mgr);
    g.arm();
    const owner = {};
    const seen = { a: [] as string[], b: [] as string[], c: [] as string[] };
    const a = mgr.attach(id, owner, { onOutput: (d) => seen.a.push(d) });
    await g.gate(1);
    const b = mgr.attach(id, owner, { onOutput: (d) => seen.b.push(d) });
    await g.gate(2);
    const c = mgr.attach(id, owner, { onOutput: (d) => seen.c.push(d) });
    await g.gate(3);
    // The newest snapshot resolves first and becomes live; the older snapshots then wake up stale.
    g.gates[2]!.release();
    const attachedC = await c;
    if (!("code" in attachedC)) attachedC.flush();
    mgr.onFifoChunk(id, Buffer.from("live-1\n"));
    g.gates[1]!.release();
    const attachedB = await b;
    if (!("code" in attachedB)) attachedB.flush();
    g.gates[0]!.release();
    const attachedA = await a;
    if (!("code" in attachedA)) attachedA.flush();
    mgr.onFifoChunk(id, Buffer.from("live-2\n"));
    expect(seen).toEqual({ a: [], b: [], c: [b64("live-1\n"), b64("live-2\n")] });
    mgr.detach(id, owner);
    mgr.onFifoChunk(id, Buffer.from("never\n"));
    expect(seen).toEqual({ a: [], b: [], c: [b64("live-1\n"), b64("live-2\n")] });
  });

  it("attach×detach during a pending snapshot: the waking attach cannot re-subscribe", { tags: ["regression"] }, async () => {
    const g = gatedSnapshots();
    const { mgr, broadcasts } = setup({ run: g.run });
    const id = await createdId(mgr);
    g.arm();
    const owner = {};
    const frames: string[] = [];
    const a = mgr.attach(id, owner, { onOutput: (d) => frames.push(d) });
    await g.gate(1);
    broadcasts.length = 0;
    mgr.detach(id, owner);
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, attached: false }));
    g.gates[0]!.release();
    const res = await a;
    expect(res).toMatchObject({ code: "session_not_found" });
    if (!("code" in res)) res.flush();
    mgr.onFifoChunk(id, Buffer.from("after-detach\n"));
    expect(frames).toEqual([]);
    // A fresh attach after the cancelled one still works normally.
    const d = mgr.attach(id, owner, { onOutput: (d) => frames.push(d) });
    await g.gate(2);
    g.gates[1]!.release();
    const attachedD = await d;
    if (!("code" in attachedD)) attachedD.flush();
    mgr.onFifoChunk(id, Buffer.from("fresh\n"));
    expect(frames).toEqual([b64("fresh\n")]);
  });

  it("attach×closeSession during a pending snapshot leaves the session exited with no listener", async () => {
    const g = gatedSnapshots();
    const { mgr, broadcasts } = setup({ run: g.run });
    const id = await createdId(mgr);
    g.arm();
    const owner = {};
    const frames: string[] = [];
    const a = mgr.attach(id, owner, { onOutput: (d) => frames.push(d) });
    await g.gate(1);
    broadcasts.length = 0;
    expect(await mgr.closeSession(id)).toMatchObject({ session: { id, state: "exited" } });
    g.gates[0]!.release();
    expect(await a).toMatchObject({ code: "session_not_found" });
    mgr.onFifoChunk(id, Buffer.from("after-close\n"));
    expect(frames).toEqual([]);
    expect(broadcasts).toContainEqual(expect.objectContaining({ type: "tui.state", sessionId: id, state: "exited", attached: false }));
  });

  it("attach×manager.close during a pending snapshot leaves no listener", async () => {
    const g = gatedSnapshots();
    const { mgr } = setup({ run: g.run });
    const id = await createdId(mgr);
    g.arm();
    const owner = {};
    const frames: string[] = [];
    const a = mgr.attach(id, owner, { onOutput: (d) => frames.push(d) });
    await g.gate(1);
    mgr.close();
    g.gates[0]!.release();
    expect(await a).toMatchObject({ code: "session_not_found" });
    expect(frames).toEqual([]);
  });
});
