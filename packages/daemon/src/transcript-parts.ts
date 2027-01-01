// Shared bounded part storage for the read-only transcript readers (Claude timeline, Codex rollouts, Pi sessions):
// a deduped tail window with O(1) eviction, a streaming target-page ring, and the window pagination rule they share.
import { TUI_TRANSCRIPT_PARTS_MAX, type Part } from "@agent-deck/protocol";
import type { PromptIndex } from "./prompt-index.ts";

/** Minimal part sink: every converter feeds one. `at` is the current source row's byte offset (when streaming a file);
 *  `done` lets a forward page stop the stream once it collected what it needs. */
export type Sink = { add(part: Part): void; at?(offset: number): void; done?(): boolean };

/** The shared reader sink: fills the bounded PartWindow and the full-session PromptIndex in the same pass. */
export class IndexedSink implements Sink {
  offset: number | undefined;
  constructor(
    readonly window: PartWindow,
    readonly prompts: PromptIndex,
  ) {}
  at(offset: number): void {
    this.offset = offset;
  }
  add(part: Part): void {
    this.window.add(part, this.offset);
    this.prompts.add(part, this.offset);
  }
}

/** Retained tail window: a few newest pages, not the whole history (a 43 MB transcript converts to ~40 MB of parts). */
export const WINDOW_MAX_PARTS = 2000;
/** Soft retained-byte target: the trim stops shrinking at `minParts` while under the hard cap. */
export const WINDOW_MAX_BYTES = 2 * 1024 * 1024;
/** Hard per-entry retained-byte cap: evicts even below `minParts` when exceeded (16 MiB default, configurable). */
export const WINDOW_HARD_MAX_BYTES = 16 * 1024 * 1024;
const WINDOW_MIN_PARTS = TUI_TRANSCRIPT_PARTS_MAX;
/** Dead head slots compacted once this many accumulate (keeps array growth bounded without shifting per add). */
const COMPACT_AT = 128;
/** Bounded memory of recently evicted ids: re-reading an evicted page cannot append its old parts back. */
const EVICTED_IDS_MAX = 4096;

/** Retained byte size of a value (UTF-8 string bytes plus shallow object overhead); bounds a window without stringifying. */
export function valueBytes(v: unknown, depth = 0): number {
  if (typeof v === "string") return Buffer.byteLength(v, "utf8");
  if (typeof v === "number" || typeof v === "boolean") return 8;
  if (!v || typeof v !== "object" || depth > 8) return 0;
  let n = 0;
  if (Array.isArray(v)) {
    for (const x of v) n += valueBytes(x, depth + 1);
    return n;
  }
  for (const x of Object.values(v as Record<string, unknown>)) n += valueBytes(x, depth + 1);
  return n;
}

/** Retained byte size of one part (all string/payload fields, including base64 and nested tool payloads). */
export function partBytes(part: Part): number {
  return 64 + valueBytes(part, 0);
}

/**
 * Parts deduped by id, keeping the first position but the last value (a later record updates a tool call), with a
 * bounded tail. Eviction advances a head cursor and deletes only the dropped entries from the index; the index is
 * rebuilt only on an occasional compaction, not after every add.
 */
export class PartWindow {
  private items: (Part | undefined)[] = [];
  private sizes: number[] = [];
  private offsets: (number | undefined)[] = [];
  private head = 0;
  private index = new Map<string, number>();
  private seen = new Set<string>();
  private readonly evictedIds = new Set<string>();
  /** Current retained byte accounting (see `partBytes`). */
  bytes = 0;
  /** Number of older parts (first emitted before the window) no longer held. */
  dropped = 0;
  /** Highest source offset evicted so far (when the reader supplied one); older re-read rows are ignored. */
  private evictedThrough: number | undefined;
  private evictedAtBoundary = new Set<string>();

  constructor(
    private readonly maxParts = WINDOW_MAX_PARTS,
    private readonly maxBytes = WINDOW_MAX_BYTES,
    private readonly minParts = WINDOW_MIN_PARTS,
    private readonly hardMaxBytes = WINDOW_HARD_MAX_BYTES,
  ) {}

  /** Retained parts held (the cached tail). */
  get length(): number {
    return this.items.length - this.head;
  }

  /** `offset` is the source row's byte offset (when streaming a file); it lets evicted pages be told apart from new rows. */
  add(part: Part, offset?: number) {
    const at = this.index.get(part.id);
    if (at !== undefined) {
      const size = partBytes(part);
      this.bytes += size - this.sizes[at]!;
      this.items[at] = part;
      this.sizes[at] = size;
      if (offset !== undefined) this.offsets[at] = offset;
      this.trim();
      return;
    }
    // An update to a part already evicted from the window stays outside it (dedupe keeps the first position).
    if (this.seen.has(part.id) || this.evictedIds.has(part.id)) return;
    if (offset !== undefined && this.evictedThrough !== undefined) {
      if (offset < this.evictedThrough) return;
      if (offset === this.evictedThrough && this.evictedAtBoundary.has(part.id)) return;
    }
    const size = partBytes(part);
    this.seen.add(part.id);
    this.index.set(part.id, this.items.length);
    this.items.push(part);
    this.sizes.push(size);
    this.offsets.push(offset);
    this.bytes += size;
    this.trim();
  }

  private evictOne() {
    const at = this.head++;
    const part = this.items[at]!;
    const offset = this.offsets[at];
    this.index.delete(part.id);
    this.seen.delete(part.id);
    this.evictedIds.add(part.id);
    while (this.evictedIds.size > EVICTED_IDS_MAX) this.evictedIds.delete(this.evictedIds.values().next().value!);
    this.bytes -= this.sizes[at]!;
    this.items[at] = undefined; // release the evicted part
    this.sizes[at] = 0;
    this.offsets[at] = undefined;
    this.dropped++;
    if (offset !== undefined) {
      if (this.evictedThrough === undefined || offset > this.evictedThrough) {
        this.evictedThrough = offset;
        this.evictedAtBoundary = new Set([part.id]);
      } else if (offset === this.evictedThrough) {
        this.evictedAtBoundary.add(part.id);
      }
    }
  }

  private trim() {
    while (this.length > this.maxParts) this.evictOne();
    // The soft byte target shrinks in 25% batches but never below the soft `minParts` target.
    while (this.bytes > this.maxBytes && this.length > this.minParts) {
      let drop = Math.max(1, Math.ceil(this.length * 0.25));
      drop = Math.min(drop, this.length - this.minParts);
      if (drop <= 0) break;
      for (let k = 0; k < drop; k++) this.evictOne();
    }
    // The hard byte cap wins even below `minParts` (a huge part can empty the retained window).
    while (this.bytes > this.hardMaxBytes && this.length > 0) this.evictOne();
    this.compact();
  }

  /** Squeezes the dead prefix out once enough of it accumulated (array length stays bounded). */
  private compact() {
    if (this.head === 0 || (this.head < COMPACT_AT && this.head * 2 < this.items.length)) return;
    this.items = this.items.slice(this.head) as (Part | undefined)[];
    this.sizes = this.sizes.slice(this.head);
    this.offsets = this.offsets.slice(this.head);
    this.head = 0;
    this.index.clear();
    for (let i = 0; i < this.items.length; i++) this.index.set(this.items[i]!.id, i);
  }

  /** Logical index of `id` (0 = oldest held), or -1 when unknown/evicted. */
  indexOf(id: string): number {
    const at = this.index.get(id);
    return at === undefined ? -1 : at - this.head;
  }

  get(id: string): Part | undefined {
    const at = this.index.get(id);
    return at === undefined ? undefined : this.items[at];
  }

  /** Retained parts `[start, end)` in logical order (oldest first). */
  slice(start: number, end: number): Part[] {
    const from = this.head + Math.max(0, start);
    const to = this.head + Math.min(this.length, end);
    return from < to ? (this.items.slice(from, to) as Part[]) : [];
  }
  /** The newest `limit` retained parts (a common page request), without a full slice of the index. */
  tail(limit: number): Part[] {
    const n = Math.min(limit, this.length);
    return n > 0 ? (this.items.slice(this.items.length - n) as Part[]) : [];
  }
}

/** Forward page from a cached tail window: `anchor` inclusive or `after` exclusive; undefined when the cursor is not
 *  retained. `newer` is true when more parts follow the returned slice. */
export function windowForward(
  w: PartWindow,
  o: { anchor?: string; after?: string },
  limit: number,
): { parts: Part[]; older?: string; newer: boolean } | undefined {
  if (o.anchor !== undefined) {
    const at = w.indexOf(o.anchor);
    if (at < 0) return undefined;
    const parts = w.slice(at, at + limit);
    return { parts, ...(at > 0 || w.dropped > 0 ? { older: o.anchor } : {}), newer: at + parts.length < w.length };
  }
  if (o.after !== undefined) {
    const at = w.indexOf(o.after);
    if (at < 0) return undefined;
    const start = at + 1;
    const parts = w.slice(start, start + limit);
    return { parts, newer: start + parts.length < w.length };
  }
  return undefined;
}

/** Opaque forward page cursor: the last part id plus (for a linear file) the range read's start offset, anchor id and
 *  number of parts already served; without an offset the fallback scan waits for the part id. */
export type NewerCursor = { id: string; anchor?: string; offset?: number; skip?: number };

export function encodeNewerCursor(c: NewerCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...c }), "utf8").toString("base64url");
}

export function decodeNewerCursor(s: string): NewerCursor | undefined {
  try {
    const o = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!o || o.v !== 1 || typeof o.id !== "string" || !o.id) return undefined;
    const numeric = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    return {
      id: o.id,
      ...(typeof o.anchor === "string" && o.anchor ? { anchor: o.anchor } : {}),
      ...(numeric(o.offset) ? { offset: o.offset } : {}),
      ...(numeric(o.skip) && Number.isInteger(o.skip) ? { skip: o.skip } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Waits for `id` in a full-file scan, then collects unique parts (anchor inclusive or after exclusive). */
export class ForwardParts implements Sink {
  private readonly order: string[] = [];
  private readonly byId = new Map<string, Part>();
  private waiting: { id: string; include: boolean } | undefined;
  private found: boolean;
  private sawBefore = false;

  constructor(private readonly o: { wait?: { id: string; include: boolean }; limit: number; skip?: number }) {
    this.waiting = o.wait;
    this.found = !o.wait;
  }

  get firstId(): string | undefined {
    return this.order[0];
  }

  /** Parts appeared before the waited-for target (an anchor page has an older page). */
  get sawBeforeTarget(): boolean {
    return this.sawBefore;
  }

  get targetFound(): boolean {
    return this.found;
  }

  add(part: Part): void {
    if (this.waiting) {
      if (part.id !== this.waiting.id) {
        this.sawBefore = true;
        return;
      }
      this.found = true;
      const include = this.waiting.include;
      this.waiting = undefined;
      if (!include) return;
    }
    if (this.byId.has(part.id)) {
      this.byId.set(part.id, part);
      return;
    }
    this.byId.set(part.id, part);
    this.order.push(part.id);
  }

  done(): boolean {
    return this.found && this.order.length >= (this.o.skip ?? 0) + this.o.limit + 1;
  }

  result(): { parts: Part[]; newer: boolean } | undefined {
    if (!this.found) return undefined;
    const skip = this.o.skip ?? 0;
    const all = this.order.map((id) => this.byId.get(id)!);
    const parts = all.slice(skip, skip + this.o.limit);
    return { parts, newer: all.length > skip + this.o.limit };
  }
}

/** The newest page, or the page before `before` when the window answers it; undefined when `before` is unknown or
 *  lies before the retained window (the caller then rebuilds the page from the file). */
export function windowPage(w: PartWindow, before: string | undefined, limit: number): { parts: Part[]; older?: string } | undefined {
  let end: number;
  if (before === undefined) {
    const parts = w.tail(limit);
    if (!parts.length) return w.dropped > 0 ? undefined : { parts };
    // A byte-capped window can hold fewer than a full page: rebuild from the file instead of returning a short page.
    if (parts.length < limit && w.dropped > 0) return undefined;
    const older = w.length > parts.length || w.dropped > 0 ? parts[0]!.id : undefined;
    return { parts, ...(older !== undefined && { older }) };
  }
  {
    const at = w.indexOf(before);
    if (at < 0 || (at < limit && w.dropped > 0)) return undefined;
    end = at;
  }
  const start = Math.max(0, end - limit);
  const parts = w.slice(start, end);
  if (!parts.length) return { parts };
  const older = start > 0 || w.dropped > 0 ? parts[0]!.id : undefined;
  return { parts, ...(older !== undefined && { older }) };
}

/**
 * The last page before `before` (or the newest page when no `before`) collected while a whole transcript streams: a
 * bounded ring with O(1) eviction, updates replace in place, and parts older than the ring are ignored.
 */
export class TargetParts implements Sink {
  private seen = new Set<string>();
  private slots: (Part | undefined)[] = [];
  private head = 0;
  private byId = new Map<string, number>();
  private count = 0;
  private found = false;
  private targetCount = 0;

  constructor(
    private readonly before: string | undefined,
    private readonly limit: number,
  ) {}

  add(part: Part) {
    if (!this.found) {
      if (this.seen.has(part.id)) {
        const at = this.byId.get(part.id);
        if (at !== undefined) this.slots[at] = part;
        return;
      }
      this.seen.add(part.id);
      if (part.id === this.before) {
        this.found = true;
        this.targetCount = this.count;
        return;
      }
      this.count++;
      this.byId.set(part.id, this.slots.length);
      this.slots.push(part);
      if (this.slots.length - this.head > this.limit) {
        const evicted = this.slots[this.head]!;
        this.byId.delete(evicted.id);
        this.slots[this.head] = undefined;
        this.head++;
        if (this.head >= COMPACT_AT || this.head * 2 >= this.slots.length) this.compact();
      }
      return;
    }
    const at = this.byId.get(part.id);
    if (at !== undefined) this.slots[at] = part;
  }

  private compact() {
    this.slots = this.slots.slice(this.head);
    this.head = 0;
    this.byId.clear();
    for (let i = 0; i < this.slots.length; i++) this.byId.set(this.slots[i]!.id, i);
  }

  result(): { parts: Part[]; older?: string } | undefined {
    if (this.before !== undefined && !this.found) return undefined;
    const parts = this.slots.slice(this.head) as Part[];
    const start = (this.before !== undefined ? this.targetCount : this.count) - parts.length;
    return { parts, ...(start > 0 && parts.length ? { older: parts[0]!.id } : {}) };
  }
}