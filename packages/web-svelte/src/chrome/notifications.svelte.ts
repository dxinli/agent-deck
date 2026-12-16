// Minimal card store for test hosts; the shell builds its TUI cards in app-alerts.
import type { Card } from "@web/notify.ts";
import type { Gate } from "./notifications.types.ts";

export function notifications(_gate: () => Gate, _onCard?: (card: Card) => void) {
  let cards = $state.raw<Card[]>([]);
  return {
    get cards() {
      return cards;
    },
    dismiss(sessionId: string) {
      cards = cards.filter((c) => c.sessionId !== sessionId);
    },
    observe(_e: Event, _live: boolean) {},
  };
}