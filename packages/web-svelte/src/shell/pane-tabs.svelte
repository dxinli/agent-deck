<script lang="ts" module>
  import type { PaneTabKey } from "@web/app-layout.ts";
  export type Pane = PaneTabKey;
</script>

<script lang="ts">
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import { paneCommand } from "@web/app-layout.ts";
  import { paneTabText, refreshLabel, type PaneId, type RefreshBlock } from "@web/layout.ts";
  import { Button } from "@/components/ui/button";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import OverflowTabs from "./overflow-tabs.svelte";

  /** `changes`: the changed file count, shown on the changes tab like OpenCode's "Files Changed N". */
  interface Props {
    panes: Pane[];
    value: Pane;
    onChange: (p: Pane) => void;
    changes?: number;
    /** The unified refresh: disabled (with `refreshReason`) under a session, the terminal or an addon; absent: enabled, no-op. */
    refreshDisabled?: boolean;
    refreshReason?: RefreshBlock;
    onRefresh?: () => void;
  }
  let { panes, value, onChange, changes = 0, refreshDisabled = false, refreshReason, onRefresh }: Props = $props();
  const text = (p: string) => (p === "session" ? t("app.dock.tab.session") : paneTabText(p as PaneId));
  const refreshTitle = $derived(refreshLabel(refreshDisabled ? refreshReason : undefined));
</script>

{#snippet count(p: string)}
  {#if p === "changes" && changes > 0}<span class="text-muted-foreground tabular-nums">{changes}</span>{/if}
{/snippet}

<div class="flex min-w-0 flex-1 items-center gap-1">
  <OverflowTabs
    keys={panes}
    selected={value}
    label={t("app.main.panes")}
    class="pointer-coarse:gap-2"
    menuItem={(k) => ({ onSelect: () => onChange(k as Pane), testId: `pane-${k}`, command: paneCommand(k as Pane) })}
  >
    {#snippet tab(p)}
      <Button size="sm" variant={p === value ? "secondary" : "ghost"} class="pointer-coarse:h-11" role="tab" aria-selected={p === value} onclick={() => onChange(p as Pane)} data-testid={`pane-${p}`} data-pane-tab={p} data-overflow-key={p} data-command={paneCommand(p as Pane)}>
        {text(p)}
        {@render count(p)}
      </Button>
    {/snippet}
    {#snippet menuLabel(k)}
      {text(k)}{@render count(k)}
    {/snippet}
  </OverflowTabs>
  <IconButton class="shrink-0" label={refreshTitle} disabled={refreshDisabled} onClick={() => onRefresh?.()} testId="pane-tabs-refresh">
    <RotateCwIcon />
  </IconButton>
</div>
