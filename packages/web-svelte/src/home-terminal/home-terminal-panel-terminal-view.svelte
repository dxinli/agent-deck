<script lang="ts">
  // The HOME Terminal page's xterm (ADR 0015): the shared TerminalView with the machine.terminal.* wire callbacks.
  // It never uses terminal.*: the group is the Side's `home` Shell Terminals, shared by every browser.
  import type { MachineTerminalAttachResult } from "@agent-deck/protocol";
  import type { ConnectionStatus, MachineTerminalMessage } from "@web/client.ts";
  import { inputParts } from "@web/terminal-panel-model.ts";
  import TerminalView from "@/lib/terminal-view.svelte";
  import type { Client } from "./home-terminal.types.ts";
  import { subscribeMachineTerminal } from "./machine-terminal-events.svelte.ts";

  interface Props {
    client: Client;
    /** SideInfo.id of the Side whose HOME group this shell belongs to; every machine.* request carries it. */
    side: string;
    /** "connected" while the page holds an attached shell; the view attaches only then. */
    status: ConnectionStatus;
    /** Bumped on every app socket open: re-attach and replay even when status stayed "connected". */
    connectionEpoch?: number;
    id: string;
    title: string;
    /** The Side's HOME (machine.info.home), the shell's starting folder. */
    cwd: string;
    active: boolean;
    focusShell: { current: boolean };
    focusTick: number;
    /** Ids closed on purpose (or exited): unmounting them sends no machine.terminal.detach. */
    closedIds: Set<string>;
    /** attach failed: the page shows the mapped reason with Retry instead of a blank terminal. */
    onAttachError: (e: unknown) => void;
  }
  let { client, side, status, connectionEpoch, id, title, cwd, active, focusShell, focusTick, closedIds, onAttachError }: Props = $props();

  // client.onMachineTerminal() is this view's own subscription; the app-connection fan-out carries the same frames
  // (connect() routes to both), so a per-subscription WeakSet drops the second copy of the same frame object.
  const listen = (listener: (m: MachineTerminalMessage) => void) => {
    const seen = new WeakSet<object>();
    const deliver = (m: MachineTerminalMessage) => {
      if (seen.has(m)) return;
      seen.add(m);
      listener(m);
    };
    const offClient = client.onMachineTerminal(deliver);
    const offBus = subscribeMachineTerminal(deliver);
    return () => {
      offClient();
      offBus();
    };
  };

  const subscribeOutput = (listener: (data: string | Uint8Array) => void) =>
    listen((m) => {
      if (m.type === "machine.terminal.output" && m.terminalId === id) listener(m.data);
    });

  const subscribeGeometry = (listener: (cols: number, rows: number) => void) =>
    listen((m) => {
      if (m.type === "machine.terminal.geometry" && m.terminalId === id) listener(m.cols, m.rows);
    });
</script>

<TerminalView
  {status}
  {connectionEpoch}
  {title}
  {cwd}
  {active}
  viewKey={id}
  {focusShell}
  {focusTick}
  attach={() =>
    client.request<MachineTerminalAttachResult>({ type: "machine.terminal.attach", side, terminalId: id }).then(
      (r) => ({ scrollback: r.buffer, cols: r.cols, rows: r.rows }),
      (e: unknown) => {
        onAttachError(e);
        throw e;
      },
    )}
  {subscribeOutput}
  {subscribeGeometry}
  replay={(scrollback) => scrollback}
  input={(data) => {
    for (const part of inputParts(data)) client.request({ type: "machine.terminal.input", side, terminalId: id, data: part }).catch(() => {});
  }}
  resize={(cols, rows) => void client.request({ type: "machine.terminal.resize", side, terminalId: id, cols, rows }).catch(() => {})}
  detach={() => {
    if (closedIds.has(id)) return;
    void client.request({ type: "machine.terminal.detach", side, terminalId: id }).catch(() => {});
  }}
/>
