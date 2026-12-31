<script lang="ts">
  // The terminal panel (App.tsx 3908-3973, 4805-4807): Shell Terminal is fixed in the Bottom panel (narrow: the Pane sheet).
  import { LOCAL_SIDE } from "@agent-deck/protocol";
import { terminalOwnerKey } from "@web/terminal-panel-model.ts";
import { useApp } from "./app-context.ts";
  import { sticky } from "./runes.svelte.ts";
  import TerminalSection from "./shell-terminal-section.svelte";
  import type { TermProps } from "./terminal-props.ts";
  const app = useApp();
  const pn = app.panels;
  const tm = app.term;
  const client = $derived(app.conn.client);

  const sideReady = (side: string) => {
    if (side === LOCAL_SIDE || !app.conn.sides) return true;
    return app.conn.sides.find((s) => s.id === side)?.state === "ready";
  };
  const dockProps = (tgt: { cwd: string; side: string }): TermProps => {
    const cwd = tgt.cwd;
    const key = terminalOwnerKey(tgt.side, cwd);
    return {
      login: tm.loginAsk,
      onLoginStarted: () => (tm.loginAsk = undefined),
      run: tm.runAsk,
      onRunStarted: () => (tm.runAsk = undefined),
      ensure: tm.spawnFor === key,
      onEnsured: () => (tm.spawnFor = undefined),
      onTerminals: (n) => void (tm.hasShells[key] === n > 0 || (tm.hasShells = { ...tm.hasShells, [key]: n > 0 })),
      onEmpty: () => {
        // Not wanted any more: its folder shows no terminal until the next active open.
        if (tm.termWanted.has(key)) tm.termWanted = new Set([...tm.termWanted].filter((k) => k !== key));
        tm.hasShells = { ...tm.hasShells, [key]: false };
        // The last terminal closed: close its tab; the bottom panel hides only when no other tab remains.
        pn.closeBottomPane("terminal");
        if (!app.ws.lg) return pn.showSession();
      },
      // Add to chat (GH-710): into the shown session's prompt box, like the file editor's.
      onSend: () => pn.setPane("session"),
      newTick: tm.terminalTick,
      shown: pn.shows("terminal"),
      focusReq: tm.termFocusReq,
      quiet: false,
    };
  };
  const primary = $derived.by(() => {
    const tgt = pn.panelTarget;
    return tm.termMounted && tgt ? { cwd: tgt.cwd, side: tgt.side, sideReady: sideReady(tgt.side), p: dockProps(tgt), dock: String(app.ws.lg ? "bottom" : "sheet") } : undefined;
  });
  const lastPrimary = sticky(() => primary);
</script>

{#if primary && client}
  <!-- The props are read while the block leaves, after `primary` went undefined: they read the last one. -->
  <TerminalSection host={pn.hosts.terminal} {client} status={app.conn.status} connectionEpoch={app.conn.connectionEpoch} cwd={lastPrimary.current!.cwd} side={lastPrimary.current!.side} sideReady={lastPrimary.current!.sideReady} p={lastPrimary.current!.p} dock={lastPrimary.current!.dock} />
{/if}
