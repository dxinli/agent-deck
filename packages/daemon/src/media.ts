// Media files the file explorer previews: extension allowlist, Range parsing and the headers of GET /media/<nonce>/<name>.
import { extname } from "node:path";

export const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
};

export const mediaType = (path: string): string | undefined => {
  const ext = extname(path).toLowerCase();
  return Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : undefined;
};

/** One range only. `undefined`: serve the full file (no or unusable header); "unsatisfiable": 416. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return undefined;
  if (m[1] === "") {
    const n = Number(m[2]);
    return n === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== "" && start > Number(m[2])) return undefined;
  if (start >= size) return "unsatisfiable";
  return { start, end: m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1) };
}

export const MEDIA_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "accept-ranges": "bytes",
};

export const MEDIA_TTL_MS = 10 * 60_000;
/** How often expired media nonces are swept (independent of the 10 min perf log). */
export const MEDIA_SWEEP_MS = 60_000;
/** Default total bytes of the shared decoded transcript-media LRU (eviction never removes the nonce itself). */
export const MEDIA_DECODED_CACHE_MAX_BYTES = 32 << 20;

/** Where a transcript media nonce reads its payload from: the read-only JSONL path plus the part/media key. */
export type MediaLocator = {
  /** Canonical transcript JSONL path. */
  file: string;
  /** CLI adapter id that parses this transcript. */
  cli: string;
  /** Conversation/transcript id the reader expects. */
  transcriptId: string;
  /** Project directory for the read-only reader. */
  cwd: string;
  /** Part id and media index inside that part. */
  partId: string;
  index: number;
};

/** Stable shared cache key of a transcript media payload. */
export const mediaLocatorKey = (loc: MediaLocator): string => `${loc.file}\0${loc.cli}\0${loc.transcriptId}\0${loc.partId}\0${loc.index}`;

/** Global decoded-payload LRU: shared across connections, bounded by total decoded bytes. */
export type MediaDecodeCache = {
  /** The decoded payload when cached (touches LRU order). */
  get(key: string): Buffer | undefined;
  /** Loads through the cache: concurrent loads for one key share a single decode; oversized results are not retained. */
  load(key: string, decode: () => Promise<Buffer>): Promise<Buffer>;
  clear(): void;
  readonly bytes: number;
  readonly maxBytes: number;
};

export function createMediaDecodeCache(maxBytes: number = MEDIA_DECODED_CACHE_MAX_BYTES): MediaDecodeCache {
  const cap = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MEDIA_DECODED_CACHE_MAX_BYTES;
  type Entry = { buf: Buffer } | { p: Promise<Buffer> };
  const entries = new Map<string, Entry>();
  let total = 0;
  const touch = (key: string, entry: Entry) => {
    entries.delete(key);
    entries.set(key, entry);
  };
  const evict = () => {
    for (const [key, entry] of entries) {
      if (total <= cap) break;
      if (!("buf" in entry)) continue;
      entries.delete(key);
      total -= entry.buf.length;
    }
  };
  const cache: MediaDecodeCache = {
    get(key) {
      const entry = entries.get(key);
      if (!entry || !("buf" in entry)) return undefined;
      touch(key, entry);
      return entry.buf;
    },
    load(key, decode) {
      const hit = entries.get(key);
      if (hit) {
        touch(key, hit);
        return "buf" in hit ? Promise.resolve(hit.buf) : hit.p;
      }
      const entry: Entry = { p: undefined as unknown as Promise<Buffer> };
      entry.p = decode().then(
        (buf) => {
          if (entries.get(key) !== entry) return buf;
          if (buf.length > cap) {
            entries.delete(key);
            return buf;
          }
          entries.set(key, { buf });
          total += buf.length;
          evict();
          return buf;
        },
        (err) => {
          if (entries.get(key) === entry) entries.delete(key);
          throw err;
        },
      );
      entries.set(key, entry);
      return entry.p;
    },
    clear() {
      entries.clear();
      total = 0;
    },
    get bytes() {
      return total;
    },
    get maxBytes() {
      return cap;
    },
  };
  return cache;
}

/** Shared cache for callers without a daemon-scoped cache (area tests); production creates one per daemon. */
export const defaultMediaDecodeCache = createMediaDecodeCache();

/** Largest media.read piece; the hub reads a side's file in pieces of this size. */
export const MEDIA_CHUNK = 1 << 20;
/** Largest file at a commit fs.media serves (read whole from git). */
export const MEDIA_BLOB_MAX = 32 << 20;
/** Total bytes of commit blobs the daemon keeps for media.read pieces (shared by every connection). */
export const MEDIA_BLOB_CACHE_MAX = 128 << 20;
/** Longest wait for one piece from a side before the GET is cut. */
export const MEDIA_PIECE_TIMEOUT_MS = 30_000;

/** Request keys remembered as aliases of a content key: small bounded metadata, never buffers. */
const BLOB_ALIAS_MAX = 2048;

/** A daemon-wide, content-addressed LRU of checked git blobs; misses merely reread git (no TTL). */
export type MediaBlobCache = {
  /** Cached blob by content key (`repo\0blob oid`), moved to most recently used. */
  get(contentKey: string): Buffer | undefined;
  set(contentKey: string, buf: Buffer): void;
  /** Returns the cached blob or runs `load` once for concurrent misses on the same content key. */
  load(contentKey: string, load: () => Promise<Buffer>): Promise<Buffer>;
  /** Binds an immutable validated request key (`cwd\0commit\0path`) to its content key. */
  bind(requestKey: string, contentKey: string): void;
  bound(requestKey: string): string | undefined;
  delete(contentKey: string): void;
  clear(): void;
  readonly bytes: number;
  readonly maxBytes: number;
};

export function createMediaBlobCache(maxBytes: number = MEDIA_BLOB_CACHE_MAX): MediaBlobCache {
  const cap = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : MEDIA_BLOB_CACHE_MAX;
  const entries = new Map<string, Buffer>();
  const aliases = new Map<string, string>();
  const pending = new Map<string, Promise<Buffer>>();
  let bytes = 0;
  let gen = 0;
  const move = <V>(m: Map<string, V>, k: string, v: V) => {
    m.delete(k);
    m.set(k, v);
  };
  const cache: MediaBlobCache = {
    get(contentKey) {
      const b = entries.get(contentKey);
      if (b) move(entries, contentKey, b);
      return b;
    },
    set(contentKey, buf) {
      const prev = entries.get(contentKey);
      if (prev) {
        entries.delete(contentKey);
        bytes -= prev.length;
      }
      if (buf.length > MEDIA_BLOB_MAX || buf.length > cap) return;
      entries.set(contentKey, buf);
      bytes += buf.length;
      for (const [k, b] of entries) {
        if (bytes <= cap) break;
        entries.delete(k);
        bytes -= b.length;
      }
    },
    load(contentKey, load) {
      const hit = cache.get(contentKey);
      if (hit) return Promise.resolve(hit);
      const flight = pending.get(contentKey);
      if (flight) return flight;
      let source: Promise<Buffer>;
      try {
        source = Promise.resolve(load());
      } catch (err) {
        source = Promise.reject(err);
      }
      const started = gen;
      const p = source
        .then((buf) => {
          if (started === gen) cache.set(contentKey, buf);
          return buf;
        })
        .finally(() => {
          if (pending.get(contentKey) === p) pending.delete(contentKey);
        });
      pending.set(contentKey, p);
      return p;
    },
    bind(requestKey, contentKey) {
      aliases.delete(requestKey);
      aliases.set(requestKey, contentKey);
      while (aliases.size > BLOB_ALIAS_MAX) aliases.delete(aliases.keys().next().value!);
    },
    bound(requestKey) {
      const v = aliases.get(requestKey);
      if (v !== undefined) move(aliases, requestKey, v);
      return v;
    },
    delete(contentKey) {
      const prev = entries.get(contentKey);
      if (prev) {
        entries.delete(contentKey);
        bytes -= prev.length;
      }
    },
    clear() {
      gen++;
      entries.clear();
      aliases.clear();
      pending.clear();
      bytes = 0;
    },
    get bytes() {
      return bytes;
    },
    get maxBytes() {
      return cap;
    },
  };
  return cache;
}
