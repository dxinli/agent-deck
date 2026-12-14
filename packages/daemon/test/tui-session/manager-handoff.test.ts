// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerMessage, SessionListItem } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { transcriptFile } from "../../src/claude-catalogue.ts";
import { linkTuiTranscripts } from "../../src/tui-session/list-link.ts";
import { createTuiManager, type TuiManager, type TuiManagerOptions } from "../../src/tui-session/manager.ts";
import type { TuiMeta } from "../../src/tui-session/registry.ts";
import { createTranscriptKinds, type TranscriptKind, type TranscriptKinds } from "../../src/tui-session/transcript-kind.ts";
import type { TranscriptProbe } from "../../src/tui-session/transcript-probe.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { fifoPath } from "../../src/tui-session/fifo.ts";

// GH-17: Continue in SDK. The persisted kind flips to sdk BEFORE the terminal row goes; the record, its settings and its
// FIFO are removed, the user title crosses through the SDK rename, and the sessions.changed handoff names both ids. A
// failure before the flip changes nothing; a crash after it is repaired at the next start.

const ID = "11111111-2222-3333-4444-555555555555";
const CLAUDE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER = "22222222-3333-4444-5555-666666666666";
const OTHER_CLAUDE = "99999999-8888-7777-6666-555555555555";
/** A transcript id the fake probe reports so the empty-row sweep (GH-18) keeps records whose files this test does not write. */
const SOME_TRANSCRIPT = "77777777-7777-7777-7777-777777777777";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "tui-handoff-root-")));

const recording = () => {
  const calls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    calls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
};

const probe = (o: Partial<TranscriptProbe> = {}): TranscriptProbe => ({
  newestFor: async () => undefined,
  newestHeldFor: async () => undefined,
  heldBy: async () => false,
  heldByAny: async () => false,
  ...o,
});

/** The injected kind store: in memory, with its calls recorded (the manager's default has no file either). */
const kindStore = (hooks: { onForce?: () => void; onFlush?: () => void } = {}) => {
  const map = new Map<string, TranscriptKind>();
  const calls: string[] = [];
  const store: TranscriptKinds = {
    kind: (id) => map.get(id),
    remember: (id, kind) => {
      if (kind === "sdk" && map.has(id)) return;
      if (map.get(id) !== kind) map.set(id, kind);
    },
    force: (id, kind) => {
      calls.push(`force:${id}:${kind}`);
      map.set(id, kind);
      hooks.onForce?.();
    },
    tuiIds: () => new Set([...map].filter(([, kind]) => kind === "tui").map(([id]) => id)),
    flush: () => {
      calls.push("flush");
      hooks.onFlush?.();
    },
  };
  return { map, calls, store };
};

const setup = (o: Partial<TuiManagerOptions> = {}) => {
  const dir = o.stateDir ?? mkdtempSync(join(tmpdir(), "tui-handoff-"));
  const broadcasts: ServerMessage[] = [];
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const manager = createTuiManager({
    socket: join(dir, "tmux.sock"),
    configFile: join(dir, "tmux.conf"),
    stateDir: dir,
    projectsDir: join(dir, "projects"),
    claudeDir: join(dir, "claude"),
    allowed: () => ROOT,
    claudeBin: () => process.execPath,
    run: recording().run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: () => 0,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    now: () => Date.now(),
    ...o,
  });
  const registry = join(dir, "tui-sessions.json");
  const rows = (): TuiMeta[] =>
    JSON.parse(readFileSync(registry, "utf8")).sessions.map((r: TuiMeta) => {
      delete r.hookToken;
      return r;
    });
  const seed = (sessions: TuiMeta[]) => writeFileSync(registry, JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
  const transcript = (id: string, cwd = ROOT) => {
    const file = transcriptFile(join(dir, "projects"), cwd, id);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{}\n");
    return file;
  };
  const settingsPath = (id: string) => join(dir, "settings", `${id}.json`);
  return { manager, dir, broadcasts, registry, rows, seed, transcript, settingsPath };
};

const meta = (o: Partial<TuiMeta> = {}): TuiMeta => ({
  sessionId: ID,
  claudeSessionId: CLAUDE,
  name: "demo",
  cwd: ROOT,
  createdAt: Date.now() - 1_000,
  state: "exited",
  exitedAt: Date.now() - 500,
  ...o,
});

describe("tui.handoff (TUI → SDK)", () => {
  it("flips kind sdk before removing the record, removes the row, settings and FIFO, and returns the Claude Session ID", async () => {
    let manager!: TuiManager;
    const seen: string[] = [];
    const K = kindStore({ onForce: () => seen.push(`force:${manager.list().length}`), onFlush: () => seen.push(`flush:${manager.list().length}`) });
    const renames: [string, string, string][] = [];
    const s = setup({ kinds: K.store, renameSdk: (id, cwd, title) => void renames.push([id, cwd, title]) });
    manager = s.manager;
    s.transcript(CLAUDE);
    s.seed([meta({ userTitle: true, name: "My title" })]);
    await manager.start();
    K.calls.length = 0; // the startup kind persistence, not this handoff
    seen.length = 0;
    mkdirSync(dirname(s.settingsPath(ID)), { recursive: true });
    writeFileSync(s.settingsPath(ID), "{}");
    mkdirSync(dirname(fifoPath(s.dir, ID)), { recursive: true });
    writeFileSync(fifoPath(s.dir, ID), "stale");

    const result = await manager.handoff(ID);

    expect.soft(result, "result").toEqual({ sessionId: CLAUDE });
    // The order: force, flush, and the terminal row was still listed at both (the record goes after the persisted flip).
    expect.soft(K.calls, "kind flip order").toEqual([`force:${CLAUDE}:sdk`, "flush"]);
    expect.soft(seen, "row still listed at flip").toEqual(["force:1", "flush:1"]);
    expect.soft(K.map.get(CLAUDE), "kind persisted").toBe("sdk");
    // One row left: the terminal record, its hook settings and its FIFO are gone; the transcript stays.
    expect.soft(manager.list(), "terminal row removed").toEqual([]);
    expect.soft(s.rows(), "registry row removed").toEqual([]);
    expect.soft(existsSync(s.settingsPath(ID)), "settings removed").toBe(false);
    expect.soft(existsSync(fifoPath(s.dir, ID)), "fifo removed").toBe(false);
    expect.soft(existsSync(transcriptFile(join(s.dir, "projects"), ROOT, CLAUDE)), "transcript kept").toBe(true);
    // The user title crosses through the SDK rename; nothing else does.
    expect.soft(renames, "title carried").toEqual([[CLAUDE, ROOT, "My title"]]);
    expect.soft(s.broadcasts, "handoff broadcast").toContainEqual({ type: "sessions.changed", handoff: { from: ID, to: CLAUDE } });
  });

  it("does not rename the SDK session when the title was not user-set", async () => {
    const renames: [string, string, string][] = [];
    const s = setup({ renameSdk: (id, cwd, title) => void renames.push([id, cwd, title]) });
    s.transcript(CLAUDE);
    s.seed([meta()]);
    await s.manager.start();
    expect(await s.manager.handoff(ID)).toEqual({ sessionId: CLAUDE });
    expect(renames).toEqual([]);
  });

  it("a failed title write is logged and never undoes the handoff", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup({
      renameSdk: () => {
        throw new Error("rename boom");
      },
    });
    s.transcript(CLAUDE);
    s.seed([meta({ userTitle: true, name: "My title" })]);
    await s.manager.start();
    expect(await s.manager.handoff(ID)).toEqual({ sessionId: CLAUDE });
    expect(s.manager.list()).toEqual([]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("SDK title"))).toBe(true);
    warn.mockRestore();
  });

  it("serializes: delete, restart, close and another handoff are busy while a handoff is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const s = setup({
      renameSdk: async () => {
        entered();
        await gate;
      },
    });
    s.transcript(CLAUDE);
    s.seed([meta({ userTitle: true, name: "My title" })]);
    await s.manager.start();
    const handoff = s.manager.handoff(ID);
    await started; // the row is gone, the title write still in flight

    expect(await s.manager.delete(ID)).toMatchObject({ code: "busy" });
    expect(await s.manager.restart(ID)).toMatchObject({ code: "busy" });
    expect(await s.manager.closeSession(ID)).toMatchObject({ code: "busy" });
    expect(await s.manager.handoff(ID)).toMatchObject({ code: "busy" });

    release();
    expect(await handoff).toEqual({ sessionId: CLAUDE });
    expect(await s.manager.delete(ID)).toMatchObject({ code: "session_not_found" });
  });

  it("serializes on the conversation: a reverse handoff is busy while a forward handoff is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const K = kindStore();
    const s = setup({
      kinds: K.store,
      renameSdk: async () => {
        entered();
        await gate;
      },
    });
    s.transcript(CLAUDE);
    s.seed([meta({ userTitle: true, name: "My title" })]);
    await s.manager.start();
    const handoff = s.manager.handoff(ID);
    await started; // the kind flipped and the terminal record is gone; the title write still in flight

    // The conversation is already claimed by the forward handoff: a concurrent Continue in TUI (keyed by the Claude
    // Session ID) must not start a second driver for it.
    expect(await s.manager.create({ cwd: ROOT, name: "back", resumeSessionId: CLAUDE, userTitle: true })).toMatchObject({ code: "busy" });

    release();
    expect(await handoff).toEqual({ sessionId: CLAUDE });
    expect(s.manager.list()).toEqual([]);
  });

  it("refuses a running terminal (not_exited) and leaves it listed", async () => {
    const s = setup();
    const created = await s.manager.create({ cwd: ROOT, name: "live" });
    const id = (created as { session: { id: string } }).session.id;
    expect(await s.manager.handoff(id)).toMatchObject({ code: "not_exited" });
    expect(s.manager.list().some((r) => r.id === id)).toBe(true);
  });

  it("refuses while a live CLI holds the transcript (terminal_running) and changes nothing", async () => {
    let held = false;
    const K = kindStore();
    // `newestFor` reports a conversation, so the empty-row sweep (GH-18) keeps the record this test is about.
    const s = setup({ kinds: K.store, transcript: probe({ newestFor: async () => SOME_TRANSCRIPT, heldByAny: async () => held, heldBy: async () => held }) });
    s.transcript(CLAUDE);
    s.seed([meta()]);
    await s.manager.start(); // the startup release sees no holder
    K.calls.length = 0; // the startup kind persistence, not this handoff
    held = true;
    const before = JSON.stringify(s.rows());
    expect(await s.manager.handoff(ID)).toMatchObject({ code: "terminal_running" });
    expect(JSON.stringify(s.rows())).toBe(before);
    expect(s.manager.list().map((r) => r.id)).toEqual([ID]);
    expect(K.calls).toEqual([]);
    expect(s.broadcasts.some((m) => m.type === "sessions.changed" && m.handoff)).toBe(false);
  });

  it("refuses with no_transcript and leaves the exited row and the kind store untouched", async () => {
    const K = kindStore();
    // The probe reports a conversation, so the empty-row sweep (GH-18) keeps the record; no real file exists, so the
    // handoff's Resume rules still find nothing to continue.
    const s = setup({ kinds: K.store, transcript: probe({ newestFor: async () => SOME_TRANSCRIPT }) });
    s.seed([meta()]);
    await s.manager.start();
    K.calls.length = 0; // the startup kind persistence, not this handoff
    const before = JSON.stringify(s.rows());
    expect(await s.manager.handoff(ID)).toMatchObject({ code: "no_transcript" });
    expect(JSON.stringify(s.rows())).toBe(before);
    expect(s.manager.list().map((r) => r.id)).toEqual([ID]);
    expect(K.calls).toEqual([]);
    expect(s.broadcasts.some((m) => m.type === "sessions.changed" && m.handoff)).toBe(false);
  });

  it("a crash after the flip is repaired at the next start: the terminal row goes, the kept row stays", async () => {
    const K = kindStore();
    K.store.force(CLAUDE, "sdk"); // the handoff flipped, then the daemon crashed before removing the row
    K.store.remember(OTHER_CLAUDE, "tui");
    // The kept row's conversation is reported present, so the empty-row sweep (GH-18) leaves it alone.
    const s = setup({ kinds: K.store, transcript: probe({ newestFor: async () => OTHER_CLAUDE }) });
    s.seed([meta(), meta({ sessionId: OTHER, claudeSessionId: OTHER_CLAUDE, name: "keep" })]);
    mkdirSync(dirname(s.settingsPath(ID)), { recursive: true });
    writeFileSync(s.settingsPath(ID), "{}");
    mkdirSync(dirname(fifoPath(s.dir, ID)), { recursive: true });
    writeFileSync(fifoPath(s.dir, ID), "stale");

    await s.manager.start();

    // The conversation is never unreachable: its stale terminal row is gone and the SDK catalogue row is free to list.
    expect(s.manager.list().map((r) => r.id)).toEqual([OTHER]);
    expect(s.rows().map((r) => r.sessionId)).toEqual([OTHER]);
    expect(existsSync(s.settingsPath(ID))).toBe(false);
    expect(existsSync(fifoPath(s.dir, ID))).toBe(false);
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
  });
});

// GH-20: Continue in TUI. A create that resumes an SDK conversation is the reverse handoff: the same terminal record is
// made, the persisted kind flips sdk -> tui only after it succeeds, the user title is kept, and one sessions.changed frame
// names the old Claude Session ID and the new terminal Session ID. An ordinary resume broadcasts no handoff.
describe("tui.create reverse handoff (SDK → TUI)", () => {
  const sdkRow = (): SessionListItem => ({ id: CLAUDE, cwd: ROOT, state: "idle", model: "default", permissionMode: "default", effort: "default", mode: "sdk", permissionModes: [], title: "My title", lastActivity: 1, archived: false, transcript: true });

  it("flips kind sdk to tui before broadcasting, keeps the user title, and sends one handoff frame", async () => {
    const K = kindStore();
    K.store.force(CLAUDE, "sdk");
    K.calls.length = 0; // the seed itself, not this create
    const s = setup({ kinds: K.store });
    s.transcript(CLAUDE);

    const result = await s.manager.create({ cwd: ROOT, name: "My title", resumeSessionId: CLAUDE, userTitle: true });

    expect(result && "session" in result).toBe(true);
    const session = (result as { session: { id: string; claudeSessionId: string } }).session;
    // The persisted flip is the explicit one (a resume into a terminal is a handoff), not the automatic remember.
    expect(K.calls).toEqual([`force:${CLAUDE}:tui`, "flush"]);
    expect(K.map.get(CLAUDE)).toBe("tui");
    // The new terminal record owns the same conversation and remembers that its title is user-set.
    expect(session.claudeSessionId).toBe(CLAUDE);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject({ sessionId: session.id, claudeSessionId: CLAUDE, name: "My title", userTitle: true });
    // One sessions.changed, with the handoff identities; no plain create broadcast.
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toEqual([{ type: "sessions.changed", handoff: { from: CLAUDE, to: session.id } }]);

    // One conversation, one row: the SDK catalogue row links to the terminal row while it runs...
    const runningRow = sdkRow();
    linkTuiTranscripts([runningRow], s.manager.list());
    expect(runningRow.linkedSessionId).toBe(session.id);
    // ... and after the terminal exits (the row stays, kind tui, still no duplicate SDK row).
    await s.manager.closeSession(session.id);
    const exitedRow = sdkRow();
    linkTuiTranscripts([exitedRow], s.manager.list());
    expect(exitedRow.linkedSessionId).toBe(session.id);
  });

  it("marks the title user-set only when the SDK source's title was user-set (not a transcript summary)", async () => {
    const K = kindStore();
    K.store.force(CLAUDE, "sdk");
    const s = setup({ kinds: K.store, isUserTitle: async () => false });
    s.transcript(CLAUDE);
    const auto = await s.manager.create({ cwd: ROOT, name: "Transcript summary", resumeSessionId: CLAUDE, userTitle: true });
    expect(auto && "session" in auto).toBe(true);
    expect(s.rows()[0]).not.toHaveProperty("userTitle");

    const K2 = kindStore();
    K2.store.force(CLAUDE, "sdk");
    const s2 = setup({ kinds: K2.store, isUserTitle: async () => true });
    s2.transcript(CLAUDE);
    const named = await s2.manager.create({ cwd: ROOT, name: "My title", resumeSessionId: CLAUDE, userTitle: true });
    expect(named && "session" in named).toBe(true);
    expect(s2.rows()[0]).toMatchObject({ userTitle: true });
  });

  it("an ordinary resume (kind tui, or not classified yet) sends the plain create broadcast", async () => {
    const K = kindStore();
    K.store.force(CLAUDE, "tui");
    const s = setup({ kinds: K.store });
    s.transcript(CLAUDE);
    s.transcript(OTHER_CLAUDE);

    const first = await s.manager.create({ cwd: ROOT, name: "Terminal", resumeSessionId: CLAUDE, userTitle: true });
    const second = await s.manager.create({ cwd: ROOT, name: "Unclassified", resumeSessionId: OTHER_CLAUDE });
    expect(first && "session" in first).toBe(true);
    expect(second && "session" in second).toBe(true);

    // Both are terminal conversations, but neither was an SDK one: no identity changed, no handoff frame.
    expect(K.map.get(CLAUDE)).toBe("tui");
    expect(K.map.get(OTHER_CLAUDE)).toBe("tui");
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toEqual([{ type: "sessions.changed" }, { type: "sessions.changed" }]);
  });

  it("refuses while a live CLI holds the conversation (session_running): no kind flip, no record, no broadcast", async () => {
    const K = kindStore();
    K.store.force(CLAUDE, "sdk");
    K.calls.length = 0;
    const s = setup({ kinds: K.store, transcript: probe({ heldByAny: async () => true }) });
    s.transcript(CLAUDE);

    expect(await s.manager.create({ cwd: ROOT, name: "busy", resumeSessionId: CLAUDE, userTitle: true })).toMatchObject({ code: "session_running" });

    expect(K.map.get(CLAUDE)).toBe("sdk");
    expect(K.calls).toEqual([]);
    expect(s.manager.list()).toEqual([]);
    expect(existsSync(join(s.dir, "tui-sessions.json"))).toBe(false);
    expect(s.broadcasts.filter((m) => m.type === "sessions.changed")).toEqual([]);
  });

  it("serializes on the source: a second reverse handoff is busy while the first create runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const run: TmuxRunner = async (argv) => {
      if (argv.includes("-V")) return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
      if (argv.includes("new-session")) {
        entered();
        await gate;
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const K = kindStore();
    K.store.force(CLAUDE, "sdk");
    const s = setup({ kinds: K.store, run });
    s.transcript(CLAUDE);

    const first = s.manager.create({ cwd: ROOT, name: "first", resumeSessionId: CLAUDE, userTitle: true });
    await started; // the first create is inside tmux new-session, its source marker set
    expect(await s.manager.create({ cwd: ROOT, name: "second", resumeSessionId: CLAUDE })).toMatchObject({ code: "busy" });

    release();
    expect(await first).toMatchObject({ session: { claudeSessionId: CLAUDE } });
    expect(s.manager.list()).toHaveLength(1);
    expect(K.map.get(CLAUDE)).toBe("tui");
  });

  it("persists kind tui, so the next start keeps the resumed terminal row (the old upgrade gap)", async () => {
    const kindsFile = join(mkdtempSync(join(tmpdir(), "tui-kinds-")), "transcript-kinds.json");
    const kinds = createTranscriptKinds(kindsFile);
    kinds.force(CLAUDE, "sdk");
    kinds.flush();
    const s = setup({ kinds });
    s.transcript(CLAUDE);
    const created = await s.manager.create({ cwd: ROOT, name: "My title", resumeSessionId: CLAUDE, userTitle: true });
    const id = (created as { session: { id: string } }).session.id;

    // The flip is persisted before the reply, so the crash repair on the next start never sees this record's kind as sdk.
    expect(createTranscriptKinds(kindsFile).kind(CLAUDE)).toBe("tui");
    await s.manager.closeSession(id);
    s.manager.close();

    const next = setup({ stateDir: s.dir, kinds: createTranscriptKinds(kindsFile), transcript: probe({ newestFor: async () => CLAUDE }) });
    await next.manager.start();
    expect(next.manager.list().map((r) => r.claudeSessionId)).toEqual([CLAUDE]);
    expect(next.manager.list().map((r) => r.id)).toEqual([id]);
  });
});

describe("tui.handoff (external terminal conversation → SDK, GH-22)", () => {
  const located = (id: string, cwd = ROOT, transcript = true) => async (x: string) => (x === id ? { cwd, transcript } : undefined);

  it("adopts an external conversation once no terminal holds it: flips kind sdk and broadcasts", async () => {
    const K = kindStore();
    K.store.remember(CLAUDE, "tui");
    const s = setup({ kinds: K.store, locateExternal: located(CLAUDE) });

    expect(await s.manager.handoff(CLAUDE)).toEqual({ sessionId: CLAUDE });
    expect(K.calls).toEqual([`force:${CLAUDE}:sdk`, "flush"]);
    expect(K.map.get(CLAUDE)).toBe("sdk");
    // There is no TUI record to remove, and nothing to rename: an external conversation had no claude-ui title.
    expect(s.manager.list()).toEqual([]);
    expect(s.broadcasts).toContainEqual({ type: "sessions.changed" });
  });

  it("refuses an external conversation a live terminal holds (terminal_running) and changes nothing", async () => {
    const K = kindStore();
    K.store.remember(CLAUDE, "tui");
    const s = setup({ kinds: K.store, locateExternal: located(CLAUDE), transcript: probe({ heldBy: async () => true }) });

    expect(await s.manager.handoff(CLAUDE)).toMatchObject({ code: "terminal_running" });
    expect(K.calls).toEqual([]);
    expect(K.map.get(CLAUDE)).toBe("tui");
    expect(s.broadcasts.some((m) => m.type === "sessions.changed")).toBe(false);
  });

  it("refuses a conversation with no transcript (no_transcript) and one the catalogue does not know (session_not_found)", async () => {
    const K = kindStore();
    K.store.remember(CLAUDE, "tui");
    const noFile = setup({ kinds: K.store, locateExternal: located(CLAUDE, ROOT, false) });
    expect(await noFile.manager.handoff(CLAUDE)).toMatchObject({ code: "no_transcript" });
    expect(K.calls).toEqual([]);

    const unknown = setup({ kinds: K.store, locateExternal: async () => undefined });
    expect(await unknown.manager.handoff(OTHER_CLAUDE)).toMatchObject({ code: "session_not_found" });
    expect(K.calls).toEqual([]);
  });

  it("adopts only a terminal conversation: an SDK kind, and an unknown kind with no terminal evidence, are session_not_found", async () => {
    const K = kindStore();
    K.store.force(CLAUDE, "sdk");
    const sdkKind = setup({ kinds: K.store, locateExternal: located(CLAUDE) });
    expect(await sdkKind.manager.handoff(CLAUDE)).toMatchObject({ code: "session_not_found" });
    expect(K.calls).toEqual([`force:${CLAUDE}:sdk`]); // only the test's own flip

    const unknown = setup({ kinds: K.store, locateExternal: located(OTHER_CLAUDE) });
    expect(await unknown.manager.handoff(OTHER_CLAUDE)).toMatchObject({ code: "session_not_found" });
    expect(K.calls).toEqual([`force:${CLAUDE}:sdk`]);
  });

  it("an unknown kind held by a terminal is that terminal's live conversation (terminal_running)", async () => {
    const K = kindStore();
    const s = setup({ kinds: K.store, locateExternal: located(CLAUDE), transcript: probe({ heldBy: async () => true }) });
    expect(await s.manager.handoff(CLAUDE)).toMatchObject({ code: "terminal_running" });
    expect(K.calls).toEqual([]);
  });
});