// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { createMediaDecodeCache, MEDIA_DECODED_CACHE_MAX_BYTES, MEDIA_SWEEP_MS, MEDIA_TTL_MS, mediaType, parseRange } from "../src/media.ts";

describe("parseRange", () => {
  it("single ranges, suffix, open end, clamped end", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=0-5000", 1000)).toEqual({ start: 0, end: 999 });
  });
  it("multi-range, garbage, reversed -> undefined (200 full); out of range -> unsatisfiable", () => {
    for (const h of [undefined, "", "bytes=0-1,5-6", "items=0-1", "bytes=a-b", "bytes=-", "bytes=5-2"]) expect(parseRange(h, 1000)).toBeUndefined();
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1", 0)).toBe("unsatisfiable");
  });
});

describe("mediaType", () => {
  it("allowlist, case-insensitive, rejects others", () => {
    expect(mediaType("/a/A.PNG")).toBe("image/png");
    expect(mediaType("/a/b.svg")).toBe("image/svg+xml");
    for (const p of ["/a/b.html", "/a/b.js", "/a/b.svgz", "/a/b.txt", "/a/noext", "/a/b.constructor", "/a/.png.bak"]) expect(mediaType(p)).toBeUndefined();
  });
});

describe("decoded media cache and nonce lifetime", () => {
  it("keeps the 10 minute TTL and 60 s sweep cadence; decoded LRU defaults to 32 MiB", () => {
    expect(MEDIA_TTL_MS).toBe(10 * 60_000);
    expect(MEDIA_SWEEP_MS).toBe(60_000);
    expect(MEDIA_DECODED_CACHE_MAX_BYTES).toBe(32 * 1024 * 1024);
  });

  it("shares in-flight loads per key, evicts least recently used by total bytes, and never exceeds the cap", async () => {
    const cache = createMediaDecodeCache(10);
    let loads = 0;
    const load = (key: string, bytes: number) => cache.load(key, async () => (loads++, Buffer.alloc(bytes, key.charCodeAt(0))));
    // Concurrent duplicate loads share one decode.
    const [a1, a2] = await Promise.all([load("a", 6), load("a", 6)]);
    expect(a1).toEqual(a2);
    expect(loads).toBe(1);
    expect(cache.bytes).toBe(6);
    // A second 6-byte payload evicts the first to stay within 10 bytes.
    await load("b", 6);
    expect(cache.bytes).toBe(6);
    expect(cache.get("a")).toBeUndefined();
    // A hit refreshes LRU order and does not decode again.
    await load("b", 6);
    expect(loads).toBe(2);
    await load("a", 6);
    expect(loads).toBe(3);
    expect(cache.bytes).toBe(6);
    // A single payload over the cap is never retained.
    const huge = await load("big", 11);
    expect(huge.length).toBe(11);
    expect(cache.bytes).toBe(6);
    expect(cache.get("big")).toBeUndefined();
    // Failed loads are dropped so the next request retries.
    let attempts = 0;
    await expect(cache.load("bad", async () => (attempts++, Promise.reject(new Error("boom"))))).rejects.toThrow("boom");
    await expect(cache.load("bad", async () => (attempts++, Promise.reject(new Error("boom"))))).rejects.toThrow("boom");
    expect(attempts).toBe(2);
    cache.clear();
    expect(cache.bytes).toBe(0);
  });
});
