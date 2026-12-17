// Streaming JSONL input for the read-only timeline: one line at a time from any file offset, so a large transcript is
// never loaded or parsed into a whole-file buffer/array. Yields to the event loop between slices (like the live mirror's
// JSONL parser). Also the small fingerprint helpers that let an append be told apart from a rewrite of the same file.
import { open, type FileHandle } from "node:fs/promises";

/** One read buffer per active stream; chunks are decoded line by line and never retained. */
export const STREAM_CHUNK_BYTES = 256 * 1024;
/** Time slice of parsing before yielding to the event loop (ms). */
export const STREAM_SLICE_MS = 8;
/** Lines between clock reads inside the parse loop (performance.now() is not free). */
const CLOCK_EVERY = 64;
/** Bytes of the already-parsed prefix checked before an append is trusted. */
export const FINGERPRINT_BYTES = 64;

export type StreamLine = { row: unknown; start: number; end: number };
export const FILE_STOP = Symbol("stop");
export type StreamRowResult = void | typeof FILE_STOP;

export type StreamStats = {
  /** Byte offset just after the last newline-terminated line consumed (or `from` when none). */
  committed: number;
  /** Bytes read through (the end of the data this pass saw). */
  end: number;
  size: number;
  mtimeMs: number;
  ino: number;
  /** A final line without a newline was a complete, parsed JSON row. */
  trailingRow: boolean;
  /** Parsing stopped early (FILE_STOP) or aborted. */
  stopped: boolean;
};

export type StreamOptions = {
  /** File handle already opened by the caller (not closed here). */
  fh?: FileHandle;
  /** Stat already read for this pass (saves a second fstat when the caller just read it). */
  stat?: { size: number; ino: number | bigint; mtimeMs: number };
  /** Yield to the event loop after this many ms of parsing; 0 = never. */
  sliceMs?: number;
};

/** Parses one JSONL line (without its newline); blank lines and invalid JSON are skipped. */
export function parseJsonlLine(line: Buffer): { ok: true; row: unknown } | { ok: false } {
  if (line.length === 0) return { ok: false };
  let text: string;
  try {
    text = line.toString("utf8");
  } catch {
    return { ok: false };
  }
  // JSON.parse skips leading/trailing whitespace itself; blank/whitespace-only lines fail the parse and are skipped.
  if (!text || (text.length <= 2 && !/\S/.test(text))) return { ok: false };
  try {
    return { ok: true, row: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/**
 * Streams JSONL rows of `file` from byte `from` to end of file. Blank lines and lines that are not valid JSON are
 * skipped (a row cut by a concurrent write, or a non-JSON line). `onRow` runs synchronously per parsed row.
 */
export async function streamJsonl(file: string, from: number, onRow: (line: StreamLine) => StreamRowResult, opts: StreamOptions = {}): Promise<StreamStats> {
  const sliceMs = opts.sliceMs ?? STREAM_SLICE_MS;
  let fh = opts.fh;
  const own = !fh;
  if (!fh) fh = await open(file, "r");
  try {
    const st = opts.stat ?? (await fh.stat());
    const size = st.size;
    const ino = Number(st.ino ?? 0);
    const mtimeMs = st.mtimeMs;
    const buf = Buffer.allocUnsafe(size > from ? Math.max(4096, Math.min(STREAM_CHUNK_BYTES, size - from)) : 4096);
    let pos = from;
    let committed = from;
    let pending: Buffer | undefined;
    let pendingStart = from;
    let trailingRow = false;
    let stopped = false;
    let t = performance.now();
    let clocked = 0;
    const emit = (line: Buffer, start: number, end: number): boolean => {
      const parsed = parseJsonlLine(line);
      if (!parsed.ok) return false;
      if (onRow({ row: parsed.row, start, end }) === FILE_STOP) {
        stopped = true;
        return true;
      }
      return false;
    };
    outer: while (pos < size) {
      let bytesRead: number;
      try {
        ({ bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos));
      } catch {
        break;
      }
      if (bytesRead <= 0) break;
      const chunkStart = pos;
      pos += bytesRead;
      let cursor = 0;
      while (cursor < bytesRead) {
        const nl = buf.indexOf(10, cursor);
        if (nl < 0 || nl >= bytesRead) {
          const part = buf.subarray(cursor, bytesRead);
          if (pending) pending = Buffer.concat([pending, part]);
          else {
            pending = Buffer.from(part);
            pendingStart = chunkStart + cursor;
          }
          break;
        }
        let line: Buffer;
        let lineStart = chunkStart + cursor;
        if (pending) {
          line = Buffer.concat([pending, buf.subarray(cursor, nl)]);
          lineStart = pendingStart;
          pending = undefined;
        } else line = buf.subarray(cursor, nl);
        const lineEnd = chunkStart + nl + 1;
        committed = lineEnd;
        if (emit(line, lineStart, lineEnd)) break outer;
        cursor = nl + 1;
        if (sliceMs > 0 && ++clocked >= CLOCK_EVERY) {
          clocked = 0;
          if (performance.now() - t > sliceMs) {
            await tick();
            t = performance.now();
          }
        }
      }
    }
    // A final row written without a trailing newline (also a write in progress that happens to be complete JSON).
    if (!stopped && pending && pending.length) {
      trailingRow = emit(pending, pendingStart, pos);
      if (stopped) trailingRow = false;
    }
    return { committed, end: pos, size, mtimeMs, ino, trailingRow: trailingRow && !stopped, stopped };
  } finally {
    if (own) await fh?.close().catch(() => {});
  }
}

/** Bytes of the parsed prefix ending at `end` (at most `len`), read through `fh`; empty when `end` is 0. */
export async function fingerprintAt(fh: FileHandle, end: number, len = FINGERPRINT_BYTES): Promise<Buffer> {
  if (end <= 0) return Buffer.alloc(0);
  const want = Math.min(len, end);
  const buf = Buffer.allocUnsafe(want);
  const { bytesRead } = await fh.read(buf, 0, want, end - want);
  return bytesRead === want ? buf : buf.subarray(0, bytesRead);
}