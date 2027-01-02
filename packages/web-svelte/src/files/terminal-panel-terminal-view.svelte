<script lang="ts">
  import { LOCAL_SIDE, type TerminalAttachResult } from "@agent-deck/protocol";
  import { sendInputParts } from "@web/terminal-panel-model.ts";
  import { createResizeThrottle, validSize } from "@web/resize-throttle.ts";
  import type { ConnectionStatus } from "@web/client.ts";
  import type { Client } from "./terminal-panel.types.ts";
  import TerminalView from "@/lib/terminal-view.svelte";

  /** The shell terminal panel's terminal view (DESIGN section 11): the shared xterm view with the panel's wire
   *  callbacks (terminal.attach/attach result `{buffer}` → `{scrollback}`, terminal.output UTF-8 strings). */
  interface Props {
    client: Client;
    status: ConnectionStatus;
    /** app.conn.connectionEpoch: re-attach on every real socket open, even when `status` stayed "connected". */
    connectionEpoch?: number;
    id: string;
    title: string;
    cwd: string;
    /** Owning Side (ADR-0048): `local` is this Hub; a Side sends its id on every terminal request. */
    side?: string;
    /** Bumped when the owning Side reconnects or the user retries: attach again without a Hub socket reconnect. */
    reattachTick?: number;
    onSend?: (text: string) => void;
    active: boolean;
    viewKey: string;
    focusShell: { current: boolean };
    focusTick: number;
    onInputError: (message: string | undefined) => void;
    onAttachError?: (message: string) => void;
  }
  let { client, status, connectionEpoch, id, title, cwd, side, reattachTick, onSend, active, viewKey, focusShell, focusTick, onInputError, onAttachError }: Props = $props();
  const wireSide = $derived(side && side !== LOCAL_SIDE ? { side } : {});

  const sendInput = (data: string) => {
    if (status !== "connected") return;
    void sendInputParts(data, (part) => client.request({ type: "terminal.input", terminalId: id, data: part, ...wireSide })).then(
      () => onInputError(undefined),
      (e: Error) => e.message !== "disconnected" && onInputError(e.message),
    );
  };
  const resizeThrottle = createResizeThrottle((cols, rows) => {
    if (status !== "connected" || !validSize(cols, rows)) return;
    client.request({ type: "terminal.resize", terminalId: id, cols, rows, ...wireSide }).catch(() => {});
  });
  const sendResize = (cols: number, rows: number) => {
    if (status !== "connected" || !validSize(cols, rows)) return void resizeThrottle.cancel();
    resizeThrottle.send(cols, rows);
  };
  $effect(() => () => resizeThrottle.cancel());
  $effect(() => {
    if (status !== "connected") resizeThrottle.cancel();
  });
  const subscribeOutput = (listener: (data: string) => void) =>
    client.onTerminal((m) => {
      if (m.terminalId !== id || m.type !== "terminal.output") return;
      if (m.side && m.side !== side) return;
      listener(m.data);
    }, id);
</script>

<TerminalView
  {status}
  {connectionEpoch}
  {reattachTick}
  {title}
  {cwd}
  {active}
  viewKey={id}
  {focusShell}
  {focusTick}
  onSend={onSend}
  attach={() =>
    client.request<TerminalAttachResult>({ type: "terminal.attach", terminalId: id, ...wireSide }).then(
      (r) => ({ scrollback: r.buffer }),
      (e: Error) => {
        if (e.message !== "disconnected") onAttachError?.(e.message);
        throw e;
      },
    )
  }
  subscribeOutput={subscribeOutput}
  replay={(scrollback) => scrollback}
  input={sendInput}
  resize={sendResize}
  detach={() => client.request({ type: "terminal.detach", terminalId: id, ...wireSide }).catch(() => {})}
/>
