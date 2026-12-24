// @module-tag contract
// The read-only Transcript reader (ADR-0011): fixture JSONL files, no SDK and no real CLI.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter } from "@agent-deck/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearTranscriptReaderCache,
  getTranscriptInfo,
  listSubagentIds,
  listTranscripts,
  readMainChain,
  readMainChainOfFile,
  readSubagentMessages,
  transcriptFile,
  UUID,
  projectFolder,
} from "../src/transcript-reader.ts";

const roots: string[] = [];
afterEach(() => {
  clearTranscriptReaderCache();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const L = (o: unknown) => JSON.stringify(o) + "\n";
const base = (id: string, extra: Record<string, unknown> = {}) => ({
  sessionId: id,
  isSidechain: false,
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/work/p",
  userType: "external",
  ...extra,
});
const id = (n: number) => `6f1d2c3b-4a5e-4f60-8a7b-${String(n).padStart(12, "0")}`;

function fixtureDir() {
  const root = mkdtempSync(join(tmpdir(), "transcript-reader-"));
  roots.push(root);
  const projects = join(root, "projects");
  mkdirSync(join(projects, "-work-p"), { recursive: true });
  return { root, projects, dir: join(projects, "-work-p") };
}

describe("transcript reader: list metadata", () => {
  it("derives summary, cwd, branch, tag and dates from the head/tail windows and orders newest first", async () => {
    const { projects, dir } = fixtureDir();
    const put = (n: number, rows: unknown[], mtime?: number) => {
      const s = id(n);
      const f = join(dir, `${s}.jsonl`);
      writeFileSync(f, rows.map(L).join(""));
      if (mtime !== undefined) utimesSync(f, new Date(mtime), new Date(mtime));
      return s;
    };
    const plain = put(
      1,
      [
        { ...base(id(1)), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "hello world" } },
        { ...base(id(1)), type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }] } },
      ],
      1_700_000_000_000,
    );
    const titled = put(
      2,
      [
        { ...base(id(2)), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "first prompt" } },
        { ...base(id(2)), type: "ai-title", aiTitle: "AI title" },
        { ...base(id(2)), type: "custom-title", customTitle: "Custom title" },
        { ...base(id(2)), type: "tag", tag: "my-tag" },
        { ...base(id(2), { gitBranch: "feature/x" }), type: "relocated", relocatedCwd: "/work/moved" },
      ],
      1_700_000_100_000,
    );
    const summaryRow = put(
      3,
      [
        { ...base(id(3)), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "prompt three" } },
        { ...base(id(3)), type: "summary", summary: "summary row" },
      ],
      1_700_000_050_000,
    );
    const list = await listTranscripts(projects);
    expect(list.map((x) => x.sessionId)).toEqual([titled, summaryRow, plain]);
    const t = list[0]!;
    expect(t).toMatchObject({
      summary: "Custom title",
      customTitle: "Custom title",
      aiTitle: "AI title",
      firstPrompt: "first prompt",
      tag: "my-tag",
      cwd: "/work/moved",
      gitBranch: "feature/x",
      createdAt: Date.parse("2026-01-01T00:00:00.000Z"),
      lastModified: 1_700_000_100_000,
    });
    expect(typeof t.fileSize).toBe("number");
    expect(list[1]!.summary).toBe("summary row");
    expect(list[2]!.summary).toBe("hello world");
    expect(await getTranscriptInfo(projects, titled)).toMatchObject({ summary: "Custom title", customTitle: "Custom title", aiTitle: "AI title" });
  });

  it("keeps AI titles and last-prompt apart from a genuine custom title", async () => {
    const { projects, dir } = fixtureDir();
    const ai = id(1);
    const last = id(2);
    const custom = id(3);
    writeFileSync(
      join(dir, `${ai}.jsonl`),
      [
        { ...base(ai), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "first prompt" } },
        { ...base(ai), type: "ai-title", aiTitle: "AI generated title" },
        { ...base(ai), type: "last-prompt", lastPrompt: "the last user prompt is not a title" },
      ]
        .map(L)
        .join(""),
    );
    writeFileSync(
      join(dir, `${last}.jsonl`),
      [
        { ...base(last), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "real first prompt" } },
        { ...base(last), type: "last-prompt", lastPrompt: "later prompt" },
      ]
        .map(L)
        .join(""),
    );
    writeFileSync(
      join(dir, `${custom}.jsonl`),
      [
        { ...base(custom), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "prompt" } },
        { ...base(custom), type: "ai-title", aiTitle: "AI generated title" },
        { ...base(custom), type: "custom-title", customTitle: "User custom title" },
      ]
        .map(L)
        .join(""),
    );
    const rows = await listTranscripts(projects);
    const a = rows.find((x) => x.sessionId === ai)!;
    expect(a.summary).toBe("AI generated title");
    expect(a.aiTitle).toBe("AI generated title");
    expect(a.customTitle).toBeUndefined();
    expect(rows.find((x) => x.sessionId === last)!.summary).toBe("real first prompt");
    expect(rows.find((x) => x.sessionId === custom)).toMatchObject({ summary: "User custom title", customTitle: "User custom title", aiTitle: "AI generated title" });
  });

  it("skips empty, sidechain-only and unprompted files; hides a continued-in session; keeps the newer duplicate", async () => {
    const { projects, dir, root } = fixtureDir();
    const put = (folder: string, n: number, rows: unknown[], mtime?: number) => {
      const s = id(n);
      const f = join(projects, folder, `${s}.jsonl`);
      writeFileSync(f, rows.map(L).join(""));
      if (mtime !== undefined) utimesSync(f, new Date(mtime), new Date(mtime));
      return { s, f };
    };
    mkdirSync(join(projects, "-work-other"), { recursive: true });
    const empty = put("-work-p", 1, []);
    const side = put("-work-p", 2, [{ ...base(id(2), { isSidechain: true }), type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "side" } }]);
    const noPrompt = put("-work-p", 3, [{ ...base(id(3)), type: "system", subtype: "local_command", uuid: "s", parentUuid: null, content: "<command-name>/model</command-name>" }]);
    const continued = put("-work-p", 4, [
      { ...base(id(4)), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "first part" } },
      { type: "continued-in", continuedInSessionId: id(5) },
    ]);
    const successor = put("-work-p", 5, [{ ...base(id(5)), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "continued part" } }]);
    put("-work-p", 6, [{ ...base(id(6)), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "older copy" } }], 1_700_000_000_000);
    put("-work-other", 6, [{ ...base(id(6), { cwd: "/work/other" }), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "newer copy" } }], 1_700_000_500_000);
    const rows = await listTranscripts(projects);
    expect(rows.map((x) => x.sessionId).sort()).toEqual([successor.s, id(6)].sort());
    expect(rows.find((x) => x.sessionId === id(6))?.summary).toBe("newer copy");
    expect(rows.find((x) => x.sessionId === id(6))?.cwd).toBe("/work/other");
    for (const hidden of [empty.s, side.s, noPrompt.s, continued.s]) expect(rows.some((x) => x.sessionId === hidden)).toBe(false);
    // Without its successor, the continued-in source is listed again.
    successor.f && rmSync(successor.f);
    expect((await listTranscripts(projects)).some((x) => x.sessionId === continued.s)).toBe(true);
    expect(root).toBeTruthy();
  });

  it("truncates a long first prompt with an ellipsis and reads a bash prompt", async () => {
    const { projects, dir } = fixtureDir();
    const long = id(1);
    const bash = id(2);
    writeFileSync(join(dir, `${long}.jsonl`), L({ ...base(long), type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "A".repeat(300) } }));
    writeFileSync(join(dir, `${bash}.jsonl`), L({ ...base(bash), type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "<bash-input>ls -la</bash-input>" } }));
    const rows = await listTranscripts(projects);
    const l = rows.find((x) => x.sessionId === long)!;
    expect(l.summary).toBe("A".repeat(80));
    expect(l.firstPrompt).toBe("A".repeat(200) + "…");
    expect(rows.find((x) => x.sessionId === bash)?.summary).toBe("! ls -la");
  });

  it("finds the transcript file for a path-shaped cwd exactly as the CLI names its folder", () => {
    expect(projectFolder("/home/u/code/x")).toBe("-home-u-code-x");
    expect(UUID.test("6f1d2c3b-4a5e-4f60-8a7b-000000000001")).toBe(true);
    expect(transcriptFile("/p", "/w/a", "id")).toMatch(/\/p\/-w-a\/id\.jsonl$/);
  });
});

describe("transcript reader: message chain", () => {
  it("follows the last non-sidechain leaf back through attachment rows and drops meta rows", async () => {
    const { projects, dir } = fixtureDir();
    const s = id(1);
    writeFileSync(
      join(dir, `${s}.jsonl`),
      [
        { ...base(s), type: "user", uuid: "u0", parentUuid: null, isMeta: true, message: { role: "user", content: "meta" } },
        { ...base(s), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "hello" } },
        { ...base(s), type: "attachment", uuid: "att1", parentUuid: "u1" },
        { ...base(s), type: "assistant", uuid: "a1", parentUuid: "att1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }] }, toolUseResult: { originalFile: "x" } },
        { ...base(s), type: "user", uuid: "u2", parentUuid: "a1", message: { role: "user", content: "again" } },
      ]
        .map(L)
        .join(""),
    );
    const chain = await readMainChainOfFile(join(dir, `${s}.jsonl`));
    expect(chain.map((m) => m.uuid)).toEqual(["u1", "a1", "u2"]);
    expect(chain[0]).toMatchObject({ type: "user", session_id: s, parent_tool_use_id: null, parent_agent_id: null });
    expect(chain[1]!.message).toMatchObject({ id: "m1" });
    // The SDK-compatible shape strips fields the adapter does not use.
    expect((chain[1] as Record<string, unknown>).toolUseResult).toBeUndefined();
    expect((chain[1] as Record<string, unknown>).session_id).toBe(s);
  });

  it("a branch takes the chain of the last message in file order", () => {
    const s = id(2);
    const row = (uuid: string, parentUuid: string | null, text: string, type = "user") => ({ ...base(s), type, uuid, parentUuid, message: { role: type, content: text } });
    const chain = readMainChain([
      row("u1", null, "start"),
      row("a1", "u1", "reply", "assistant"),
      row("u2a", "a1", "branch A"),
      row("a2a", "u2a", "answer A", "assistant"),
      row("u2b", "a1", "branch B"),
      row("a2b", "u2b", "answer B", "assistant"),
    ]);
    expect(chain.map((m) => m.uuid)).toEqual(["u1", "a1", "u2b", "a2b"]);
  });

  it("stops at a missing parent and excludes sidechain rows", () => {
    const s = id(3);
    const row = (uuid: string, parentUuid: string | null, text: string, extra: Record<string, unknown> = {}) => ({
      ...base(s, extra),
      type: "user",
      uuid,
      parentUuid,
      message: { role: "user", content: text },
    });
    const chain = readMainChain([row("u1", null, "detached"), row("u2", "missing", "start"), row("side", "u2", "side", { isSidechain: true }), row("u3", "u2", "after")]);
    expect(chain.map((m) => m.uuid)).toEqual(["u2", "u3"]);
  });

  it("keeps a compact summary row marked isCompactSummary/is_meta", () => {
    const s = id(4);
    const rows = [
      { ...base(s), type: "user", uuid: "old1", parentUuid: null, isCompactSummary: true, message: { role: "user", content: "compacted summary" } },
      { ...base(s), type: "user", uuid: "u2", parentUuid: "old1", message: { role: "user", content: "after compact" } },
      { ...base(s), type: "assistant", uuid: "a2", parentUuid: "u2", message: { id: "m", role: "assistant", content: [{ type: "text", text: "ok" }] } },
    ];
    const chain = readMainChain(rows);
    expect(chain.map((m) => m.uuid)).toEqual(["old1", "u2", "a2"]);
    expect(chain[0]).toMatchObject({ isCompactSummary: true, is_meta: true, message: { role: "user", content: "compacted summary" } });
  });

  it("builds a chain from the retained window entries", () => {
    const s = id(5);
    const rows = [
      { ...base(s), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "hi" } },
      { ...base(s), type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hello" }] } },
    ];
    // A window that starts at the assistant row (the user row was trimmed) starts there.
    expect(readMainChain(rows.slice(1)).map((m) => m.uuid)).toEqual(["a1"]);
  });

  it("feeds the protocol adapter: user text, thinking, tool calls and results become parts", () => {
    const s = id(6);
    const rows = [
      { ...base(s), type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "run ls" } },
      { ...base(s), type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-01-01T00:00:01.000Z", message: { id: "m1", role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } },
      { ...base(s), type: "user", uuid: "r1", parentUuid: "a1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } },
      { ...base(s), type: "assistant", uuid: "a2", parentUuid: "r1", timestamp: "2026-01-01T00:00:03.000Z", message: { id: "m2", role: "assistant", content: [{ type: "text", text: "done" }] } },
    ];
    const adapter = createAdapter();
    const parts = readMainChain(rows).flatMap((m) => adapter.convert(m));
    expect(parts.map((p) => p.type)).toEqual(["user_text", "thinking", "tool_call", "tool_result", "tool_call", "assistant_text"]);
    expect(parts[0]).toMatchObject({ type: "user_text", text: "run ls" });
    expect(parts[2]).toMatchObject({ type: "tool_call", id: "t1", tool: "Bash", input: { command: "ls" } });
    expect(parts[3]).toMatchObject({ type: "tool_result", toolUseId: "t1", output: "a.txt" });
  });
});

describe("transcript reader: subagents", () => {
  it("lists agent run ids and builds a run's chain with its Agent call from the sidecar", async () => {
    const { projects, dir } = fixtureDir();
    const s = id(1);
    const file = join(dir, `${s}.jsonl`);
    writeFileSync(file, L({ ...base(s), type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "run" } }));
    const sub = join(dir, s, "subagents");
    mkdirSync(sub, { recursive: true });
    const session = (uuid: string, parentUuid: string | null, text: string) => ({
      sessionId: s,
      isSidechain: true,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/work/p",
      type: "user",
      uuid,
      parentUuid,
      message: { role: "user", content: text },
    });
    writeFileSync(join(sub, "agent-zzz.jsonl"), [session("z-u", null, "z"), session("z-a", "z-u", "z2")].map(L).join(""));
    writeFileSync(join(sub, "agent-aaa.jsonl"), [session("a-u", null, "a"), session("a-a", "a-u", "a2"), { type: "agent_metadata", uuid: "meta", toolUseId: "toolu_x", parentAgentId: null }].map(L).join(""));
    writeFileSync(join(sub, "agent-zzz.meta.json"), JSON.stringify({ toolUseId: "toolu_z", parentAgentId: null }));
    expect(await listSubagentIds(file)).toEqual(["aaa", "zzz"]);
    const aaa = await readSubagentMessages(file, "aaa");
    expect(aaa.map((m) => m.uuid)).toEqual(["a-u", "a-a"]);
    expect(aaa.every((m) => m.parent_tool_use_id === "toolu_x")).toBe(true);
    const zzz = await readSubagentMessages(file, "zzz");
    expect(zzz.map((m) => m.uuid)).toEqual(["z-u", "z-a"]);
    expect(zzz.every((m) => m.parent_tool_use_id === "toolu_z")).toBe(true);
  });
});