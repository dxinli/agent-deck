<script lang="ts">
  import type { Snippet } from "svelte";
  import { paneCommand } from "@web/app-layout.ts";
  import { AREA_LABEL, paneTabText, type DockArea, type PaneId } from "@web/layout.ts";
  import { Button } from "@/components/ui/button";
  import OverflowTabs from "../shell/overflow-tabs.svelte";

  /** Wide screens only (below lg the panes are in the Pane sheet). `extra`: area buttons left of the tab strip's overflow menu. */
  interface Props {
    area: DockArea;
    panes: PaneId[];
    active?: PaneId;
    changes: number;
    onSelect: (p: PaneId) => void;
    extra?: Snippet;
    /** The terminal is not a tab of this area: a `terminal` text entry at the end of the tab strip, pressed while the terminal shows. */
    terminalEntry?: { label: string; pressed: boolean; command?: string; onClick: () => void };
  }

  let { area, panes, active, changes, onSelect, extra, terminalEntry }: Props = $props();

  const keys = $derived([...panes]);
  const selected = $derived(active);
  const menuItem = (k: string) => {
    const p = k as PaneId;
    return { onSelect: () => onSelect(p), testId: `pane-${p}`, command: paneCommand(p) };
  };
</script>

{#snippet tab(k: string)}
  {@const p = k as PaneId}
  <Button
    size="sm"
    variant={p === active ? "secondary" : "ghost"}
    class="pointer-coarse:h-11"
    role="tab"
    aria-selected={p === active}
    onclick={() => onSelect(p)}
    data-testid="pane-{p}"
    data-pane-tab={p}
    data-overflow-key={p}
    data-command={paneCommand(p)}
  >
    {paneTabText(p)}
    {#if p === "changes" && changes > 0}<span class="text-muted-foreground tabular-nums">{changes}</span>{/if}
  </Button>
{/snippet}

{#snippet menuLabel(k: string)}
  {@const p = k as PaneId}
  {paneTabText(p)}
  {#if p === "changes" && changes > 0}<span class="ml-1 text-muted-foreground tabular-nums">{changes}</span>{/if}
{/snippet}

<div class="hidden items-center gap-1 border-b px-2 py-1 lg:flex">
  <OverflowTabs {keys} {selected} label={AREA_LABEL[area]} {tab} {menuLabel} {menuItem} />
  {#if terminalEntry}
    <Button
      size="sm"
      variant={terminalEntry.pressed ? "secondary" : "ghost"}
      class="pointer-coarse:h-11 shrink-0"
      aria-pressed={terminalEntry.pressed}
      onclick={terminalEntry.onClick}
      data-testid="terminal-tab"
      data-command={terminalEntry.command}
    >
      {terminalEntry.label}
    </Button>
  {/if}
  <div class="ml-auto flex shrink-0 items-center gap-1">
    {@render extra?.()}
  </div>
</div>
