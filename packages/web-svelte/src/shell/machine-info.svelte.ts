// Per-Side `machine.info` probe for the shell (ADR 0015). The header and command palette need to know whether this
// browser may use a Side's HOME Terminal: a Remote browser only when HOME is inside an allowlisted root. The trust
// class is per connection, so a reconnect (which can change it) clears the cache.
import type { MachineInfoResult } from "@agent-deck/protocol";
import type { Client } from "./app-types.ts";

export type MachineInfoProbe = MachineInfoResult | "unavailable";

let infos = $state.raw<Record<string, MachineInfoProbe>>({});
const pending = new Set<string>();

/** The last probe of a Side; undefined while none has answered. */
export function machineInfoFor(side: string): MachineInfoProbe | undefined {
  return infos[side];
}

/** Asks once for a Side's machine facts. A failed probe is not cached (the page itself reports its state). */
export function probeMachineInfo(client: Client | undefined, side: string): void {
  if (!client || infos[side] !== undefined || pending.has(side)) return;
  pending.add(side);
  void client
    .request<MachineInfoResult>({ type: "machine.info", side })
    .then((r) => {
      infos = { ...infos, [side]: r };
    })
    .catch(() => {
      infos = { ...infos, [side]: "unavailable" };
    })
    .finally(() => pending.delete(side));
}

/** A new connection can change Host-local / Remote: re-probe every Side. */
export function resetMachineInfo(): void {
  infos = {};
  pending.clear();
}
