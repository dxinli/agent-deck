<script lang="ts">
  // The changed-file count and line stats: a clickable text when `onclick` is given (it selects Current changes).
  import type { Stats } from "@web/changes.ts";
  import { cn } from "@web/lib/utils";
  import { t } from "@/lib/runes/i18n.svelte";
  import StatsText from "./changes-panel-stats-text.svelte";

  let { count, stats, onclick, title, testId = "changes-summary", class: className }: { count: number; stats?: Stats; onclick?: () => void; title?: string; testId?: string; class?: string } = $props();
</script>

{#if onclick}
  <button type="button" onclick={onclick} {title} class={cn("flex min-w-0 cursor-pointer items-center gap-1.5 rounded text-left text-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", className)} data-testid={testId}>
    <span class="truncate font-medium">{t("files.changes.count", { count })}</span>
    {#if stats}<StatsText {stats} />{/if}
  </button>
{:else}
  <span class={cn("flex min-w-0 items-center gap-1.5 text-sm", className)} data-testid={testId}>
    <span class="truncate font-medium">{t("files.changes.count", { count })}</span>
    {#if stats}<StatsText {stats} />{/if}
  </span>
{/if}
