<script lang="ts">
  // The terminal panel (App.tsx 3908-3973, 4805-4807): Shell Terminal is fixed in the Bottom panel (narrow: the Pane sheet).
  import { useApp } from "./app-context.ts";
  import { sticky } from "./runes.svelte.ts";
  import TerminalSection from "./shell-terminal-section.svelte";
  import type { TermProps } from "./terminal-props.ts";
  const app = useApp();
  const pn = app.panels;
  const tm = app.term;
  const client = $derived(app.conn.client);

  const dockProps = (cwd: string): TermProps => ({
    login: tm.loginAsk,
    onLoginStarted: () => (tm.loginAsk = undefined),
    run: tm.runAsk,
    onRunStarted: () => (tm.runAsk = undefined),
    ensure: tm.spawnFor === cwd,
    onEnsured: () => (tm.spawnFor = undefined),
    onTerminals: (n) => void (tm.hasShells[cwd] === n > 0 || (tm.hasShells = { ...tm.hasShells, [cwd]: n > 0 })),
    onEmpty: () => {
      // Not wanted any more: its folder shows no terminal until the next active open.
      if (tm.termWanted.has(cwd)) tm.termWanted = new Set([...tm.termWanted].filter((c) => c !== cwd));
      tm.hasShells = { ...tm.hasShells, [cwd]: false };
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
  });
  const primary = $derived.by(() => {
    const tgt = pn.panelTarget;
    return tm.termMounted && tgt ? { cwd: tgt.cwd, p: dockProps(tgt.cwd), dock: String(app.ws.lg ? "bottom" : "sheet") } : undefined;
  });
  const lastPrimary = sticky(() => primary);
</script>

{#if primary && client}
  <!-- The props are read while the block leaves, after `primary` went undefined: they read the last one. -->
  <TerminalSection host={pn.hosts.terminal} {client} status={app.conn.status} connectionEpoch={app.conn.connectionEpoch} cwd={lastPrimary.current!.cwd} p={lastPrimary.current!.p} dock={lastPrimary.current!.dock} />
{/if}
