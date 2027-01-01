// Pure helpers of timeline.svelte and its parts (React: App.tsx next to Timeline, PartView, CompactionDivider; pasted-text.tsx for pastedBlockId).
import type { SessionView, TimelineItem } from "@web/store.ts";

/** The result part of a tool call (`<toolUseId>:result`). */
export const resultOf = (view: SessionView, call: { toolUseId: string }) => {
  const p = view.parts.get(`${call.toolUseId}:result`);
  return p?.type === "tool_result" ? p : undefined;
};

/** Key of an item of the (signal) timeline. */
export const timelineKey = (item: TimelineItem) => (item.kind === "part" ? item.part.id : item.id);

/** A measured virtual item (tanstack's measurementsCache entries carry a monotonic `start`). */
export type TimelineMeasurement = { start: number; end?: number; size?: number };

const lastStartWhere = (measurements: readonly TimelineMeasurement[], count: number, accept: (start: number) => boolean): number => {
  let lo = 0;
  let hi = Math.min(count, measurements.length) - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const m = measurements[mid];
    if (!m) {
      hi = mid - 1;
      continue;
    }
    if (accept(m.start)) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
};

/** Last item whose measured start is strictly below `threshold` (binary search; measurements are sorted by start). */
export const lastStartBelow = (measurements: readonly TimelineMeasurement[], count: number, threshold: number): number =>
  lastStartWhere(measurements, count, (start) => start < threshold);

/** Last item whose measured start is at or above `0` and at most `top` (binary search). */
export const lastStartAtMost = (measurements: readonly TimelineMeasurement[], count: number, top: number): number =>
  lastStartWhere(measurements, count, (start) => start <= top);

/** Newest sticky item above the viewport top (`start < top - 1`), or -1. Binary search over the precomputed sticky indices
 *  and measurements instead of scanning every item on each scroll event. */
export function findStickyIndex(measurements: readonly TimelineMeasurement[], stickyIndices: readonly number[], count: number, top: number, bar: number): number {
  if (!stickyIndices.length) return -1;
  const last = lastStartBelow(measurements, count, top + bar);
  if (last < 0) return -1;
  let lo = 0;
  let hi = stickyIndices.length - 1;
  let pos = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (stickyIndices[mid]! <= last) {
      pos = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (pos < 0) return -1;
  const idx = stickyIndices[pos]!;
  const m = measurements[idx];
  return m && m.start < top - 1 ? idx : -1;
}

/** Active Turn-navigator marker index: the newest marker above `top` (or the first marker), or the last marker when pinned. */
export function findActiveMarkerIndex(measurements: readonly TimelineMeasurement[], markerIndices: readonly number[], count: number, top: number, pinned: boolean): number | undefined {
  if (!markerIndices.length) return undefined;
  if (pinned) return markerIndices[markerIndices.length - 1];
  let lo = 0;
  let hi = markerIndices.length - 1;
  let pos = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const idx = markerIndices[mid]!;
    const m = idx < count ? measurements[idx] : undefined;
    if (m && m.start <= top) {
      pos = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return pos >= 0 ? markerIndices[pos]! : markerIndices[0]!;
}

/** Index of the item at the viewport top (the first item whose start is at/below `top`), bounded to the item count. */
export function visibleAnchorIndex(measurements: readonly TimelineMeasurement[], count: number, top: number, itemCount: number): number {
  if (itemCount <= 0) return -1;
  const last = lastStartAtMost(measurements, Math.min(count, itemCount), top);
  return last < 0 ? 0 : Math.min(last, itemCount - 1);
}

// Ids of compaction summaries the user opened, kept outside the component so an item leaving the rendered window keeps its open summary (React `useExpanded`). Bounded LRU like the tool-card expanded ids.
export const COMPACTION_EXPANDED_MAX = 5000;
const expanded = new Map<string, true>();
export const isExpanded = (id: string) => {
  if (!expanded.has(id)) return false;
  const value = true;
  expanded.delete(id);
  expanded.set(id, value);
  return true;
};
export const setExpanded = (id: string, open: boolean) => {
  if (!open) {
    expanded.delete(id);
    return;
  }
  expanded.delete(id);
  expanded.set(id, true);
  while (expanded.size > COMPACTION_EXPANDED_MAX) expanded.delete(expanded.keys().next().value!);
};
