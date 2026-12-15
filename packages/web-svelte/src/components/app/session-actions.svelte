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

  let { kind, target, onAction, surface = "sidebar" }: { kind: "menu" | "context"; target: ActionTarget; onAction: (a: SessionAction) => void; /** The trigger's surface: the session header menus own handoff; the sidebar menu never does. */ surface?: "sidebar" | "header" | "sdk-header" } = $props();
  const Item = $derived(kind === "menu" ? MenuItem : ContextMenuItem);
  const Separator = $derived(kind === "menu" ? MenuSeparator : ContextMenuSeparator);
  const reasonId = $props.id();
  const handoffReasonId = `${reasonId}-handoff`;
  const openTuiReasonId = `${reasonId}-open-tui`;
  const compactOff = $derived(target.compactGate === "turn" || target.compactGate === "task");
</script>

{#if surface === "sdk-header"}
  <!-- GH-37: the SDK Session's header menu owns only Continue in TUI; lifecycle actions stay in the sidebar row menu. -->
  {#if target.resumable}
    <Item
      class={cn(ITEM, target.busy && "h-auto min-h-8 flex-col items-start justify-center py-1 max-md:min-h-11")}
      disabled={target.busy}
      onSelect={() => onAction("open-tui")}
      aria-describedby={target.busy ? openTuiReasonId : undefined}
      data-testid="action-open-tui"
    >
      {t("sidebar.action.openTui")}
      {#if target.busy}
        <span id={openTuiReasonId} class="text-muted-foreground text-xs" data-testid="open-tui-reason">
          {t("sidebar.action.openTuiBusy")}
        </span>
      {/if}
    </Item>
  {/if}
{:else}
{#if surface === "sidebar"}
  <Item class={ITEM} disabled={!target.transcript && !target.tui} onSelect={() => onAction("rename")} data-testid="action-rename">
    {t("sidebar.action.rename")}
  </Item>
{/if}
<!-- GH-17: the TUI header menu owns Continue in SDK, disabled with the reason until its CLI exited. -->
{#if surface === "header" && target.handoffSdk}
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
{#if surface === "sidebar" && target.copyId}<Separator class="-mx-1 my-1 h-px bg-border" />{/if}
{#if surface === "sidebar" && target.copyId}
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
{/if}
