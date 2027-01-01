// Compressed Codex rollout input (GH-80, spec GH-70): the read-only Codex transcript layer reads plain `.jsonl` and
// compressed `.jsonl.zst` rollouts through one bounded path. Decompression uses Node's built-in zstd, streams rows
// under hard decompressed-byte and line-size caps, and only ever opens the source file for reading (C5): nothing is
// written, migrated, decompressed in place or deleted. Corrupt or unsupported input degrades to undefined/empty via
// the callers' existing fallbacks rather than throwing into the session list.
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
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
  /** Byte offset of the first row for a plain rollout (compressed rollouts ignore it). */
  start?: number;
  /** Yield to the event loop after this many ms of parsing; 0 = never. */
  sliceMs?: number;
  /** Override the decompressed-byte cap (tests). */
  maxDecompressedBytes?: number;
  /** Override the single-line cap (tests). */
  maxLineBytes?: number;
  /** Preserve valid over-cap JSON lines as bounded skeletons instead of skipping (default true unless a small test cap is passed). */
  salvageOversized?: boolean;
};

/** Extra compressed input read past the decompressed cap: zstd frame/block headers and checksum fit easily. */
const PREFIX_INPUT_SLACK = 64 * 1024;
/** Maximum decompressed size of one zstd block (RFC 8878 Block_Maximum_Size). */
const ZSTD_BLOCK_MAX_BYTES = 128 * 1024;
/** zstd flush mode for truncated one-shot input; the libzstd enum value `ZSTD_e_flush` when the runtime exposes it. */
const ZSTD_FLUSH = (zlib.constants as { ZSTD_e_flush?: number }).ZSTD_e_flush ?? 1;

type ZstdPrefixScan = {
  blocks: number;
  /** Offset just past the last complete block or complete frame (including checksum). */
  end: number;
  /** More input is needed to finish the current header/block/frame. */
  needMore: boolean;
  /** `maxBlocks` complete blocks were scanned; enough for the byte cap. */
  limited: boolean;
  invalid?: boolean;
};

/** Parses leading zstd frame/block headers until `maxBlocks` complete blocks across frames (or the buffer ends). */
const scanZstdPrefix = (buf: Buffer, maxBlocks: number): ZstdPrefixScan => {
  let pos = 0;
  let blocks = 0;
  let end = 0;
  for (;;) {
    if (blocks >= maxBlocks) return { blocks, end, needMore: false, limited: true };
    if (pos + 4 > buf.length) return { blocks, end, needMore: true, limited: false };
    const magic = buf.readUInt32LE(pos);
    if ((magic & 0xfffffff0) === 0x184d2a50) return { blocks, end, needMore: false, limited: false, invalid: true };
    if (magic !== 0xfd2fb528) return pos === 0 ? { blocks: 0, end: 0, needMore: false, limited: false, invalid: true } : { blocks, end, needMore: false, limited: false };
    let p = pos + 4;
    if (p >= buf.length) return { blocks, end, needMore: true, limited: false };
    const fhd = buf[p++]!;
    const fcsFlag = fhd >> 6;
    const single = (fhd >> 5) & 1;
    const checksum = (fhd >> 2) & 1;
    const dictFlag = fhd & 3;
    const headerEnd = p + (single ? 0 : 1) + [0, 1, 2, 4][dictFlag]! + [single ? 1 : 0, 2, 4, 8][fcsFlag]!;
    if (buf.length < headerEnd) return { blocks, end, needMore: true, limited: false };
    p = headerEnd;
    let frameDone = false;
    while (!frameDone) {
      if (blocks >= maxBlocks) return { blocks, end, needMore: false, limited: true };
      if (p + 3 > buf.length) return { blocks, end, needMore: true, limited: false };
      const h = buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16);
      const next = p + 3;
      const type = (h >> 1) & 3;
      if (type === 3) return { blocks, end, needMore: false, limited: false, invalid: true };
      const size = type === 1 ? 1 : h >>> 3;
      if (next + size > buf.length) return { blocks, end, needMore: true, limited: false };
      p = next + size;
      blocks++;
      if (h & 1) {
        const frameEnd = p + (checksum ? 4 : 0);
        if (frameEnd > buf.length) return { blocks, end, needMore: true, limited: false };
        end = frameEnd;
        pos = frameEnd;
        frameDone = true;
      } else {
        end = p;
      }
    }
  }
};

/** Reads the compressed rollout prefix in bounded chunks and decompresses only enough zstd blocks for `maxBytes`. */
const readCompressedPrefix = (file: string, maxBytes: number): string | undefined => {
  if (typeof zlib.zstdDecompressSync !== "function") return undefined;
  if (maxBytes <= 0) return "";
  let fd: number | undefined;
  try {
    const st = statSync(file);
    if (st.size <= 0) return "";
    const inputCap = Math.min(st.size, maxBytes + ZSTD_BLOCK_MAX_BYTES + PREFIX_INPUT_SLACK);
    if (inputCap <= 0) return "";
    fd = openSync(file, "r");
    const buf = Buffer.allocUnsafe(inputCap);
    let len = 0;
    let eof = false;
    let blockLimit = Math.max(1, Math.ceil(maxBytes / ZSTD_BLOCK_MAX_BYTES));
    const refill = (): boolean => {
      if (eof || len >= inputCap) return false;
      const n = readSync(fd!, buf, len, Math.min(64 * 1024, inputCap - len), len);
      if (n <= 0) {
        eof = true;
        return false;
      }
      len += n;
      return true;
    };
    for (;;) {
      const scan = scanZstdPrefix(buf.subarray(0, len), blockLimit);
      if (scan.invalid) return undefined;
      if (scan.needMore && !eof && len < inputCap && refill()) continue;
      if (scan.blocks === 0 || scan.end <= 0) return "";
      const cut = Math.min(scan.end, len);
      const out = zlib.zstdDecompressSync(buf.subarray(0, cut), {
        // Every zstd block expands to at most 128 KiB; the incremental limit keeps this bound for the prefix.
        maxOutputLength: maxBytes + ZSTD_BLOCK_MAX_BYTES,
        finishFlush: ZSTD_FLUSH,
      });
      if (out.length >= maxBytes) return out.subarray(0, maxBytes).toString("utf8");
      // All available complete frames/blocks were scanned without reaching the byte cap: return the whole prefix.
      if (scan.needMore) return out.toString("utf8");
      // A bounded block limit whose blocks expanded less than the worst-case bound (small/concatenated frames):
      // extend the block limit by the remaining byte budget and continue scanning the same buffer/file.
      blockLimit += Math.max(1, Math.ceil((maxBytes - out.length) / ZSTD_BLOCK_MAX_BYTES));
    }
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

/**
 * End offset of the zstd frame (or skippable frame) starting at `pos`, or -1 when the bytes do not (yet) hold a whole
 * frame: the RFC 8878 frame layout, frame header + block headers (raw / RLE / compressed; 3-byte little-endian header
 * with the last-block flag) + optional 4-byte checksum.
 */
function zstdFrameEnd(buf: Buffer, pos: number): number {
  if (pos + 4 > buf.length) return -1;
  const magic = buf.readUInt32LE(pos);
  if ((magic & 0xfffffff0) === 0x184d2a50) {
    if (pos + 8 > buf.length) return -1;
    const end = pos + 8 + buf.readUInt32LE(pos + 4);
    return end <= buf.length ? end : -1;
  }
  if (magic !== 0xfd2fb528) return -1;
  let p = pos + 4;
  if (p >= buf.length) return -1;
  const fhd = buf[p++]!;
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictFlag = fhd & 3;
  if (!single) p += 1; // window descriptor
  p += [0, 1, 2, 4][dictFlag]!;
  p += [single ? 1 : 0, 2, 4, 8][fcsFlag]!;
  for (;;) {
    if (p + 3 > buf.length) return -1;
    const h = buf[p]! | (buf[p + 1]! << 8) | (buf[p + 2]! << 16);
    p += 3;
    const type = (h >> 1) & 3;
    if (type === 3) return -1; // reserved block type
    p += type === 1 ? 1 : h >>> 3; // an RLE block holds one byte, whatever its size
    if (p > buf.length) return -1;
    if (h & 1) break; // last block
  }
  if (checksum) p += 4;
  return p <= buf.length ? p : -1;
}

/** Streams JSONL rows from a plain or `.jsonl.zst` rollout; decompressed input is byte- and line-capped. */
export async function streamRolloutJsonl(
  file: string,
  onRow: (line: StreamLine) => StreamRowResult,
  opts: RolloutStreamOptions = {},
): Promise<StreamStats> {
  if (!isCompressedRollout(file)) {
    return streamJsonl(file, opts.start ?? 0, onRow, {
      ...(opts.sliceMs === undefined ? {} : { sliceMs: opts.sliceMs }),
      maxLineBytes: opts.maxLineBytes ?? MAX_DECOMPRESSED_LINE_BYTES,
      salvageOversized: opts.salvageOversized ?? opts.maxLineBytes === undefined,
    });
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
    // The read below reports the missing/unreadable file as an error.
  }
  const source = createJsonlLineSource({
    start: 0,
    maxLineBytes: maxLine,
    sliceMs,
    salvageOversized: opts.salvageOversized ?? opts.maxLineBytes === undefined,
    onRow,
  });
  let capped = false;
  // A Codex rollout appends, so a `.jsonl.zst` holds concatenated frames. Node 22's zstd streams (and its one-shot call)
  // stop after the first frame, so each frame is cut out of the compressed bytes and goes through its own stream.
  // (Node 23+ would take all frames in one stream; the rows are the same.)
  const fd = openSync(file, "r");
  try {
    let pending = Buffer.alloc(0);
    let eof = false;
    const refill = (): boolean => {
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      const n = readSync(fd, chunk, 0, STREAM_CHUNK_BYTES, null);
      if (n <= 0) {
        eof = true;
        return false;
      }
      pending = pending.length ? Buffer.concat([pending, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      return true;
    };
    while (!source.stopped && !capped) {
      let end = zstdFrameEnd(pending, 0);
      while (end < 0 && !eof && refill()) end = zstdFrameEnd(pending, 0);
      if (end < 0) {
        if (pending.length) throw new Error(`${file}: truncated or corrupt zstd frame`);
        break;
      }
      const frame = pending.subarray(0, end);
      pending = pending.subarray(end);
      const zs = make();
      zs.end(frame);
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
        zs.destroy();
      }
    }
  } finally {
    closeSync(fd);
  }
  let trailing = false;
  if (!capped && !source.stopped) trailing = source.finish().trailingRow;
  const stopped = capped || source.stopped;
  return {
    committed: source.committed,
    end: source.end,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ino: Number(st.ino ?? 0),
    trailingRow: trailing && !stopped,
    stopped,
    oversizedLines: source.oversizedLines,
    droppedOversized: source.droppedOversized,
  };
}
