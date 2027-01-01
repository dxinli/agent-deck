<script lang="ts" generics="T">
  import { tick, untrack, type Snippet } from "svelte";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import { createVirtualizer, elementScroll, measureElement, observeElementRect, type Virtualizer } from "@tanstack/svelte-virtual";
  import { markAppScroll } from "@web/scroll-rest.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { findActiveMarkerIndex, findStickyIndex, visibleAnchorIndex } from "./timeline.ts";

  /** Scrolling down to this distance from the end returns to the bottom (follow output, no scroll button). */
  const END_THRESHOLD = 80;
  /** Scrolled within this many viewports of the top, the next older page is requested. */
  const TOP_THRESHOLD = 1;
  /** Within this distance from the end, the next newer page is requested. */
  const BOTTOM_THRESHOLD = 80;
  /** Height of the sticky bar, most 2 lines on a narrow screen. */
  const BAR = 56;

  interface Props {
    items: T[];
    itemKey: (item: T) => string;
    renderItem: Snippet<[T, number]>;
    footer?: Snippet;
    reveal?: { key: string };
    /** `content`: the bar's text (a string, or a snippet for rich content). */
    sticky?: (item: T, index: number) => { label: string; content: Snippet | string } | undefined;
    onJump?: () => void;
    onReachTop?: (user?: boolean) => void;
    loadingOlder?: boolean;
    onReachBottom?: () => void;
    loadingNewer?: boolean;
    /** Item keys that are Turn navigator anchors; the active one is reported on scroll. */
    markerKeys?: ReadonlySet<string>;
    onActiveMarker?: (key: string | undefined) => void;
    /** Key of the item at the viewport top (or the newest item while pinned to the bottom), for the bounded transcript window. */
    onViewportAnchor?: (key: string | undefined) => void;
    /** Reports the current reading position (top visible anchor, or the newest item while pinned; bottom-follow state). */
    onScrollStateChange?: (state: { anchor?: string; pinned: boolean }) => void;
    /** Restores a saved reading position once: pinned follows the bottom; `{ key, pinned: false }` opens at that item. */
    restore?: { key?: string; pinned: boolean } | undefined;
    /** Item key briefly highlighted (a Turn navigator jump). */
    highlightKey?: string;
    /** A detached window has newer pages (`newer` cursor): the jump button loads them instead of scrolling the window. */
    hasNewer?: boolean;
    onJumpLatest?: () => void;
    /** Bumped to pin and scroll to the end (after loading the newest page). */
    endSeq?: number;
  }

  /**
 * Session timeline that renders only the items in or near the viewport.
   * Sticks to the bottom while at the bottom: on append, while the last item grows and when the viewport shrinks; opens at the bottom.
   * `footer` renders after the last item, not windowed (the Thinking row; pending prompts). 12px below the items, none when empty.
   * `reveal`: scrolls this item key to the top of the viewport (palette Rewind); a new object scrolls again.
   * `sticky`: items for which it returns a value pin to the top of the viewport (a button, "Go to message: <label>") once scrolled
   * above it, until the next sticky item takes over; only while scrolled up from the bottom and no on-screen keyboard is shown
   * (on a phone the bar covered most of the short viewport); activating it scrolls the item to the top and focuses it. Computed from the
   * virtualizer's measurements, so items outside the rendered window work.
   * `onReachTop`: called when scrolled within one viewport of the top (also after a commit that leaves the content short), while older pages
   * exist; the caller guards repeated calls. Prepended items keep the view in place (`anchorTo: "end"`). `loadingOlder` shows the overlay.
   * `onJump`: runs after "Jump to latest" is activated; the button turns inert at the bottom, so the caller moves the focus.
   */
  let { items, itemKey, renderItem, footer, reveal, sticky, onJump, onReachTop, loadingOlder, onReachBottom, loadingNewer, markerKeys, onActiveMarker, onViewportAnchor, onScrollStateChange, restore, highlightKey, hasNewer, onJumpLatest, endSeq }: Props = $props();

  /** A text field that opens the on-screen keyboard on a touch screen. */
  const typesText = (el: EventTarget | null) =>
    el instanceof HTMLElement &&
    (el.isContentEditable || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(button|checkbox|radio|range|submit|reset|file|color)$/.test(el.type)));

  let scrollEl = $state<HTMLDivElement>();
  let contentEl = $state<HTMLDivElement>();
  // Pinned: follows new output. Any scroll up away from the end leaves (OpenCode); scrolling down near the end returns.
  // Own state from scroll events, not the virtualizer's followOnAppend: that misses appends that arrive before the
  // scroll event of the previous follow (event log replay), and its scrollToEnd keeps re-aiming at the end for up to
  // 5 s while items get measured, pulling back a user who scrolls up.
  const initialRestore = untrack(() => restore);
  let pin = initialRestore?.pinned !== false;
  let pinned = $state(pin);
  let restoring = initialRestore?.pinned === false && !!initialRestore.key;
  let offset = 0;
  // A hidden tab (zero size) keeps its position and gets it back when shown again; hidden until the first layout.
  let hidden = true;
  let stuck = $state(-1);
  let keyboard = $state(false);
  let focusKey: string | undefined;
  // Start padding of scrollToIndex: BAR for a reveal, 0 for the sticky button (kept across the virtualizer's updates).
  let padding = 0;
  // The target of the last virtualizer scroll that the browser clamped (the DOM was not yet as tall as the new total size).
  let clamped: number | undefined;
  const setPinned = (on: boolean) => void (pinned = pin = on);

  /** `user`: caused by a scroll event (the caller may retry a failed page then, not on every layout pass). */
  const reachTop = (user = false) => {
    const el = scrollEl;
    if (!restoring && el && !hidden && el.clientHeight && el.scrollTop < el.clientHeight * TOP_THRESHOLD) onReachTop?.(user);
  };

  type V = Virtualizer<HTMLDivElement, HTMLDivElement>;
  const options = () => ({
    count: items.length,
    getScrollElement: () => scrollEl ?? null,
    estimateSize: () => 80,
    getItemKey: (i: number) => itemKey(items[i]!),
    paddingStart: 16,
    scrollPaddingStart: padding,
    // Tab from a rendered item reaches the next one.
    overscan: 8,
    // At the end (default 1px), a measured size change keeps the end in view; a user scrolled up stays where they are.
    anchorTo: "end" as const,
    // Until the first non-zero size (jsdom, a tab mounted hidden).
    initialRect: { width: 0, height: window.innerHeight },
    // A hidden tab (display: none) reports zero size: keep the last size and measurements, restore the position when shown.
    // A pinned timeline that changes size (a panel below grows: Edit content, a question, the prompt box) stays at the
    // bottom (GH-99): a shorter viewport fires no scroll event and, with the same items in view, no update.
    observeElementRect: (inst: V, cb: (rect: { width: number; height: number }) => void) =>
      observeElementRect(inst, (rect) => {
        if (!rect.height) return void (hidden = true);
        cb(rect);
        const el = inst.scrollElement as HTMLElement;
        if (hidden) {
          hidden = false;
          el.scrollTop = pin ? el.scrollHeight : offset;
          markAppScroll(el);
        } else if (pin) {
          el.scrollTop = el.scrollHeight;
          offset = el.scrollTop;
          markAppScroll(el);
        }
      }),
    // The virtualizer's own scrolls (reveal, sticky button, Jump to latest, keeping the end in view) are the app's, not the user's.
    scrollToFn: (to: number, opts: { adjustments?: number; behavior?: ScrollBehavior }, inst: V) => {
      elementScroll(to, opts, inst);
      const el = inst.scrollElement;
      if (el) {
        const animated = opts.behavior === "smooth";
        const target = to + (opts.adjustments ?? 0);
        clamped = !animated && el.scrollTop < target - 1 ? target : undefined;
        markAppScroll(el, animated ? Math.min(to + (opts.adjustments ?? 0), el.scrollHeight - el.clientHeight) : el.scrollTop, animated);
        // Its offset is the one it last saw: while the viewport shrinks (the follow below clamped to a short end, no scroll event yet) it
        // aims at the top, the scroll event then reads "scrolled up" and unpins. A pinned timeline goes back to the end at once.
        if (!animated) follow();
      }
    },
    measureElement: (el: HTMLDivElement, entry: ResizeObserverEntry | undefined, inst: V) =>
      inst.scrollElement?.clientHeight ? measureElement(el, entry, inst) : (inst.itemSizeCache.get(inst.options.getItemKey(inst.indexFromElement(el))) ?? inst.options.estimateSize(0)),
  });

  const store = createVirtualizer<HTMLDivElement, HTMLDivElement>(untrack(options) as never);
  let v: V & { setOptions: (o: object) => void };
  // Bumped on every update of the virtualizer (range or measurements): what the template and the layout effects below follow.
  let rev = $state(0);
  const unsubscribe = store.subscribe((inst) => {
    v = inst as never;
    rev++;
  });
  $effect(() => unsubscribe);
  $effect.pre(() => {
    const o = options();
    untrack(() => v.setOptions(o));
  });
  // svelte-virtual writes the scroll that keeps the view in place after items were prepended while the DOM still has the old total height (React:
  // after the commit): the browser clamps it. Once the DOM has the new height, the clamped write is made again.
  $effect(() => {
    void [rev, items.length];
    untrack(() => {
      const el = scrollEl;
      const target = clamped;
      clamped = undefined;
      if (el && target !== undefined && !pin && el.scrollTop < target - 1) {
        el.scrollTop = target;
        markAppScroll(el);
      }
    });
  });
  const rows = $derived.by(() => {
    void rev;
    return v.getVirtualItems();
  });
  const total = $derived.by(() => {
    void rev;
    return v.getTotalSize();
  });

  // The last sticky item whose top is above the viewport top (-1: none). Sticky indices are computed once per items/
  // sticky change; each scroll event binary-searches the measurements instead of scanning every item.
  const stickyIndices = $derived.by(() => {
    if (!sticky) return [] as number[];
    const out: number[] = [];
    for (let i = 0; i < items.length; i++) if (sticky(items[i]!, i)) out.push(i);
    return out;
  });
  const markerIndices = $derived.by(() => {
    if (!markerKeys?.size) return [] as number[];
    const out: number[] = [];
    for (let i = 0; i < items.length; i++) if (markerKeys.has(itemKey(items[i]!))) out.push(i);
    return out;
  });
  const updateStuck = () => {
    const top = scrollEl!.scrollTop;
    if (!sticky || !stickyIndices.length) return void (stuck = -1);
    const count = Math.min(items.length, v.measurementsCache.length);
    stuck = findStickyIndex(v.measurementsCache, stickyIndices, count, top, BAR);
  };

  const reachBottom = () => {
    const el = scrollEl;
    if (!el || hidden || !el.clientHeight || !onReachBottom || loadingNewer) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop <= BOTTOM_THRESHOLD) onReachBottom();
  };

  let lastActiveMarker: string | undefined;
  const reportActive = () => {
    if (!onActiveMarker) return;
    if (!v?.measurementsCache) return;
    let found: string | undefined;
    if (markerIndices.length && items.length) {
      const idx = findActiveMarkerIndex(v.measurementsCache, markerIndices, Math.min(items.length, v.measurementsCache.length), (scrollEl?.scrollTop ?? 0) + 24, pinned);
      if (idx !== undefined && items[idx]) found = itemKey(items[idx]!);
    }
    if (found !== lastActiveMarker) {
      lastActiveMarker = found;
      onActiveMarker(found);
    }
  };

  let lastViewportAnchor: string | undefined;
  let lastReportedPinned: boolean | undefined;
  let lastAnchorKeyForLayout: string | undefined;
  let lastAnchorDelta = 0;
  const reportAnchor = () => {
    if (restoring || (!onViewportAnchor && !onScrollStateChange) || !v?.measurementsCache || !items.length) return;
    const top = scrollEl?.scrollTop ?? 0;
    const idx = pinned ? items.length - 1 : visibleAnchorIndex(v.measurementsCache, Math.min(items.length, v.measurementsCache.length), top, items.length);
    const key = idx >= 0 && items[idx] ? itemKey(items[idx]!) : undefined;
    const m = idx >= 0 ? v.measurementsCache[idx] : undefined;
    lastAnchorKeyForLayout = key;
    lastAnchorDelta = !pinned && m ? top - m.start : 0;
    if (key !== lastViewportAnchor || pinned !== lastReportedPinned) {
      const anchorChanged = key !== lastViewportAnchor;
      lastViewportAnchor = key;
      lastReportedPinned = pinned;
      if (anchorChanged) onViewportAnchor?.(key);
      onScrollStateChange?.({ ...(key !== undefined && { anchor: key }), pinned });
    }
  };
  // Evicting oldest pages removes a prefix above the viewport: keep the visible anchor item at the same visual offset
  // (pinned timelines follow the bottom through the existing follow effect).
  let previousLayoutItems: T[] | undefined;
  let previousFirstKey: string | undefined;
  let previousCount = 0;
  $effect(() => {
    const current = items;
    if (current === previousLayoutItems) return;
    untrack(() => {
      const firstKey = current.length ? itemKey(current[0]!) : undefined;
      if (
        previousLayoutItems !== undefined &&
        current.length < previousCount &&
        !pin &&
        firstKey !== previousFirstKey &&
        lastAnchorKeyForLayout !== undefined &&
        v?.measurementsCache
      ) {
        const idx = current.findIndex((it) => itemKey(it) === lastAnchorKeyForLayout);
        const m = idx >= 0 ? v.measurementsCache[idx] : undefined;
        const el = scrollEl;
        if (m && el) {
          const target = Math.max(0, m.start + lastAnchorDelta);
          if (Math.abs(el.scrollTop - target) > 1) {
            el.scrollTop = target;
            offset = el.scrollTop;
            markAppScroll(el);
          }
        }
      }
      previousLayoutItems = current;
      previousFirstKey = firstKey;
      previousCount = current.length;
    });
  });

  // The scroll listener and the on-screen keyboard (React useLayoutEffect on mount and useTouchKeyboard).
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    const onScroll = () => {
      if (!el.clientHeight) return;
      const top = el.scrollTop;
      updateStuck();
      reachTop(true);
      reachBottom();
      reportActive();
      reportAnchor();
      const dist = el.scrollHeight - el.clientHeight - top;
      const next = dist <= 1 || (top >= offset && (pin || dist <= END_THRESHOLD));
      offset = top;
      if (next !== pin) setPinned(next);
    };
    // Capture: before the virtualizer's own listener, whose synchronous update runs the follow effect below.
    el.addEventListener("scroll", onScroll, { capture: true, passive: true });
    hidden = false;
    return () => {
      el.removeEventListener("scroll", onScroll, { capture: true });
      hidden = true;
    };
  });
  $effect(() => {
    const touch = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;
    // Deferred: focus can move while Svelte evaluates a template or derived (a mount autofocus), where a state write throws state_unsafe_mutation.
    let seq = 0;
    const set = (next: () => boolean) => {
      const mine = ++seq;
      queueMicrotask(() => {
        if (mine === seq) keyboard = next();
      });
    };
    const onIn = (e: FocusEvent) => {
      const on = touch() && typesText(e.target);
      set(() => on);
    };
    const onOut = (e: FocusEvent) => {
      const on = touch() && typesText(e.relatedTarget);
      set(() => on);
    };
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => {
      document.removeEventListener("focusin", onIn);
      document.removeEventListener("focusout", onOut);
    };
  });

  // Follows output after every update while pinned: opening (remount = "open at the bottom"), appended items, a growing
  // last item, the Thinking row.
  const follow = () => {
    const el = scrollEl;
    if (!el || !pin || hidden || !el.clientHeight) return;
    el.scrollTop = el.scrollHeight;
    // A user scroll up before this scroll's event still compares with the followed position.
    offset = el.scrollTop;
    markAppScroll(el);
  };
  $effect(() => {
    void [rev, items.length, scrollEl];
    follow();
  });
  // The footer (Thinking row, pending prompts) is not windowed: its size changes follow through the content box.
  $effect(() => {
    const el = contentEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => follow());
    ro.observe(el);
    return () => ro.disconnect();
  });
  // A page that did not fill the screen (or a short session) asks for the next one at once.
  $effect(() => {
    void [rev, items.length, scrollEl];
    if (onReachTop) untrack(() => reachTop());
  });
  $effect(() => {
    void [rev, items, scrollEl, pinned, markerKeys];
    untrack(() => {
      if (!scrollEl) return;
      if (!hidden) {
        reachBottom();
        reportActive();
      }
      reportAnchor();
    });
  });
  $effect(() => {
    const seq = endSeq;
    if (!seq) return;
    untrack(() => {
      setPinned(true);
      v.scrollToEnd({ behavior: "auto" });
    });
  });
  // After every update: new items or measurements change what is stuck; a clicked sticky item gets the focus once rendered.
  $effect(() => {
    void [rev, items, scrollEl];
    untrack(() => {
      if (!scrollEl) return;
      if (!hidden) updateStuck();
      if (focusKey === undefined) return;
      const row = scrollEl.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"]`);
      if (row) {
        focusKey = undefined;
        row.focus({ preventScroll: true });
      }
    });
  });
  $effect(() => {
    const r = reveal;
    untrack(() => {
      const i = r ? items.findIndex((item) => itemKey(item) === r.key) : -1;
      if (i < 0) return;
      // Unpinned first: on a freshly opened session still replaying, the follow effect would take it back to the end.
      if (pin) setPinned(false);
      // The item lands below the sticky "step N" bar; the sticky button's own jump (below) puts its item at the very top.
      padding = sticky ? BAR : 0;
      v.options.scrollPaddingStart = padding;
      // On mount the virtualizer reads the scroll element after Svelte's next tick (svelte-virtual): scroll then.
      const go = () => reveal === r && v.scrollToIndex(i, { align: "start" });
      if (v.scrollElement) go();
      else void tick().then(go);
    });
  });
  // Restores a saved reading position once (after /tools or a view remount): unpinned opens at the saved top item;
  // pinned keeps bottom-follow semantics. Scroll reporting waits until the restore scroll has settled.
  let restoredFor: unknown;
  $effect(() => {
    const r = restore;
    if (!r || r === restoredFor) return;
    untrack(() => {
      restoredFor = r;
      if (r.pinned !== false) {
        setPinned(true);
        return;
      }
      if (!r.key) return;
      setPinned(false);
      restoring = true;
      const go = () => {
        if (restoredFor !== r || !v) return false;
        const i = items.findIndex((item) => itemKey(item) === r.key);
        if (i < 0) {
          restoring = false;
          return false;
        }
        padding = 0;
        v.options.scrollPaddingStart = 0;
        const el = scrollEl;
        const m = v.measurementsCache?.[i];
        if (el && m) {
          el.scrollTop = Math.max(0, m.start);
          offset = el.scrollTop;
          markAppScroll(el);
        } else v.scrollToIndex(i, { align: "start" });
        void tick().then(() => {
          if (restoredFor !== r) return;
          restoring = false;
          untrack(() => reportAnchor());
        });
        return true;
      };
      if (v?.scrollElement && go()) return;
      void tick().then(go);
    });
  });

  const stickyItem = $derived(!pinned && !keyboard && stuck >= 0 && stuck < items.length ? sticky?.(items[stuck]!, stuck) : undefined);
  const measure = (node: HTMLDivElement) => {
    // Untracked: the options read `items` (the item key), which must not measure every row again whenever the items change (React: a ref callback runs once).
    untrack(() => v.measureElement(node));
    return () => queueMicrotask(() => v.measureElement(null));
  };
</script>

<div class="relative flex min-h-0 flex-1 flex-col">
  <div bind:this={scrollEl} role="log" class="min-h-0 flex-1 overflow-y-auto no-scrollbar [overflow-anchor:none]">
    <div bind:this={contentEl} class="timeline mx-auto w-full max-w-[800px] px-4 pb-4 2xl:max-w-[1000px]">
      <div class="relative w-full" style="height: {total}px">
        {#each rows as row (row.key)}
          <!-- pt-3: the 12px gap between items, inside the measured box. -->
          <div
            data-index={row.index}
            data-key={row.key}
            tabindex="-1"
            {@attach measure}
            class="absolute inset-x-0 top-0 flex flex-col outline-none {row.index ? 'pt-3' : ''} {row.key === highlightKey ? 'rounded-lg bg-accent/50 transition-colors duration-500 motion-reduce:transition-none' : ''}"
            style="transform: translateY({row.start}px)"
          >
            {#if items[row.index] !== undefined}{@render renderItem(items[row.index]!, row.index)}{/if}
          </div>
        {/each}
      </div>
      {#if footer}<div class={items.length ? "mt-3" : ""}>{@render footer()}</div>{/if}
    </div>
  </div>
  {#if loadingOlder}
    <div role="status" aria-live="polite" data-testid="loading-older" class="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center">
      <span class="inline-flex items-center gap-1.5 rounded-full bg-background/90 px-3 py-1 text-muted-foreground text-xs shadow-raised ring-[0.5px] ring-foreground/15">
        <LoaderCircleIcon aria-hidden="true" class="size-4 animate-spin motion-reduce:animate-none" />
        {t("session.timeline.loadingEarlier")}
      </span>
    </div>
  {/if}
  {#if loadingNewer}
    <div role="status" aria-live="polite" data-testid="loading-newer" class="pointer-events-none absolute inset-x-0 bottom-20 z-20 flex justify-center">
      <span class="inline-flex items-center gap-1.5 rounded-full bg-background/90 px-3 py-1 text-muted-foreground text-xs shadow-raised ring-[0.5px] ring-foreground/15">
        <LoaderCircleIcon aria-hidden="true" class="size-4 animate-spin motion-reduce:animate-none" />
        {t("session.timeline.loadingNewer")}
      </span>
    </div>
  {/if}
  {#if stickyItem}
    <div class="pointer-events-none absolute inset-x-0 top-0 z-10">
      <div class="mx-auto w-full max-w-[800px] px-4 2xl:max-w-[1000px]">
        <button
          type="button"
          aria-label={t("session.timeline.goToMessage", { text: stickyItem.label.slice(0, 100) })}
          data-testid="sticky-message"
          class="pointer-events-auto block w-full cursor-pointer rounded-b-lg bg-background px-3 py-2 text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-info max-md:min-h-11 pointer-coarse:min-h-11"
          onclick={() => {
            focusKey = String(v.measurementsCache[stuck]!.key);
            padding = v.options.scrollPaddingStart = 0;
            v.scrollToIndex(stuck, { align: "start" });
          }}
        >
          <span class="line-clamp-1 max-md:line-clamp-2">
            {#if typeof stickyItem.content === "string"}{stickyItem.content}{:else}{@render stickyItem.content()}{/if}
          </span>
        </button>
        <!-- Fade under the bar (VS Code extension stickyHeader). -->
        <div aria-hidden="true" class="h-4 bg-gradient-to-b from-background to-transparent"></div>
      </div>
    </div>
  {/if}
  <!-- OpenCode "Jump to latest": 32x28 raised button 32px above the bottom (44px on touch screens), fades and scales in. -->
  <button
    type="button"
    aria-label={t("session.timeline.jumpLatest")}
    title={t("session.timeline.jumpLatest")}
    data-testid="scroll-to-bottom"
    data-part="scroll-to-bottom"
    inert={!hasNewer && pinned}
    class="absolute bottom-8 left-1/2 z-10 flex h-7 w-8 -translate-x-1/2 cursor-pointer items-center justify-center rounded-lg bg-background/90 text-foreground shadow-raised ring-[0.5px] ring-foreground/15 outline-none backdrop-blur-[2px] transition-[opacity,scale,translate] duration-200 ease-out hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-info motion-reduce:transition-none pointer-coarse:size-11 {!hasNewer && pinned ? 'pointer-events-none translate-y-2 scale-[0.8] opacity-0' : ''}"
    onclick={() => {
      if (hasNewer) {
        onJumpLatest?.();
        return;
      }
      v.scrollToEnd({ behavior: matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      onJump?.();
    }}
  >
    <ArrowDownIcon aria-hidden="true" class="size-4" />
  </button>
</div>
