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

/** Options of one incremental JSONL line source (shared by plain files and compressed rollouts). */
export type JsonlLineSourceOptions = {
  /** Byte offset of the first pushed chunk (default 0). */
  start?: number;
  /** Optional cap on one line's bytes; a longer line is skipped instead of buffered without bound. */
  maxLineBytes?: number;
  /** Yield to the event loop after this many ms of parsing; 0 = never. */
  sliceMs?: number;
  onRow: (line: StreamLine) => StreamRowResult;
};

/** Incremental JSONL line splitter/parser state machine: callers push decoded chunks and get one parsed row per
 *  newline-terminated line (plus an optional final row without a newline). Pending bytes are bounded by `maxLineBytes`
 *  when set; invalid JSON and blank lines are skipped. */
export function createJsonlLineSource(o: JsonlLineSourceOptions) {
  const sliceMs = o.sliceMs ?? STREAM_SLICE_MS;
  const maxLine = o.maxLineBytes;
  let pos = o.start ?? 0;
  let committed = pos;
  /** A line spanning chunks is kept as its copied pieces and joined once at its newline (repeated Buffer.concat per chunk
   *  copied the growing prefix quadratically for large lines such as inline base64 images). */
  let pending: Buffer[] | undefined;
  let pendingLen = 0;
  let pendingStart = pos;
  let skipping = false;
  let stopped = false;
  let t = performance.now();
  let clocked = 0;
  const takePending = (tail?: Buffer): Buffer | undefined => {
    if (!pending) return tail && tail.length ? tail : undefined;
    if (!tail || !tail.length) return pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLen);
    return Buffer.concat([...pending, tail], pendingLen + tail.length);
  };
  const resetPending = () => {
    pending = undefined;
    pendingLen = 0;
    skipping = false;
  };
  const emit = (line: Buffer, start: number, end: number): boolean => {
    const parsed = parseJsonlLine(line);
    if (!parsed.ok) return false;
    if (o.onRow({ row: parsed.row, start, end }) === FILE_STOP) {
      stopped = true;
      return true;
    }
    return false;
  };
  return {
    get committed() {
      return committed;
    },
    get end() {
      return pos;
    },
    get stopped() {
      return stopped;
    },
    /** Feeds one chunk at the current offset; true when a row asked to stop. */
    async push(chunk: Buffer): Promise<boolean> {
      if (stopped || !chunk.length) return stopped;
      const chunkStart = pos;
      pos += chunk.length;
      let cursor = 0;
      while (cursor < chunk.length) {
        const nl = chunk.indexOf(10, cursor);
        if (nl < 0) {
          if (!skipping) {
            const part = chunk.subarray(cursor, chunk.length);
            if (maxLine !== undefined && pendingLen + part.length > maxLine) {
              pending = undefined;
              pendingLen = 0;
              skipping = true;
            } else {
              if (!pending) {
                pending = [];
                pendingStart = chunkStart + cursor;
              }
              pending.push(Buffer.from(part));
              pendingLen += part.length;
            }
          }
          break;
        }
        const lineStart = pending ? pendingStart : chunkStart + cursor;
        let line: Buffer | undefined;
        if (!skipping) {
          line = takePending(chunk.subarray(cursor, nl));
          if (line && maxLine !== undefined && line.length > maxLine) line = undefined;
        }
        resetPending();
        committed = chunkStart + nl + 1;
        if (line && line.length && emit(line, lineStart, committed)) return true;
        cursor = nl + 1;
        if (sliceMs > 0 && ++clocked >= CLOCK_EVERY) {
          clocked = 0;
          if (performance.now() - t > sliceMs) {
            await tick();
            t = performance.now();
          }
        }
      }
      return false;
    },
    /** Handles a final row without a trailing newline; call once after the last chunk. */
    finish(): { trailingRow: boolean; stopped: boolean } {
      let trailingRow = false;
      if (!stopped && pending && pendingLen && !skipping && (maxLine === undefined || pendingLen <= maxLine)) {
        trailingRow = emit(takePending()!, pendingStart, pos);
        if (stopped) trailingRow = false;
      }
      return { trailingRow: trailingRow && !stopped, stopped };
    },
  };
}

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
    const source = createJsonlLineSource({ start: from, sliceMs, onRow });
    let readPos = from;
    while (readPos < size) {
      let bytesRead: number;
      try {
        ({ bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - readPos), readPos));
      } catch {
        break;
      }
      if (bytesRead <= 0) break;
      readPos += bytesRead;
      if (await source.push(buf.subarray(0, bytesRead))) break;
    }
    const fin = source.finish();
    return { committed: source.committed, end: source.end, size, mtimeMs, ino, trailingRow: fin.trailingRow, stopped: source.stopped };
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