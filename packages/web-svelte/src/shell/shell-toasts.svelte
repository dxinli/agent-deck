<script lang="ts">
  // The `toasts` snippet: the update and stale notices, the toast, the recommendation, key tips and the notification cards.
  import KeyTips from "@/components/app/key-tip.svelte";
  import Toast from "@/components/app/toast.svelte";
  import NotificationStack from "@/chrome/notifications.svelte";
  import StaleToast from "@/chrome/stale-toast.svelte";
  import UpdateToast from "@/chrome/update.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const covered = $derived(app.ui.drawer || !!app.cmds.settingsOpen || !!app.cmds.shortcutsOpen || !!app.cmds.palette || !!app.cmds.quickOpen || !!app.cmds.findOpen || !!app.actions.openingProject);
</script>

{#if app.conn.update}
  {#key app.conn.updateShown}
    <UpdateToast update={app.conn.update} request={(m) => app.conn.client!.request(m)} />
  {/key}
{/if}
{#if app.conn.stale && !app.conn.update}
  <StaleToast note={app.conn.stale} onDismiss={() => app.conn.dismissStale()} />
{/if}
{#if app.ui.toast}
  {#key app.ui.toast.key}
    <Toast message={app.ui.toast.message} action={app.ui.toast.action} onClose={() => app.ui.closeToast()} />
  {/key}
{/if}
{#if app.alerts.rec}
  {#key `rec-${app.alerts.rec.key}`}
    <Toast message={app.alerts.rec.message} action={app.alerts.rec.action} onClose={() => (app.alerts.rec = undefined)} />
  {/key}
{/if}
<KeyTips
  hidden={covered || !!app.guide.guideRun}
  onAssign={(id) => {
    app.cmds.shortcutsEdit = id;
    app.cmds.shortcutsOpen = true;
  }}
  onTurnedOff={() => app.ui.setToast(t("app.main.tipsOff"))}
/>
<NotificationStack
  items={app.alerts.cardItems}
  now={app.alerts.cardsNow}
  focusTick={app.alerts.cardFocus}
  hidden={covered}
  onOpenSession={(card) => (app.ws.openFrom(card.sessionId, card.side ? { side: card.side } : undefined), app.ws.bumpScroll(card.sessionId))}
  onDismiss={(sessionId) => app.alerts.dismissCard(sessionId)}
  onOpenAll={() => app.ws.open(app.ws.activeId)}
  restoreFocus={() => app.ws.focusShownPrompt()}
/>
