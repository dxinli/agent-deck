// Lifecycle attributes for addon themes (packages/addon-sdk/agent-deck-addon.d.ts "Lifecycle"):
// data-phase and data-just-finished. Derived on the client from the TUI Session state.
import type { SessionState } from "@agent-deck/protocol";

export type Phase = "thinking" | "waiting" | "idle";

export const HOLD_MS = 1200;

/** `running` is thinking, `needs_input` is waiting, everything else idle. */
export const phaseOf = (state?: SessionState): Phase => (state === "running" ? "thinking" : state === "needs_input" ? "waiting" : "idle");