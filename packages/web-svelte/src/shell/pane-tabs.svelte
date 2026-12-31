<script lang="ts">
  import { paneCommand } from "@web/app-layout.ts";
  import { paneTabText, type PaneId } from "@web/layout.ts";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";
  import OverflowTabs from "./overflow-tabs.svelte";

  interface Props {
    panes: PaneId[];
    value: PaneId;
    onChange: (p: PaneId) => void;
    changes?: number;
  }
  let { panes, value, onChange }: Props = $props();
  const text = (p: string) => paneTabText(p as PaneId);
</script>

<div class="flex min-w-0 flex-1 items-center gap-1">
  <OverflowTabs
    keys={panes}
    selected={value}
    label={t("app.main.panes")}
    class="pointer-coarse:gap-2"
    menuItem={(k) => ({ onSelect: () => onChange(k as PaneId), testId: `pane-${k}`, command: paneCommand(k as PaneId) })}
  >
    {#snippet tab(p)}
      <Button size="sm" variant={p === value ? "secondary" : "ghost"} class="pointer-coarse:h-11" role="tab" aria-selected={p === value} onclick={() => onChange(p as PaneId)} data-testid={`pane-${p}`} data-pane-tab={p} data-overflow-key={p} data-command={paneCommand(p as PaneId)}>
        {text(p)}
      </Button>
    {/snippet}
    {#snippet menuLabel(k)}
      {text(k)}
    {/snippet}
  </OverflowTabs>
</div>
