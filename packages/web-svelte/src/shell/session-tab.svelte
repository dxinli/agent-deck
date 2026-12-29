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
    /** Own docked pane: active while its dock tab shows. */
    docked?: boolean;
  }
  let { id, s, visible, docked = false }: Props = $props();
  const app = useApp();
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
      title={app.conn.list.find((x) => x.id === s.id)?.title}
      card={app.conn.tuiCards[s.id]}
      transcriptTick={app.conn.transcriptTicks[s.id] ?? 0}
      active={docked || id === app.ws.activeId}
      visible={docked ? true : (visible ?? id === app.ws.activeId)}
      onUpload={app.send.upload(() => ({ sessionId: s.id }), s.cwd)}
      onHeaderAction={(a) => app.actions.sessionAction("tab")(s.id, a)}
      onPanes={app.ws.lg ? undefined : () => app.panels.openSheet()}
    />
  {/if}
{/if}
