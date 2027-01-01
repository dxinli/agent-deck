// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { Part } from "@agent-deck/protocol";
import {
  DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS,
  MAX_LOADED_TRANSCRIPT_PARTS_ENV,
  appendTranscriptNewerPage,
  createTranscriptWindow,
  evictTranscriptWindow,
  mergeTranscriptNewestPage,
  mergeTranscriptParts,
  prependTranscriptOlderPage,
  replaceTranscriptAnchorPage,
  resetTranscriptWindow,
  resolveMaxLoadedTranscriptParts,
  samePart,
  windowNewer,
  windowNewerTarget,
  windowOlder,
  windowParts,
  type TranscriptPage,
} from "./transcript-window.ts";

const text = (id: string, value = id): Part => ({ type: "assistant_text", id, text: value, streaming: false });
const call = (id: string, status: "running" | "done" = "done"): Part => ({ type: "tool_call", id, toolUseId: id, tool: "Read", input: { file_path: `/repo/${id}.ts` }, status });

describe("mergeTranscriptParts", () => {
  it("appends new ids and dedupes by id while keeping the first position", () => {
    const a = text("a");
    const b = text("b");
    const c = text("c");
    const merged = mergeTranscriptParts([a], [b, text("a", "updated"), c, text("b", "b2")]);
    expect(merged.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(merged[0]).toMatchObject({ id: "a", text: "updated" });
    expect(merged[1]).toMatchObject({ id: "b", text: "b2" });
    expect(merged[2]).toBe(c);
  });

  it("keeps the original Part reference when the same id has identical content, and returns the base array when nothing changed", () => {
    const a = call("a");
    const b = text("b");
    const base = [a, b];
    // A fresh, equal part (as a wire reply produces) must not replace the held object.
    const reply = [{ ...call("a") }, { ...text("b") }];
    const merged = mergeTranscriptParts(base, reply);
    expect(merged).toBe(base);
    expect(merged[0]).toBe(a);
    expect(merged[1]).toBe(b);
  });

  it("replaces changed parts with the new object while preserving unchanged neighbours", () => {
    const a = call("a", "running");
    const b = text("b");
    const base = [a, b];
    const a2 = call("a", "done");
    const merged = mergeTranscriptParts(base, [a2]);
    expect(merged).not.toBe(base);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toBe(a2);
    expect(merged[1]).toBe(b);
  });

  it("compares nested tool input/output and ignores absent vs undefined optional keys", () => {
    const a: Part = { type: "tool_result", id: "r", toolUseId: "t", output: { text: "ok", lines: [1, 2, 3] }, isError: false };
    const b: Part = { type: "tool_result", id: "r", toolUseId: "t", output: { text: "ok", lines: [1, 2, 3] }, isError: false };
    expect(samePart(a, b)).toBe(true);
    expect(samePart(a, { ...b, output: { text: "ok", lines: [1, 2, 4] } } as Part)).toBe(false);
    const withUndefined = { ...b, optional: undefined } as unknown as Part;
    const withoutKey = { ...b } as unknown as Part;
    expect(samePart(withUndefined, withoutKey)).toBe(true);
    expect(mergeTranscriptParts([withUndefined], [withoutKey])[0]).toBe(withUndefined);
  });

  it("copies an empty base from extra without sharing the array", () => {
    const extra = [text("a")];
    const merged = mergeTranscriptParts([], extra);
    expect(merged).toEqual(extra);
    expect(merged).not.toBe(extra);
    expect(mergeTranscriptParts([], [])).toEqual([]);
  });
});

describe("window defaults", () => {
  it("defaults the loaded parts window to 5,000", () => {
    expect(DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS).toBe(5000);
  });

  it("reads a positive numeric maxLoadedTranscriptParts from the env channel, with explicit option and default precedence", () => {
    expect(resolveMaxLoadedTranscriptParts()).toBe(5000);
    expect(resolveMaxLoadedTranscriptParts(undefined, { [MAX_LOADED_TRANSCRIPT_PARTS_ENV]: "250" })).toBe(250);
    expect(resolveMaxLoadedTranscriptParts(120, { [MAX_LOADED_TRANSCRIPT_PARTS_ENV]: "250" })).toBe(120);
    expect(resolveMaxLoadedTranscriptParts(undefined, { [MAX_LOADED_TRANSCRIPT_PARTS_ENV]: "0" })).toBe(5000);
    expect(resolveMaxLoadedTranscriptParts(undefined, { [MAX_LOADED_TRANSCRIPT_PARTS_ENV]: "nope" })).toBe(5000);
  });
});

const partsOf = (prefix: string, n: number, from = 1): Part[] => Array.from({ length: n }, (_, i) => text(`${prefix}${from + i}`));
const ids = (win: ReturnType<typeof createTranscriptWindow>) => windowParts(win).map((p) => p.id);

/** A window loaded from newest backwards, as the panel does on live ticks and scrolling up. */
const buildOlder = (pages: { parts: Part[]; older?: string }[]) => {
  let win = resetTranscriptWindow(pages[0]!);
  for (const page of pages.slice(1)) win = prependTranscriptOlderPage(win, page);
  return win;
};

describe("cursor paged window", () => {
  it("resets to a newest page reaching the newest tail and keeps older", () => {
    const page = { parts: [text("b"), text("c")], older: "b", newer: "ignored" };
    const win = resetTranscriptWindow(page);
    expect(ids(win)).toEqual(["b", "c"]);
    expect(windowOlder(win)).toBe("b");
    expect(windowNewer(win)).toBeUndefined();
  });

  it("prepends an older page without duplicating overlapping ids and keeps unchanged references", () => {
    const b = text("b");
    const c = text("c");
    const win = resetTranscriptWindow({ parts: [b, c], older: "b" });
    const next = prependTranscriptOlderPage(win, { parts: [text("a"), { ...text("b") }] });
    expect(ids(next)).toEqual(["a", "b", "c"]);
    expect(windowParts(next)[1]).toBe(b);
    expect(windowParts(next)[2]).toBe(c);
    expect(windowOlder(next)).toBeUndefined();
  });

  it("appends a newer page and tracks the newer cursor; an empty page at the tail clears it", () => {
    const anchor = replaceTranscriptAnchorPage({ parts: [text("a"), text("b")], older: "a", newer: "cur1" });
    expect(windowNewerTarget(anchor)).toEqual({ kind: "cursor", cursor: "cur1" });
    const next = appendTranscriptNewerPage(anchor, { parts: [text("c"), text("d")], newer: "cur2" });
    expect(ids(next)).toEqual(["a", "b", "c", "d"]);
    expect(windowNewer(next)).toBe("cur2");
    const end = appendTranscriptNewerPage(next, { parts: [] });
    expect(windowNewer(end)).toBeUndefined();
  });

  it("merges a newest page reply keeping unchanged part references and appending new ids", () => {
    const u1 = text("u1", "one");
    const u2 = text("u2", "two");
    const win = resetTranscriptWindow({ parts: [u1, u2], older: "u1" });
    const next = mergeTranscriptNewestPage(win, { parts: [{ ...text("u1", "one") }, text("u2", "two edited"), text("u3", "three")], older: "u1" });
    expect(ids(next)).toEqual(["u1", "u2", "u3"]);
    expect(windowParts(next)[0]).toBe(u1);
    expect(windowParts(next)[1]).toMatchObject({ text: "two edited" });
    expect(windowOlder(next)).toBe("u1");
  });

  it("merges a newest page reply into page-sized chunks so a growing tail stays evictable", () => {
    let win = resetTranscriptWindow({ parts: partsOf("p", 100), older: "p1" });
    // 100 new parts arrive in one merge: the tail becomes two page-sized chunks, still bounded after eviction.
    win = mergeTranscriptNewestPage(win, { parts: [...partsOf("p", 100), ...partsOf("n", 100, 101)], older: "p1" }, { pageLimit: 100 });
    expect(ids(win)).toHaveLength(200);
    const trimmed = evictTranscriptWindow(win, { anchorId: "n200", maxParts: 150 });
    expect(windowParts(trimmed)).toHaveLength(100);
    expect(ids(trimmed)).toEqual(partsOf("n", 100, 101).map((p) => p.id));
    expect(windowOlder(trimmed)).toBe("n101");
  });
});

describe("bounded loaded-parts window", () => {
  it("does not evict at or under the budget (<= 5,000 default zero eviction, 5,001 evicts to 5,000)", () => {
    const fiveK = resetTranscriptWindow({ parts: partsOf("p", 5000), older: "p1" });
    expect(evictTranscriptWindow(fiveK)).toBe(fiveK);
    const over = resetTranscriptWindow({ parts: partsOf("p", 5001), older: "p1" });
    const trimmed = evictTranscriptWindow(over);
    expect(windowParts(trimmed)).toHaveLength(5000);
    expect(ids(trimmed)[0]).toBe("p2");
    expect(windowOlder(trimmed)).toBe("p2");
  });

  it("evicts the oldest page farthest from a newest-side anchor and keeps its reload cursor", () => {
    let win = resetTranscriptWindow({ parts: partsOf("p", 100, 301), older: "p301" });
    win = prependTranscriptOlderPage(win, { parts: partsOf("p", 100, 201), older: "p201" });
    win = prependTranscriptOlderPage(win, { parts: partsOf("p", 100, 101), older: "p101" });
    expect(ids(win)).toHaveLength(300);
    expect(evictTranscriptWindow(win, { anchorId: "p350", maxParts: 300 })).toBe(win);
    const trimmed = evictTranscriptWindow(win, { anchorId: "p350", maxParts: 250 });
    // The oldest chunk (p101..p200) is farthest from the newest anchor; the remaining window reloads it via `before: p201`.
    expect(ids(trimmed)).toEqual([...partsOf("p", 100, 201), ...partsOf("p", 100, 301)].map((p) => p.id));
    expect(windowOlder(trimmed)).toBe("p201");
    // Scrolling back past the boundary refetches the evicted page via its cursor and restores it with no duplicate ids.
    const reloaded = prependTranscriptOlderPage(trimmed, { parts: partsOf("p", 100, 101), older: "p101" });
    expect(ids(reloaded)).toEqual(partsOf("p", 300, 101).map((p) => p.id));
  });

  it("evicts the newest page farthest from an oldest-side anchor, preserving a detached newer cursor", () => {
    let win = replaceTranscriptAnchorPage({ parts: partsOf("p", 100, 101), older: "p101", newer: "cur-201" });
    win = appendTranscriptNewerPage(win, { parts: partsOf("p", 100, 201), newer: "cur-301" });
    win = appendTranscriptNewerPage(win, { parts: partsOf("p", 100, 301), newer: "cur-401" });
    const trimmed = evictTranscriptWindow(win, { anchorId: "p150", maxParts: 200 });
    expect(ids(trimmed)).toEqual(partsOf("p", 200, 101).map((p) => p.id));
    // The kept last chunk's own cursor reloads the evicted newest chunk via `after`.
    expect(windowNewerTarget(trimmed)).toEqual({ kind: "cursor", cursor: "cur-301" });
    const reloaded = appendTranscriptNewerPage(trimmed, { parts: partsOf("p", 100, 301), newer: "cur-401" });
    expect(ids(reloaded)).toEqual(partsOf("p", 300, 101).map((p) => p.id));
    expect(windowNewer(reloaded)).toBe("cur-401");
  });

  it("evicts the newest page farthest from an oldest-side anchor at the live tail and records an anchor reload", () => {
    let win = resetTranscriptWindow({ parts: partsOf("p", 100, 201), older: "p201" });
    win = prependTranscriptOlderPage(win, { parts: partsOf("p", 100, 101), older: "p101" });
    win = prependTranscriptOlderPage(win, { parts: partsOf("p", 100, 1), older: undefined });
    const trimmed = evictTranscriptWindow(win, { anchorId: "p120", maxParts: 200 });
    expect(ids(trimmed)).toEqual(partsOf("p", 200).map((p) => p.id));
    expect(windowNewerTarget(trimmed)).toEqual({ kind: "anchor", anchor: "p201" });
    // Reloading the evicted newer page from the recorded anchor restores it without duplicates.
    const reloaded = appendTranscriptNewerPage(trimmed, { parts: partsOf("p", 100, 201) });
    expect(ids(reloaded)).toEqual(partsOf("p", 300).map((p) => p.id));
    expect(windowNewer(reloaded)).toBeUndefined();
  });

  it("never evicts the chunk holding the viewport anchor", () => {
    let win = replaceTranscriptAnchorPage({ parts: partsOf("p", 100, 201), older: "p201", newer: "cur-301" });
    win = prependTranscriptOlderPage(win, { parts: partsOf("p", 100, 101), older: "p101" });
    win = appendTranscriptNewerPage(win, { parts: partsOf("p", 100, 301), newer: "cur-401" });
    const trimmed = evictTranscriptWindow(win, { anchorId: "p250", maxParts: 200 });
    expect(ids(trimmed)).toContain("p250");
    expect(windowParts(trimmed).length).toBeLessThanOrEqual(200);
    // The farther end (the newest chunk at 301..400) is evicted, keeping the anchor chunk.
    expect(ids(trimmed).at(-1)).toBe("p300");
  });

  it("trims inside a single oversized anchor chunk from the farther side and leaves reload cursors", () => {
    const win = replaceTranscriptAnchorPage({ parts: Array.from({ length: 10 }, (_, i) => text(`p${i + 1}`)), older: "p1" });
    // Anchor at the start: drop the tail, remember the first dropped part id as the newer anchor.
    const head = evictTranscriptWindow(win, { anchorId: "p1", maxParts: 4 });
    expect(ids(head)).toEqual(["p1", "p2", "p3", "p4"]);
    expect(windowNewerTarget(head)).toEqual({ kind: "anchor", anchor: "p5" });
    const headReloaded = appendTranscriptNewerPage(head, { parts: [text("p5"), text("p6"), text("p7"), text("p8"), text("p9"), text("p10")] });
    expect(ids(headReloaded)).toEqual(Array.from({ length: 10 }, (_, i) => `p${i + 1}`));
    // Anchor at the end: drop the head, the older cursor is the first retained part id.
    const tail = evictTranscriptWindow(win, { anchorId: "p10", maxParts: 4 });
    expect(ids(tail)).toEqual(["p7", "p8", "p9", "p10"]);
    expect(windowOlder(tail)).toBe("p7");
    const tailReloaded = prependTranscriptOlderPage(tail, { parts: [text("p1"), text("p2"), text("p3"), text("p4"), text("p5"), text("p6")] });
    expect(ids(tailReloaded)).toEqual(Array.from({ length: 10 }, (_, i) => `p${i + 1}`));
  });
});

describe("User Timing instrumentation", () => {
  it("records reset/merge/evict marks and measures, skipping no-op merges and under-budget evictions", () => {
    performance.clearMarks();
    performance.clearMeasures();
    const win = resetTranscriptWindow({ parts: [text("a")], older: "a" });
    expect(performance.getEntriesByName("agent-deck:transcript:reset-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:transcript:reset-end")).toHaveLength(1);
    const reset = performance.getEntriesByName("agent-deck:transcript:reset", "measure");
    expect(reset).toHaveLength(1);
    expect(reset[0]!.duration).toBeGreaterThanOrEqual(0);

    // A merge that changes nothing returns the same window and records no merge measure.
    expect(mergeTranscriptNewestPage(win, { parts: [{ ...text("a") }], older: "a" })).toBe(win);
    expect(performance.getEntriesByName("agent-deck:transcript:merge", "measure")).toHaveLength(0);

    const merged = mergeTranscriptNewestPage(win, { parts: [text("b")], older: "a" });
    expect(merged).not.toBe(win);
    expect(performance.getEntriesByName("agent-deck:transcript:merge-start").length).toBeGreaterThan(0);
    expect(performance.getEntriesByName("agent-deck:transcript:merge-end").length).toBeGreaterThan(0);
    const merge = performance.getEntriesByName("agent-deck:transcript:merge", "measure");
    expect(merge.length).toBeGreaterThanOrEqual(1);
    for (const entry of merge) expect(entry.duration).toBeGreaterThanOrEqual(0);

    // Eviction under the budget is a no-op and records no evict measure.
    expect(evictTranscriptWindow(merged, { maxParts: 100 })).toBe(merged);
    expect(performance.getEntriesByName("agent-deck:transcript:evict", "measure")).toHaveLength(0);

    const resetCount = performance.getEntriesByName("agent-deck:transcript:reset", "measure").length;
    const big = resetTranscriptWindow({ parts: partsOf("p", 10), older: "p1" });
    expect(performance.getEntriesByName("agent-deck:transcript:reset", "measure")).toHaveLength(resetCount + 1);
    const evicted = evictTranscriptWindow(big, { maxParts: 4 });
    expect(windowParts(evicted)).toHaveLength(4);
    expect(performance.getEntriesByName("agent-deck:transcript:evict-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:transcript:evict-end")).toHaveLength(1);
    const evict = performance.getEntriesByName("agent-deck:transcript:evict", "measure");
    expect(evict).toHaveLength(1);
    expect(evict[0]!.duration).toBeGreaterThanOrEqual(0);
  });
});
