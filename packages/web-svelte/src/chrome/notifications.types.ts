// Copied from the React source (the types live in a .tsx; never import a .tsx). Owner may extend, never remove.
import type { Card, Described } from "@web/notify.ts";
import type { SessionListItem } from "@agent-deck/protocol";

/** A notification card with what its row shows: `d` comes from describeCard(card, undefined, cwd). */
export type CardItem = { card: Card; d: Described; title: string; place: string; cwd?: string };

export type Gate = {
  enabled: boolean;
  focused: boolean;
  /** The session a tab shows right now. */
  shown: (sessionId: string) => boolean;
  list: SessionListItem[];
};