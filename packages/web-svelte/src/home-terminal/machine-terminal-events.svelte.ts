// HOME Terminal (ADR 0015) frame fan-out: shell/app-connection.svelte.ts hands `dispatchMachineTerminal` to connect(), so
// every machine.terminal.output / exit / geometry frame reaches any bus subscriber across reconnects and shared browsers.
// Mounted HOME Terminal pages subscribe once via client.onMachineTerminal(); the bus is kept for optional fan-out callers.
import type { MachineTerminalMessage } from "@web/client.ts";

export type MachineTerminalListener = (m: MachineTerminalMessage) => void;

const listeners = new Set<MachineTerminalListener>();

/** connect()'s onMachineTerminal: fan one machine.terminal.* frame out to the mounted HOME Terminal pages. */
export function dispatchMachineTerminal(m: MachineTerminalMessage): void {
  for (const listener of [...listeners]) listener(m);
}

/** Listens to the app-connection fan-out; returns the unsubscribe. */
export function subscribeMachineTerminal(listener: MachineTerminalListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Bumped whenever the app socket opens (onStatus "connected"): mounted pages re-attach and replay the daemon's buffer. */
let epoch = $state.raw(0);

export function bumpMachineTerminalConnectionEpoch(): void {
  epoch += 1;
}

/** Read in a component (TerminalView connectionEpoch): a new value re-attaches every mounted HOME Terminal view. */
export function machineTerminalConnectionEpoch(): number {
  return epoch;
}
