// Shared bounded part storage for the read-only transcript readers (Claude timeline, Codex rollouts, Pi sessions):
// a deduped tail window with O(1) eviction, a streaming target-page ring, and the window pagination rule they share.
import { TUI_TRANSCRIPT_PARTS_MAX, type Part } from "@agent-deck/protocol";

/** Minimal part sink: every converter feeds one. */
export type Sink = { add(part: Part): void };

/** Retained tail window: a few newest pages, not the whole history (a 43 MB transcript converts to ~40 MB of parts). */
export const WINDOW_MAX_PARTS = 2000;
export const WINDOW_MAX_BYTES = 2 * 1024 * 1024;
const WINDOW_MIN_PARTS = TUI_TRANSCRIPT_PARTS_MAX;
/** Dead head slots compacted once this many accumulate (keeps array growth bounded without shifting per add). */
const COMPACT_AT = 128;

/** Rough retained size of a value (string lengths, shallow object overhead); bounds a window without stringifying. */
export function valueBytes(v: unknown, depth = 0): number {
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

/** Rough retained size of one part (text/base64/payload lengths); only used to bound a cached window. */
export function partBytes(part: Part): number {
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

/**
 * Parts deduped by id, keeping the first position but the last value (a later record updates a tool call), with a
 * bounded tail. Eviction advances a head cursor and deletes only the dropped entries from the index; the index is
 * rebuilt only on an occasional compaction, not after every add.
 */
export class PartWindow {
  private items: (Part | undefined)[] = [];
  private sizes: number[] = [];
  private head = 0;
  private index = new Map<string, number>();
  private seen = new Set<string>();
  private bytes = 0;
  /** Number of older parts (first emitted before the window) no longer held. */
  dropped = 0;

  constructor(
    private readonly maxParts = WINDOW_MAX_PARTS,
    private readonly maxBytes = WINDOW_MAX_BYTES,
    private readonly minParts = WINDOW_MIN_PARTS,
  ) {}

  /** Retained parts held (the cached tail). */
  get length(): number {
    return this.items.length - this.head;
  }

  add(part: Part) {
    const at = this.index.get(part.id);
    if (at !== undefined) {
      const size = partBytes(part);
      this.bytes += size - this.sizes[at]!;
      this.items[at] = part;
      this.sizes[at] = size;
      this.trim();
      return;
    }
    // An update to a part already evicted from the window stays outside it (dedupe keeps the first position).
    if (this.seen.has(part.id)) return;
    this.seen.add(part.id);
    const size = partBytes(part);
    this.index.set(part.id, this.items.length);
    this.items.push(part);
    this.sizes.push(size);
    this.bytes += size;
    this.trim();
  }

  private trim() {
    while (this.length > this.maxParts || (this.bytes > this.maxBytes && this.length > this.minParts)) {
      if (this.length <= this.minParts) break;
      let drop = Math.max(0, this.length - this.maxParts);
      if (this.bytes > this.maxBytes) drop = Math.max(drop, Math.ceil(this.length * 0.25));
      drop = Math.min(drop, this.length - this.minParts);
      if (drop <= 0) break;
      for (let k = 0; k < drop; k++) {
        const at = this.head++;
        this.index.delete(this.items[at]!.id);
        this.bytes -= this.sizes[at]!;
        this.items[at] = undefined; // release the evicted part
      }
      this.dropped += drop;
      this.compact();
    }
  }

  /** Squeezes the dead prefix out once enough of it accumulated (array length stays bounded). */
  private compact() {
    if (this.head === 0 || (this.head < COMPACT_AT && this.head * 2 < this.items.length)) return;
    this.items = this.items.slice(this.head) as Part[];
    this.sizes = this.sizes.slice(this.head);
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
}

/** The newest page, or the page before `before` when the window answers it; undefined when `before` is unknown or
 *  lies before the retained window (the caller then rebuilds the page from the file). */
export function windowPage(w: PartWindow, before: string | undefined, limit: number): { parts: Part[]; older?: string } | undefined {
  let end: number;
  if (before === undefined) end = w.length;
  else {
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
  private at = 0;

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
        this.at = this.count;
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
    const start = (this.before !== undefined ? this.at : this.count) - parts.length;
    return { parts, ...(start > 0 && parts.length ? { older: parts[0]!.id } : {}) };
  }
}