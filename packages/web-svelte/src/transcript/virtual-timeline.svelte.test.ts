// @module-tag user-visible
import { createRawSnippet, flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, settle } from "@/lib/test-root.svelte.ts";
import { findActiveMarkerIndex, findStickyIndex, lastStartAtMost, lastStartBelow, visibleAnchorIndex, COMPACTION_EXPANDED_MAX, isExpanded, setExpanded } from "./timeline.ts";
import { TOOL_CARD_EXPANDED_MAX, isToolCardExpanded, setToolCardExpanded } from "./tool-card.svelte.ts";
import VirtualTimeline from "./virtual-timeline.svelte";

const measurements = (n: number, size = 80) => Array.from({ length: n }, (_, i) => ({ start: i * size, end: (i + 1) * size, size }));

describe("timeline scroll index helpers", () => {
  it("binary-searches the last measurement below / at a position", () => {
    const m = measurements(10);
    expect(lastStartBelow(m, 10, 0)).toBe(-1);
    expect(lastStartBelow(m, 10, 1)).toBe(0);
    expect(lastStartBelow(m, 10, 160)).toBe(1);
    expect(lastStartBelow(m, 10, 161)).toBe(2);
    expect(lastStartAtMost(m, 10, 160)).toBe(2);
    expect(lastStartAtMost(m, 10, -1)).toBe(-1);
    expect(lastStartBelow(m, 10, 10000)).toBe(9);
  });

  it("finds the newest sticky item above the bar (and none when the newest sticky is under the bar)", () => {
    const m = measurements(10);
    const sticky = [1, 4, 7];
    // top 90 + bar 56 = 146: last item starting under 146 is index 1 (start 80); sticky and above top-1 -> 1.
    expect(findStickyIndex(m, sticky, 10, 90, 56)).toBe(1);
    // top 70 + 56 = 126: still index 1 (80 >= top-1 69: under the bar -> none).
    expect(findStickyIndex(m, sticky, 10, 70, 56)).toBe(-1);
    // top 400 + 56 = 456: newest sticky under it is index 4 (start 320); 320 < 399 -> 4.
    expect(findStickyIndex(m, sticky, 10, 400, 56)).toBe(4);
    // top 560: newest sticky under 616 is index 7 (start 560): not < top-1 -> -1 (under the bar).
    expect(findStickyIndex(m, sticky, 10, 560, 56)).toBe(-1);
    // top 700: newest sticky under 756 is 7 (start 560 < 699) -> 7.
    expect(findStickyIndex(m, sticky, 10, 700, 56)).toBe(7);
    expect(findStickyIndex(m, [], 10, 50, 56)).toBe(-1);
  });

  it("finds the active marker by scroll position, falling back to the first marker, and the last while pinned", () => {
    const m = measurements(10);
    const markers = [1, 4, 7];
    expect(findActiveMarkerIndex(m, markers, 10, 0, true)).toBe(7);
    expect(findActiveMarkerIndex(m, markers, 10, 0, false)).toBe(1);
    expect(findActiveMarkerIndex(m, markers, 10, 100, false)).toBe(1);
    expect(findActiveMarkerIndex(m, markers, 10, 330, false)).toBe(4);
    expect(findActiveMarkerIndex(m, markers, 10, 700, false)).toBe(7);
    expect(findActiveMarkerIndex(m, [], 10, 100, false)).toBeUndefined();
  });

  it("locates the top visible item for the viewport anchor", () => {
    const m = measurements(10);
    expect(visibleAnchorIndex(m, 10, 0, 10)).toBe(0);
    expect(visibleAnchorIndex(m, 10, 170, 10)).toBe(2);
    expect(visibleAnchorIndex(m, 10, 9999, 10)).toBe(9);
    expect(visibleAnchorIndex(m, 10, 100, 0)).toBe(-1);
  });
});

describe("VirtualTimeline", () => {
  type Item = { id: string };
  const itemKey = (item: Item) => item.id;
  const renderItem = createRawSnippet((item: () => Item) => ({ render: () => `<div data-testid="row">${item().id}</div>` }));

  let app: Record<string, unknown> | undefined;
  let target: HTMLElement | undefined;
  afterEach(() => {
    if (app) unmount(app);
    app = undefined;
    target?.remove();
    target = undefined;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const mountTimeline = (props: Record<string, unknown>) => {
    target = document.body.appendChild(document.createElement("div"));
    app = mount(VirtualTimeline, {
      target,
      props: {
        items: Array.from({ length: 30 }, (_, i) => ({ id: `p${i + 1}` })),
        itemKey,
        renderItem,
        ...props,
      } as never,
    });
    flushSync();
    const log = target.querySelector<HTMLElement>('[role="log"]')!;
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 2400 });
    return { el: target, log };
  };

  it("renders the visible window rows and reports the newest item as the viewport anchor while pinned", async () => {
    const anchor = vi.fn();
    const { el, log } = mountTimeline({ onViewportAnchor: anchor });
    await settle();
    expect(el.querySelectorAll('[data-testid="row"]').length).toBeGreaterThan(0);
    // Pinned initially: the newest item is the anchor.
    expect(anchor).toHaveBeenCalledWith("p30");
    log.scrollTop = 0;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(anchor).toHaveBeenCalledWith("p1");
  });

  it("reports reach-top and reach-bottom from scroll geometry and active marker by visible position", async () => {
    const reachTop = vi.fn();
    const reachBottom = vi.fn();
    const active = vi.fn();
    const { log } = mountTimeline({
      markerKeys: new Set(["p1", "p10", "p20"]),
      onReachTop: reachTop,
      onReachBottom: reachBottom,
      onActiveMarker: active,
    });
    await settle();
    expect(active).toHaveBeenCalledWith("p20");
    reachTop.mockClear();
    reachBottom.mockClear();
    active.mockClear();
    log.scrollTop = 0;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(reachTop).toHaveBeenCalled();
    expect(active).toHaveBeenCalledWith("p1");
    expect(reachBottom).not.toHaveBeenCalled();
    // Pinned bottom: within BOTTOM_THRESHOLD, the bottom request fires; active marker returns to the newest marker.
    log.scrollTop = 2400 - 200;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(reachBottom).toHaveBeenCalled();
    expect(active).toHaveBeenCalledWith("p20");
  });
  it("restores a saved unpinned anchor once and reports bottom-follow state changes", async () => {
    const states: { anchor?: string; pinned: boolean }[] = [];
    const { log } = mountTimeline({ restore: { key: "p10", pinned: false }, onScrollStateChange: (s: { anchor?: string; pinned: boolean }) => states.push(s) });
    await settle();
    expect(log.scrollTop).toBeGreaterThan(0);
    expect(states.at(-1)).toMatchObject({ anchor: "p10", pinned: false });
    log.scrollTop = 2200;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(states.at(-1)).toMatchObject({ pinned: true });
  });

  it("keeps the visible anchor in place when an oldest prefix is evicted", async () => {
    const props = $state({
      items: Array.from({ length: 30 }, (_, i) => ({ id: `p${i + 1}` })),
      itemKey,
      renderItem,
      onViewportAnchor: vi.fn(),
    });
    target = document.body.appendChild(document.createElement("div"));
    app = mount(VirtualTimeline, { target, props: props as never });
    flushSync();
    const log = target.querySelector<HTMLElement>('[role="log"]')!;
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 2400 });
    await settle();
    log.scrollTop = 800;
    log.dispatchEvent(new Event("scroll"));
    await settle();
    expect(props.onViewportAnchor).toHaveBeenCalledWith("p10");
    // Oldest five items evicted while the user reads p10 at the viewport top: p10 moves from index 9 to 4,
    // so scrollTop follows its new start instead of jumping.
    props.items = props.items.slice(5);
    flushSync();
    await settle();
    expect(log.scrollTop).toBe(400);
  });
});

describe("bounded expanded transcript state", () => {
  it("bounds tool-card expanded ids as an LRU of about 5,000 entries", () => {
    expect(TOOL_CARD_EXPANDED_MAX).toBe(5000);
    const prefix = `tool-card-lru-${TOOL_CARD_EXPANDED_MAX}`;
    for (let i = 0; i < TOOL_CARD_EXPANDED_MAX; i++) setToolCardExpanded(`${prefix}-${i}`, true);
    expect(isToolCardExpanded(`${prefix}-0`)).toBe(true);
    setToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`, true);
    expect(isToolCardExpanded(`${prefix}-0`)).toBe(true);
    expect(isToolCardExpanded(`${prefix}-1`)).toBe(false);
    expect(isToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`)).toBe(true);
    setToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`, false);
    expect(isToolCardExpanded(`${prefix}-${TOOL_CARD_EXPANDED_MAX}`)).toBe(false);
  });

  it("bounds opened compaction summary ids as an LRU of about 5,000 entries", () => {
    expect(COMPACTION_EXPANDED_MAX).toBe(5000);
    const prefix = `compaction-lru-${COMPACTION_EXPANDED_MAX}`;
    for (let i = 0; i < COMPACTION_EXPANDED_MAX; i++) setExpanded(`compaction:${prefix}-${i}`, true);
    expect(isExpanded(`compaction:${prefix}-0`)).toBe(true);
    setExpanded(`compaction:${prefix}-${COMPACTION_EXPANDED_MAX}`, true);
    expect(isExpanded(`compaction:${prefix}-0`)).toBe(true);
    expect(isExpanded(`compaction:${prefix}-1`)).toBe(false);
    setExpanded(`compaction:${prefix}-${COMPACTION_EXPANDED_MAX}`, false);
    expect(isExpanded(`compaction:${prefix}-${COMPACTION_EXPANDED_MAX}`)).toBe(false);
  });
});
