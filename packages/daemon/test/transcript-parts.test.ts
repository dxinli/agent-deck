// @module-tag contract
// Contracts of the shared transcript part storage and media helpers used by every transcript reader.
import { describe, expect, it } from "vitest";
import { TUI_TRANSCRIPT_IMAGE_INLINE_MAX, type Part } from "@agent-deck/protocol";
import { PartWindow, TargetParts, windowPage } from "../src/transcript-parts.ts";
import { PromptIndex, PROMPT_INDEX_MAX, PROMPT_INDEX_PREVIEW_CHARS } from "../src/prompt-index.ts";
import { compactMedia, dataUrlMeta, dataUrlOf, trimPage } from "../src/transcript-media.ts";

const text = (id: string, body = id): Extract<Part, { type: "user_text" }> => ({ type: "user_text", id, text: body, images: [] });

describe("PartWindow", () => {
  it("evicts oldest parts below the soft min-parts target when the hard byte cap is exceeded", () => {
    const w = new PartWindow(2000, Number.POSITIVE_INFINITY, 300, 1024);
    for (let i = 0; i < 10; i++) w.add(text(`p${i}`, "x".repeat(200)));
    expect(w.bytes).toBeLessThanOrEqual(1024);
    expect(w.length).toBeGreaterThan(0);
    expect(w.length).toBeLessThan(300);
    expect(w.get("p0")).toBeUndefined();
    expect(w.get("p9")?.id).toBe("p9");
  });

  it("keeps the default 16 MiB hard byte cap even below the soft min-parts target", () => {
    const w = new PartWindow();
    const chunk = "x".repeat(100 * 1024);
    for (let i = 0; i < 200; i++) w.add(text(`p${i}`, chunk));
    expect(w.bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(w.length).toBeLessThan(200);
    expect(w.get("p199")?.id).toBe("p199");
  });

  it("shrinks seen with the window and uses the source offset watermark to reject re-read evicted pages", { tags: ["regression"] }, () => {
    const w = new PartWindow(4, Number.POSITIVE_INFINITY, 1);
    for (let i = 0; i < 10; i++) w.add(text(`p${i}`), i * 10);
    expect(w.length).toBe(4);
    expect((w as unknown as { seen: Set<string> }).seen.size).toBe(4);
    const before = w.slice(0, w.length).map((p) => p.id);
    // Re-reading the evicted pages from the file start must not append them back at the tail.
    for (let i = 0; i < 10; i++) w.add(text(`p${i}`), i * 10);
    expect(w.length).toBe(4);
    expect(w.slice(0, w.length).map((p) => p.id)).toEqual(before);
    expect((w as unknown as { seen: Set<string> }).seen.size).toBe(4);
    // A genuinely newer part at/after the watermark is still appended.
    w.add(text("p10"), 100);
    expect(w.slice(0, w.length).map((p) => p.id)).toEqual(["p7", "p8", "p9", "p10"]);
    // Even without a source offset, a recently evicted id is not resurrected at the tail.
    const noOffset = new PartWindow(2, Number.POSITIVE_INFINITY, 1);
    for (const id of ["a", "b", "c"]) noOffset.add(text(id));
    noOffset.add(text("a"));
    expect(noOffset.slice(0, noOffset.length).map((p) => p.id)).toEqual(["b", "c"]);
    expect(noOffset.length).toBe(2);
  });

  it("asks for a file rebuild when eviction emptied the retained window", () => {
    const w = new PartWindow(4, Number.POSITIVE_INFINITY, 1, 10);
    w.add(text("big", "x".repeat(100)), 0);
    expect(w.length).toBe(0);
    expect(w.dropped).toBe(1);
    expect(windowPage(w, undefined, 3)).toBeUndefined();
  });

  it("dedupes by id, evicts the oldest across compactions, and ignores updates to evicted parts", () => {
    const w = new PartWindow(10, Number.POSITIVE_INFINITY, 1);
    for (let i = 0; i < 300; i++) w.add(text(`p${i}`, `v${i}`));
    expect(w.length).toBe(10);
    expect(w.dropped).toBe(290);
    expect(w.slice(0, w.length).map((p) => p.id)).toEqual(Array.from({ length: 10 }, (_, i) => `p${290 + i}`));
    expect(w.indexOf("p299")).toBe(9);
    expect(w.indexOf("p0")).toBe(-1);
    expect(w.get("p295")?.id).toBe("p295");
    // Updates replace in place (same position) and evicted ids never come back.
    const w2 = new PartWindow(3, Number.POSITIVE_INFINITY, 1);
    for (const id of ["a", "b", "c"]) w2.add(text(id));
    w2.add(text("b", "updated"));
    w2.add(text("a", "late"));
    w2.add(text("d"));
    expect(w2.dropped).toBe(1);
    expect(w2.slice(0, w2.length).map((p) => (p as Extract<Part, { type: "user_text" }>).text)).toEqual(["updated", "c", "d"]);
    expect(w2.indexOf("a")).toBe(-1);
  });
});

describe("PromptIndex", () => {
  const prompt = (i: number, body = `q${i}`): Part => ({ type: "user_text", id: `u${i}`, text: body, images: [] });

  it("caps retained prompts at 5,000 and keeps the newest prompts in order", () => {
    const index = new PromptIndex();
    expect(PROMPT_INDEX_MAX).toBe(5000);
    expect(PROMPT_INDEX_PREVIEW_CHARS).toBe(8 * 1024 * 1024);
    for (let i = 0; i < 5003; i++) index.add(prompt(i), i);
    expect(index.length).toBe(5000);
    expect(index.get("u0")).toBeUndefined();
    expect(index.get("u2")).toBeUndefined();
    expect(index.get("u3")?.id).toBe("u3");
    expect(index.snapshot().map((p) => p.id).slice(0, 2)).toEqual(["u3", "u4"]);
    expect(index.snapshot().at(-1)?.id).toBe("u5002");
    expect(index.previewChars).toBeLessThanOrEqual(PROMPT_INDEX_PREVIEW_CHARS);
  });

  it("evicts oldest prompts when the preview character cap is reached first", () => {
    const index = new PromptIndex(100, 300);
    index.add(prompt(0, "x".repeat(160)));
    index.add(prompt(1, "y".repeat(160)));
    expect(index.length).toBe(1);
    expect(index.get("u0")).toBeUndefined();
    expect(index.get("u1")?.id).toBe("u1");
    expect(index.previewChars).toBe(160);
    const withAnswer = new PromptIndex(100, 450);
    withAnswer.add(prompt(1, "a".repeat(100)));
    withAnswer.add({ type: "assistant_text", id: "a1", text: "b".repeat(100), streaming: false });
    expect(withAnswer.previewChars).toBe(200);
    withAnswer.add(prompt(2, "c".repeat(100)));
    expect(withAnswer.length).toBe(2);
    expect(withAnswer.get("u1")?.id).toBe("u1");
    withAnswer.add(prompt(3, "d".repeat(200)));
    expect(withAnswer.previewChars).toBeLessThanOrEqual(450);
    expect(withAnswer.get("u1")).toBeUndefined();
  });
});

describe("windowPage", () => {
  it("answers pages from the retained window and asks for a rebuild only when the window cannot", () => {
    const w = new PartWindow(5, Number.POSITIVE_INFINITY, 1);
    expect(windowPage(w, undefined, 3)).toEqual({ parts: [] });
    for (let i = 0; i < 8; i++) w.add(text(`p${i}`));
    expect(windowPage(w, undefined, 3)).toEqual({ parts: [w.get("p5")!, w.get("p6")!, w.get("p7")!], older: "p5" });
    const before = windowPage(w, "p6", 2);
    expect(before?.parts.map((p) => p.id)).toEqual(["p4", "p5"]);
    expect(before?.older).toBe("p4");
    // `p1` is known only as an evicted id: the window cannot page before it.
    expect(windowPage(w, "p1", 2)).toBeUndefined();
    expect(windowPage(w, "missing", 2)).toBeUndefined();
  });
});

describe("TargetParts", () => {
  it("collects the newest page (and the page before a part) in a bounded ring across compactions", () => {
    const newest = new TargetParts(undefined, 4);
    for (let i = 0; i < 300; i++) newest.add(text(`p${i}`, `v${i}`));
    newest.add(text("p299", "last"));
    const r = newest.result();
    expect(r?.parts.map((p) => p.id)).toEqual(["p296", "p297", "p298", "p299"]);
    expect((r?.parts[3] as Extract<Part, { type: "user_text" }>).text).toBe("last");
    expect(r?.older).toBe("p296");

    const before = new TargetParts("p200", 4);
    before.add(text("p195"));
    before.add(text("p196"));
    before.add(text("p197"));
    before.add(text("p198"));
    before.add(text("p199"));
    before.add(text("p200"));
    before.add(text("p201"));
    const b = before.result();
    expect(b?.parts.map((p) => p.id)).toEqual(["p196", "p197", "p198", "p199"]);
    expect(b?.older).toBe("p196");

    const missing = new TargetParts("nope", 4);
    missing.add(text("a"));
    expect(missing.result()).toBeUndefined();
  });
});

describe("transcript media helpers", () => {
  const big = "A".repeat(TUI_TRANSCRIPT_IMAGE_INLINE_MAX + 4);
  const url = `data:image/png;base64,${big}`;

  it("reads a data URL's metadata without copying its payload, and the payload only when asked", () => {
    expect(dataUrlMeta(url)).toEqual({ mediaType: "image/png", base64Length: big.length, bytes: Math.floor((big.length * 3) / 4) });
    expect(dataUrlMeta("not-a-data-url")).toBeUndefined();
    expect(dataUrlOf(url)).toEqual({ mediaType: "image/png", base64: big, bytes: Math.floor((big.length * 3) / 4) });
  });

  it("compacts cached parts and applies the per-page image budget", () => {
    const part: Part = { type: "user_text", id: "u", text: "hi", images: [url] };
    const compacted = compactMedia(part) as Extract<Part, { type: "user_text" }>;
    expect(compacted.images[0]).toMatch(/^omitted:image\/png;\d+$/);
    const page = trimPage([part]);
    expect((page[0] as Extract<Part, { type: "user_text" }>).images[0]).toMatch(/^omitted:image\/png;\d+$/);
    // Small payloads stay inline.
    const small = `data:image/png;base64,AAAA`;
    expect((trimPage([{ ...part, images: [small] }])[0] as Extract<Part, { type: "user_text" }>).images[0]).toBe(small);
  });
});