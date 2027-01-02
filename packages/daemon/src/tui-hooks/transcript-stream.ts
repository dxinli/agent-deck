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
/** Bytes processed between unconditional cooperative yields inside one oversized/no-newline scan. */
const YIELD_BYTES = 256 * 1024;
/** Default per-line cap for transcript reads (16 MiB). Longer valid JSON lines keep their text/skeleton with large
 *  base64 payloads replaced by omitted markers; only unparseable oversized lines are dropped and counted. */
export const STREAM_MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Bytes of a string literal kept verbatim during oversized-line salvage before it becomes an omitted marker. */
const SALVAGE_STRING_KEEP = 1024 * 1024;
export const SALVAGE_SENTINEL_PREFIX = "\u0000omitted-base64:";
/** Bytes of the already-parsed prefix checked before an append is trusted. */
export const FINGERPRINT_BYTES = 64;

/** Builds the compact placeholder an oversized line uses for a huge string value (base64 payload/data URL). */
export const salvagedBase64 = (rawLength: number, prefixBytes?: Buffer): string =>
  `${SALVAGE_SENTINEL_PREFIX}${rawLength}:${prefixBytes?.length ? prefixBytes.toString("base64url") : ""}`;

/** Parses a placeholder produced by `salvagedBase64`; undefined for any normal string. */
export function parseSalvagedBase64(s: string): { length: number; prefix?: string } | undefined {
  if (!s.startsWith(SALVAGE_SENTINEL_PREFIX)) return undefined;
  const rest = s.slice(SALVAGE_SENTINEL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return undefined;
  const length = Number(rest.slice(0, sep));
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const encoded = rest.slice(sep + 1);
  let prefix: string | undefined;
  if (encoded) {
    try {
      prefix = Buffer.from(encoded, "base64url").toString("utf8");
    } catch {
      prefix = undefined;
    }
  }
  return { length, ...(prefix !== undefined && { prefix }) };
}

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
  /** Lines longer than the configured max line cap (salvaged or skipped). */
  oversizedLines: number;
  /** Oversized lines that could not be parsed as JSON (or exceeded the bounded skeleton budget) and were dropped. */
  droppedOversized: number;
};

export type StreamOptions = {
  /** File handle already opened by the caller (not closed here). */
  fh?: FileHandle;
  /** Stat already read for this pass (saves a second fstat when the caller just read it). */
  stat?: { size: number; ino: number | bigint; mtimeMs: number };
  /** Yield to the event loop after this many ms of parsing; 0 = never. */
  sliceMs?: number;
  /** Test seam: schedule one cooperative continuation (default setImmediate). */
  schedule?: (fn: () => void) => void;
  /** Per-line byte cap; longer valid JSON lines are salvaged (or skipped when `salvageOversized` is false). */
  maxLineBytes?: number;
  /** Preserve text/skeleton of valid over-cap JSON lines with omitted placeholders for huge strings (default true). */
  salvageOversized?: boolean;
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

/** Options of one incremental JSONL line source (shared by plain files and compressed rollouts). */
export type JsonlLineSourceOptions = {
  /** Byte offset of the first pushed chunk (default 0). */
  start?: number;
  /** Optional cap on one line's bytes; a longer line is skipped instead of buffered without bound. */
  maxLineBytes?: number;
  /** Yield to the event loop after this many ms of parsing; 0 = never. */
  sliceMs?: number;
  /** Test seam: schedule one cooperative continuation (default setImmediate). */
  schedule?: (fn: () => void) => void;
  /** Salvage valid over-cap JSON lines into a compact skeleton instead of skipping them (default true). */
  salvageOversized?: boolean;
  onRow: (line: StreamLine) => StreamRowResult;
};

type SalvageState = {
  lineStart: number;
  chunks: Buffer[];
  outLen: number;
  tooBig: boolean;
  inString: boolean;
  escaped: boolean;
  stringChunks: Buffer[];
  stringLen: number;
  stringTruncated: boolean;
  stringPrefix: Buffer[];
  stringPrefixLen: number;
};

/** Incremental JSONL line splitter/parser state machine: callers push decoded chunks and get one parsed row per
 *  newline-terminated line (plus an optional final row without a newline). Pending bytes are bounded by `maxLineBytes`
 *  when set; a valid over-limit line is salvaged into a bounded JSON skeleton with huge strings replaced by omission
 *  placeholders, while invalid/oversized lines are dropped and counted. Invalid JSON and blank lines are skipped. */
export function createJsonlLineSource(o: JsonlLineSourceOptions) {
  const sliceMs = o.sliceMs ?? STREAM_SLICE_MS;
  const schedule = o.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const tick = () => new Promise<void>((r) => schedule(r));
  const maxLine = o.maxLineBytes;
  const salvageEnabled = o.salvageOversized ?? true;
  let pos = o.start ?? 0;
  let committed = pos;
  /** A line spanning chunks is kept as its copied pieces and joined once at its newline (repeated Buffer.concat per chunk
   *  copied the growing prefix quadratically for large lines such as inline base64 images). */
  let pending: Buffer[] | undefined;
  let pendingLen = 0;
  let pendingStart = pos;
  let skipping = false;
  let salvage: SalvageState | undefined;
  let stopped = false;
  let oversizedLines = 0;
  let droppedOversized = 0;
  let t = performance.now();
  let clocked = 0;
  let bytesSinceYield = 0;

  const maybeYield = async (bytes = 0) => {
    if (sliceMs <= 0) return;
    bytesSinceYield += bytes;
    clocked++;
    if (bytesSinceYield >= YIELD_BYTES || (clocked >= CLOCK_EVERY && performance.now() - t > sliceMs)) {
      bytesSinceYield = 0;
      clocked = 0;
      await tick();
      t = performance.now();
    }
  };

  const resetPending = () => {
    pending = undefined;
    pendingLen = 0;
    skipping = false;
  };

  const appendOut = (s: SalvageState, buf: Buffer, budget: number) => {
    if (s.tooBig || !buf.length) return;
    if (s.outLen + buf.length > budget) {
      s.tooBig = true;
      s.chunks = [];
      s.outLen = 0;
      return;
    }
    s.chunks.push(Buffer.from(buf));
    s.outLen += buf.length;
  };

  const feedStringContent = (s: SalvageState, buf: Buffer, from: number, to: number, budget: number) => {
    const len = to - from;
    if (len <= 0) return;
    s.stringLen += len;
    if (s.stringPrefixLen < 64) {
      const take = Math.min(64 - s.stringPrefixLen, len);
      s.stringPrefix.push(Buffer.from(buf.subarray(from, from + take)));
      s.stringPrefixLen += take;
    }
    if (!s.stringTruncated) {
      if (s.stringLen > SALVAGE_STRING_KEEP || s.outLen + s.stringLen + 2 > budget) {
        s.stringTruncated = true;
        s.stringChunks = [];
        return;
      }
      s.stringChunks.push(Buffer.from(buf.subarray(from, to)));
    }
  };

  const finishString = (s: SalvageState, budget: number) => {
    if (s.stringTruncated) {
      const prefix = s.stringPrefix.length ? Buffer.concat(s.stringPrefix, s.stringPrefixLen) : undefined;
      const encoded = Buffer.from(JSON.stringify(salvagedBase64(s.stringLen, prefix)), "utf8");
      appendOut(s, encoded, budget);
    } else {
      appendOut(s, Buffer.from('"', "ascii"), budget);
      for (const chunk of s.stringChunks) appendOut(s, chunk, budget);
      appendOut(s, Buffer.from('"', "ascii"), budget);
    }
    s.stringChunks = [];
    s.stringPrefix = [];
    s.stringPrefixLen = 0;
  };

  /** Rewrites an over-limit line into a bounded JSON skeleton: outside strings bytes pass through; string literals
   *  longer than the keep budget become omitted placeholders (keeping their original length and a short prefix). */
  const feedSalvage = (s: SalvageState, buf: Buffer, start: number, end: number, budget: number) => {
    if (s.tooBig) return;
    let i = start;
    while (i < end && !s.tooBig) {
      if (!s.inString) {
        const q = buf.indexOf(34, i);
        const nq = q >= 0 && q < end ? q : -1;
        if (nq === -1) {
          appendOut(s, buf.subarray(i, end), budget);
          i = end;
          continue;
        }
        if (nq > i) appendOut(s, buf.subarray(i, nq), budget);
        if (s.tooBig) return;
        s.inString = true;
        s.escaped = false;
        s.stringLen = 0;
        s.stringTruncated = false;
        s.stringChunks = [];
        s.stringPrefix = [];
        s.stringPrefixLen = 0;
        i = nq + 1;
        continue;
      }
      if (s.escaped) {
        feedStringContent(s, buf, i, i + 1, budget);
        s.escaped = false;
        i++;
        continue;
      }
      const q = buf.indexOf(34, i);
      const b = buf.indexOf(92, i);
      const nq = q >= 0 && q < end ? q : -1;
      const nb = b >= 0 && b < end ? b : -1;
      const next = nq === -1 ? nb : nb === -1 ? nq : Math.min(nq, nb);
      if (next === -1) {
        feedStringContent(s, buf, i, end, budget);
        i = end;
        break;
      }
      if (next > i) feedStringContent(s, buf, i, next, budget);
      if (next === nb) {
        feedStringContent(s, buf, next, next + 1, budget);
        s.escaped = true;
        i = next + 1;
      } else {
        finishString(s, budget);
        if (s.tooBig) return;
        s.inString = false;
        i = next + 1;
      }
    }
  };

  const startSalvage = (lineStart: number) => {
    oversizedLines++;
    salvage = {
      lineStart,
      chunks: [],
      outLen: 0,
      tooBig: false,
      inString: false,
      escaped: false,
      stringChunks: [],
      stringLen: 0,
      stringTruncated: false,
      stringPrefix: [],
      stringPrefixLen: 0,
    };
  };

  // The skeleton budget is bounded by the line cap but never so tiny that a valid over-cap row cannot be salvaged.
  const salvageBudget = () => Math.max(maxLine ?? STREAM_MAX_LINE_BYTES, 64 * 1024);

  const feedSalvageSlice = async (s: SalvageState, buf: Buffer, from: number, to: number) => {
    const budget = salvageBudget();
    let i = from;
    while (i < to) {
      const next = Math.min(to, i + 64 * 1024);
      if (!s.tooBig) feedSalvage(s, buf, i, next, budget);
      await maybeYield(next - i);
      i = next;
      if (s.tooBig && i < to) {
        await maybeYield(to - i);
        return;
      }
    }
  };

  const finishSalvage = (): unknown | undefined => {
    const s = salvage;
    salvage = undefined;
    if (!s) return undefined;
    if (s.tooBig || s.inString || !s.chunks.length) {
      droppedOversized++;
      return undefined;
    }
    const parsed = parseJsonlLine(Buffer.concat(s.chunks, s.outLen));
    if (!parsed.ok) {
      droppedOversized++;
      return undefined;
    }
    return parsed.row;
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
    get oversizedLines() {
      return oversizedLines;
    },
    get droppedOversized() {
      return droppedOversized;
    },
    /** Feeds one chunk at the current offset; true when a row asked to stop. */
    async push(chunk: Buffer): Promise<boolean> {
      if (stopped || !chunk.length) return stopped;
      const chunkStart = pos;
      pos += chunk.length;
      let cursor = 0;
      while (cursor < chunk.length) {
        if (salvage) {
          const nl = chunk.indexOf(10, cursor);
          if (nl < 0) {
            await feedSalvageSlice(salvage, chunk, cursor, chunk.length);
            cursor = chunk.length;
            break;
          }
          await feedSalvageSlice(salvage, chunk, cursor, nl);
          const start = salvage.lineStart;
          committed = chunkStart + nl + 1;
          const row = finishSalvage();
          if (row !== undefined && o.onRow({ row, start, end: committed }) === FILE_STOP) {
            stopped = true;
            return true;
          }
          cursor = nl + 1;
          await maybeYield(0);
          continue;
        }
        if (skipping) {
          const nl = chunk.indexOf(10, cursor);
          if (nl < 0) {
            await maybeYield(chunk.length - cursor);
            cursor = chunk.length;
            break;
          }
          committed = chunkStart + nl + 1;
          skipping = false;
          cursor = nl + 1;
          await maybeYield(chunk.length);
          continue;
        }
        const nl = chunk.indexOf(10, cursor);
        if (nl < 0) {
          const part = chunk.subarray(cursor, chunk.length);
          if (maxLine !== undefined && pendingLen + part.length > maxLine) {
            const lineStart = pending ? pendingStart : chunkStart + cursor;
            if (salvageEnabled) {
              startSalvage(lineStart);
              if (pending) {
                for (const piece of pending) await feedSalvageSlice(salvage!, piece, 0, piece.length);
                pending = undefined;
                pendingLen = 0;
              }
              await feedSalvageSlice(salvage!, part, 0, part.length);
            } else {
              pending = undefined;
              pendingLen = 0;
              skipping = true;
              await maybeYield(part.length);
            }
          } else {
            if (!pending) {
              pending = [];
              pendingStart = chunkStart + cursor;
            }
            pending.push(Buffer.from(part));
            pendingLen += part.length;
            await maybeYield(part.length);
          }
          cursor = chunk.length;
          break;
        }
        const lineStart = pending ? pendingStart : chunkStart + cursor;
        const tail = chunk.subarray(cursor, nl);
        const totalLen = pendingLen + tail.length;
        if (maxLine !== undefined && totalLen > maxLine) {
          committed = chunkStart + nl + 1;
          if (salvageEnabled) {
            startSalvage(lineStart);
            if (pending) for (const piece of pending) await feedSalvageSlice(salvage!, piece, 0, piece.length);
            await feedSalvageSlice(salvage!, tail, 0, tail.length);
            const row = finishSalvage();
            if (row !== undefined && o.onRow({ row, start: lineStart, end: committed }) === FILE_STOP) {
              stopped = true;
              return true;
            }
          } else {
            await maybeYield(totalLen);
          }
          resetPending();
          cursor = nl + 1;
          await maybeYield(0);
          continue;
        }
        let line: Buffer;
        if (!pending) line = tail;
        else if (!tail.length) line = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingLen);
        else line = Buffer.concat([...pending, tail], totalLen);
        resetPending();
        committed = chunkStart + nl + 1;
        if (line.length && emit(line, lineStart, committed)) return true;
        cursor = nl + 1;
        await maybeYield(totalLen);
      }
      return false;
    },
    /** Handles a final row without a trailing newline; call once after the last chunk. */
    finish(): { trailingRow: boolean; stopped: boolean } {
      let trailingRow = false;
      if (!stopped) {
        if (salvage) {
          const start = salvage.lineStart;
          const row = finishSalvage();
          if (row !== undefined && o.onRow({ row, start, end: pos }) === FILE_STOP) stopped = true;
        } else if (pending && pendingLen && !skipping && (maxLine === undefined || pendingLen <= maxLine)) {
          trailingRow = emit(Buffer.concat(pending, pendingLen), pendingStart, pos);
          if (stopped) trailingRow = false;
        }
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
    const source = createJsonlLineSource({
      start: from,
      sliceMs,
      ...(opts.schedule && { schedule: opts.schedule }),
      ...(opts.maxLineBytes !== undefined && { maxLineBytes: opts.maxLineBytes }),
      ...(opts.salvageOversized !== undefined && { salvageOversized: opts.salvageOversized }),
      onRow,
    });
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
    return {
      committed: source.committed,
      end: source.end,
      size,
      mtimeMs,
      ino,
      trailingRow: fin.trailingRow,
      stopped: source.stopped,
      oversizedLines: source.oversizedLines,
      droppedOversized: source.droppedOversized,
    };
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
