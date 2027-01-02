<script lang="ts">
  // One TUI Session tab's pane: the terminal (no SDK view, ADR-0011).
  import type { SessionInfo } from "@agent-deck/protocol";
  import { lazyModule } from "@/lib/runes/lazy-module.svelte";
  import { useApp } from "./app-context.ts";

  interface Props {
    id: string;
    s: SessionInfo;
    /** The tab is on screen (a split shows two); defaults to the active tab. */
    visible?: boolean;
  }
  let { id, s, visible }: Props = $props();
  const app = useApp();
  const onScreen = $derived(visible ?? id === app.ws.activeId);
  $effect(() => {
    if (onScreen) app.ws.noteSessionVisible(id);
  });
  // Loaded once, outside the render: an `{#await import()}` inside the template destroyed the mounted pane on every tab switch.
  const tuiPane = lazyModule(() => import("@/tui-session/session-pane-tui.svelte").then((m) => m.default));
</script>

{#if app.conn.client}
  {@const TuiPane = tuiPane.current}
  {#if TuiPane}
    <TuiPane
      {id}
      {s}
      client={app.conn.client}
      status={app.conn.status}
      connectionEpoch={app.conn.connectionEpoch}
      tuiState={app.conn.tuiStates[s.id]}
      title={app.conn.rowOf(s.id)?.title || app.conn.titles[s.id] || app.ws.tabTitleSnapshot(s.id)}
      card={app.conn.tuiCards[s.id]}
      transcriptTick={app.conn.transcriptTicks[s.id] ?? 0}
      active={id === app.ws.activeId}
      visible={onScreen}
      attachEnabled={app.ws.sessionAttachAllowed(id, onScreen)}
      mode={app.ws.sessionMode(s.id)}
      onModeChange={(next) => app.ws.setSessionMode(s.id, next)}
      transcriptScroll={app.ws.transcriptScrollOf(s.id)}
      onTranscriptScroll={(state) => app.ws.saveTranscriptScroll(s.id, state)}
      onUpload={app.send.upload(() => ({ sessionId: s.id }), s.cwd)}
      onHeaderAction={(a) => app.actions.sessionAction("tab")(s.id, a)}
      onPanes={app.ws.lg ? undefined : () => app.panels.openSheet()}
      onOpenSession={(sessionId, session) => {
        if (session && app.conn.infos) app.conn.infos = { ...app.conn.infos, [sessionId]: session };
        void app.conn.refreshList?.();
        app.ws.openFrom(sessionId, app.conn.sessionSides?.[sessionId] ? { side: app.conn.sessionSides[sessionId] } : undefined);
      }}
    />
  {/if}
{/if}
