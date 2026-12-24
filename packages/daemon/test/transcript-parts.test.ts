// @module-tag contract
// Contracts of the shared transcript part storage and media helpers used by every transcript reader.
import { describe, expect, it } from "vitest";
import { TUI_TRANSCRIPT_IMAGE_INLINE_MAX, type Part } from "@agent-deck/protocol";
import { PartWindow, TargetParts, windowPage } from "../src/transcript-parts.ts";
import { compactMedia, dataUrlMeta, dataUrlOf, trimPage } from "../src/transcript-media.ts";

const text = (id: string, body = id): Extract<Part, { type: "user_text" }> => ({ type: "user_text", id, text: body, images: [] });

describe("PartWindow", () => {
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