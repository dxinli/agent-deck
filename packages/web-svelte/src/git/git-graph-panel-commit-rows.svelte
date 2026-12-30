<script lang="ts">
  // The virtualized rows of the commit list. Owns the virtualizer: a scroll updates this component only, not the Graph panel (toolbar, branch popup, dialogs).
  // `scroller`: the scrolling element (read lazily, it mounts after this component). `bind:this` gives `scrollToIndex`.
  import type { GitCommit } from "@agent-deck/protocol";
  import type { GraphRow } from "@web/git-graph.ts";
  import { createVirtualizer, observeElementRect } from "@tanstack/svelte-virtual";
  import { untrack } from "svelte";
  import { get } from "svelte/store";
  import CommitRow from "./git-graph-panel-commit-row.svelte";

  type Props = { scroller: () => HTMLDivElement | undefined; commits: GitCommit[]; rows: GraphRow[]; selected?: string; filtered: boolean; h: number; more: boolean; canLoad: boolean; onLoadMore: () => void; onPick: (hash: string) => void; /** How close to the end the visible rows must be to load the next page (default 20). */ loadAt?: number; /** Initial viewport height before the ResizeObserver reports (default window.innerHeight). */ initialHeight?: number };
  let { scroller, commits, rows, selected, filtered, h, more, canLoad, onLoadMore, onPick, loadAt = 20, initialHeight }: Props = $props();

  const v = createVirtualizer<HTMLDivElement, Element>({
    count: untrack(() => rows.length),
    getScrollElement: () => scroller() ?? null,
    estimateSize: () => untrack(() => h),
    overscan: 10,
    initialRect: { width: 0, height: untrack(() => initialHeight ?? window.innerHeight) },
    // Zero size (jsdom, a hidden tab) keeps the last size.
    observeElementRect: (inst, cb) => observeElementRect(inst, (r) => void (r.height && cb(r))),
  });
  $effect(() => {
    const count = rows.length;
    const size = h;
    const inst = get(v);
    inst.setOptions({ count, estimateSize: () => size });
    inst.measure();
  });
  export const scrollToIndex = (i: number) => get(v).scrollToIndex(i, { align: "auto" });
  const items = $derived($v.getVirtualItems());
  const last = $derived(items.at(-1)?.index ?? -1);
  $effect(() => {
    if (canLoad && rows.length > 0 && last >= rows.length - loadAt) untrack(onLoadMore);
  });
</script>

<div class="relative w-full" style="height: {$v.getTotalSize()}px">
  {#each items as it (commits[it.index]?.hash ?? it.key)}
    {@const c = commits[it.index]}
    {#if c}
      <CommitRow {c} row={rows[it.index]!} start={it.start} on={c.hash === selected} {filtered} {h} setsize={more ? -1 : commits.length} posinset={it.index + 1} {onPick} />
    {/if}
  {/each}
</div>
