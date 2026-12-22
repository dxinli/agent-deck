// Compressed Codex rollout input (GH-80, spec GH-70): the read-only Codex transcript layer reads plain `.jsonl` and
// compressed `.jsonl.zst` rollouts through one bounded path. Decompression uses Node's built-in zstd, streams rows
// under hard decompressed-byte and line-size caps, and only ever opens the source file for reading (C5): nothing is
// written, migrated, decompressed in place or deleted. Corrupt or unsupported input degrades to undefined/empty via
// the callers' existing fallbacks rather than throwing into the session list.
import { closeSync, createReadStream, openSync, readFileSync, readSync, statSync } from "node:fs";
import * as zlib from "node:zlib";
import { createJsonlLineSource, STREAM_CHUNK_BYTES, STREAM_SLICE_MS, streamJsonl, type StreamLine, type StreamRowResult, type StreamStats } from "./tui-hooks/transcript-stream.ts";

/** Hard cap on decompressed bytes streamed from one compressed rollout (decompression-bomb guard). */
export const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
/** Hard cap on one decompressed line; a longer line is skipped instead of buffered without bound. */
export const MAX_DECOMPRESSED_LINE_BYTES = 16 * 1024 * 1024;
/** Default bounded decompressed prefix for metadata/first-prompt reads (matches the plain JSONL prefix cap). */
export const ROLLOUT_PREFIX_BYTES = 2 * 1024 * 1024;
/** True for a compressed Codex rollout filename (`.jsonl.zst`). */
export const isCompressedRollout = (file: string): boolean => file.toLowerCase().endsWith(".jsonl.zst");

export type RolloutStreamOptions = {
  /** Yield to the event loop after this many ms of parsing; 0 = never. */
  sliceMs?: number;
  /** Override the decompressed-byte cap (tests). */
  maxDecompressedBytes?: number;
  /** Override the single-line cap (tests). */
  maxLineBytes?: number;
};

/** Extra compressed input read past the decompressed cap: zstd frames/blocks carry a little overhead at ratio ~1. */
const PREFIX_INPUT_SLACK = 64 * 1024;
/** zstd flush mode for truncated one-shot input; the libzstd enum value `ZSTD_e_flush` when the runtime exposes it. */
const ZSTD_FLUSH = (zlib.constants as { ZSTD_e_flush?: number }).ZSTD_e_flush ?? 1;

/** Decompresses a compressed prefix bounded to `maxBytes`; `undefined` on corrupt/unsupported data. */
const decompressPrefix = (input: Buffer, maxBytes: number): Buffer | undefined => {
  const decompress = zlib.zstdDecompressSync;
  if (typeof decompress !== "function") return undefined;
  const opts = { maxOutputLength: maxBytes, finishFlush: ZSTD_FLUSH };
  try {
    return decompress(input, opts);
  } catch (e) {
    if ((e as { code?: string }).code !== "ERR_BUFFER_TOO_LARGE") return undefined;
    // The full prefix expands past the cap: binary-search the longest compressed prefix whose decompressed output
    // still fits the cap. One-shot zstd emits output in completed internal chunks on truncated input, so the
    // result stays bounded while still covering the rollout start (session_meta and the first user prompt).
    let lo = 0;
    let hi = input.length;
    let best = Buffer.alloc(0);
    while (lo < hi) {
      const mid = lo + Math.ceil((hi - lo) / 2);
      try {
        best = decompress(input.subarray(0, mid), opts);
        lo = mid;
      } catch {
        hi = mid - 1;
      }
    }
    return best;
  }
};

const readCompressedPrefix = (file: string, maxBytes: number): string | undefined => {
  if (typeof zlib.zstdDecompressSync !== "function") return undefined;
  let fd: number | undefined;
  try {
    const st = statSync(file);
    if (st.size <= 0) return "";
    const cap = Math.min(st.size, Math.max(0, maxBytes + PREFIX_INPUT_SLACK));
    if (cap <= 0) return "";
    fd = openSync(file, "r");
    const buf = Buffer.allocUnsafe(cap);
    let read = 0;
    while (read < cap) {
      const n = readSync(fd, buf, read, cap - read, read);
      if (n <= 0) break;
      read += n;
    }
    if (read <= 0) return "";
    const out = decompressPrefix(buf.subarray(0, read), maxBytes);
    return out === undefined ? undefined : out.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
};

/** Reads at most `maxBytes` of the rollout's text from its start, plain or compressed, without loading the whole file. */
export function readRolloutPrefix(file: string, maxBytes = ROLLOUT_PREFIX_BYTES): string | undefined {
  if (isCompressedRollout(file)) return readCompressedPrefix(file, maxBytes);
  try {
    const st = statSync(file);
    if (st.size <= maxBytes) return readFileSync(file, "utf8");
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Streams JSONL rows from a plain or `.jsonl.zst` rollout; decompressed input is byte- and line-capped. */
export async function streamRolloutJsonl(
  file: string,
  onRow: (line: StreamLine) => StreamRowResult,
  opts: RolloutStreamOptions = {},
): Promise<StreamStats> {
  if (!isCompressedRollout(file)) {
    return streamJsonl(file, 0, onRow, opts.sliceMs === undefined ? {} : { sliceMs: opts.sliceMs });
  }
  const make = zlib.createZstdDecompress;
  if (typeof make !== "function") throw new Error("zstd decompression is not available in this Node.js runtime");
  const sliceMs = opts.sliceMs ?? STREAM_SLICE_MS;
  const maxBytes = Math.max(0, opts.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES);
  const maxLine = Math.max(1, opts.maxLineBytes ?? MAX_DECOMPRESSED_LINE_BYTES);
  let st: { size: number; ino: number | bigint; mtimeMs: number } = { size: 0, ino: 0, mtimeMs: 0 };
  try {
    const s = statSync(file);
    st = { size: s.size, ino: s.ino, mtimeMs: s.mtimeMs };
  } catch {
    // The read stream reports the missing/unreadable file as an error below.
  }
  const rs = createReadStream(file, { highWaterMark: STREAM_CHUNK_BYTES });
  const zs = make();
  rs.on("error", (e) => zs.destroy(e));
  rs.pipe(zs);
  const source = createJsonlLineSource({ start: 0, maxLineBytes: maxLine, sliceMs, onRow });
  let capped = false;
  try {
    for await (const raw of zs) {
      if (source.stopped) break;
      let chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      if (source.end + chunk.length > maxBytes) {
        chunk = chunk.subarray(0, Math.max(0, maxBytes - source.end));
        capped = true;
      }
      if (chunk.length && (await source.push(chunk))) break;
      if (capped || source.stopped) break;
    }
  } finally {
    rs.destroy();
    zs.destroy();
  }
  let trailing = false;
  if (!capped && !source.stopped) trailing = source.finish().trailingRow;
  const stopped = capped || source.stopped;
  return { committed: source.committed, end: source.end, size: st.size, mtimeMs: st.mtimeMs, ino: Number(st.ino ?? 0), trailingRow: trailing && !stopped, stopped };
}
