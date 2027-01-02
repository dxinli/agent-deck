<script lang="ts" module>
  export { ITEM, POPUP } from "@web/session-action.ts";
  export type { ActionTarget, SessionAction } from "@web/session-action.ts";
</script>

<script lang="ts">
  // Items of the session menu: Rename, Copy session ID, Resume / Close session, Delete; an external terminal conversation
  // is read-only while held by its terminal, and once exited resumes and deletes like a TUI Session.
  import { cn } from "@web/lib/utils";
  import { ITEM, type ActionTarget, type SessionAction } from "@web/session-action.ts";
  import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
  import { MenuItem, MenuSeparator } from "@/components/ui/menu";
  import { t } from "@/lib/runes/i18n.svelte";

  let { kind, target, onAction, onHandoff, surface = "sidebar" }: { kind: "menu" | "context"; target: ActionTarget; onAction: (a: SessionAction) => void; onHandoff?: () => void; /** The trigger's surface: a session header hides Rename and Copy session ID. */ surface?: "sidebar" | "header" } = $props();
  const Item = $derived(kind === "menu" ? MenuItem : ContextMenuItem);
  const Separator = $derived(kind === "menu" ? MenuSeparator : ContextMenuSeparator);
  const sidebar = $derived(surface === "sidebar");
</script>

{#if surface === "header" && onHandoff && !target.exited}
  <!-- Session-level Handoff (ADR-0055): only in the pane's own header menu, never in the sidebar row menu. -->
  <Item class={ITEM} onSelect={() => onHandoff?.()} data-testid="action-handoff">
    {t("handoff.menu")}
  </Item>
  <Separator class="-mx-1 my-1 h-px bg-border" />
{/if}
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
    <!-- The outside terminal exited: the conversation is free to resume into a TUI Session (an external row has no
         record to restart; the shell maps the same Resume action to adoption). -->
    <Item class={ITEM} onSelect={() => onAction("restart")} data-testid="action-restart">
      {t("sidebar.action.restart")}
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
{#if !target.external || target.exited}
  <Separator class="-mx-1 my-1 h-px bg-border" />
  <!-- A TUI Session's Delete closes/kills tmux, so it is offered while running too (R15); an external conversation is
       deleted only once its terminal exited (while held it stays read-only). -->
  <Item class={cn(ITEM, "text-destructive")} onSelect={() => onAction("delete")} data-testid="action-delete">
    {t("sidebar.action.delete")}
  </Item>
{/if}