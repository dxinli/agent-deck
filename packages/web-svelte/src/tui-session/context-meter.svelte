<script lang="ts">
  import type { ContextUsage } from "@agent-deck/protocol";
  import { full, RING_C, RING_R, ringOffset } from "@web/context-meter-logic.ts";
  import { t } from "@/lib/runes/i18n.svelte";

  /** The shared context window meter (ring + label) of the TUI Session header and Transcript panel. When the CLI's
   *  latest usage record reports a token breakdown, the input/output/cached input/reasoning parts are listed separately
   *  in its tooltip and accessible name; they are subsets and never change the used/window totals. The caller hides the
   *  meter when there is no usage data. */
  interface Props {
    context: ContextUsage;
  }
  let { context }: Props = $props();
  const base = $derived(
    t("tui.contextMeter.title", { used: full.format(context.totalTokens), max: full.format(context.maxTokens), percent: context.percentage }),
  );
  const breakdown = $derived.by(() => {
    const b = context.breakdown;
    if (!b) return [];
    const parts: string[] = [];
    if (b.inputTokens !== undefined) parts.push(t("tui.contextMeter.input", { tokens: full.format(b.inputTokens) }));
    if (b.outputTokens !== undefined) parts.push(t("tui.contextMeter.output", { tokens: full.format(b.outputTokens) }));
    if (b.cachedInputTokens !== undefined) parts.push(t("tui.contextMeter.cachedInput", { tokens: full.format(b.cachedInputTokens) }));
    if (b.reasoningTokens !== undefined) parts.push(t("tui.contextMeter.reasoning", { tokens: full.format(b.reasoningTokens) }));
    return parts;
  });
  const summary = $derived(breakdown.length ? `${base} · ${breakdown.join(" · ")}` : base);
</script>

<span
  class="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
  data-testid="context-meter"
  data-percent={context.percentage}
  title={summary}
  aria-label={summary}>
  <svg viewBox="0 0 16 16" class="-rotate-90 size-4" aria-hidden="true">
    <circle cx="8" cy="8" r={RING_R} fill="none" stroke="var(--faint)" stroke-width="1.5" />
    <circle cx="8" cy="8" r={RING_R} fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray={RING_C} stroke-dashoffset={ringOffset(context.percentage)} />
  </svg>
  <span>{t("tui.contextMeter.label", { percent: context.percentage })}</span>
</span>