// @module-tag user-visible
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createRegistry, metaOf, parseRegistry, PREVIOUS_CLI_SESSION_IDS_MAX, type TuiMeta } from "../../src/tui-session/registry.ts";

// The registry file (<stateDir>/tui-sessions.json, 0600): the rows that survive a daemon restart. A lost or corrupt
// file must never lose a live session (reconcile re-adopts it), a newer daemon's file is left untouched, and every
// save replaces the file atomically.

const ID = "11111111-2222-3333-4444-555555555555";
const CLAUDE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER = "99999999-8888-7777-6666-555555555555";

const meta = (o: Partial<TuiMeta> = {}): TuiMeta => ({ sessionId: ID, cli: "claude", cliSessionId: CLAUDE, name: "demo", cwd: "/repo", createdAt: 1_000, state: "running", ...o });
const LEGACY_FIXTURE = fileURLToPath(new URL("../fixtures/tui/legacy-tui-sessions.json", import.meta.url));

const dir = () => mkdtempSync(join(tmpdir(), "tui-registry-"));

describe("parseRegistry (version, normalise, drop-invalid)", () => {
  it("a missing or empty file is an empty registry", () => {
    expect(parseRegistry(undefined)).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry(null)).toEqual({ version: 1, sessions: [] });
  });

  it("keeps valid rows, drops an invalid one whole, ignores unknown fields, and stores no runtime fields", () => {
    const raw = {
      version: 1,
      sessions: [
        { ...meta({ exitedAt: 5, state: "exited", exitCode: 3 }), future: true, tmuxName: "adeck_x", attached: true },
        { ...meta({ sessionId: "not-a-uuid", name: "bad" }) },
        { ...meta({ cliSessionId: "nope" }) },
        { ...meta(), cwd: 42 },
        { ...meta(), state: "idle" },
        { ...meta(), createdAt: "1" },
        { sessionId: OTHER, cli: "claude", cliSessionId: OTHER, name: "two", cwd: "/two", createdAt: 2, state: "running", exitCode: 7, exitedAt: 8 },
      ],
    };
    expect(parseRegistry(raw)).toEqual({
      version: 1,
      sessions: [meta({ exitedAt: 5, state: "exited", exitCode: 3 }), meta({ sessionId: OTHER, cliSessionId: OTHER, name: "two", cwd: "/two", createdAt: 2, state: "running" })],
    });
  });

  it("a version other than 1 ignores every row; a missing version is M1's own shape and keeps them (M1 review #9)", () => {
    expect(parseRegistry({ version: 2, sessions: [meta()] })).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry({ version: 0, sessions: [meta()] })).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry({ sessions: [meta()] })).toEqual({ version: 1, sessions: [meta()] });
  });

  it("keeps a valid M2 hookToken and drops an invalid one while keeping the row (version stays 1)", () => {
    const token = "a".repeat(64);
    expect(parseRegistry({ version: 1, sessions: [meta({ hookToken: token })] })).toEqual({ version: 1, sessions: [meta({ hookToken: token })] });
    for (const bad of ["A".repeat(64), "a".repeat(63), "g".repeat(64), 42, null]) {
      expect(parseRegistry({ version: 1, sessions: [{ ...meta(), hookToken: bad }] })).toEqual({ version: 1, sessions: [meta()] });
    }
  });
});

describe("CLI tag and legacy cliSessionId migration (GH-50)", () => {
  it("persists cli claude/codex and drops an unknown cli value whole", () => {
    expect(parseRegistry({ version: 1, sessions: [meta(), meta({ sessionId: OTHER, cli: "codex", cliSessionId: OTHER })] })).toEqual({
      version: 1,
      sessions: [meta(), meta({ sessionId: OTHER, cli: "codex", cliSessionId: OTHER })],
    });
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), cli: "gemini" }] })).toEqual({ version: 1, sessions: [] });
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), cli: 7 }] })).toEqual({ version: 1, sessions: [] });
  });

  it("loads records without cli as claude and migrates claudeSessionId to cliSessionId", () => {
    const old = { sessionId: ID, claudeSessionId: CLAUDE, name: "demo", cwd: "/repo", createdAt: 1_000, state: "running" };
    expect(parseRegistry({ version: 1, sessions: [old] })).toEqual({ version: 1, sessions: [meta()] });
    // A record already carrying cliSessionId but no cli backfills claude without touching its conversation id.
    const half = { sessionId: ID, cliSessionId: CLAUDE, name: "demo", cwd: "/repo", createdAt: 1_000, state: "running" };
    expect(parseRegistry({ version: 1, sessions: [half] })).toEqual({ version: 1, sessions: [meta()] });
    // cliSessionId wins over a stale legacy key.
    const both = { ...old, cli: "codex", cliSessionId: OTHER, claudeSessionId: CLAUDE };
    expect(parseRegistry({ version: 1, sessions: [both] })).toEqual({ version: 1, sessions: [meta({ cli: "codex", cliSessionId: OTHER })] });
  });

  it("loads the legacy persisted-state fixture and rewrites it in the new shape on first read", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, readFileSync(LEGACY_FIXTURE), { mode: 0o600 });
    const expected = meta({ cliSessionId: CLAUDE, name: "Legacy work", cwd: "/repo/legacy", createdAt: 1_700_000_000_000, state: "exited", exitCode: 0, exitedAt: 1_700_000_100_000, userTitle: true });
    const reg = createRegistry({ file });
    expect(reg.get().sessions).toEqual([expected]);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { version: number; sessions: Record<string, unknown>[] };
    expect(saved).toEqual({ version: 1, sessions: [expected] });
    expect(saved.sessions[0]).not.toHaveProperty("claudeSessionId");
  });
});

describe("previous conversations of a record", () => {
  it("round-trips previousCliSessionIds: valid UUIDs only, deduplicated, never the current id", () => {
    const NEXT = "12345678-1234-1234-1234-123456789abc";
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), previousCliSessionIds: [OTHER, OTHER, CLAUDE, "bad", 42, NEXT] }] })).toEqual({
      version: 1,
      sessions: [meta({ previousCliSessionIds: [OTHER, NEXT] })],
    });
    expect(metaOf({ ...meta(), previousCliSessionIds: [OTHER, OTHER, CLAUDE] })).toEqual(meta({ previousCliSessionIds: [OTHER] }));
    expect(metaOf({ ...meta(), previousCliSessionIds: [CLAUDE] })).toEqual(meta());
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), previousCliSessionIds: "bad" }] })).toEqual({ version: 1, sessions: [meta()] });
  });
});

describe("the M3 user-title flag", () => {
  it("round-trips userTitle: true and drops any other value while keeping the row", () => {
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), userTitle: true }] })).toEqual({ version: 1, sessions: [meta({ userTitle: true })] });
    expect(metaOf({ ...meta(), userTitle: true })).toEqual(meta({ userTitle: true }));
    for (const bad of [false, 1, "true", null]) {
      expect(parseRegistry({ version: 1, sessions: [{ ...meta(), userTitle: bad }] })).toEqual({ version: 1, sessions: [meta()] });
    }
  });
});

describe("the registry file", () => {
  it("saves 0600, round-trips, and leaves no temp file", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const reg = createRegistry({ file });
    reg.change((rows) => (rows.sessions = [meta()]));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, sessions: [meta()] });
    expect(readdirSync(d).filter((n) => n.includes(".tmp"))).toEqual([]);
    expect(createRegistry({ file }).get()).toEqual({ version: 1, sessions: [meta()] });
  });

  it("chmods a copied world-readable file to 0600 on the first read", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessions: [meta()] }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const reg = createRegistry({ file });
    expect(reg.get().sessions).toHaveLength(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a corrupt file is renamed aside and the registry starts empty", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, "{ this is not json", { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get()).toEqual({ version: 1, sessions: [] });
    const kept = readdirSync(d).filter((n) => n.startsWith("tui-sessions.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(d, kept[0]!), "utf8")).toBe("{ this is not json");
  });

  it("a file without a version is read as M1's own (rows kept, not renamed aside)", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    writeFileSync(file, JSON.stringify({ sessions: [meta()] }), { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get().sessions).toEqual([meta()]);
    expect(readdirSync(d)).toEqual(["tui-sessions.json"]);
  });

  it("a newer daemon's file is renamed aside and never overwritten", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const newer = JSON.stringify({ version: 2, sessions: [{ ...meta(), token: "secret" }] });
    writeFileSync(file, newer, { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get()).toEqual({ version: 1, sessions: [] });
    expect(readdirSync(d)).toContain("tui-sessions.json.v2.bak");
    expect(readFileSync(join(d, "tui-sessions.json.v2.bak"), "utf8")).toBe(newer);
  });

  it("change() applies to the file's latest content (another writer's rows survive)", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const a = createRegistry({ file });
    a.change((rows) => (rows.sessions = [meta()]));
    // A second reader/writer sees the first row and appends its own.
    const b = createRegistry({ file });
    b.change((rows) => rows.sessions.push(meta({ sessionId: OTHER })));
    expect(createRegistry({ file }).get().sessions.map((s) => s.sessionId)).toEqual([ID, OTHER]);
  });

  it("an in-memory registry (no file) keeps the rows", () => {
    const reg = createRegistry({});
    reg.change((rows) => (rows.sessions = [meta()]));
    expect(reg.get().sessions).toEqual([meta()]);
    expect(existsSync(join(tmpdir(), "tui-sessions.json"))).toBe(false);
  });
});

describe("metaOf", () => {
  it("persists the record fields plus the tombstone's code and time", () => {
    const record = {
      sessionId: ID,
      cli: "claude" as const,
      cliSessionId: CLAUDE,
      name: "demo",
      cwd: "/repo",
      createdAt: 1_000,
      state: "exited" as const,
      runtime: {},
      exitCode: 2,
      exitedAt: 9_000,
    };
    // Runtime-only fields (runtime, listeners, poll) never reach the file.
    expect(metaOf(record)).toEqual(meta({ state: "exited", exitCode: 2, exitedAt: 9_000 }));
    const running = { ...record, state: "running" as const, exitCode: undefined, exitedAt: undefined };
    expect(metaOf(running)).toEqual(meta());
  });

  it("round-trips the hookToken and refuses an invalid one", () => {
    const token = "b".repeat(64);
    expect(metaOf({ ...meta(), hookToken: token })).toEqual(meta({ hookToken: token }));
    expect(metaOf({ ...meta(), hookToken: "nope" })).toEqual(meta());
  });
});

describe("Workflow run metadata (ADR-0046)", () => {
  it("round-trips a valid workflow field and drops an invalid one while keeping the Session row (version stays 1)", () => {
    const workflow = {
      action: "to-tickets" as const,
      stage: "to-tickets" as const,
      target: { kind: "spec" as const, key: "github:125" },
      targetKey: "github:125",
      expected: "new-ticket" as const,
      baseline: { specKeys: ["github:125"], ticketIds: ["120", "121"] },
      startedAt: 1_700_000_000_000,
    };
    expect(parseRegistry({ version: 1, sessions: [meta({ workflow })] })).toEqual({ version: 1, sessions: [meta({ workflow })] });
    expect(metaOf({ ...meta(), workflow })).toEqual(meta({ workflow }));
    for (const bad of [{ ...workflow, action: "review" }, { ...workflow, action: 7 }, "x", null]) {
      expect(parseRegistry({ version: 1, sessions: [{ ...meta(), workflow: bad }] })).toEqual({ version: 1, sessions: [meta()] });
    }
    // Additive optional fields: the legacy fixture still loads and unknown optional fields are dropped.
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), workflow: { ...workflow, future: true, baseline: { ...workflow.baseline, unknown: 1 } } }] })).toEqual({
      version: 1,
      sessions: [meta({ workflow })],
    });
  });
});

describe("previousCliSessionIds hard cap", () => {
  const uuid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

  it("caps legacy and new data to the last 512 complete strings (no probabilistic summary)", () => {
    expect(PREVIOUS_CLI_SESSION_IDS_MAX).toBe(512);
    const ids = Array.from({ length: 600 }, (_, i) => uuid(i + 1));
    const expected = ids.slice(-512);
    // Legacy over-long arrays are migrated by keeping the tail.
    expect(parseRegistry({ version: 1, sessions: [{ ...meta(), previousCliSessionIds: ids }] })).toEqual({
      version: 1,
      sessions: [meta({ previousCliSessionIds: expected })],
    });
    expect(metaOf({ ...meta(), previousCliSessionIds: ids })).toEqual(meta({ previousCliSessionIds: expected }));

    // Invalid ids and the current conversation id are filtered before the tail is kept.
    const noisy = [...ids, "bad", 42 as never, CLAUDE, ids[0]!];
    const filtered = parseRegistry({ version: 1, sessions: [{ ...meta(), previousCliSessionIds: noisy }] }).sessions[0]!.previousCliSessionIds!;
    expect(filtered).toHaveLength(512);
    expect(filtered).not.toContain("bad");
    expect(filtered).not.toContain(CLAUDE);
    expect(filtered).toEqual(ids.slice(-512));
  });

  it("migrates an over-long registry file on load and persists the capped array", () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const ids = Array.from({ length: 700 }, (_, i) => uuid(i + 1));
    writeFileSync(file, JSON.stringify({ version: 1, sessions: [{ ...meta(), previousCliSessionIds: ids }] }), { mode: 0o600 });
    const reg = createRegistry({ file });
    expect(reg.get().sessions[0]!.previousCliSessionIds).toEqual(ids.slice(-512));
    reg.change(() => {});
    expect((JSON.parse(readFileSync(file, "utf8")) as { sessions: TuiMeta[] }).sessions[0]!.previousCliSessionIds).toEqual(ids.slice(-512));
  });
});

describe("registry commit coalescing", () => {
  it("coalesces scheduled metadata changes into one atomic write in the 100ms window", async () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const saves: string[] = [];
    const reg = createRegistry({ file, onSave: (mode) => saves.push(mode) });
    vi.useFakeTimers();
    try {
      reg.change((rows) => (rows.sessions = [meta({ name: "initial" })]));
      expect(saves).toEqual(["sync"]);
      reg.schedule((rows) => (rows.sessions = [meta({ name: "one" })]));
      reg.schedule((rows) => (rows.sessions = [meta({ name: "two" })]));
      reg.schedule((rows) => (rows.sessions = [meta({ name: "three" })]));
      expect(JSON.parse(readFileSync(file, "utf8")).sessions[0].name).toBe("initial");
      await vi.advanceTimersByTimeAsync(99);
      expect(JSON.parse(readFileSync(file, "utf8")).sessions[0].name).toBe("initial");
      await vi.advanceTimersByTimeAsync(1);
      await reg.flush();
      expect(saves).toEqual(["sync", "async"]);
      expect(JSON.parse(readFileSync(file, "utf8")).sessions[0].name).toBe("three");
      expect(readdirSync(dirname(file)).filter((n) => n.includes(".tmp"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a structural change flushes pending scheduled metadata immediately and cancels its timer", async () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const saves: string[] = [];
    const reg = createRegistry({ file, onSave: (mode) => saves.push(mode) });
    vi.useFakeTimers();
    try {
      reg.schedule((rows) => (rows.sessions = [meta({ name: "metadata" })]));
      expect(existsSync(file)).toBe(false);
      reg.change((rows) => (rows.sessions = [meta({ name: "structural" })]));
      expect(JSON.parse(readFileSync(file, "utf8")).sessions[0].name).toBe("structural");
      expect(saves).toEqual(["sync"]);
      await vi.advanceTimersByTimeAsync(1_000);
      await reg.flush();
      expect(saves).toEqual(["sync"]);
      expect(JSON.parse(readFileSync(file, "utf8")).sessions[0].name).toBe("structural");
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushSync() flushes pending metadata for graceful shutdown", async () => {
    const d = dir();
    const file = join(d, "tui-sessions.json");
    const reg = createRegistry({ file });
    reg.schedule((rows) => (rows.sessions = [meta({ name: "pending" })]));
    expect(existsSync(file)).toBe(false);
    reg.flushSync();
    expect(JSON.parse(readFileSync(file, "utf8")).sessions[0].name).toBe("pending");
  });
});
