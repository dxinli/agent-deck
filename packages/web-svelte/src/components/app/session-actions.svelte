<script lang="ts" module>
  export { ITEM, POPUP } from "@web/session-action.ts";
  export type { ActionTarget, SessionAction } from "@web/session-action.ts";
</script>

<script lang="ts">
  // Items of the session menu (TUI-only): Rename, Copy session ID, Resume / Close session, Delete; an external terminal
  // conversation is read-only and offers Continue in TUI once its terminal exited.
  import { cn } from "@web/lib/utils";
  import { ITEM, type ActionTarget, type SessionAction } from "@web/session-action.ts";
  import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
  import { MenuItem, MenuSeparator } from "@/components/ui/menu";
  import { t } from "@/lib/runes/i18n.svelte";

  let { kind, target, onAction, surface = "sidebar" }: { kind: "menu" | "context"; target: ActionTarget; onAction: (a: SessionAction) => void; /** The trigger's surface: a session header hides Rename and Copy session ID. */ surface?: "sidebar" | "header" } = $props();
  const Item = $derived(kind === "menu" ? MenuItem : ContextMenuItem);
  const Separator = $derived(kind === "menu" ? MenuSeparator : ContextMenuSeparator);
  const sidebar = $derived(surface === "sidebar");
</script>

{#if sidebar && !target.external}
  <Item class={ITEM} onSelect={() => onAction("rename")} data-testid="action-rename">
    {t("sidebar.action.rename")}
  </Item>
{/if}
{#if sidebar && target.copyId}
  {#if !target.external}<Separator class="-mx-1 my-1 h-px bg-border" />{/if}
  <Item class={ITEM} onSelect={() => onAction("copy-id")} data-testid="action-copy-id">
    {t("sidebar.action.copySessionId")}
  </Item>
{/if}
{#if target.external}
  {#if target.exited && target.canContinue !== false}
    <!-- The outside terminal has exited: the conversation is free to adopt into a TUI Session. -->
    <Item class={ITEM} onSelect={() => onAction("open-tui")} data-testid="action-open-tui">
      {t("sidebar.action.openTui")}
    </Item>
  {/if}
{:else if target.exited}
  <Item class={ITEM} onSelect={() => onAction("restart")} data-testid="action-restart">
    {t("sidebar.action.restart")}
  </Item>
{:else}
  <!-- A1: Close session keeps the record (exited, restartable); Delete below removes it. -->
  <Item class={ITEM} onSelect={() => onAction("close")} data-testid="action-close-session">
    {t("sidebar.action.closeSession")}
  </Item>
{/if}
{#if !target.external}
  <Separator class="-mx-1 my-1 h-px bg-border" />
  <!-- A TUI Session's Delete kills tmux, so it is offered while running too (R15). -->
  <Item class={cn(ITEM, "text-destructive")} onSelect={() => onAction("delete")} data-testid="action-delete">
    {t("sidebar.action.delete")}
  </Item>
{/if}