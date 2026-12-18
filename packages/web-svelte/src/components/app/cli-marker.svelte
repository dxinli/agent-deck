<script lang="ts">
  /** The small CLI marker shown on sidebar rows, tabs and session headers (GH-50). Display-only data: the label is
   *  derived from the Session's `cli` field, never by branching on a CLI name, so any CLI value renders sensibly. */
  let { cli }: { cli?: string } = $props();
  const label = $derived(cli ? cli.charAt(0).toUpperCase() + cli.slice(1) : "");
</script>

{#if label}
  <span
    class="inline-flex h-4 shrink-0 select-none items-center rounded-xs border-[0.5px] bg-muted px-1 font-[530] text-[10px] text-muted-foreground leading-none tracking-[0.02px]"
    title={label}
    data-testid="session-cli-marker"
    data-cli={cli}>{label}</span>
{/if}