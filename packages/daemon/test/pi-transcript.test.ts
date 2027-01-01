// @module-tag user-visible
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { omittedImage, type Part } from "@agent-deck/protocol";
import { createPiTranscriptReader, parsePiListModels, piFileStamp, piTitleFromText, readPiMeta, readPiModelWindows } from "../src/pi-transcript.ts";

const dirs: string[] = [];
const tempFile = (lines: string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "pi-transcript-"));
  dirs.push(dir);
  const file = join(dir, "2026-12-22T00-00-00Z_sess-1.jsonl");
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const entry = (o: Record<string, unknown>) => JSON.stringify(o);

function sessionLines(o: { withName?: boolean; laterImage?: boolean } = {}) {
  const lines = [
    entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" }),
    entry({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" }),
    entry({ type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-12-22T00:00:00.002Z", thinkingLevel: "off" }),
    entry({ type: "message", id: "s1", parentId: "t1", timestamp: "2026-12-22T00:00:00.003Z", message: { role: "system", content: "", sections: { preamble: "sys" }, timestamp: 1 } }),
    entry({
      type: "message",
      id: "u1",
      parentId: "s1",
      timestamp: "2026-12-22T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "First prompt" }, { type: "image", data: PNG, mimeType: "image/png" }], timestamp: 2 },
    }),
    entry({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-22T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me think" },
          { type: "text", text: "Working on it" },
          { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo hi" } },
        ],
        api: "openai-completions",
        provider: "mock",
        model: "mock-1",
        usage: { input: 15, output: 3, cacheRead: 0, cacheWrite: 0, reasoning: 1, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 3,
      },
    }),
    entry({
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-12-22T00:00:03.000Z",
      message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "hi\n" }], details: { exit_code: 0 }, isError: false, durationMs: 5, timestamp: 4 },
    }),
    // Abandoned branch: not on the active path.
    entry({ type: "message", id: "uAbandoned", parentId: "tr1", timestamp: "2026-12-22T00:00:04.000Z", message: { role: "user", content: "Branch A", timestamp: 5 } }),
    entry({ type: "message", id: "aAbandoned", parentId: "uAbandoned", timestamp: "2026-12-22T00:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Abandoned answer" }], stopReason: "stop", timestamp: 6 } }),
    // Active branch continues through compaction and a user message, then fails.
    entry({ type: "compaction", id: "c1", parentId: "tr1", timestamp: "2026-12-22T00:00:06.000Z", summary: "Earlier work", firstKeptEntryId: "tr1" }),
    entry({
      type: "message",
      id: "u2",
      parentId: "c1",
      timestamp: "2026-12-22T00:00:07.000Z",
      message: o.laterImage
        ? { role: "user", content: [{ type: "text", text: "Follow-up screenshot" }, { type: "image", data: PNG, mimeType: "image/png" }], timestamp: 7 }
        : { role: "user", content: "Branch B follow-up", timestamp: 7 },
    }),
    entry({
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-12-22T00:00:08.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "Partial answer" }], stopReason: "error", errorMessage: "provider exploded", timestamp: 8 },
    }),
  ];
  if (o.withName) lines.push(entry({ type: "session_info", id: "n1", parentId: "a2", timestamp: "2026-12-22T00:00:09.000Z", name: "Named Session" }));
  return lines;
}

describe("Pi transcript reader", () => {
  it("renders only the active branch with text, thinking, tool cards, compaction, errors and inline images", async () => {
    const file = tempFile(sessionLines());
    const reader = createPiTranscriptReader({ modelWindowOf: (_p, model) => (model === "mock-1" ? 100000 : undefined) });
    const page = await reader.page({ file, id: "sess-1", cwd: "/work/app" });
    const types = page.parts.map((p) => p.type);
    expect(types).toContain("user_text");
    expect(types).toContain("thinking");
    expect(types).toContain("assistant_text");
    expect(types).toContain("tool_call");
    expect(types).toContain("tool_result");
    expect(types).toContain("compaction");
    expect(types).toContain("notice");
    expect(page.parts.some((p) => p.type === "assistant_text" && p.text === "Abandoned answer")).toBe(false);
    expect(page.title).toBe("First prompt");
    expect(page.transcriptId).toBe("sess-1");

    const user = page.parts.find((p) => p.type === "user_text" && p.text === "First prompt")!;
    expect(user).toMatchObject({ type: "user_text", images: [expect.stringMatching(/^data:image\/png;base64,/)] });
    const call = page.parts.find((p) => p.type === "tool_call")!;
    expect(call).toMatchObject({ type: "tool_call", tool: "Bash", input: { command: "echo hi" }, status: "done", exitCode: 0 });
    const result = page.parts.find((p) => p.type === "tool_result")!;
    expect(result).toMatchObject({ type: "tool_result", toolUseId: "call_1", output: "hi\n", isError: false });
    const notice = page.parts.find((p) => p.type === "notice")!;
    expect(notice).toMatchObject({ type: "notice", level: "warning", text: "provider exploded" });
    expect(page.parts.find((p) => p.type === "thinking")).toMatchObject({ type: "thinking", text: "let me think", streaming: false });

    expect(page.contextUsage).toMatchObject({
      totalTokens: 18,
      maxTokens: 100000,
      percentage: 0,
      breakdown: { inputTokens: 15, outputTokens: 3, cachedInputTokens: 0, reasoningTokens: 1 },
    });
    const ctx = await reader.context!({ file, id: "sess-1", cwd: "/work/app" });
    expect(ctx?.totalTokens).toBe(18);

    const media = await reader.media({ file, id: "sess-1", cwd: "/work/app" }, user.id, 0);
    expect(media).toEqual({ mime: "image/png", base64: PNG });
  });

  it("reads an old anchored page straight from the recorded file offset (beyond the retained window)", async () => {
    const lines = [
      entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" }),
      entry({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" }),
    ];
    let parent = "m1";
    for (let i = 0; i < 1100; i++) {
      lines.push(
        entry({ type: "message", id: `u${i}`, parentId: parent, message: { role: "user", content: `question ${i}`, timestamp: i } }),
        entry({ type: "message", id: `a${i}`, parentId: `u${i}`, message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }], stopReason: "stop", timestamp: i + 1 } }),
      );
      parent = `a${i}`;
    }
    const file = tempFile(lines);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader();
    await reader.page(ref, { limit: 10 });
    const first = await reader.page(ref, { anchor: "u0", limit: 4 });
    expect(first.parts.map((p) => p.id)).toEqual(["u0", "a0:t0", "u1", "a1:t0"]);
    expect(first.newer).toBeTruthy();
    expect(first.older).toBe("u0");
    const next = await reader.page(ref, { after: first.newer, limit: 4 });
    expect(next.parts.map((p) => p.id)).toEqual(["u2", "a2:t0", "u3", "a3:t0"]);
  });

  it("strips injected skill blocks from the user prompt and serves the prompt index and anchored pages", async () => {
    const file = tempFile([
      entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" }),
      entry({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" }),
      entry({
        type: "message",
        id: "u1",
        parentId: "m1",
        message: {
          role: "user",
          content: '<skill name="grill-with-docs" location="/x/SKILL.md">\nCall the Skill tool twice.\n</skill>\n\nReal question',
          timestamp: 1,
        },
      }),
      entry({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Real answer" }], stopReason: "stop", timestamp: 2 } }),
    ]);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader();
    const page = await reader.page(ref);
    expect(page.parts.find((p) => p.type === "user_text")).toMatchObject({ id: "u1", text: "Real question" });
    const index = await reader.prompts!(ref);
    expect(index.reset).toBe(true);
    expect(index.prompts).toEqual([{ id: "u1", question: "Real question", answer: "Real answer", images: 0 }]);
    const first = await reader.page(ref, { anchor: "u1", limit: 1 });
    expect(first.parts.map((p) => p.id)).toEqual(["u1"]);
    expect(first.newer).toBeTruthy();
    expect(first.older).toBeUndefined();
    const next = await reader.page(ref, { after: first.newer, limit: 2 });
    expect(next.parts.map((p) => p.id)).toEqual(["a1:t0"]);
    expect(next.newer).toBeUndefined();
  });

  it("keeps a later pasted image in the transcript readable through the read-only media seam", async () => {
    const file = tempFile(sessionLines({ laterImage: true }));
    const original = readFileSync(file);
    const reader = createPiTranscriptReader({ modelWindowOf: () => 100000 });
    const page = await reader.page({ file, id: "sess-1", cwd: "/work/app" });
    const later = page.parts.find((p) => p.type === "user_text" && p.text === "Follow-up screenshot");
    expect(later).toMatchObject({ type: "user_text", images: [`data:image/png;base64,${PNG}`] });
    expect(await reader.media({ file, id: "sess-1", cwd: "/work/app" }, later!.id, 0)).toEqual({ mime: "image/png", base64: PNG });
    // Reading the transcript and its media never rewrites the Pi session JSONL (C5).
    expect(readFileSync(file).equals(original)).toBe(true);
  });

  it("falls back to a streaming scan for an early anchor after the prompt index cap evicts it", async () => {
    const lines = [entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" })];
    let parent: string | null = null;
    for (let i = 0; i < 5100; i++) {
      lines.push(entry({ type: "message", id: `u${i}`, parentId: parent, message: { role: "user", content: `question ${i}`, timestamp: i } }));
      parent = `u${i}`;
    }
    const file = tempFile(lines);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader();
    const newest = await reader.page(ref, { limit: 5 });
    expect(newest.parts.map((p) => p.id)).toEqual(["u5095", "u5096", "u5097", "u5098", "u5099"]);
    const index = await reader.prompts!(ref);
    expect(index.prompts).toHaveLength(5000);
    expect(index.prompts!.some((p) => p.id === "u0")).toBe(false);
    const first = await reader.page(ref, { anchor: "u0", limit: 4 });
    expect(first.parts.map((p) => p.id)).toEqual(["u0", "u1", "u2", "u3"]);
    expect(first.parts.map((p) => (p.type === "user_text" ? p.text : ""))).toEqual(["question 0", "question 1", "question 2", "question 3"]);
    expect(first.older).toBeUndefined();
    expect(first.newer).toBeTruthy();
  });

  it("salvages an over-limit 20 MiB base64 image line, keeping text and Parts and serving media", async () => {
    const big = "A".repeat(20 * 1024 * 1024);
    const file = tempFile([
      entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" }),
      entry({ type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "huge look" }, { type: "image", data: big, mimeType: "image/png" }], timestamp: 1 } }),
      entry({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2 } }),
    ]);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader();
    const page = await reader.page(ref);
    expect(page.parts.map((p) => p.type)).toEqual(["user_text", "assistant_text"]);
    const user = page.parts[0] as Extract<Part, { type: "user_text" }>;
    expect(user).toMatchObject({ id: "u1", text: "huge look" });
    expect(user.images).toEqual([omittedImage("image/png", Math.floor((big.length * 3) / 4))]);
    expect(JSON.stringify(page).length).toBeLessThan(4096);
    expect(await reader.media(ref, "u1", 0)).toEqual({ mime: "image/png", base64: big });
  });

  it("prefers the session_info name as the title and reports metadata for the session list", async () => {
    const file = tempFile(sessionLines({ withName: true }));
    const meta = await readPiMeta(file);
    expect(meta).toMatchObject({ id: "sess-1", cwd: "/work/app", customTitle: "Named Session", firstPrompt: "First prompt", title: "Named Session" });
    const reader = createPiTranscriptReader();
    expect(await reader.title({ file, id: "sess-1", cwd: "/work/app" })).toBe("Named Session");
    expect((await reader.page({ file, id: "sess-1", cwd: "/work/app" })).title).toBe("Named Session");
  });

  it("awaits an async built-in model window resolver and leaves the meter hidden when the model is unresolved", async () => {
    const file = tempFile(sessionLines());
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader({ modelWindowOf: async (_p, model) => (model === "mock-1" ? 200_000 : undefined) });
    const page = await reader.page(ref);
    expect(page.contextUsage).toMatchObject({ totalTokens: 18, maxTokens: 200_000, percentage: 0 });
    expect((await reader.context!(ref))?.maxTokens).toBe(200_000);

    const unresolved = createPiTranscriptReader({ modelWindowOf: async () => undefined });
    expect((await unresolved.page(ref)).contextUsage).toBeUndefined();
    expect(await unresolved.context!(ref)).toBeUndefined();
  });

  it("degrades a truncated trailing line and external context overrides", async () => {
    const file = tempFile([...sessionLines(), '{"type":"message","id":"broken"']);
    const reader = createPiTranscriptReader({ contextOf: () => ({ totalTokens: 50, maxTokens: 100, percentage: 50, categories: [] }) });
    const page = await reader.page({ file, id: "sess-1", cwd: "/work/app" });
    expect(page.parts.some((p) => p.type === "assistant_text" && p.text === "Partial answer")).toBe(true);
    expect(page.contextUsage?.totalTokens).toBe(50);
  });

  it("derives titles from the first human prompt and skips slash commands", () => {
    expect(piTitleFromText("Fix the login bug\nmore")).toBe("Fix the login bug");
    expect(piTitleFromText("/ship")).toBeUndefined();
    expect(piTitleFromText("<environment_context>")).toBeUndefined();
    expect(piTitleFromText("x".repeat(200))?.length).toBe(80);
  });

  it("follows a /tree leaf hint and switches branches without writing the session file", async () => {
    const lines = [
      entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" }),
      entry({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" }),
      entry({ type: "message", id: "u1", parentId: "m1", message: { role: "user", content: "Root question", timestamp: 1 } }),
      entry({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Root answer" }], stopReason: "stop", timestamp: 2 } }),
      // An abandoned branch recorded earlier in the file.
      entry({ type: "message", id: "uAlt", parentId: "a1", message: { role: "user", content: "Alt question", timestamp: 3 } }),
      entry({ type: "message", id: "aAlt", parentId: "uAlt", message: { role: "assistant", content: [{ type: "text", text: "Alt answer" }], stopReason: "stop", timestamp: 4 } }),
      // The file's last entry is on the main branch.
      entry({ type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "Second question", timestamp: 5 } }),
      entry({ type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: "Main second answer" }], stopReason: "stop", timestamp: 6 } }),
    ];
    const file = tempFile(lines);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const beforeBytes = readFileSync(file);
    const beforeStat = statSync(file);
    const beforeNames = readdirSync(dirname(file));
    const stamp = piFileStamp(file)!;
    expect(stamp).toBeTruthy();

    let hintLeaf: string | null = "aAlt";
    const reader = createPiTranscriptReader({ leafOf: () => ({ leafId: hintLeaf, stamp }) });
    const alt = await reader.page(ref);
    expect(alt.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["Root question", "Root answer", "Alt question", "Alt answer"]);
    expect(alt.parts.some((p) => p.type === "assistant_text" && p.text === "Main second answer")).toBe(false);
    expect(typeof alt.branchKey).toBe("string");
    expect(await reader.title(ref)).toBe("Root question");

    // A new leaf hint on the same unchanged file invalidates the reader's cached branch.
    hintLeaf = "u2";
    const second = await reader.page(ref);
    expect(second.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["Root question", "Root answer", "Second question"]);
    expect(second.branchKey).not.toBe(alt.branchKey);

    // Navigating to root (null leaf) is an empty branch, not a fallback to the file's last entry.
    hintLeaf = null;
    const empty = await reader.page(ref);
    expect(empty.parts).toEqual([]);

    // Reading branch overrides never writes the JSONL or creates sidecars (C5).
    expect(readFileSync(file)).toEqual(beforeBytes);
    expect(statSync(file).mtimeMs).toBe(beforeStat.mtimeMs);
    expect(readdirSync(dirname(file))).toEqual(beforeNames);

    // A fresh reader with no cached leaf (daemon restart) shows the file's last entry branch.
    const fresh = createPiTranscriptReader();
    const fallback = await fresh.page(ref);
    expect(fallback.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["Root question", "Root answer", "Second question", "Main second answer"]);
    expect(fallback.branchKey).toBeUndefined();

    // Stale hints never hide new entries appended after the hint was captured.
    const appended = [
      ...lines,
      entry({ type: "message", id: "u3", parentId: "a2", message: { role: "user", content: "After tree", timestamp: 7 } }),
      entry({ type: "message", id: "a3", parentId: "u3", message: { role: "assistant", content: [{ type: "text", text: "After answer" }], stopReason: "stop", timestamp: 8 } }),
    ];
    writeFileSync(file, appended.join("\n") + "\n");
    const stale = createPiTranscriptReader({ leafOf: () => ({ leafId: "aAlt", stamp }) });
    const afterAppend = await stale.page(ref);
    expect(afterAppend.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["Root question", "Root answer", "Second question", "Main second answer", "After tree", "After answer"]);
    expect(afterAppend.branchKey).toBeUndefined();

    // A fresh hint stamped for the new file follows the newly selected leaf again.
    const restamped = createPiTranscriptReader({ leafOf: () => ({ leafId: "aAlt", stamp: piFileStamp(file)! }) });
    const switched = await restamped.page(ref);
    expect(switched.parts.some((p) => p.type === "assistant_text" && p.text === "Alt answer")).toBe(true);
    expect(switched.parts.some((p) => p.type === "assistant_text" && p.text === "After answer")).toBe(false);
  });

  it("reuses its cached entry across appends and rebuilds on a branch switch", async () => {
    const file = tempFile(sessionLines());
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader({ modelWindowOf: () => 100_000 });
    const first = await reader.page(ref);
    expect(first.title).toBe("First prompt");
    expect(first.parts.some((p) => p.type === "user_text" && p.text === "Branch B follow-up")).toBe(true);
    // Appended rows on the same branch extend the cached entry.
    appendFileSync(
      file,
      [
        entry({ type: "message", id: "u3", parentId: "a2", message: { role: "user", content: "Second prompt" } }),
        entry({ type: "message", id: "a3", parentId: "u3", message: { role: "assistant", content: [{ type: "text", text: "Second answer" }], stopReason: "stop" } }),
        entry({ type: "session_info", id: "n2", parentId: "a3", name: "Renamed Session" }),
      ]
        .map((l) => l + "\n")
        .join(""),
    );
    const appended = await reader.page(ref);
    expect(appended.title).toBe("Renamed Session");
    expect(appended.parts.some((p) => p.type === "user_text" && p.text === "Second prompt")).toBe(true);
    expect(appended.parts.some((p) => p.type === "assistant_text" && p.text === "Second answer")).toBe(true);
    // An appended entry on another branch switches the active branch (the old branch's tail is dropped).
    appendFileSync(
      file,
      [
        entry({ type: "message", id: "uFork", parentId: "a1", message: { role: "user", content: "Fork prompt" } }),
        entry({ type: "message", id: "aFork", parentId: "uFork", message: { role: "assistant", content: [{ type: "text", text: "Fork answer" }], stopReason: "stop" } }),
      ]
        .map((l) => l + "\n")
        .join(""),
    );
    const forked = await reader.page(ref);
    expect(forked.title).toBe("First prompt");
    const texts = forked.parts.filter((p) => p.type === "user_text" || p.type === "assistant_text").map((p) => (p as { text: string }).text);
    expect(texts).toEqual(["First prompt", "Working on it", "Fork prompt", "Fork answer"]);
  });

  it("keeps conversion output identical across incremental appends and branch switches after >5k rows window eviction", { tags: ["contract"] }, async () => {
    const lines = [entry({ type: "session", version: 3, id: "sess-big", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" })];
    let parent: string | null = null;
    for (let i = 0; i < 5200; i++) {
      lines.push(entry({ type: "message", id: `m${i}`, parentId: parent, message: { role: "user", content: `prompt ${i}` } }));
      parent = `m${i}`;
    }
    const file = tempFile(lines);
    const ref = { file, id: "sess-big", cwd: "/work/app" };
    const reader = createPiTranscriptReader();
    const first = await reader.page(ref, { limit: 5 });
    expect(first.parts.map((p) => p.id)).toEqual(["m5195", "m5196", "m5197", "m5198", "m5199"]);

    // Append on the active branch after the linear parents/ids window has evicted early rows.
    appendFileSync(
      file,
      [
        entry({ type: "message", id: "m5200", parentId: "m5199", message: { role: "user", content: "prompt 5200" } }),
        entry({ type: "message", id: "m5201", parentId: "m5200", message: { role: "user", content: "prompt 5201" } }),
      ]
        .map((l) => l + "\n")
        .join(""),
    );
    const appended = await reader.page(ref, { limit: 5 });
    expect(appended.parts.map((p) => p.id)).toEqual(["m5197", "m5198", "m5199", "m5200", "m5201"]);
    const fresh = createPiTranscriptReader();
    expect(appended.parts).toEqual((await fresh.page(ref, { limit: 5 })).parts);

    // An anchor whose branch ids were evicted falls back to the full streaming scan with the same parts.
    const anchored = await reader.page(ref, { anchor: "m1000", limit: 2 });
    expect(anchored.parts.map((p) => p.id)).toEqual(["m1000", "m1001"]);

    // A branch switch appended after eviction rebuilds and matches a fresh reader byte for byte.
    appendFileSync(file, entry({ type: "message", id: "fork", parentId: "m5198", message: { role: "user", content: "fork prompt" } }) + "\n");
    const forked = await reader.page(ref, { limit: 5 });
    expect(forked.parts.map((p) => p.id)).toEqual(["m5195", "m5196", "m5197", "m5198", "fork"]);
    expect(forked.parts).toEqual((await createPiTranscriptReader().page(ref, { limit: 5 })).parts);
  });

  it("converts the recorded session fixture to the same complete Part sequence", { tags: ["contract"] }, async () => {
    const file = tempFile(sessionLines());
    const reader = createPiTranscriptReader({ modelWindowOf: (_p, model) => (model === "mock-1" ? 100000 : undefined) });
    const page = await reader.page({ file, id: "sess-1", cwd: "/work/app" });
    expect(page.parts).toEqual([
      {"type":"user_text","id":"u1","text":"First prompt","images":["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="]},
      {"type":"thinking","id":"a1:h0","text":"let me think","streaming":false},
      {"type":"assistant_text","id":"a1:t1","text":"Working on it","streaming":false},
      {"type":"tool_call","id":"call_1","toolUseId":"call_1","tool":"Bash","input":{"command":"echo hi"},"status":"done","exitCode":0},
      {"type":"tool_result","id":"call_1:result","toolUseId":"call_1","output":"hi\n","isError":false},
      {"type":"compaction","id":"c1","summary":"Earlier work"},
      {"type":"user_text","id":"u2","text":"Branch B follow-up","images":[]},
      {"type":"assistant_text","id":"a2:t0","text":"Partial answer","streaming":false},
      {"type":"notice","id":"a2:error","level":"warning","text":"provider exploded"},
    ]);
  });

  it("keeps the file-last-branch title when a /tree leaf hint selects a branch with a different first prompt", async () => {
    const lines = [
      entry({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-22T00:00:00.000Z", cwd: "/work/app" }),
      entry({ type: "model_change", id: "m1", parentId: null, provider: "mock", modelId: "mock-1" }),
      entry({ type: "message", id: "u1", parentId: "m1", message: { role: "user", content: "Main first prompt" } }),
      entry({ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Main answer" }], stopReason: "stop" } }),
      // An older branch with its own first prompt; it is not the file's last-entry branch.
      entry({ type: "message", id: "uAlt", parentId: "m1", message: { role: "user", content: "Alt first prompt" } }),
      entry({ type: "message", id: "aAlt", parentId: "uAlt", message: { role: "assistant", content: [{ type: "text", text: "Alt answer" }], stopReason: "stop" } }),
      // The file's last entry continues the main branch.
      entry({ type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "Main follow-up" } }),
      entry({ type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: "Main follow-up answer" }], stopReason: "stop" } }),
    ];
    const file = tempFile(lines);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const linear = createPiTranscriptReader();
    const before = await linear.page(ref);
    expect(before.title).toBe("Main first prompt");
    expect(before.branchKey).toBeUndefined();

    const reader = createPiTranscriptReader({ leafOf: () => ({ leafId: "aAlt", stamp: piFileStamp(file)! }) });
    const alt = await reader.page(ref);
    expect(alt.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["Alt first prompt", "Alt answer"]);
    expect(typeof alt.branchKey).toBe("string");
    // The branch moves, but the session title stays the file-last-branch title.
    expect(alt.title).toBe("Main first prompt");
    expect(await reader.title(ref)).toBe("Main first prompt");
  });

  it("falls back safely for unknown leaf ids and malformed/truncated lines", async () => {
    const file = tempFile([
      ...sessionLines(),
      '{"type":"message","id":"broken"',
    ]);
    const ref = { file, id: "sess-1", cwd: "/work/app" };
    const reader = createPiTranscriptReader({ leafOf: () => ({ leafId: "no-such-entry", stamp: piFileStamp(file)! }) });
    const page = await reader.page(ref);
    expect(page.parts.some((p) => p.type === "assistant_text" && p.text === "Partial answer")).toBe(true);
  });

  it("reads model context windows from models.json and models-store.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-models-"));
    dirs.push(dir);
    const a = join(dir, "models.json");
    const b = join(dir, "models-store.json");
    writeFileSync(a, JSON.stringify({ providers: { mock: { models: [{ id: "mock-1", contextWindow: 100000 }] } } }));
    writeFileSync(b, JSON.stringify({ vendor: { models: [{ id: "big", contextWindow: 1048576 }] } }));
    const map = readPiModelWindows([a, b]);
    expect(map.get("mock/mock-1")).toBe(100000);
    expect(map.get("vendor/big")).toBe(1048576);
  });

  it("parses Pi's --list-models table into provider/model context windows", () => {
    const table = [
      "provider              model                      context  max-out  thinking  images",
      "anthropic             claude-haiku-4-5           200K     64K      yes       yes",
      "anthropic             claude-sonnet-5-6          1M       128K     yes       yes",
      "qianwen               deepseek-v4.1-flash-1214   1.0M     384K     yes       yes",
      "xiaomi-token-plan-cn  mimo-v2.6-flash            131.1K   131.1K   yes       yes",
      "custom                raw                        32768    4096     no        no",
      "",
      'No models matching "zzz"',
    ].join("\n");
    const map = parsePiListModels(table);
    expect(map.get("anthropic/claude-haiku-4-5")).toBe(200_000);
    expect(map.get("anthropic/claude-sonnet-5-6")).toBe(1_000_000);
    expect(map.get("qianwen/deepseek-v4.1-flash-1214")).toBe(1_000_000);
    expect(map.get("xiaomi-token-plan-cn/mimo-v2.6-flash")).toBe(131_100);
    expect(map.get("custom/raw")).toBe(32768);
    expect(map.size).toBe(5);
  });
});