// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { MEDIA_BLOB_CACHE_MAX, MEDIA_BLOB_MAX, createMediaBlobCache, createMediaDecodeCache, MEDIA_DECODED_CACHE_MAX_BYTES, MEDIA_SWEEP_MS, MEDIA_TTL_MS, mediaType, parseRange } from "../src/media.ts";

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

describe("shared media blob cache", () => {
  it("defaults to 128 MiB total and keeps single blobs capped at 32 MiB", () => {
    expect(MEDIA_BLOB_CACHE_MAX).toBe(128 << 20);
    expect(MEDIA_BLOB_MAX).toBe(32 << 20);
  });

  it("keeps resident bytes within a configurable cap and evicts the least recently used content", () => {
    const cache = createMediaBlobCache(10);
    expect(cache.maxBytes).toBe(10);
    const a = Buffer.alloc(4, 1);
    const b = Buffer.alloc(4, 2);
    const c = Buffer.alloc(4, 3);
    cache.set("repo\0a", a);
    cache.set("repo\0b", b);
    expect(cache.bytes).toBe(8);
    expect(cache.get("repo\0a")).toBe(a);
    cache.set("repo\0c", c);
    expect(cache.bytes).toBeLessThanOrEqual(cache.maxBytes);
    expect(cache.bytes).toBe(8);
    expect(cache.get("repo\0a")).toBe(a);
    expect(cache.get("repo\0b")).toBeUndefined();
    expect(cache.get("repo\0c")).toBe(c);
    // A blob bigger than the total budget is not kept.
    cache.set("repo\0d", Buffer.alloc(11, 4));
    expect(cache.get("repo\0d")).toBeUndefined();
    expect(cache.bytes).toBeLessThanOrEqual(cache.maxBytes);
  });

  it("does not cache a blob larger than 32 MiB even with a larger total budget", () => {
    const cache = createMediaBlobCache(MEDIA_BLOB_MAX * 2);
    const huge = Buffer.allocUnsafe(MEDIA_BLOB_MAX + 1);
    cache.set("repo\0huge", huge);
    expect(cache.get("repo\0huge")).toBeUndefined();
    expect(cache.bytes).toBe(0);
  });

  it("binds immutable request keys to content keys and shares one in-flight load", async () => {
    const cache = createMediaBlobCache(8);
    const buf = Buffer.alloc(4, 7);
    let loads = 0;
    let release!: (b: Buffer) => void;
    const gate = new Promise<Buffer>((r) => (release = r));
    const load = () => {
      loads++;
      return gate;
    };
    const p1 = cache.load("repo\0oid", load);
    const p2 = cache.load("repo\0oid", load);
    expect(loads).toBe(1);
    cache.bind("repo\0commit\0a.png", "repo\0oid");
    expect(cache.bound("repo\0commit\0a.png")).toBe("repo\0oid");
    release(buf);
    expect(await p1).toBe(buf);
    expect(await p2).toBe(buf);
    expect(cache.get(cache.bound("repo\0commit\0a.png")!)).toBe(buf);
    expect(cache.bytes).toBe(4);
    cache.clear();
    expect(cache.bytes).toBe(0);
    expect(cache.bound("repo\0commit\0a.png")).toBeUndefined();
  });
});
