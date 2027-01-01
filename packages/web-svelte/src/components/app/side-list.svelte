<script lang="ts">
  // Shared Side list (ADR-0048): this Hub and ready Configured Sides, used by the sidebar, Open project, Tool view and cross-Side copy.
  import { LOCAL_SIDE, type SideInfo } from "@agent-deck/protocol";
  import { cn } from "@web/lib/utils";
  import { sideTitle, usableSides } from "@web/side-info.ts";
  import { labels } from "@/lib/runes/labels.svelte";
  import { t } from "@/lib/runes/i18n.svelte";

  type Props = {
    sides: SideInfo[] | undefined;
    value: string;
    onChange: (id: string) => void;
    ariaLabel?: string;
    testId?: string;
    disabled?: boolean;
    class?: string;
  };
  let { sides, value, onChange, ariaLabel, testId, disabled = false, class: className }: Props = $props();
  const lbl = labels();
  // Local (Hub) is always first; the rest keep the daemon's order.
  const options = $derived.by(() => {
    const usable = usableSides(sides);
    return [...usable.filter((s) => s.id === LOCAL_SIDE), ...usable.filter((s) => s.id !== LOCAL_SIDE)];
  });
  const labelOf = (s: SideInfo) => sideTitle(s, lbl.current.sides);
  const titleOf = (s: SideInfo) => {
    const label = labelOf(s);
    const host = s.id === LOCAL_SIDE ? s.hostname : undefined;
    return host ? `${label} · ${host}` : label;
  };
  const selected = $derived(options.find((s) => s.id === value) ?? options[0]);
</script>

{#if options.length}
  <select
    class={cn("h-7 min-w-0 max-w-full cursor-pointer truncate rounded-md border bg-background px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11", className)}
    aria-label={ariaLabel ?? t("sidebar.sideSelector")}
    title={selected ? titleOf(selected) : undefined}
    {disabled}
    {value}
    onchange={(e) => onChange(e.currentTarget.value)}
    data-testid={testId}
  >
    {#each options as s (s.id)}
      <option value={s.id} title={titleOf(s)}>{labelOf(s)}</option>
    {/each}
  </select>
{/if}
