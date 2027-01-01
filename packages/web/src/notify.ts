// In-app notifications (GH-158): the model behind the notice cards. Pure; notifications.tsx is the UI.
// One card per session. Events become signals (only live events do), the hook turns signals into cards, and what a card shows is read
// from the live session view each render, so a settled request, a late tier or a second request changes the card in place.
import { t as tr } from "./i18n.ts";

export type CardKind = "permission" | "question" | "finished" | "error";
/** `requestId`: the request a permission or question card shows. `text`: what a finished or error card says. `side`: the owning Side (ADR-0048). */
export type Card = { sessionId: string; kind: CardKind; requestId?: string; text?: string; since: number; side?: string };

export type Described = {
  kind: CardKind;
  /** The tool of a permission card. */
  tool?: string;
  /** "Read · src/a.ts" (permission), the question text, or the finished/error line. */
  summary: string;
  /** The part of `summary` after the tool name. */
  body: string;
  tier?: "low";
  escalated?: boolean;
  reason?: string;
  /** Other requests of the session that wait too. */
  extra: number;
  requestId?: string;
};

/** What a card shows now, read from the session's view. */
export function describeCard(card: Card): Described {
  return { kind: card.kind, summary: card.text ?? "", body: card.text ?? "", extra: 0 };
}

const waits = (c: Card) => c.kind === "permission" || c.kind === "question";
const RANK: Record<CardKind, number> = { permission: 0, question: 0, error: 1, finished: 2 };

/** The `max` cards to show (waiting first, then error, then finished; the newest first inside each, the cards come newest first), and how many waiting ones do not fit. */
export function visibleCards(cards: Card[], max: number): { shown: Card[]; hiddenWaiting: number } {
  const ranked = cards.map((c, i) => ({ c, i })).sort((a, b) => RANK[a.c.kind] - RANK[b.c.kind] || a.i - b.i);
  const shown = ranked.slice(0, max).sort((a, b) => a.i - b.i).map((x) => x.c);
  return { shown, hiddenWaiting: ranked.slice(max).filter((x) => waits(x.c)).length };
}

/** "now", "12m", "1h 3m": whole minutes, so it needs to tick once a minute only. */
export function ageLabel(ms: number) {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  return m < 1 ? tr("notify.age.now") : m < 60 ? tr("notify.age.minutes", { m }) : tr("notify.age.hours", { h: Math.floor(m / 60), m: m % 60 });
}

/** The sentence the status region says for a new card. */
export function cardText({ kind, title, body }: { kind: CardKind; title: string; body: string }) {
  switch (kind) {
    case "permission":
      return tr("notify.card.permission", { title, body });
    case "question":
      return tr("notify.card.question", { title, body });
    case "finished":
      return tr("notify.card.finished", { title });
    default:
      return tr("notify.card.error", { title });
  }
}

const KEY = "agent-deck.inAppNotifications";
/** Fired on `window` after saveInApp (`detail`: the new value), so App and the Settings dialog stay in step. */
export const IN_APP_EVENT = "agent-deck:in-app";
type Store = Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>;
const store = (): Store | undefined => {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
};

/** Per browser; on unless the user turned it off. */
export function loadInApp(ls: Store | undefined = store()) {
  try {
    return ls?.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function saveInApp(on: boolean, ls: Store | undefined = store()) {
  try {
    ls?.setItem?.(KEY, on ? "on" : "off");
  } catch {
    // Storage blocked: the choice lasts for this page, through the event.
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<boolean>(IN_APP_EVENT, { detail: on }));
}
