// Replaces usePicked (session-actions.tsx). Plain closure: no reactive state.
import type { SessionAction } from "@web/session-action.ts";

/** The picked action and where the closing menu puts the focus: the trigger (default) or `otherwise`. */
export function picked(onAction: (a: SessionAction) => void, otherwise: () => HTMLElement | boolean | null = () => true) {
  const pick = (a: SessionAction) => onAction(a);
  return { pick, finalFocus: otherwise };
}