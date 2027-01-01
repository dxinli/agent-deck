// Pure data operations of the read-only Transcript panel (ADR-0052 §3, ADR-0054 W6): reference-preserving part merge,
// cursor-paged window chunks, the configurable loaded-parts budget (default 5,000) with farthest-from-anchor eviction
// and reload cursors. No Svelte runes, no DOM, no timers: the store keeps the `$state.raw` snapshot and calls these.
import type { Part } from "@agent-deck/protocol";

// Lightweight standard User Timing instrumentation (ADR-0050 §8): stable prefixed names, no serialization or
// per-call string building, guarded when the Performance API is unavailable and never throwing into the caller.
const TIMING_RESET = "agent-deck:transcript:reset";
const TIMING_RESET_START = "agent-deck:transcript:reset-start";
const TIMING_RESET_END = "agent-deck:transcript:reset-end";
const TIMING_MERGE = "agent-deck:transcript:merge";
const TIMING_MERGE_START = "agent-deck:transcript:merge-start";
const TIMING_MERGE_END = "agent-deck:transcript:merge-end";
const TIMING_EVICT = "agent-deck:transcript:evict";
const TIMING_EVICT_START = "agent-deck:transcript:evict-start";
const TIMING_EVICT_END = "agent-deck:transcript:evict-end";

const markTiming = (name: string): void => {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {}
};

const finishTiming = (name: string, startMark: string, endMark: string): void => {
  markTiming(endMark);
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {}
};

/** Default number of loaded parts kept in memory before evicting far pages (numeric, configurable by the caller). */
export const DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS = 5000;
/** Vite env variable overriding the loaded-parts budget when the caller passes no explicit option. */
export const MAX_LOADED_TRANSCRIPT_PARTS_ENV = "VITE_MAX_LOADED_TRANSCRIPT_PARTS";

/** Resolves the loaded-parts budget: explicit positive number > Vite env channel > default 5,000. */
export function resolveMaxLoadedTranscriptParts(
  explicit?: number,
  env: Record<string, string | undefined> | undefined = import.meta.env as Record<string, string | undefined>,
): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 1) return Math.floor(explicit);
  const raw = env?.[MAX_LOADED_TRANSCRIPT_PARTS_ENV];
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  }
  return DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS;
}
/** Default coalescing window of visible Transcript refresh ticks (ADR-0053 §4: ≤100 ms). */
export const DEFAULT_TRANSCRIPT_REFRESH_COALESCE_MS = 100;
/** Default daemon page size (protocol `TUI_TRANSCRIPT_PARTS`); used only to split a merged tail into eviction chunks. */
export const DEFAULT_TRANSCRIPT_PAGE_PARTS = 100;

export type TranscriptPage = { parts: readonly Part[]; older?: string; newer?: string };

/** One contiguous loaded page slice; its cursors let eviction restore the direction it dropped. */
export type TranscriptChunk = {
  parts: Part[];
  /** Cursor/part id to request the page before this chunk (undefined when the chunk reaches the transcript start). */
  older?: string;
  /** Opaque newer cursor to request the page after this chunk (undefined when unknown or at the newest tail). */
  newer?: string;
};

export type TranscriptWindow = {
  chunks: TranscriptChunk[];
  /** Cursor to request the page before the window's first part; undefined at the transcript start. */
  older?: string;
  /** Opaque newer cursor for the page after the window's last part (when one is known). */
  newer?: string;
  /** Part id to reload an evicted newer chunk via an anchored page when no opaque `after` cursor exists. */
  newerAnchor?: string;
};

export type WindowNewerTarget = { kind: "cursor"; cursor: string } | { kind: "anchor"; anchor: string };

export type EvictWindowOptions = { anchorId?: string; maxParts?: number };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const sameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const ak = Object.keys(a).filter((k) => a[k] !== undefined);
  const bk = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!(k in b) || !sameValue(a[k], b[k])) return false;
  }
  return true;
};

/** Structural equality of two transcript parts (wire JSON: primitives, arrays, plain objects; undefined keys equal absent). */
export const samePart = (a: Part, b: Part): boolean => sameValue(a, b);

/** Merges `extra` into `base` by id, keeping the first position: an unchanged same-id part keeps the held object
 *  reference, a changed one is replaced, a new id is appended. Returns `base` itself when nothing changed. */
export function mergeTranscriptParts(base: readonly Part[], extra: readonly Part[]): Part[] {
  if (!extra.length) return base as Part[];
  if (!base.length) {
    markTiming(TIMING_MERGE_START);
    const copy = extra.slice();
    finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
    return copy;
  }
  const at = new Map<string, number>();
  for (let i = 0; i < base.length; i++) at.set(base[i]!.id, i);
  let out: Part[] | undefined;
  let timingStarted = false;
  const ensure = () => (out ??= base.slice());
  for (const part of extra) {
    const i = at.get(part.id);
    if (i === undefined) {
      if (!timingStarted) {
        timingStarted = true;
        markTiming(TIMING_MERGE_START);
      }
      at.set(part.id, ensure().length);
      ensure().push(part);
      continue;
    }
    const held = out ? out[i] : base[i];
    if (held && samePart(held, part)) continue;
    if (!timingStarted) {
      timingStarted = true;
      markTiming(TIMING_MERGE_START);
    }
    ensure()[i] = part;
  }
  if (timingStarted) finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
  return out ?? (base as Part[]);
}

export function createTranscriptWindow(): TranscriptWindow {
  return { chunks: [] };
}

/** Flattened parts, oldest first. One chunk returns its array directly (no copy). */
export function windowParts(win: TranscriptWindow): Part[] {
  if (!win.chunks.length) return [];
  if (win.chunks.length === 1) return win.chunks[0]!.parts;
  const out: Part[] = [];
  for (const chunk of win.chunks) for (const part of chunk.parts) out.push(part);
  return out;
}

export const windowOlder = (win: TranscriptWindow): string | undefined => win.older;
export const windowNewer = (win: TranscriptWindow): string | undefined => win.newerAnchor ?? win.newer;
export const windowNewerTarget = (win: TranscriptWindow): WindowNewerTarget | undefined =>
  win.newerAnchor !== undefined ? { kind: "anchor", anchor: win.newerAnchor } : win.newer !== undefined ? { kind: "cursor", cursor: win.newer } : undefined;

const withCursor = (older: string | undefined) => (older !== undefined ? { older } : {});

function splitChunk(chunk: TranscriptChunk, pageLimit: number): TranscriptChunk[] {
  if (chunk.parts.length <= pageLimit) return [chunk];
  const out: TranscriptChunk[] = [];
  for (let i = 0; i < chunk.parts.length; i += pageLimit) {
    const parts = chunk.parts.slice(i, i + pageLimit);
    const first = i === 0;
    const last = i + pageLimit >= chunk.parts.length;
    out.push({
      parts,
      ...withCursor(first ? chunk.older : parts[0]?.id),
      ...(last && chunk.newer !== undefined ? { newer: chunk.newer } : {}),
    });
  }
  return out;
}

/** Replaces the window with the newest page (fresh load or jump to latest): reaches the newest tail. */
export function resetTranscriptWindow(page: TranscriptPage): TranscriptWindow {
  markTiming(TIMING_RESET_START);
  const parts = page.parts.slice();
  const chunks: TranscriptChunk[] = parts.length ? [{ parts, ...withCursor(page.older) }] : [];
  const win = { chunks, ...withCursor(page.older) };
  finishTiming(TIMING_RESET, TIMING_RESET_START, TIMING_RESET_END);
  return win;
}

/** Replaces the window with an anchored page (Turn navigator jump): keeps both cursors. */
export function replaceTranscriptAnchorPage(page: TranscriptPage): TranscriptWindow {
  markTiming(TIMING_RESET_START);
  const parts = page.parts.slice();
  const chunks: TranscriptChunk[] = parts.length
    ? [{ parts, ...withCursor(page.older), ...(page.newer !== undefined ? { newer: page.newer } : {}) }]
    : [];
  const win = {
    chunks,
    ...withCursor(page.older),
    ...(page.newer !== undefined ? { newer: page.newer } : {}),
  };
  finishTiming(TIMING_RESET, TIMING_RESET_START, TIMING_RESET_END);
  return win;
}

/** Merges a newest-page reply into the held window (live `transcript.changed` merge): unchanged ids keep references,
 *  new ids append to the tail in page-sized chunks, existing page chunks stay boundaries for eviction. */
export function mergeTranscriptNewestPage(win: TranscriptWindow, page: TranscriptPage, opts: { pageLimit?: number } = {}): TranscriptWindow {
  const oldParts = windowParts(win);
  const merged = mergeTranscriptParts(oldParts, page.parts);
  let older = win.older;
  if (older === undefined && page.older !== undefined) older = page.older;
  const olderChanged = older !== win.older;
  if (merged === oldParts && !olderChanged) return win;
  if (!page.parts.length) return olderChanged ? { ...win, ...withCursor(older) } : win;
  markTiming(TIMING_MERGE_START);
  const pageLimit = opts.pageLimit ?? DEFAULT_TRANSCRIPT_PAGE_PARTS;
  const byId = new Map(merged.map((p) => [p.id, p]));
  const oldIds = new Set(oldParts.map((p) => p.id));
  const newIds: string[] = [];
  for (const part of page.parts) if (!oldIds.has(part.id)) newIds.push(part.id);
  const uniqueNew = [...new Set(newIds)];
  let chunks: TranscriptChunk[] = win.chunks.map((chunk) => ({
    ...chunk,
    parts: chunk.parts.map((p) => byId.get(p.id) ?? p),
  }));
  if (uniqueNew.length) {
    const newParts = uniqueNew.map((id) => byId.get(id)!);
    if (!chunks.length) {
      chunks = [{ parts: newParts, ...withCursor(older ?? page.older) }];
    } else {
      const last = chunks[chunks.length - 1]!;
      const grown: TranscriptChunk = { ...last, parts: [...last.parts, ...newParts] };
      const split = splitChunk(grown, pageLimit);
      chunks = [...chunks.slice(0, -1), ...split];
    }
  }
  if (older !== undefined && chunks.length) {
    const first = chunks[0]!;
    if (first.older === undefined) chunks[0] = { ...first, older };
  }
  const result = {
    chunks,
    ...withCursor(older),
    ...(win.newer !== undefined ? { newer: win.newer } : {}),
    ...(win.newerAnchor !== undefined ? { newerAnchor: win.newerAnchor } : {}),
  };
  finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
  return result;
}

/** Prepends an older-page reply: existing part references win for overlapping ids (no duplicate ids), the new page
 *  keeps its older cursor, and the following chunks' older cursor points at their own first parked id. */
export function prependTranscriptOlderPage(win: TranscriptWindow, page: TranscriptPage, opts: { pageLimit?: number } = {}): TranscriptWindow {
  markTiming(TIMING_MERGE_START);
  if (!page.parts.length) {
    const chunks = win.chunks.map((c, i) => (i === 0 && c.older !== undefined ? (({ older: _drop, ...rest }) => rest)(c) : c));
    const result = { ...win, chunks, older: undefined };
    finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
    return result;
  }
  const existing = windowParts(win);
  const held = new Map(existing.map((p) => [p.id, p]));
  const pageParts = page.parts.map((part) => {
    const previous = held.get(part.id);
    return previous && samePart(previous, part) ? previous : part;
  });
  const pageIds = new Set(pageParts.map((p) => p.id));
  const remaining: TranscriptChunk[] = [];
  for (const chunk of win.chunks) {
    const kept = chunk.parts.filter((p) => !pageIds.has(p.id));
    if (!kept.length) continue;
    remaining.push({
      ...chunk,
      parts: kept,
      older: kept[0]!.id,
    });
  }
  const pageLimit = opts.pageLimit ?? DEFAULT_TRANSCRIPT_PAGE_PARTS;
  const newChunks = splitChunk({ parts: pageParts, ...withCursor(page.older), ...(page.newer !== undefined ? { newer: page.newer } : {}) }, pageLimit);
  const chunks = [...newChunks, ...remaining];
  const result = {
    chunks,
    ...withCursor(page.older),
    ...(win.newer !== undefined ? { newer: win.newer } : {}),
    ...(win.newerAnchor !== undefined ? { newerAnchor: win.newerAnchor } : {}),
  };
  finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
  return result;
}

/** Appends a newer-page reply (after-cursor page or anchored reload of an evicted newer chunk). Overlapping ids merge
 *  without duplicates; the appended chunk carries the page's newer cursor and clears any anchored fallback. */
export function appendTranscriptNewerPage(win: TranscriptWindow, page: TranscriptPage, opts: { pageLimit?: number } = {}): TranscriptWindow {
  markTiming(TIMING_MERGE_START);
  const oldParts = windowParts(win);
  const merged = mergeTranscriptParts(oldParts, page.parts);
  if (!page.parts.length) {
    const chunks = win.chunks.map((c, i) => (i === win.chunks.length - 1 ? { ...c, newer: page.newer } : c));
    const result = {
      chunks,
      ...(win.older !== undefined ? { older: win.older } : {}),
      ...(page.newer !== undefined ? { newer: page.newer } : {}),
    };
    finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
    return result;
  }
  const byId = new Map(merged.map((p) => [p.id, p]));
  const oldIds = new Set(oldParts.map((p) => p.id));
  const chunks: TranscriptChunk[] = win.chunks.map((chunk) => ({
    ...chunk,
    parts: chunk.parts.map((p) => byId.get(p.id) ?? p),
  }));
  const newParts: Part[] = [];
  for (const part of page.parts) if (!oldIds.has(part.id)) newParts.push(byId.get(part.id) ?? part);
  const older = win.older ?? (chunks.length ? undefined : page.older);
  if (newParts.length) {
    const chunk = splitChunk(
      {
        parts: newParts,
        older: chunks.length ? newParts[0]!.id : page.older,
        ...(page.newer !== undefined ? { newer: page.newer } : {}),
      },
      opts.pageLimit ?? DEFAULT_TRANSCRIPT_PAGE_PARTS,
    );
    chunks.push(...chunk);
  }
  const result = {
    chunks,
    ...withCursor(older),
    ...(page.newer !== undefined ? { newer: page.newer } : {}),
  };
  finishTiming(TIMING_MERGE, TIMING_MERGE_START, TIMING_MERGE_END);
  return result;
}

type ChunkRange = { start: number; end: number };

function rangesOf(chunks: TranscriptChunk[]): ChunkRange[] {
  const ranges: ChunkRange[] = [];
  let at = 0;
  for (const chunk of chunks) {
    ranges.push({ start: at, end: at + chunk.parts.length });
    at += chunk.parts.length;
  }
  return ranges;
}

/** Evicts whole page chunks farthest from the viewport anchor (ties prefer the older side) until the loaded parts fit
 *  the budget, then trims inside the remaining anchor chunk if it alone still exceeds the budget. Never drops the
 *  anchor's chunk; leaves reload cursors for every direction it evicted so scrolling past the boundary refetches the
 *  page without duplicate ids. Returns `win` unchanged when already within the budget. */
export function evictTranscriptWindow(win: TranscriptWindow, opts: EvictWindowOptions = {}): TranscriptWindow {
  const maxParts = Math.max(1, Math.floor(opts.maxParts ?? DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS));
  const parts = windowParts(win);
  if (parts.length <= maxParts) return win;
  markTiming(TIMING_EVICT_START);
  let chunks = win.chunks.map((chunk) => ({ ...chunk, parts: chunk.parts }));
  let older = win.older;
  let newerAnchor = win.newerAnchor;
  let newer = win.newer;
  const total = () => chunks.reduce((n, c) => n + c.parts.length, 0);
  const anchorIndex = (id: string | undefined, all: Part[]) => {
    if (id !== undefined) {
      const at = all.findIndex((p) => p.id === id);
      if (at >= 0) return at;
    }
    return Math.max(0, all.length - 1);
  };
  while (total() > maxParts && chunks.length > 1) {
    const all = chunks.flatMap((c) => c.parts);
    const ai = anchorIndex(opts.anchorId, all);
    const ranges = rangesOf(chunks);
    const anchorChunk = ranges.findIndex((r) => ai >= r.start && ai < r.end);
    const first = 0;
    const last = chunks.length - 1;
    const dist = (ci: number) => {
      const r = ranges[ci]!;
      return ci < anchorChunk ? ai - (r.end - 1) : r.start - ai;
    };
    const canFirst = anchorChunk !== first;
    const canLast = anchorChunk !== last;
    let chosen: number;
    if (canFirst && canLast) {
      const dFirst = dist(first);
      const dLast = dist(last);
      chosen = dLast > dFirst ? last : first;
    } else if (canFirst) chosen = first;
    else if (canLast) chosen = last;
    else break;
    if (chosen === first) {
      chunks.shift();
      const next = chunks[0]!;
      const nextOlder = next.older ?? next.parts[0]?.id;
      if (nextOlder !== undefined && next.older === undefined) chunks[0] = { ...next, older: nextOlder };
      older = nextOlder;
    } else {
      const removed = chunks.pop()!;
      const lastKept = chunks[chunks.length - 1]!;
      if (lastKept.newer !== undefined) {
        newer = lastKept.newer;
        newerAnchor = undefined;
      } else {
        newer = undefined;
        if (removed.parts[0]) newerAnchor = removed.parts[0].id;
      }
    }
  }
  if (total() > maxParts && chunks.length === 1) {
    const chunk = chunks[0]!;
    const arr = chunk.parts;
    let ai = anchorIndex(opts.anchorId, arr);
    if (ai < 0) ai = arr.length - 1;
    let excess = arr.length - maxParts;
    let dropHead = 0;
    let dropTail = 0;
    while (excess > 0) {
      const headAvail = ai - dropHead;
      const tailAvail = arr.length - 1 - dropTail - ai;
      if (headAvail <= 0 && tailAvail <= 0) break;
      if (tailAvail > headAvail || headAvail <= 0) {
        dropTail++;
        excess--;
      } else {
        dropHead++;
        excess--;
      }
    }
    if (dropHead || dropTail) {
      const kept = arr.slice(dropHead, arr.length - dropTail);
      const nextChunk: TranscriptChunk = { ...chunk, parts: kept };
      if (dropHead > 0) {
        const firstId = kept[0]?.id;
        if (firstId !== undefined) nextChunk.older = firstId;
        else delete nextChunk.older;
        older = nextChunk.older;
      }
      if (dropTail > 0) {
        const droppedFirst = arr[arr.length - dropTail]?.id;
        if (droppedFirst !== undefined) newerAnchor = droppedFirst;
        newer = undefined;
        delete nextChunk.newer;
      }
      chunks = [nextChunk];
    }
  }
  const last = chunks[chunks.length - 1];
  if (last?.newer !== undefined && newerAnchor === undefined) newer = last.newer;
  const first = chunks[0];
  if (older === undefined && first && chunks.length && first.older !== undefined) older = first.older;
  const result = {
    chunks,
    ...withCursor(older),
    ...(newer !== undefined ? { newer } : {}),
    ...(newerAnchor !== undefined ? { newerAnchor } : {}),
  };
  finishTiming(TIMING_EVICT, TIMING_EVICT_START, TIMING_EVICT_END);
  return result;
}

/** Length of the shared reference prefix of two part arrays (used to extend rather than rebuild derived views). */
export function commonPartPrefixLength(a: readonly Part[], b: readonly Part[]): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}
