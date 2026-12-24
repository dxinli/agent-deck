// Machine facts of one Daemon (ADR 0015): its own OS platform, the resolved HOME of its process user and its canonical
// allowlisted roots. The Hub relays a Side's facts in the `ready` frame; a Side and the Hub's own daemon build the same shape.
import { homedir } from "node:os";
import type { MachineInfo, MachinePlatform } from "@agent-deck/protocol";

export const machinePlatform = (platform: string = process.platform): MachinePlatform =>
  platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : platform === "win32" ? "win32" : "other";

/** The process user's HOME, or undefined when it cannot be resolved (the Filesystem falls back to `/` or the roots). */
export function resolvedHome(read: () => string = homedir): string | undefined {
  try {
    const h = read();
    return typeof h === "string" && h.length > 0 ? h : undefined;
  } catch {
    return undefined;
  }
}

/** One Side's machine facts. `roots` must already be canonical. */
export function machineFacts(roots: string[], o: { platform?: string; home?: string | undefined } = {}): MachineInfo {
  const home = "home" in o ? o.home : resolvedHome();
  return { platform: machinePlatform(o.platform), ...(home ? { home } : {}), roots: [...roots] };
}
