<script lang="ts">
  // The HOME Terminal page's xterm (ADR 0015): the shared TerminalView with the machine.terminal.* wire callbacks.
  // It never uses terminal.*: the group is the Side's `home` Shell Terminals, shared by every browser.
  import type { MachineTerminalAttachResult } from "@agent-deck/protocol";
  import type { ConnectionStatus, MachineTerminalMessage } from "@web/client.ts";
  import { createResizeThrottle, validSize } from "@web/resize-throttle.ts";
  import { sendInputParts } from "@web/terminal-panel-model.ts";
  import TerminalView from "@/lib/terminal-view.svelte";
  import type { Client } from "./home-terminal.types.ts";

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

  // One subscription source per view: client.onMachineTerminal delivers each frame to each callback exactly once.
  const subscribeOutput = (listener: (data: string | Uint8Array) => void) =>
    client.onMachineTerminal((m: MachineTerminalMessage) => {
      if (m.type === "machine.terminal.output" && m.terminalId === id) listener(m.data);
    });

  const subscribeGeometry = (listener: (cols: number, rows: number) => void) =>
    client.onMachineTerminal((m: MachineTerminalMessage) => {
      if (m.type === "machine.terminal.geometry" && m.terminalId === id) listener(m.cols, m.rows);
    });

  const sendInput = (data: string) => {
    if (status !== "connected") return;
    void sendInputParts(data, (part) => client.request({ type: "machine.terminal.input", side, terminalId: id, data: part })).catch(() => {});
  };
  const resizeThrottle = createResizeThrottle((cols, rows) => {
    if (status !== "connected" || !validSize(cols, rows)) return;
    void client.request({ type: "machine.terminal.resize", side, terminalId: id, cols, rows }).catch(() => {});
  });
  const sendResize = (cols: number, rows: number) => {
    if (status !== "connected" || !validSize(cols, rows)) return void resizeThrottle.cancel();
    resizeThrottle.send(cols, rows);
  };
  $effect(() => () => resizeThrottle.cancel());
  $effect(() => {
    if (status !== "connected") resizeThrottle.cancel();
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
  input={sendInput}
  resize={sendResize}
  detach={() => {
    if (closedIds.has(id)) return;
    void client.request({ type: "machine.terminal.detach", side, terminalId: id }).catch(() => {});
  }}
/>
