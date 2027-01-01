<script lang="ts">
  // Shared Side list (ADR-0048): this Hub and ready Configured Sides in one flat list, used by the sidebar, Tool view and cross-Side copy.
  import { LOCAL_SIDE, type SideInfo } from "@agent-deck/protocol";
  import { cn } from "@web/lib/utils";
  import { sideTitle, usableSides } from "@web/side-info.ts";
  import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
  const options = $derived(usableSides(sides));
  const labelOf = (s: SideInfo) => sideTitle(s, lbl.current.sides);
  const titleOf = (s: SideInfo) => {
    const label = labelOf(s);
    const host = s.id === LOCAL_SIDE ? s.hostname : undefined;
    return host ? `${label} · ${host}` : label;
  };
  const selected = $derived(options.find((s) => s.id === value) ?? options[0]);
  const items = $derived(options.map((s) => ({ value: s.id, label: labelOf(s) })));
</script>

{#if options.length}
  <Select value={selected?.id ?? ""} {items} onValueChange={(v) => v && onChange(v)} {disabled}>
    <SelectTrigger
      size="sm"
      class={cn("min-w-0 px-2 text-xs max-md:h-11!", className)}
      aria-label={ariaLabel ?? t("sidebar.sideSelector")}
      title={selected ? titleOf(selected) : undefined}
      data-testid={testId}
    >
      <SelectValue />
    </SelectTrigger>
    <SelectContent side="bottom" align="start" alignItemWithTrigger={false} class="min-w-36 max-w-[min(20rem,calc(100vw-2rem))] p-0.5">
      {#each options as s (s.id)}
        <SelectItem
          value={s.id}
          label={labelOf(s)}
          class="min-h-7 py-1 text-xs max-md:min-h-11"
          data-testid={testId ? `${testId}-option` : undefined}
          data-side={s.id}
        >
          {labelOf(s)}
        </SelectItem>
      {/each}
    </SelectContent>
  </Select>
{/if}
