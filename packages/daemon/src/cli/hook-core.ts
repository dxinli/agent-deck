// Shared building blocks of the three CLI hook reducers (Claude, Codex, Pi): one definition of state equality,
// card resolution and result construction keeps the reducers small and consistent.
import type { CliHookEffect, CliHookReduceResult, CliHookState } from "./adapter.ts";

export const initialHookState = (): CliHookState => ({ live: "idle" });

/** Whether two hook states render the same session state (a no-op event returns the previous state unchanged). */
export const sameHookState = (a: CliHookState, b: CliHookState): boolean =>
  a.live === b.live && a.activity === b.activity && a.card?.cardId === b.card?.cardId && !!a.turn === !!b.turn && a.error === b.error;

/** The basename of a cwd without allocating an array for the common path. */
export const cwdBasename = (cwd: string | undefined): string | undefined => {
  if (!cwd) return undefined;
  let end = cwd.length;
  while (end > 0 && cwd.charCodeAt(end - 1) === 0x2f) end--;
  if (end === 0) return cwd;
  const slash = cwd.lastIndexOf("/", end - 1);
  return cwd.slice(slash + 1, end);
};

export type CardResolution = NonNullable<CliHookEffect["resolveCard"]>;

/** Resolve the open card (if any) and return the state without it and the resolution to emit. */
export const closeOpenCard = (prev: CliHookState, decision: CardResolution["decision"]): { state: CliHookState; resolved?: CardResolution } =>
  prev.card ? { state: { ...prev, card: undefined }, resolved: { cardId: prev.card.cardId, decision } } : { state: prev };

/** Build a reduce result, adding a resolved card to the effect when one was closed. */
export const hookResult = (next: CliHookState, resolved?: CardResolution, effect: CliHookEffect = {}): CliHookReduceResult =>
  ({ next, effect: resolved ? { ...effect, resolveCard: resolved } : effect });
