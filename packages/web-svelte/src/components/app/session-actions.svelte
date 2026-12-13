<script lang="ts" module>
  export { ITEM, POPUP } from "@web/session-action.ts";
  export type { ActionTarget, SessionAction } from "@web/session-action.ts";
</script>

<script lang="ts">
  // Items of the session menu (React `Items`): Rename, Archive, Quick compact, ... Delete.
  import { cn } from "@web/lib/utils";
  import { ITEM, type ActionTarget, type SessionAction } from "@web/session-action.ts";
  import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
  import { MenuItem, MenuSeparator } from "@/components/ui/menu";
  import { t } from "@/lib/runes/i18n.svelte";

  let { kind, target, onAction, surface = "sidebar" }: { kind: "menu" | "context"; target: ActionTarget; onAction: (a: SessionAction) => void; /** The trigger's surface: the header menu is lifecycle only (no Rename, no Copy session ID). */ surface?: "sidebar" | "header" } = $props();
  const Item = $derived(kind === "menu" ? MenuItem : ContextMenuItem);
  const Separator = $derived(kind === "menu" ? MenuSeparator : ContextMenuSeparator);
  const reasonId = $props.id();
  const handoffReasonId = `${reasonId}-handoff`;
  const compactOff = $derived(target.compactGate === "turn" || target.compactGate === "task");
</script>

{#if surface !== "header"}
  <Item class={ITEM} disabled={!target.transcript && !target.tui} onSelect={() => onAction("rename")} data-testid="action-rename">
    {t("sidebar.action.rename")}
  </Item>
{/if}
<!-- An SDK row with a Claude transcript can be resumed into a TUI Session (the conversation, not a new one). -->
{#if target.resumable}
  <Item class={ITEM} onSelect={() => onAction("open-tui")} data-testid="action-open-tui">
    {t("sidebar.action.openTui")}
  </Item>
{/if}
<!-- GH-17: an owned terminal conversation continues in the SDK once its CLI exited; while it runs the reason is shown. -->
{#if target.handoffSdk}
  <Item
    class={cn(ITEM, target.handoffSdk.disabled && "h-auto min-h-8 flex-col items-start justify-center py-1 max-md:min-h-11")}
    disabled={target.handoffSdk.disabled}
    onSelect={() => onAction("handoff-sdk")}
    aria-describedby={target.handoffSdk.disabled ? handoffReasonId : undefined}
    data-testid="action-handoff-sdk"
  >
    {t("sidebar.action.continueInSdk")}
    {#if target.handoffSdk.disabled}
      <span id={handoffReasonId} class="text-muted-foreground text-xs" data-testid="handoff-sdk-reason">
        {target.handoffSdk.reason ?? t("sidebar.action.continueInSdkRunning")}
      </span>
    {/if}
  </Item>
{/if}
<!-- R15: Archive and Quick compact are SDK-transcript operations; a TUI row does not offer them. -->
{#if !target.tui}
  <Item class={ITEM} disabled={!target.transcript} onSelect={() => onAction(target.archived ? "unarchive" : "archive")} data-testid="action-archive">
    {t(target.archived ? "sidebar.action.unarchive" : "sidebar.action.archive")}
  </Item>
  <Item
    class={cn(ITEM, compactOff && "h-auto min-h-8 flex-col items-start justify-center py-1 max-md:min-h-11")}
    disabled={!target.transcript || compactOff}
    onSelect={() => onAction("quick-compact")}
    aria-describedby={compactOff ? reasonId : undefined}
    data-testid="action-quick-compact"
  >
    {t("app.session.quickCompact")}
    {#if compactOff}
      <span id={reasonId} class="text-muted-foreground text-xs" data-testid="quick-compact-reason">
        {t(target.compactGate === "task" ? "app.quickCompact.taskRunning" : "app.quickCompact.turnRunning")}
      </span>
    {/if}
  </Item>
{/if}
{#if surface !== "header" && target.copyId}<Separator class="-mx-1 my-1 h-px bg-border" />{/if}
{#if surface !== "header" && target.copyId}
  <Item class={ITEM} onSelect={() => onAction("copy-id")} data-testid="action-copy-id">
    {t("sidebar.action.copySessionId")}
  </Item>
{/if}
{#if target.tui?.external}
  <!-- A terminal outside claude-ui owns this conversation: read-only here, no Resume/Close. -->
{:else if target.tui?.exited}
  <Item class={ITEM} onSelect={() => onAction("restart")} data-testid="action-restart">
    {t("sidebar.action.restart")}
  </Item>
{:else if target.tui}
  <!-- A1: Close session keeps the record (exited, restartable); Delete below removes it. -->
  <Item class={ITEM} onSelect={() => onAction("close")} data-testid="action-close-session">
    {t("sidebar.action.closeSession")}
  </Item>
{/if}
{#if target.coordinator}
  <Separator class="-mx-1 my-1 h-px bg-border" />
  <Item class={ITEM} disabled={!target.coordinator.finished} onSelect={() => onAction("close-finished")} data-testid="action-close-finished">
    {t("sidebar.action.closeFinished", { count: target.coordinator.finished })}
  </Item>
  <Item class={cn(ITEM, "text-destructive")} disabled={!target.coordinator.closed} onSelect={() => onAction("remove-closed")} data-testid="action-remove-closed">
    {t("sidebar.action.removeClosed", { count: target.coordinator.closed })}
  </Item>
  {#if target.coordinator.cleanUp}
    <Item class={ITEM} onSelect={() => onAction("cleanup-workers")} data-testid="action-cleanup">
      {t("sidebar.action.cleanUpWorkers")}
    </Item>
  {/if}
{/if}
{#if target.worker}
  <Item class={ITEM} disabled={target.worker.closed} onSelect={() => onAction("close-worker")} data-testid="action-close-worker">
    {t(target.worker.closed ? "sidebar.action.closeWorkerClosed" : "sidebar.action.closeWorker")}
  </Item>
  <Item class={cn(ITEM, "text-destructive")} disabled={target.busy} onSelect={() => onAction("remove-worker")} data-testid="action-remove-worker">
    {t(target.busy ? "sidebar.action.removeWorkerFirst" : "sidebar.action.removeWorker")}
  </Item>
{:else if !target.tui?.external}
  <Separator class="-mx-1 my-1 h-px bg-border" />
  <!-- A TUI Session's Delete kills tmux, so it is offered while running too (R15). -->
  <Item class={cn(ITEM, "text-destructive")} disabled={target.busy && !target.tui} onSelect={() => onAction("delete")} data-testid="action-delete">
    {t(target.busy && !target.tui ? "sidebar.action.deleteFirst" : "sidebar.action.delete")}
  </Item>
{/if}
