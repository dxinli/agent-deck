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
  parseOmitted,
  TUI_TRANSCRIPT_PARTS,
  TUI_TRANSCRIPT_PARTS_MAX,
  type Part,
  type TranscriptMessage,
  type TuiTranscriptResult,
} from "@agent-deck/protocol";
import { readMainChainOfFile, titleFromPrompt, toTranscriptMessage, TITLE_MAX } from "../transcript-reader.ts";
import type { CliTranscriptMedia, CliTranscriptReader, CliTranscriptRef } from "../cli/adapter.ts";
import { FILE_STOP, FINGERPRINT_BYTES, fingerprintAt, parseJsonlLine, STREAM_MAX_LINE_BYTES, STREAM_SLICE_MS, streamJsonl, type StreamStats } from "./transcript-stream.ts";
import { decodeNewerCursor, encodeNewerCursor, ForwardParts, IndexedSink, PartWindow, TargetParts, windowForward, windowPage } from "../transcript-parts.ts";
import { PromptIndex } from "../prompt-index.ts";
import { compactMedia, dataUrlOf, trimPage } from "../transcript-media.ts";

/** One transcript to read: its path (cache key and stat), and the daemon reader's session id and cwd. */
export type TimelineRef = CliTranscriptRef;

export type TimelineReaderOptions = {
  /** The daemon's transcript read (main chain only); `readTranscript(ref.id, ref.cwd).then((t) => t.main)`. */
  mainOf?: (ref: TimelineRef) => Promise<readonly unknown[]>;
  /** Read the file directly: streaming parse, incremental appends and a bounded parts window (daemon production path). */
  incremental?: boolean;
  /** Override the per-entry retained-parts hard byte cap (default 16 MiB). */
  windowHardMaxBytes?: number;
  /** Parse slice budget in ms for incremental appends/streams (default 8). */
  sliceMs?: number;
  /** Test seam: cooperative scheduler for parse slices (default setImmediate). */
  schedule?: (fn: () => void) => void;
  /** Test seam: monotonic clock in ms (default performance.now). */
  now?: () => number;
};

type StreamSliceOptions = { sliceMs?: number; schedule?: (fn: () => void) => void };

/** One base64 image payload of a transcript part, as the file holds it (before `trimPage` omits large ones). */
export type TranscriptMedia = CliTranscriptMedia;

export type TimelineReader = CliTranscriptReader;

type EntrySink = {
  readonly window: PartWindow;
  readonly prompts: PromptIndex;
  title?: string;
  at(offset: number): void;
  add(part: Part): void;
  /** Observes one raw transcript row (metadata rows are not parts). */
  onRow(row: unknown): void;
};

/** The cache cap (LRU by insertion order): a handful of open sessions, never every transcript ever seen. */
const CACHE_MAX = 16;
/** The derived title cap (shared with the transcript metadata reader). */
export const TUI_TITLE_MAX = TITLE_MAX;

const badRequest = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

const isRow = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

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

function newEntrySink(compact = true, hardMaxBytes?: number): EntrySink {
  const window = new PartWindow(undefined, undefined, undefined, hardMaxBytes);
  const prompts = new PromptIndex();
  const feed = new IndexedSink(window, prompts);
  const fields: TitleFields = {};
  const sink: EntrySink = {
    window,
    prompts,
    at(offset: number) {
      feed.at(offset);
    },
    add(raw: Part) {
      const part = compact ? compactMedia(raw) : raw;
      if (fields.promptTitle === undefined && part.type === "user_text") {
        const title = titleFromPrompt(part.text);
        if (title !== undefined) {
          fields.promptTitle = title;
          sink.title = fields.customTitle || fields.aiTitle || fields.summaryRow || title;
        }
      }
      feed.add(part);
    },
    onRow(row: unknown) {
      if (observeTitleRow(fields, row)) sink.title = fields.customTitle || fields.aiTitle || fields.summaryRow || fields.promptTitle;
    },
  };
  return sink;
}

type PartSink = { add(part: Part): void; at?(offset: number): void; done?(): boolean; /** Observe every raw row (title metadata); absent on one-page scanners. */ onRow?: (row: unknown) => void };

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
function feedLinearRow(cursor: LinearCursor, row: unknown, start?: number): boolean {
  if (!isRow(row)) return true;
  cursor.sink.onRow?.(row);
  if (start !== undefined) cursor.sink.at?.(start);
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

async function tryLinearFile(file: string, sink: PartSink, maxLineBytes: number | undefined = STREAM_MAX_LINE_BYTES, streamOpts?: StreamSliceOptions): Promise<{ ok: true; cursor: LinearCursor; stats: StreamStats } | { ok: false }> {
  const cursor: LinearCursor = { adapter: createAdapter(), sink, started: false, tailUuid: undefined };
  let nonlinear = false;
  const stats = await streamJsonl(
    file,
    0,
    ({ row, start }) => {
      if (!feedLinearRow(cursor, row, start)) {
        nonlinear = true;
        return FILE_STOP;
      }
      if (sink.done?.()) return FILE_STOP;
    },
    { ...(maxLineBytes !== undefined && { maxLineBytes }), ...streamOpts },
  );
  return nonlinear || (stats.stopped && !sink.done?.()) ? { ok: false } : { ok: true, cursor, stats };
}

/** Exact equivalent of readMainChainOfFile over a stream: pass 1 finds the leaf and parent links without keeping rows;
 *  pass 2 converts only the rows on that chain. Used for branched/rewound/disconnected transcripts (linear fast path failed). */
async function convertFileExact(file: string, sink: PartSink, maxLineBytes: number | undefined = STREAM_MAX_LINE_BYTES, streamOpts?: StreamSliceOptions): Promise<void> {
  const lineOpts = { ...(maxLineBytes !== undefined && { maxLineBytes }), ...streamOpts };
  const meta = new Map<string, { parent?: string; start: number }>();
  let leaf: string | undefined;
  await streamJsonl(
    file,
    0,
    ({ row, start }) => {
      sink.onRow?.(row);
      if (!isRow(row) || typeof row.uuid !== "string") return;
      meta.set(row.uuid, { parent: typeof row.parentUuid === "string" ? row.parentUuid : undefined, start });
      if ((row.type === "user" || row.type === "assistant") && !row.isSidechain) leaf = row.uuid;
    },
    lineOpts,
  );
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
      if (sink.done?.()) break;
      try {
        for (const part of adapter.convert(message)) sink.add(part);
      } catch {}
    }
    return;
  }
  const adapter = createAdapter();
  let ci = 0;
  let mismatch = false;
  await streamJsonl(
    file,
    0,
    ({ row, start }) => {
      if (ci >= chain.length) return FILE_STOP;
      if (start > chain[ci]!.start) {
        mismatch = true;
        return FILE_STOP;
      }
      if (chain[ci]!.start !== start) return;
      ci++;
      if (!isRow(row) || typeof row.uuid !== "string" || !onMainChain(row)) return;
      sink.at?.(start);
      try {
        for (const part of adapter.convert(toTranscriptMessage(row))) sink.add(part);
      } catch {}
      if (sink.done?.()) return FILE_STOP;
      if (ci >= chain.length) return FILE_STOP;
    },
    lineOpts,
  );
  if (mismatch || (ci < chain.length && !sink.done?.())) {
    // The file changed between the two passes; read the whole chain once.
    const full = createAdapter();
    for (const message of await readMainChainOfFile(file)) {
      if (sink.done?.()) break;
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
      if (sink.done?.()) break;
    } catch {
      // One unparsable message does not lose the rest of the transcript.
    }
  }
}

type ForwardOpts = { wait?: { id: string; include: boolean }; limit: number; skip?: number };
type ForwardResult = { parts: Part[]; newer: boolean; sawBefore: boolean };

/** Converts one linear range from `offset` forward into a forward-page collector with a fresh adapter. */
async function scanLinearRange(file: string, offset: number, sink: PartSink, streamOpts?: StreamSliceOptions): Promise<boolean> {
  const cursor: LinearCursor = { adapter: createAdapter(), sink, started: false, tailUuid: undefined };
  let ok = true;
  try {
    await streamJsonl(
      file,
      offset,
      ({ row, start }) => {
        if (!feedLinearRow(cursor, row, start)) {
          ok = false;
          return FILE_STOP;
        }
        if (sink.done?.()) return FILE_STOP;
      },
      { maxLineBytes: STREAM_MAX_LINE_BYTES, ...streamOpts },
    );
  } catch {
    return false;
  }
  return ok;
}

/** One forward page read from the file (range fast path is handled by the caller; this scans from the start). */
async function fileForwardPage(file: string, o: ForwardOpts, streamOpts?: StreamSliceOptions): Promise<ForwardResult | undefined> {
  const attempt = new ForwardParts(o);
  try {
    const lin = await tryLinearFile(file, attempt, undefined, streamOpts);
    if (lin.ok) {
      const r = attempt.result();
      return r ? { ...r, sawBefore: attempt.sawBeforeTarget } : undefined;
    }
  } catch {}
  const exact = new ForwardParts(o);
  try {
    await convertFileExact(file, exact, undefined, streamOpts);
  } catch {
    return undefined;
  }
  const r = exact.result();
  return r ? { ...r, sawBefore: exact.sawBeforeTarget } : undefined;
}

async function messagesForwardPage(mainOf: (ref: TimelineRef) => Promise<readonly unknown[]>, ref: TimelineRef, o: ForwardOpts): Promise<ForwardResult | undefined> {
  const collector = new ForwardParts(o);
  try {
    convertMessages(await mainOf(ref), collector);
  } catch {
    return undefined;
  }
  const r = collector.result();
  return r ? { ...r, sawBefore: collector.sawBeforeTarget } : undefined;
}

const stampOf = (st: { ino: number | bigint; size: number; mtimeMs: number }) => `${Number(st.ino ?? 0)}:${st.size}:${st.mtimeMs}`;

/** Appends up to this many new bytes are read in one buffer and parsed in ≤8ms slices; larger gaps stream async. */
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
  const hardMaxBytes = opts.windowHardMaxBytes;
  const schedule = opts.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const now = opts.now ?? (() => performance.now());
  const sliceMs = opts.sliceMs ?? STREAM_SLICE_MS;
  const streamOpts: StreamSliceOptions = { sliceMs, schedule };
  const yieldSlice = () => new Promise<void>((resolve) => schedule(resolve));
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
  const emptyEntry = (): Entry => ({ stamp: "", sink: newEntrySink(false, hardMaxBytes) });

  const loadFileEntry = async (file: string, stamp: string, st: { ino: number | bigint }): Promise<Entry> => {
    const sink = newEntrySink(true, hardMaxBytes);
    let linear: Awaited<ReturnType<typeof tryLinearFile>>;
    try {
      linear = await tryLinearFile(file, sink, undefined, streamOpts);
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
    const exactSink = newEntrySink(true, hardMaxBytes);
    try {
      await convertFileExact(file, exactSink, undefined, streamOpts);
    } catch {
      return emptyEntry();
    }
    return { stamp, sink: exactSink };
  };

  /** Applies only rows appended after the cached offset in ≤sliceMs slices, yielding between slices; false when the file changed shape. */
  const appendBuffered = async (entry: Entry, file: string, state: LinearState): Promise<boolean> => {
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
      let sliceStart = now();
      let timedSlice = false;
      if (sliceMs > 0 && got > 0) {
        await yieldSlice();
        sliceStart = now();
      }
      const maybeYield = async () => {
        if (sliceMs > 0 && now() - sliceStart >= sliceMs) {
          timedSlice = true;
          await yieldSlice();
          sliceStart = now();
        }
      };
      while (start < got) {
        const nl = buf.indexOf(10, start);
        if (nl < 0 || nl >= got) {
          const parsed = parseJsonlLine(buf.subarray(start, got));
          if (parsed.ok) {
            if (!feedLinearRow(cursor, parsed.row, state.offset + start)) return false;
            trailingRow = true;
          }
          break;
        }
        const parsed = parseJsonlLine(buf.subarray(start, nl));
        if (parsed.ok && !feedLinearRow(cursor, parsed.row, state.offset + start)) return false;
        committed = state.offset + nl + 1;
        start = nl + 1;
        await maybeYield();
      }
      // Even a small append that fit in one slice yields a second turn, so timers/requests scheduled before it run promptly.
      if (sliceMs > 0 && got > 0 && !timedSlice) await yieldSlice();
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
        ({ row, start }) => {
          if (!feedLinearRow(cursor, row, start)) {
            nonlinear = true;
            return FILE_STOP;
          }
        },
        { fh, stat: st, maxLineBytes: STREAM_MAX_LINE_BYTES, sliceMs, schedule },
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
    // A small append (the normal live case) is read in one buffer and parsed in ≤8ms slices.
    if (st.size - state.offset <= SYNC_APPEND_MAX) return appendBuffered(entry, file, state);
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
    const sink = newEntrySink(true, hardMaxBytes);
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

  /** `TargetParts` plus the cached-part media compaction every page scan applies. */
  const compactTarget = (target: TargetParts): PartSink => ({ add: (part) => target.add(compactMedia(part)) });

  const fileTargetPage = async (file: string, before: string | undefined, limit: number): Promise<{ parts: Part[]; older?: string } | undefined> => {
    const attempt = new TargetParts(before, limit);
    try {
      const lin = await tryLinearFile(file, compactTarget(attempt), undefined, streamOpts);
      if (lin.ok) return attempt.result();
    } catch {
      return undefined;
    }
    const exact = new TargetParts(before, limit);
    try {
      await convertFileExact(file, compactTarget(exact), undefined, streamOpts);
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
    convertMessages(main, compactTarget(attempt));
    return attempt.result();
  };

  const findPartFile = async (file: string, partId: string): Promise<Part | undefined> => {
    // Media retrieval needs the original payload of an over-cap line: scan raw lines without the line cap.
    const attempt = new FindPart(partId);
    try {
      const lin = await tryLinearFile(file, attempt, Number.POSITIVE_INFINITY, streamOpts);
      if (lin.ok) return attempt.part;
    } catch {
      return undefined;
    }
    const exact = new FindPart(partId);
    try {
      await convertFileExact(file, exact, Number.POSITIVE_INFINITY, streamOpts);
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

  const forwardFull = async (ref: TimelineRef, o: ForwardOpts): Promise<ForwardResult | undefined> => {
    if (incremental) return fileForwardPage(ref.file, o, streamOpts);
    return mainOf ? messagesForwardPage(mainOf, ref, o) : undefined;
  };

  const anchorPage = async (ref: TimelineRef, entry: Entry, anchorId: string, limit: number): Promise<{ parts: Part[]; older?: string; newer?: string }> => {
    const cached = windowForward(entry.sink.window, { anchor: anchorId }, limit);
    if (cached) {
      const parts = trimPage(cached.parts);
      const newer = cached.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
      return { parts, ...(cached.older !== undefined && { older: cached.older }), ...(newer !== undefined && { newer }) };
    }
    const anchor = entry.sink.prompts.get(anchorId);
    if (incremental && anchor?.offset !== undefined && entry.state) {
      const collector = new ForwardParts({ wait: { id: anchorId, include: true }, limit });
      const ok = await scanLinearRange(ref.file, anchor.offset, collector, streamOpts);
      const res = ok ? collector.result() : undefined;
      if (res && collector.firstId === anchorId) {
        const parts = trimPage(res.parts);
        const newer = res.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id, anchor: anchorId, offset: anchor.offset, skip: res.parts.length }) : undefined;
        return { parts, ...(anchor.offset > 0 && { older: anchorId }), ...(newer !== undefined && { newer }) };
      }
    }
    const full = await forwardFull(ref, { wait: { id: anchorId, include: true }, limit });
    if (!full) throw badRequest(`unknown anchor: ${anchorId}`);
    const parts = trimPage(full.parts);
    const newer = full.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
    return { parts, ...(full.sawBefore && { older: anchorId }), ...(newer !== undefined && { newer }) };
  };

  const afterPage = async (ref: TimelineRef, entry: Entry, after: string, limit: number): Promise<{ parts: Part[]; newer?: string }> => {
    const cur = decodeNewerCursor(after);
    if (!cur) throw badRequest("bad transcript cursor");
    const cached = windowForward(entry.sink.window, { after: cur.id }, limit);
    if (cached) {
      const parts = trimPage(cached.parts);
      const newer = cached.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
      return { parts, ...(newer !== undefined && { newer }) };
    }
    if (incremental && entry.state && cur.anchor !== undefined && cur.offset !== undefined && cur.skip !== undefined) {
      const anchor = entry.sink.prompts.get(cur.anchor);
      if (anchor?.offset === cur.offset) {
        const collector = new ForwardParts({ wait: { id: cur.anchor, include: true }, limit, skip: cur.skip });
        const ok = await scanLinearRange(ref.file, cur.offset, collector, streamOpts);
        const res = ok ? collector.result() : undefined;
        if (res && collector.firstId === cur.anchor) {
          const parts = trimPage(res.parts);
          const newer = res.newer && parts.length
            ? encodeNewerCursor({ id: parts[parts.length - 1]!.id, anchor: cur.anchor, offset: cur.offset, skip: cur.skip + res.parts.length })
            : undefined;
          return { parts, ...(newer !== undefined && { newer }) };
        }
      }
    }
    const full = await forwardFull(ref, { wait: { id: cur.id, include: false }, limit });
    if (!full) throw badRequest(`unknown part id: ${cur.id}`);
    const parts = trimPage(full.parts);
    const newer = full.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
    return { parts, ...(newer !== undefined && { newer }) };
  };

  const page = async (ref: TimelineRef, o: { before?: string; anchor?: string; after?: string; limit?: number } = {}): Promise<TuiTranscriptResult> => {
    const limit = o.limit ?? TUI_TRANSCRIPT_PARTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > TUI_TRANSCRIPT_PARTS_MAX) throw badRequest(`limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}`);
    if (o.before !== undefined && typeof o.before !== "string") throw badRequest("before must be a part id");
    if (o.anchor !== undefined && typeof o.anchor !== "string") throw badRequest("anchor must be a part id");
    if (o.after !== undefined && typeof o.after !== "string") throw badRequest("after must be a cursor");
    if ([o.before, o.anchor, o.after].filter((v) => v !== undefined).length > 1) throw badRequest("only one of before, anchor, after");
    const entry = await load(ref);
    const withTitle = (r: { parts: Part[]; older?: string; newer?: string }): TuiTranscriptResult => ({ ...r, transcriptId: ref.id, ...(entry.sink.title !== undefined ? { title: entry.sink.title } : {}) });
    if (o.anchor !== undefined) return withTitle(await anchorPage(ref, entry, o.anchor, limit));
    if (o.after !== undefined) return withTitle(await afterPage(ref, entry, o.after, limit));
    if (!entry.stamp && o.before !== undefined) throw badRequest(`unknown part id: ${o.before}`);
    const cached = windowPage(entry.sink.window, o.before, limit);
    if (cached) return withTitle({ ...cached, parts: trimPage(cached.parts) });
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
      const data = src && dataUrlOf(src);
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
    prompts: async (ref, known) => (await load(ref)).sink.prompts.delta(known, { transcriptId: ref.id }),
    media,
    title: async (ref) => (await load(ref)).sink.title,
    drop: (file) => {
      if (file === undefined) cache.clear();
      else cache.delete(file);
    },
  };
}