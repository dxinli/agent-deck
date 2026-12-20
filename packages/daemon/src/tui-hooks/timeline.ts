// The read-only transcript timeline (GH-7 plan §2.5, C5, C2): JSONL → the protocol's parts through the same adapter the
// restore path uses, paged by part id, with the first human prompt as the title. It only stats and reads: the injected
// `mainOf` reads the transcript (the daemon's readTranscript), and this module never writes, moves or deletes it.
//
// The daemon path (`incremental`) streams the transcript line by line and keeps only a bounded tail window of parts, so a
// large transcript neither loads into one buffer nor stays in memory whole; a file append parses just the new lines on
// top of the previous conversion. Tests inject `mainOf` (a whole chain) and keep the same page/media rules.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import {
  createAdapter,
  omitMedia,
  omittedImage,
  parseOmitted,
  TUI_TRANSCRIPT_IMAGE_BUDGET,
  TUI_TRANSCRIPT_IMAGE_INLINE_MAX,
  TUI_TRANSCRIPT_PARTS,
  TUI_TRANSCRIPT_PARTS_MAX,
  type Part,
  type TranscriptMessage,
  type TuiTranscriptResult,
} from "@claude-ui/protocol";
import { readMainChainOfFile, titleFromPrompt, toTranscriptMessage, TITLE_MAX } from "../transcript-reader.ts";
import type { CliTranscriptMedia, CliTranscriptReader, CliTranscriptRef } from "../cli/adapter.ts";
import { FILE_STOP, FINGERPRINT_BYTES, fingerprintAt, parseJsonlLine, streamJsonl, type StreamStats } from "./transcript-stream.ts";

/** One transcript to read: its path (cache key and stat), and the daemon reader's session id and cwd. */
export type TimelineRef = CliTranscriptRef;

export type TimelineReaderOptions = {
  /** The daemon's transcript read (main chain only); `readTranscript(ref.id, ref.cwd).then((t) => t.main)`. */
  mainOf?: (ref: TimelineRef) => Promise<readonly unknown[]>;
  /** Read the file directly: streaming parse, incremental appends and a bounded parts window (daemon production path). */
  incremental?: boolean;
};

/** One base64 image payload of a transcript part, as the file holds it (before `trimPage` omits large ones). */
export type TranscriptMedia = CliTranscriptMedia;

export type TimelineReader = CliTranscriptReader;

type EntrySink = {
  readonly window: PartWindow;
  title?: string;
  add(part: Part): void;
  /** Observes one raw transcript row (metadata rows are not parts). */
  onRow(row: unknown): void;
};

/** The cache cap (LRU by insertion order): a handful of open sessions, never every transcript ever seen. */
const CACHE_MAX = 16;
/** The derived title cap (shared with the transcript metadata reader). */
export const TUI_TITLE_MAX = TITLE_MAX;

/**
 * Retained parts per cached transcript: a few newest pages, not the whole history. A 43 MB transcript converts to ~40 MB of
 * part strings; keeping a bounded window makes the cache cost a few MB and lets the older pages be rebuilt from the file
 * when a user scrolls back. The 300-part floor is TUI_TRANSCRIPT_PARTS_MAX, the largest page a request can ask for.
 */
const WINDOW_MAX_PARTS = 2000;
const WINDOW_MAX_BYTES = 2 * 1024 * 1024;
const WINDOW_MIN_PARTS = TUI_TRANSCRIPT_PARTS_MAX;

const badRequest = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

const isRow = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parts deduped by id, keeping the first position but the last value (the adapter re-emits a tool call on status change). */
class PartWindow {
  parts: Part[] = [];
  private index = new Map<string, number>();
  private seen = new Set<string>();
  private bytes = 0;
  /** Number of older parts (first emitted before the window) no longer held. */
  dropped = 0;

  add(part: Part) {
    const i = this.index.get(part.id);
    if (i !== undefined) {
      const old = this.parts[i]!;
      this.bytes += partBytes(part) - partBytes(old);
      this.parts[i] = part;
      this.trim();
      return;
    }
    // An update to a part that was already evicted from the window stays outside it (dedupe keeps the first position).
    if (this.seen.has(part.id)) return;
    this.seen.add(part.id);
    this.index.set(part.id, this.parts.length);
    this.parts.push(part);
    this.bytes += partBytes(part);
    this.trim();
  }

  private trim() {
    while (this.parts.length > WINDOW_MAX_PARTS || (this.bytes > WINDOW_MAX_BYTES && this.parts.length > WINDOW_MIN_PARTS)) {
      if (this.parts.length <= WINDOW_MIN_PARTS) break;
      let drop = Math.max(0, this.parts.length - WINDOW_MAX_PARTS);
      if (this.bytes > WINDOW_MAX_BYTES) drop = Math.max(drop, Math.ceil(this.parts.length * 0.25));
      drop = Math.min(drop, this.parts.length - WINDOW_MIN_PARTS);
      if (drop <= 0) break;
      const removed = this.parts.splice(0, drop);
      for (const r of removed) this.bytes -= partBytes(r);
      this.dropped += removed.length;
      this.index = new Map();
      for (let i = 0; i < this.parts.length; i++) this.index.set(this.parts[i]!.id, i);
    }
  }

  indexOf(id: string): number {
    return this.index.get(id) ?? -1;
  }

  get(id: string): Part | undefined {
    const i = this.index.get(id);
    return i === undefined ? undefined : this.parts[i];
  }
}

/** Rough retained size of a value (string lengths, shallow object overhead); bounds the cache window without stringifying. */
function valueBytes(v: unknown, depth = 0): number {
  if (typeof v === "string") return v.length;
  if (typeof v === "number" || typeof v === "boolean") return 8;
  if (!v || typeof v !== "object" || depth > 4) return 0;
  let n = 0;
  if (Array.isArray(v)) {
    for (const x of v) n += valueBytes(x, depth + 1);
    return n;
  }
  for (const x of Object.values(v as Record<string, unknown>)) n += valueBytes(x, depth + 1);
  return n;
}

/** Rough retained size of one part (text/base64/payload lengths); only used to bound the cache window. */
function partBytes(part: Part): number {
  switch (part.type) {
    case "user_text":
      return part.text.length + part.images.reduce((n, s) => n + s.length, 0) + 64;
    case "assistant_text":
    case "thinking":
      return part.text.length + 64;
    case "tool_result":
      return 128 + valueBytes(part.output);
    case "tool_call":
      return 192 + valueBytes(part.input);
    case "bash":
      return 128 + part.command.length + part.stdout.length + part.stderr.length;
    case "raw":
      return 128 + valueBytes(part.message);
    default:
      return 256;
  }
}

/** A data URL's media type, base64 payload and decoded byte count, or undefined when it is not one. */
const dataUrl = (src: string) => {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(src);
  return m ? { mediaType: m[1]!, base64: m[2]!, bytes: Math.floor((m[2]!.length * 3) / 4) } : undefined;
};

/** Large media payloads already replaced by their omitted markers at conversion time (same markers trimPage sends), so a
 *  cached part never keeps a multi-megabyte base64 string; media() re-reads the file when the original payload is asked. */
function compactPart(part: Part): Part {
  if (part.type === "tool_result") return omitMedia(part);
  if (part.type !== "user_text" || !part.images.length) return part;
  let changed = false;
  const images = part.images.map((src) => {
    if (src.length <= TUI_TRANSCRIPT_IMAGE_INLINE_MAX) return src;
    const data = dataUrl(src);
    if (!data) return src;
    changed = true;
    return omittedImage(data.mediaType, data.bytes);
  });
  return changed ? { ...part, images } : part;
}

/** Title provenance seen while streaming a transcript: the same precedence as the metadata reader (custom-title,
 *  AI title, legacy summary row, first human prompt). */
type TitleFields = { customTitle?: string; aiTitle?: string; summaryRow?: string; promptTitle?: string };

function observeTitleRow(fields: TitleFields, row: unknown): boolean {
  if (!isRow(row)) return false;
  const set = (key: keyof TitleFields, value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return false;
    fields[key] = value.trim();
    return true;
  };
  if (row.type === "custom-title") return set("customTitle", row.customTitle);
  if (row.type === "ai-title") return set("aiTitle", row.aiTitle);
  if (row.type === "summary") return set("summaryRow", row.summary);
  return false;
}

function newEntrySink(compact = true): EntrySink {
  const window = new PartWindow();
  const fields: TitleFields = {};
  const sink: EntrySink = {
    window,
    add(raw: Part) {
      const part = compact ? compactPart(raw) : raw;
      if (fields.promptTitle === undefined && part.type === "user_text") {
        const title = titleFromPrompt(part.text);
        if (title !== undefined) {
          fields.promptTitle = title;
          sink.title = fields.customTitle || fields.aiTitle || fields.summaryRow || title;
        }
      }
      window.add(part);
    },
    onRow(row: unknown) {
      if (observeTitleRow(fields, row)) sink.title = fields.customTitle || fields.aiTitle || fields.summaryRow || fields.promptTitle;
    },
  };
  return sink;
}

/** One page's media trim: user_text images beyond the inline/budget caps become omitted markers; tool results go through
 *  omitMedia. The budget is per page, so a page never carries more than TUI_TRANSCRIPT_IMAGE_BUDGET of base64. */
function trimPage(parts: Part[]): Part[] {
  let budget = TUI_TRANSCRIPT_IMAGE_BUDGET;
  return parts.map((part) => {
    if (part.type === "tool_result") return omitMedia(part);
    if (part.type !== "user_text" || !part.images.length) return part;
    let changed = false;
    const images = part.images.map((src) => {
      const data = dataUrl(src);
      if (!data) return src;
      if (src.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX || src.length > budget) {
        changed = true;
        return omittedImage(data.mediaType, data.bytes);
      }
      budget -= src.length;
      return src;
    });
    return changed ? { ...part, images } : part;
  });
}

type PartSink = { add(part: Part): void; /** Observe every raw row (title metadata); absent on one-page scanners. */ onRow?: (row: unknown) => void };

/** The last page before `before` (or the newest page when no `before`): a bounded ring while the whole file streams. */
class TargetParts implements PartSink {
  private seen = new Set<string>();
  private ring: Part[] = [];
  private ringIndex = new Map<string, number>();
  private count = 0;
  private found = false;
  private at = 0;
  constructor(
    private readonly before: string | undefined,
    private readonly limit: number,
  ) {}

  add(raw: Part) {
    const part = compactPart(raw);
    if (!this.found) {
      if (this.seen.has(part.id)) {
        const i = this.ringIndex.get(part.id);
        if (i !== undefined) this.ring[i] = part;
        return;
      }
      this.seen.add(part.id);
      if (part.id === this.before) {
        this.found = true;
        this.at = this.count;
        return;
      }
      this.count++;
      this.ringIndex.set(part.id, this.ring.length);
      this.ring.push(part);
      if (this.ring.length > this.limit) {
        this.ring.shift();
        this.ringIndex = new Map();
        for (let i = 0; i < this.ring.length; i++) this.ringIndex.set(this.ring[i]!.id, i);
      }
      return;
    }
    const i = this.ringIndex.get(part.id);
    if (i !== undefined) this.ring[i] = part;
  }

  result(): { parts: Part[]; older?: string } | undefined {
    if (this.before !== undefined) {
      if (!this.found) return undefined;
      const parts = this.ring;
      const start = this.at - parts.length;
      return { parts, ...(start > 0 && parts.length ? { older: parts[0]!.id } : {}) };
    }
    const parts = this.ring;
    const start = this.count - parts.length;
    return { parts, ...(start > 0 && parts.length ? { older: parts[0]!.id } : {}) };
  }
}

/** Collects one part with its original media payload (media() fallback when the cached part was omitted). */
class FindPart implements PartSink {
  part?: Part;
  constructor(private readonly id: string) {}
  add(part: Part) {
    if (part.id === this.id) this.part = part;
  }
}

/** Whether `row` passes the main-chain filter `chainOf` applies after walking from the leaf. */
function onMainChain(row: Record<string, any>): boolean {
  if (row.type !== "user" && row.type !== "assistant") return false;
  if (row.isMeta === true && row.isCompactSummary !== true && row.isVisibleInTranscriptOnly !== true) return false;
  if (row.isSidechain === true || row.teamName) return false;
  return true;
}

type LinearCursor = { adapter: ReturnType<typeof createAdapter>; sink: PartSink; started: boolean; tailUuid: string | undefined };

/**
 * Feeds one raw transcript row on the assumption that the file is a single parentUuid chain in file order (the normal
 * shape the CLI writes). Returns false when the row breaks that shape (a branch, a rewind, a second root); the caller then
 * reloads with the exact two-pass walk. Rows without a uuid cannot be on a chain and are skipped.
 */
function feedLinearRow(cursor: LinearCursor, row: unknown): boolean {
  if (!isRow(row)) return true;
  cursor.sink.onRow?.(row);
  const uuid = row.uuid;
  if (typeof uuid !== "string") return true;
  if (!cursor.started) {
    cursor.started = true;
    cursor.tailUuid = uuid;
  } else {
    const parent = row.parentUuid;
    if (typeof parent !== "string" || parent !== cursor.tailUuid) return false;
    cursor.tailUuid = uuid;
  }
  if (!onMainChain(row)) return true;
  try {
    const msg = toTranscriptMessage(row);
    for (const part of cursor.adapter.convert(msg)) cursor.sink.add(part);
  } catch {
    // One unparsable message does not lose the rest of the transcript.
  }
  return true;
}

async function tryLinearFile(file: string, sink: PartSink): Promise<{ ok: true; cursor: LinearCursor; stats: StreamStats } | { ok: false }> {
  const cursor: LinearCursor = { adapter: createAdapter(), sink, started: false, tailUuid: undefined };
  let nonlinear = false;
  const stats = await streamJsonl(file, 0, ({ row }) => {
    if (!feedLinearRow(cursor, row)) {
      nonlinear = true;
      return FILE_STOP;
    }
  });
  return nonlinear || stats.stopped ? { ok: false } : { ok: true, cursor, stats };
}

/** Exact equivalent of readMainChainOfFile over a stream: pass 1 finds the leaf and parent links without keeping rows;
 *  pass 2 converts only the rows on that chain. Used for branched/rewound/disconnected transcripts (linear fast path failed). */
async function convertFileExact(file: string, sink: PartSink): Promise<void> {
  const meta = new Map<string, { parent?: string; start: number }>();
  let leaf: string | undefined;
  await streamJsonl(file, 0, ({ row, start }) => {
    sink.onRow?.(row);
    if (!isRow(row) || typeof row.uuid !== "string") return;
    meta.set(row.uuid, { parent: typeof row.parentUuid === "string" ? row.parentUuid : undefined, start });
    if ((row.type === "user" || row.type === "assistant") && !row.isSidechain) leaf = row.uuid;
  });
  if (leaf === undefined) return;
  const uuids: string[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = leaf;
  while (cur !== undefined) {
    if (seen.has(cur)) break;
    const m = meta.get(cur);
    if (!m) break;
    seen.add(cur);
    uuids.push(cur);
    cur = m.parent;
  }
  uuids.reverse();
  const chain = uuids.map((u) => meta.get(u)!);
  if (chain.some((c, i) => i > 0 && c.start <= chain[i - 1]!.start)) {
    // A parent pointer into a later row: the rare non-monotonic shape; use the whole-chain reader.
    const adapter = createAdapter();
    for (const message of await readMainChainOfFile(file)) {
      try {
        for (const part of adapter.convert(message)) sink.add(part);
      } catch {}
    }
    return;
  }
  const adapter = createAdapter();
  let ci = 0;
  let mismatch = false;
  await streamJsonl(file, 0, ({ row, start }) => {
    if (ci >= chain.length) return FILE_STOP;
    if (start > chain[ci]!.start) {
      mismatch = true;
      return FILE_STOP;
    }
    if (chain[ci]!.start !== start) return;
    ci++;
    if (!isRow(row) || typeof row.uuid !== "string" || !onMainChain(row)) return;
    try {
      for (const part of adapter.convert(toTranscriptMessage(row))) sink.add(part);
    } catch {}
    if (ci >= chain.length) return FILE_STOP;
  });
  if (mismatch || ci < chain.length) {
    // The file changed between the two passes; read the whole chain once.
    const full = createAdapter();
    for (const message of await readMainChainOfFile(file)) {
      try {
        for (const part of full.convert(message)) sink.add(part);
      } catch {}
    }
  }
}

function convertMessages(messages: readonly unknown[], sink: PartSink): void {
  const adapter = createAdapter();
  for (const message of messages) {
    sink.onRow?.(message);
    try {
      for (const part of adapter.convert(message as TranscriptMessage)) sink.add(part);
    } catch {
      // One unparsable message does not lose the rest of the transcript.
    }
  }
}

const stampOf = (st: { ino: number | bigint; size: number; mtimeMs: number }) => `${Number(st.ino ?? 0)}:${st.size}:${st.mtimeMs}`;

/** Appends up to this many new bytes are read and parsed synchronously (one fd, no thread-pool round trips); larger gaps stream async. */
const SYNC_APPEND_MAX = 1024 * 1024;

function readFingerprintSync(fd: number, end: number): Buffer {
  if (end <= 0) return Buffer.alloc(0);
  const want = Math.min(FINGERPRINT_BYTES, end);
  const buf = Buffer.allocUnsafe(want);
  const n = readSync(fd, buf, 0, want, end - want);
  return n === want ? buf : buf.subarray(0, n);
}

type LinearState = {
  adapter: ReturnType<typeof createAdapter>;
  offset: number;
  fingerprint: Buffer;
  ino: number;
  started: boolean;
  tailUuid: string | undefined;
  canAppend: boolean;
};

type Entry = { stamp: string; sink: EntrySink; state?: LinearState };

/** The timeline reader: a stamp-keyed cache over the adapter, paged by part id. One instance per manager. */
export function createTimelineReader(opts: TimelineReaderOptions): TimelineReader {
  const incremental = opts.incremental === true;
  const mainOf = opts.mainOf;
  const cache = new Map<string, Entry>();
  const locks = new Map<string, Promise<void>>();

  const touch = (file: string, entry: Entry) => {
    cache.delete(file);
    cache.set(file, entry);
  };
  const keep = (file: string, entry: Entry) => {
    cache.delete(file);
    cache.set(file, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  };
  const emptyEntry = (): Entry => ({ stamp: "", sink: newEntrySink(false) });

  const loadFileEntry = async (file: string, stamp: string, st: { ino: number | bigint }): Promise<Entry> => {
    const sink = newEntrySink(true);
    let linear: Awaited<ReturnType<typeof tryLinearFile>>;
    try {
      linear = await tryLinearFile(file, sink);
    } catch {
      return emptyEntry();
    }
    if (linear.ok) {
      const entry: Entry = { stamp, sink };
      const { stats } = linear;
      const offset = stats.trailingRow ? stats.end : stats.committed;
      let canAppend = !stats.trailingRow;
      let fingerprint: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      if (canAppend && offset > 0) {
        try {
          const fh = await open(file, "r");
          try {
            fingerprint = await fingerprintAt(fh, offset);
          } finally {
            await fh.close();
          }
        } catch {
          canAppend = false;
        }
      }
      if (canAppend)
        entry.state = { adapter: linear.cursor.adapter, offset, fingerprint, ino: Number(st.ino ?? 0), started: linear.cursor.started, tailUuid: linear.cursor.tailUuid, canAppend: true };
      return entry;
    }
    const exactSink = newEntrySink(true);
    try {
      await convertFileExact(file, exactSink);
    } catch {
      return emptyEntry();
    }
    return { stamp, sink: exactSink };
  };

  /** Applies only the rows appended after the cached offset; false when the file changed shape (caller reloads). */
  const appendSync = (entry: Entry, file: string, state: LinearState): boolean => {
    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
      const st = fstatSync(fd);
      const ino = Number(st.ino ?? 0);
      if (state.ino !== 0 && ino !== 0 && ino !== state.ino) return false;
      if (st.size < state.offset) return false;
      if (state.offset > 0) {
        const want = Math.min(FINGERPRINT_BYTES, state.offset);
        const fp = Buffer.allocUnsafe(want);
        if (readSync(fd, fp, 0, want, state.offset - want) !== want || !fp.equals(state.fingerprint)) return false;
      }
      const remaining = st.size - state.offset;
      if (remaining <= 0) {
        entry.stamp = stampOf(st);
        return true;
      }
      const buf = Buffer.allocUnsafe(remaining);
      let got = 0;
      while (got < remaining) {
        const n = readSync(fd, buf, got, remaining - got, state.offset + got);
        if (n <= 0) break;
        got += n;
      }
      const cursor: LinearCursor = { adapter: state.adapter, sink: entry.sink, started: state.started, tailUuid: state.tailUuid };
      let committed = state.offset;
      let start = 0;
      let trailingRow = false;
      while (start < got) {
        const nl = buf.indexOf(10, start);
        if (nl < 0 || nl >= got) {
          const parsed = parseJsonlLine(buf.subarray(start, got));
          if (parsed.ok) {
            if (!feedLinearRow(cursor, parsed.row)) return false;
            trailingRow = true;
          }
          break;
        }
        const parsed = parseJsonlLine(buf.subarray(start, nl));
        if (parsed.ok && !feedLinearRow(cursor, parsed.row)) return false;
        committed = state.offset + nl + 1;
        start = nl + 1;
      }
      state.started = cursor.started;
      state.tailUuid = cursor.tailUuid;
      if (trailingRow) {
        state.offset = state.offset + got;
        state.canAppend = false;
      } else {
        state.offset = committed;
        state.fingerprint = readFingerprintSync(fd, committed);
      }
      entry.stamp = stampOf(st);
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };

  const appendAsync = async (entry: Entry, file: string, state: LinearState): Promise<boolean> => {
    let fh;
    try {
      fh = await open(file, "r");
      const st = await fh.stat();
      const ino = Number(st.ino ?? 0);
      if (state.ino !== 0 && ino !== 0 && ino !== state.ino) return false;
      if (st.size < state.offset) return false;
      if (state.offset > 0) {
        const fp = await fingerprintAt(fh, state.offset);
        if (!fp.equals(state.fingerprint)) return false;
      }
      const cursor: LinearCursor = { adapter: state.adapter, sink: entry.sink, started: state.started, tailUuid: state.tailUuid };
      let nonlinear = false;
      const stats = await streamJsonl(
        file,
        state.offset,
        ({ row }) => {
          if (!feedLinearRow(cursor, row)) {
            nonlinear = true;
            return FILE_STOP;
          }
        },
        { fh, stat: st },
      );
      if (nonlinear || stats.stopped) return false;
      state.started = cursor.started;
      state.tailUuid = cursor.tailUuid;
      if (stats.trailingRow) {
        state.offset = stats.end;
        state.canAppend = false;
      } else {
        state.offset = stats.committed;
        state.fingerprint = stats.committed > 0 ? await fingerprintAt(fh, stats.committed) : Buffer.alloc(0);
      }
      entry.stamp = stampOf(st);
      return true;
    } catch {
      return false;
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  const appendToEntry = async (entry: Entry, file: string, st: { size: number }): Promise<boolean> => {
    const state = entry.state;
    if (!state?.canAppend) return false;
    // A small append (the normal live case) stays synchronous: a few tiny reads below the thread-pool round-trip cost.
    if (st.size - state.offset <= SYNC_APPEND_MAX) return appendSync(entry, file, state);
    return appendAsync(entry, file, state);
  };

  const loadNow = async (ref: TimelineRef): Promise<Entry> => {
    let st;
    try {
      st = statSync(ref.file);
    } catch {
      cache.delete(ref.file);
      return emptyEntry();
    }
    const stamp = stampOf(st);
    const hit = cache.get(ref.file);
    if (hit?.stamp === stamp) {
      touch(ref.file, hit);
      return hit;
    }
    if (incremental) {
      if (hit && (await appendToEntry(hit, ref.file, st))) {
        touch(ref.file, hit);
        return hit;
      }
      const entry = await loadFileEntry(ref.file, stamp, st);
      if (!entry.stamp) return entry;
      keep(ref.file, entry);
      return entry;
    }
    let main: readonly unknown[] = [];
    let failed = false;
    try {
      main = await mainOf!(ref);
    } catch {
      failed = true;
    }
    if (failed) return emptyEntry();
    const sink = newEntrySink(true);
    convertMessages(main, sink);
    const entry: Entry = { stamp, sink };
    keep(ref.file, entry);
    return entry;
  };

  const load = (ref: TimelineRef): Promise<Entry> => {
    const prev = locks.get(ref.file) ?? Promise.resolve();
    const run = prev.then(() => loadNow(ref));
    const settled = run.then(
      () => {},
      () => {},
    );
    locks.set(ref.file, settled);
    return run.finally(() => {
      if (locks.get(ref.file) === settled) locks.delete(ref.file);
    });
  };

  const fileTargetPage = async (file: string, before: string | undefined, limit: number): Promise<{ parts: Part[]; older?: string } | undefined> => {
    const attempt = new TargetParts(before, limit);
    try {
      const lin = await tryLinearFile(file, attempt);
      if (lin.ok) return attempt.result();
    } catch {
      return undefined;
    }
    const exact = new TargetParts(before, limit);
    try {
      await convertFileExact(file, exact);
    } catch {
      return undefined;
    }
    return exact.result();
  };

  const messagesTargetPage = async (ref: TimelineRef, before: string | undefined, limit: number): Promise<{ parts: Part[]; older?: string } | undefined> => {
    const attempt = new TargetParts(before, limit);
    let main: readonly unknown[];
    try {
      main = await mainOf!(ref);
    } catch {
      return undefined;
    }
    convertMessages(main, attempt);
    return attempt.result();
  };

  const findPartFile = async (file: string, partId: string): Promise<Part | undefined> => {
    const attempt = new FindPart(partId);
    try {
      const lin = await tryLinearFile(file, attempt);
      if (lin.ok) return attempt.part;
    } catch {
      return undefined;
    }
    const exact = new FindPart(partId);
    try {
      await convertFileExact(file, exact);
    } catch {
      return undefined;
    }
    return exact.part;
  };

  const findPartMessages = async (ref: TimelineRef, partId: string): Promise<Part | undefined> => {
    const sink = new FindPart(partId);
    try {
      convertMessages(await mainOf!(ref), sink);
    } catch {
      return undefined;
    }
    return sink.part;
  };

  const page = async (ref: TimelineRef, o: { before?: string; limit?: number } = {}): Promise<TuiTranscriptResult> => {
    const limit = o.limit ?? TUI_TRANSCRIPT_PARTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > TUI_TRANSCRIPT_PARTS_MAX) throw badRequest(`limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}`);
    if (o.before !== undefined && typeof o.before !== "string") throw badRequest("before must be a part id");
    const entry = await load(ref);
    const withTitle = (r: { parts: Part[]; older?: string }): TuiTranscriptResult => ({ ...r, transcriptId: ref.id, ...(entry.sink.title !== undefined ? { title: entry.sink.title } : {}) });
    if (!entry.stamp && o.before !== undefined) throw badRequest(`unknown part id: ${o.before}`);
    const w = entry.sink.window;
    if (o.before === undefined) {
      const end = w.parts.length;
      const start = Math.max(0, end - limit);
      const sliced = w.parts.slice(start, end);
      if (!sliced.length) return withTitle({ parts: [] });
      const older = start > 0 || w.dropped > 0 ? sliced[0]!.id : undefined;
      return withTitle({ parts: trimPage(sliced), ...(older !== undefined && { older }) });
    }
    const at = w.indexOf(o.before);
    if (at >= 0 && (at >= limit || w.dropped === 0)) {
      const start = Math.max(0, at - limit);
      const sliced = w.parts.slice(start, at);
      if (!sliced.length) return withTitle({ parts: [] });
      const older = start > 0 || w.dropped > 0 ? sliced[0]!.id : undefined;
      return withTitle({ parts: trimPage(sliced), ...(older !== undefined && { older }) });
    }
    const full = incremental ? await fileTargetPage(ref.file, o.before, limit) : await messagesTargetPage(ref, o.before, limit);
    if (!full) throw badRequest(`unknown part id: ${o.before}`);
    return withTitle({ parts: trimPage(full.parts), ...(full.older !== undefined && { older: full.older }) });
  };

  const media = async (ref: TimelineRef, partId: string, index: number): Promise<TranscriptMedia | undefined> => {
    if (typeof partId !== "string" || !partId || typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
    const entry = await load(ref);
    let part = entry.sink.window.get(partId);
    const omitted =
      part?.type === "user_text"
        ? part.images[index] !== undefined && parseOmitted(part.images[index]!) !== undefined
        : part?.type === "tool_result" && Array.isArray(part.output)
          ? (part.output[index] as { source?: { type?: unknown } } | undefined)?.source?.type === "omitted"
          : false;
    if (!part || omitted) {
      const full = incremental ? await findPartFile(ref.file, partId) : await findPartMessages(ref, partId);
      if (full) part = full;
    }
    if (!part) return undefined;
    if (part.type === "user_text") {
      const src = part.images[index];
      const data = src && dataUrl(src);
      return data ? { mime: data.mediaType, base64: data.base64 } : undefined;
    }
    if (part.type === "tool_result" && Array.isArray(part.output)) {
      const block = part.output[index] as { type?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } } | undefined;
      if ((block?.type !== "image" && block?.type !== "document") || block.source?.type !== "base64") return undefined;
      if (typeof block.source.media_type !== "string" || typeof block.source.data !== "string") return undefined;
      return { mime: block.source.media_type, base64: block.source.data };
    }
    return undefined;
  };

  return {
    page,
    media,
    title: async (ref) => (await load(ref)).sink.title,
    drop: (file) => {
      if (file === undefined) cache.clear();
      else cache.delete(file);
    },
  };
}