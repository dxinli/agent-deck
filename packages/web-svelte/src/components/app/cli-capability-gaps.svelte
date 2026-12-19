<script lang="ts">
  // Capability gaps of a CLI (GH-54): the Claude-only features this CLI's adapter support table marks unsupported, with
  // the reason the daemon sent. Visibility reads capability flags only; the CLI label is data.
  import type { CliCapabilities, CliCapabilityKey, CliName } from "@claude-ui/protocol";
  import { gapsOf } from "@web/cli-capabilities.ts";
  import type { Key } from "@web/i18n.ts";
  import { t } from "@/lib/runes/i18n.svelte";

  interface Props {
    /** The CLI the shown Session / draft runs on; its label appears in the heading. */
    cli: CliName;
    capabilities: CliCapabilities | undefined;
    /** Which gaps to list; default every unsupported capability of the table. */
    only?: readonly CliCapabilityKey[];
    /** `compact`: a small inline disclosure (session header) instead of the full note. */
    compact?: boolean;
  }
  let { cli, capabilities, only, compact = false }: Props = $props();

  const cliLabel = $derived(t(`tui.cli.${cli}` as Key));
  const gaps = $derived(gapsOf(capabilities).filter((g) => !only || only.includes(g.key)));
  const featureName = (key: CliCapabilityKey) => {
    const k = `tui.capabilityGap.${key}` as Key;
    return t(k) || t("tui.capabilityGapGeneric");
  };
</script>

{#if gaps.length}
  {#if compact}
    <details class="relative shrink-0" data-testid="cli-gaps" data-cli={cli}>
      <summary class="cursor-pointer list-none rounded border px-2 py-1 text-muted-foreground text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        {t("tui.capabilityGaps", { cli: cliLabel })}
      </summary>
      <ul class="absolute right-0 z-30 mt-1 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-1 rounded-md border bg-popover p-2 text-xs text-popover-foreground shadow-floating">
        {#each gaps as g (g.key)}
          <li data-testid="cli-gap-{g.key}">
            <span class="font-medium text-foreground">{featureName(g.key)}</span>
            <span class="block text-muted-foreground">{g.reason}</span>
          </li>
        {/each}
      </ul>
    </details>
  {:else}
    <details class="group rounded-md border border-border bg-muted/40 px-3 py-2 text-xs" data-testid="cli-gaps" data-cli={cli}>
      <summary class="cursor-pointer select-none font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">{t("tui.capabilityGaps", { cli: cliLabel })}</summary>
      <ul class="mt-1 flex flex-col gap-0.5 text-muted-foreground">
        {#each gaps as g (g.key)}
          <li data-testid="cli-gap-{g.key}">
            <span class="text-foreground">{featureName(g.key)}</span> — {g.reason}
          </li>
        {/each}
      </ul>
    </details>
  {/if}
{/if}
