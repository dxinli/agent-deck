// @module-tag contract
// The incremental (file-streaming) timeline reader: it must match the whole-chain conversion for every transcript shape,
// follow appends without re-reading the history, reload after rewrites/branches, keep a bounded part window, and still
// serve older pages and omitted media payloads from the file.
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, omitMedia, omittedImage, TUI_TRANSCRIPT_IMAGE_INLINE_MAX, type Part } from "@agent-deck/protocol";
import { describe, expect, it } from "vitest";
import { readMainChainOfFile } from "../../src/transcript-reader.ts";
import { createTimelineReader } from "../../src/tui-hooks/timeline.ts";

const dir = mkdtempSync(join(tmpdir(), "tui-timeline-incr-"));
const ref = (file: string) => ({ file, id: "id", cwd: "/repo" });
const line = (o: unknown) => JSON.stringify(o) + "\n";
const user = (uuid: string, parentUuid: string | null, text: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  uuid,
  parentUuid,
  message: { role: "user", content: text },
  ...extra,
});
const assistant = (uuid: string, parentUuid: string | null, text: string, extra: Record<string, unknown> = {}) => ({
  type: "assistant",
  uuid,
  parentUuid,
  message: { id: `m_${uuid}`, role: "assistant", content: [{ type: "text", text }] },
  ...extra,
});
let seq = 0;
const write = (lines: unknown[]) => {
  const file = join(dir, `t${++seq}.jsonl`);
  writeFileSync(file, lines.map(line).join(""));
  return file;
};

/** The whole-chain conversion the timeline reader used before streaming: adapter parts, dedupe, large media omitted. */
async function expectedParts(file: string): Promise<Part[]> {
  const adapter = createAdapter();
  const converted: Part[] = [];
  for (const message of await readMainChainOfFile(file)) {
    try {
      converted.push(...adapter.convert(message));
    } catch {}
  }
  const at = new Map<string, number>();
  const parts: Part[] = [];
  for (const part of converted) {
    const i = at.get(part.id);
    if (i === undefined) {
      at.set(part.id, parts.length);
      parts.push(part);
    } else parts[i] = part;
  }
  return parts.map((part) => {
    if (part.type === "tool_result") return omitMedia(part);
    if (part.type !== "user_text" || !part.images.length) return part;
    let changed = false;
    const images = part.images.map((src) => {
      if (src.length <= TUI_TRANSCRIPT_IMAGE_INLINE_MAX) return src;
      const m = /^data:([^;,]+);base64,/.exec(src);
      if (!m) return src;
      changed = true;
      return omittedImage(m[1]!, Math.floor((src.slice(m[0].length).length * 3) / 4));
    });
    return changed ? { ...part, images } : part;
  });
}

describe("incremental transcript timeline", () => {
  it("matches the whole-chain conversion for a linear transcript with attachment, meta, sidechain and team rows", async () => {
    const file = write([
      user("u0", null, "meta", { isMeta: true }),
      user("u1", null, "hello"),
      { type: "attachment", uuid: "att1", parentUuid: "u1" },
      assistant("a1", "att1", "hi"),
      user("u2", "a1", "again"),
      user("side", "u2", "side", { isSidechain: true }),
      assistant("a2", "u2", "team", { teamName: "t" }),
      { type: "summary", summary: "Summary title" },
      assistant("a3", "u2", "after meta"),
    ]);
    const reader = createTimelineReader({ incremental: true });
    const page = await reader.page(ref(file), { limit: 300 });
    expect(page.parts).toEqual((await expectedParts(file)).slice(-300));
    expect(page.title).toBe("Summary title");
  });

  it("tracks AI-title and custom-title rows appended after the first prompt", async () => {
    const file = write([user("u1", null, "first prompt")]);
    const reader = createTimelineReader({ incremental: true });
    expect((await reader.page(ref(file))).title).toBe("first prompt");
    appendFileSync(file, line({ type: "ai-title", aiTitle: "AI title" }));
    expect((await reader.page(ref(file))).title).toBe("AI title");
    appendFileSync(file, line({ type: "custom-title", customTitle: "Custom title" }));
    expect((await reader.page(ref(file))).title).toBe("Custom title");
    expect(await reader.title(ref(file))).toBe("Custom title");
  });

  it("follows branched and disconnected transcripts with the exact parentUuid walk", async () => {
    const branch = write([
      user("u1", null, "start"),
      assistant("a1", "u1", "reply"),
      user("u2a", "a1", "branch A"),
      assistant("a2a", "u2a", "answer A"),
      user("u2b", "a1", "branch B"),
      assistant("a2b", "u2b", "answer B"),
    ]);
    const segments = write([
      user("f1", "missing0", "first"),
      user("f2", "f1", "first2"),
      user("f3", "missing1", "seg3"),
      user("f4", "missing2", "seg4"),
      user("f5", "f4", "seg5"),
    ]);
    const reader = createTimelineReader({ incremental: true });
    for (const file of [branch, segments]) {
      const page = await reader.page(ref(file), { limit: 300 });
      expect(page.parts).toEqual((await expectedParts(file)).slice(-300));
    }
  });

  it("parses only appended rows but still matches a fresh reader after an append, a branch append and a rewrite", async () => {
    const file = write([user("u1", null, "one"), assistant("a1", "u1", "two")]);
    const reader = createTimelineReader({ incremental: true });
    expect((await reader.page(ref(file), { limit: 300 })).parts).toEqual((await expectedParts(file)).slice(-300));
    appendFileSync(file, line(user("u2", "a1", "three")) + line(assistant("a2", "u2", "four")));
    expect((await reader.page(ref(file), { limit: 300 })).parts).toEqual((await expectedParts(file)).slice(-300));
    // A row whose parent points at an older node: the incremental pass gives up and reloads exactly.
    appendFileSync(file, line(assistant("b1", "u1", "branch")));
    expect((await reader.page(ref(file), { limit: 300 })).parts).toEqual((await expectedParts(file)).slice(-300));
    // A rewrite (same file, new content): must not be mistaken for an append.
    writeFileSync(file, [user("x1", null, "rewritten"), assistant("x2", "x1", "yes"), user("x3", "x2", "more")].map(line).join(""));
    expect((await reader.page(ref(file), { limit: 300 })).parts).toEqual((await expectedParts(file)).slice(-300));
    writeFileSync(file, line(user("y1", null, "short")));
    expect((await reader.page(ref(file), { limit: 300 })).parts).toEqual((await expectedParts(file)).slice(-300));
  });

  it("falls back to the file so byte-capped pages keep the full requested page size and exact content", async () => {
    const rows: string[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 12; i++) {
      const uuid = `u${i}`;
      rows.push(i % 2 ? line(assistant(uuid, parent, "x".repeat(400) + i)) : line(user(uuid, parent, `prompt ${i}`)));
      parent = uuid;
    }
    const file = write([]);
    writeFileSync(file, rows.join(""));
    const all = await expectedParts(file);
    const reader = createTimelineReader({ incremental: true, windowHardMaxBytes: 500 });
    const newest = await reader.page(ref(file), { limit: 6 });
    expect(newest.parts).toHaveLength(6);
    expect(newest.parts).toEqual(all.slice(-6));
    expect(newest.older).toBe(all[all.length - 6]!.id);
    const older = await reader.page(ref(file), { before: newest.older, limit: 6 });
    expect(older.parts).toHaveLength(6);
    expect(older.parts).toEqual(all.slice(0, 6));
    expect(older.older).toBeUndefined();
    const middle = await reader.page(ref(file), { before: all[8]!.id, limit: 4 });
    expect(middle.parts).toEqual(all.slice(4, 8));
    expect(middle.older).toBe(all[4]!.id);
  });

  it("keeps a bounded tail window and serves older pages from the file", async () => {
    const rows: string[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 1200; i++) {
      const uuid = `u${i}`;
      rows.push(i % 2 ? line(assistant(uuid, parent, "x".repeat(2500) + i)) : line(user(uuid, parent, `prompt ${i}`)));
      parent = uuid;
    }
    const file = join(dir, "window.jsonl");
    writeFileSync(file, rows.join(""));
    const all = await expectedParts(file);
    expect(all.length).toBe(1200);
    const reader = createTimelineReader({ incremental: true });
    const newest = await reader.page(ref(file), { limit: 100 });
    expect(newest.parts).toEqual(all.slice(-100));
    expect(newest.older).toBe(all[all.length - 100]!.id);
    // The second page needs parts older than the retained window: rebuilt from the file.
    const second = await reader.page(ref(file), { before: newest.older, limit: 100 });
    expect(second.parts).toEqual(all.slice(-200, -100));
    expect(second.older).toBe(all[all.length - 200]!.id);
    // A much older page also matches, and an unknown id is still bad_request.
    const middle = await reader.page(ref(file), { before: all[500]!.id, limit: 20 });
    expect(middle.parts).toEqual(all.slice(480, 500));
    await expect(reader.page(ref(file), { before: "nope" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("serves an omitted large image payload from the file after the page omitted it", async () => {
    const big = "A".repeat(1024 * 1024 + 8);
    const tool = "C".repeat(20_000);
    const file = write([
      { type: "user", uuid: "m1", parentUuid: null, message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: big } }, { type: "text", text: "look" }] } },
      user("u2", "m1", [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "x" }, { type: "image", source: { type: "base64", media_type: "image/png", data: tool } }] }]),
    ]);
    const reader = createTimelineReader({ incremental: true });
    const page = await reader.page(ref(file), { limit: 300 });
    const text = page.parts.find((p) => p.id === "m1") as Extract<Part, { type: "user_text" }>;
    expect(text.images[0]).toMatch(/^omitted:image\/png;\d+$/);
    const result = page.parts.find((p) => p.id === "t1:result") as Extract<Part, { type: "tool_result" }>;
    expect((result.output as { source?: { type?: string } }[])[1]!.source?.type).toBe("omitted");
    expect(await reader.media(ref(file), "m1", 0)).toEqual({ mime: "image/png", base64: big });
    expect(await reader.media(ref(file), "t1:result", 1)).toEqual({ mime: "image/png", base64: tool });
  });

  it("builds the full-session prompt index during the same scan and serves prefix deltas", async () => {
    const file = write([
      user("u1", null, "first question"),
      assistant("a1", "u1", "first answer"),
      user("u2", "a1", "<system-reminder>ignore me</system-reminder>\n\nsecond question"),
      assistant("a2", "u2", "second answer"),
      user("c1", "a2", "<command-name>/ship</command-name>"),
    ]);
    const reader = createTimelineReader({ incremental: true });
    const first = await reader.prompts!(ref(file));
    expect(first.reset).toBe(true);
    expect(first.prompts).toEqual([
      { id: "u1", question: "first question", answer: "first answer", images: 0 },
      { id: "u2", question: "second question", answer: "second answer", images: 0 },
    ]);
    const page = await reader.page(ref(file));
    expect(page.parts.some((p) => p.type === "user_text" && p.text.includes("system-reminder"))).toBe(false);
    const cursor = { transcriptId: "id", epoch: first.epoch, count: first.prompts!.length, lastId: "u2" };
    appendFileSync(file, line(user("u3", "c1", "third question")));
    const delta = await reader.prompts!(ref(file), cursor);
    expect(delta.reset).toBeUndefined();
    expect(delta.updated?.map((p) => p.id)).toEqual(["u2"]);
    expect(delta.added?.map((p) => p.id)).toEqual(["u3"]);
    writeFileSync(file, line(user("n1", null, "new branch")));
    const rewritten = await reader.prompts!(ref(file), { ...cursor, epoch: delta.epoch, count: 3, lastId: "u3" });
    expect(rewritten.reset).toBe(true);
    expect(rewritten.prompts?.map((p) => p.id)).toEqual(["n1"]);
  });

  it("preserves the text and Parts of an over-limit JSONL line with a 20 MiB base64 image and serves its media", async () => {
    const big = "A".repeat(20 * 1024 * 1024);
    const file = write([
      { type: "user", uuid: "m1", parentUuid: null, message: { role: "user", content: [{ type: "text", text: "look at this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: big } }] } },
      assistant("a1", "m1", "done"),
    ]);
    const reader = createTimelineReader({ incremental: true });
    const page = await reader.page(ref(file), { limit: 10 });
    expect(page.parts).toHaveLength(2);
    const first = page.parts[0] as Extract<Part, { type: "user_text" }>;
    expect(first).toMatchObject({ type: "user_text", id: "m1", text: "look at this" });
    expect(first.images).toEqual([omittedImage("image/png", Math.floor((big.length * 3) / 4))]);
    expect(page.parts[1]).toMatchObject({ type: "assistant_text", text: "done" });
    expect(JSON.stringify(page).length).toBeLessThan(4096);
    expect(await reader.media(ref(file), "m1", 0)).toEqual({ mime: "image/png", base64: big });
  });

  it("falls back to a streaming file scan for an early anchor evicted by the prompt index cap", async () => {
    const rows: unknown[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 5100; i++) {
      rows.push(user(`u${i}`, parent, `question ${i}`));
      parent = `u${i}`;
    }
    const file = write(rows);
    const all = await expectedParts(file);
    const reader = createTimelineReader({ incremental: true });
    const newest = await reader.page(ref(file), { limit: 5 });
    expect(newest.parts.map((p) => p.id)).toEqual(all.slice(-5).map((p) => p.id));
    const index = await reader.prompts!(ref(file));
    expect(index.prompts).toHaveLength(5000);
    expect(index.prompts!.some((p) => p.id === "u0")).toBe(false);
    const first = await reader.page(ref(file), { anchor: "u0", limit: 4 });
    expect(first.parts).toEqual(all.slice(0, 4));
    expect(first.older).toBeUndefined();
    expect(first.newer).toBeTruthy();
    const middle = await reader.page(ref(file), { anchor: "u50", limit: 3 });
    expect(middle.parts).toEqual(all.slice(50, 53));
    expect(middle.older).toBe("u50");
    expect(middle.newer).toBeTruthy();
  });

  it("parses a ~1 MiB append in <=8ms slices, letting the scheduler run between slices while keeping exact parts, cursors and offsets", async () => {
    const file = write([user("u0", null, "initial prompt"), assistant("a0", "u0", "initial answer")]);
    let clock = 0;
    let yields = 0;
    const reader = createTimelineReader({
      incremental: true,
      sliceMs: 8,
      now: () => ++clock,
      schedule: (fn) => {
        yields++;
        fn();
      },
    });
    expect((await reader.page(ref(file), { limit: 300 })).parts).toEqual((await expectedParts(file)).slice(-300));
    const baseYields = yields;

    const appended: Record<string, unknown>[] = [];
    let parent = "a0";
    let bytes = 0;
    let i = 0;
    while (bytes < 1024 * 1024) {
      const uuid = `m${i}`;
      const row = i % 2 === 0 ? assistant(uuid, parent, `${"x".repeat(800)}${i}`) : user(uuid, parent, `prompt ${i} ${"y".repeat(400)}`);
      appended.push(row);
      parent = uuid;
      bytes += line(row).length;
      i++;
    }
    appendFileSync(file, appended.map(line).join(""));

    const [first, second] = await Promise.all([reader.page(ref(file), { limit: 300 }), reader.page(ref(file), { limit: 300 })]);
    expect(yields).toBeGreaterThan(baseYields + 1);
    const all = await expectedParts(file);
    expect(all.length).toBeGreaterThan(300);
    expect(first.parts).toEqual(all.slice(-300));
    expect(second.parts).toEqual(first.parts);
    expect(first.older).toBe(all[all.length - 300]!.id);

    appendFileSync(file, line(user("tail", parent, "tail prompt")));
    const next = await reader.page(ref(file), { limit: 300 });
    expect(next.parts).toEqual((await expectedParts(file)).slice(-300));
    expect(next.parts.at(-1)).toMatchObject({ id: "tail", type: "user_text", text: "tail prompt" });
  });

  it("pages from an old anchor and forward with the opaque newer cursor", async () => {
    const rows: unknown[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 1100; i++) {
      rows.push(user(`u${i}`, parent, `question ${i}`));
      rows.push(assistant(`a${i}`, `u${i}`, `answer ${i}`));
      parent = `a${i}`;
    }
    const file = write(rows);
    const reader = createTimelineReader({ incremental: true });
    await reader.page(ref(file), { limit: 10 });
    const first = await reader.page(ref(file), { anchor: "u0", limit: 4 });
    expect(first.parts.map((p) => p.id)).toEqual(["u0", "m_a0:0", "u1", "m_a1:0"]);
    expect(first.newer).toBeTruthy();
    expect(first.older).toBeUndefined();
    const next = await reader.page(ref(file), { after: first.newer, limit: 4 });
    expect(next.parts.map((p) => p.id)).toEqual(["u2", "m_a2:0", "u3", "m_a3:0"]);
    expect(next.newer).toBeTruthy();
    const nearEnd = await reader.page(ref(file), { anchor: "u1099", limit: 10 });
    expect(nearEnd.parts.map((p) => p.id)).toEqual(["u1099", "m_a1099:0"]);
    expect(nearEnd.newer).toBeUndefined();
    expect(nearEnd.older).toBe("u1099");
  });
});