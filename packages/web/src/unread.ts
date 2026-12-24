// Unread markers (docs/spec.md "Layout"): a TUI Session changed since this browser last showed it.
import { APP_NAME_DEFAULT } from "@agent-deck/protocol";

/** Where this browser last showed a session in a focused, visible tab. Kept by session id. */
export type Seen = { epoch?: string; seq?: number; at?: number };

export const tabTitle = (unread: number, name = APP_NAME_DEFAULT) => (unread ? `(${unread}) ${name}` : name);

const KEY = "agent-deck.seen";

export function loadSeen(): Record<string, Seen> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    return {};
  }
}

export function saveSeen(seen: Record<string, Seen>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(seen));
  } catch {
    // Storage blocked: markers still work for this tab.
  }
}

/**
 * Per session, the list's `lastActivity` (timestamp of the last user or assistant transcript entry, else the
 * transcript file's mtime) when this browser last showed it.
 */
export type ShownActivity = Record<string, number>;
const SHOWN_KEY = "agent-deck.shown-activity";

const parseShown = (raw: string | null): ShownActivity => {
  try {
    const v = JSON.parse(raw ?? "{}");
    if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
  } catch {
    return {};
  }
};

export function loadShownActivity(): ShownActivity {
  try {
    return parseShown(localStorage.getItem(SHOWN_KEY));
  } catch {
    return {};
  }
}

/** Merges with the stored records (max per session): two windows of one browser do not erase each other's. */
export function saveShownActivity(a: ShownActivity): void {
  try {
    const merged = parseShown(localStorage.getItem(SHOWN_KEY));
    for (const [id, t] of Object.entries(a)) merged[id] = Math.max(t, merged[id] ?? 0);
    localStorage.setItem(SHOWN_KEY, JSON.stringify(merged));
  } catch {
    // Blocked storage: such tabs stay "unknown" for the cleanup rules.
  }
}

/** Drops the records of sessions not in `keep`, here and in storage (open tabs and the closed-tab stack, like `agent-deck.tab-used`). */
export function pruneShownActivity(a: ShownActivity, keep: ReadonlySet<string>): ShownActivity {
  try {
    const stored = parseShown(localStorage.getItem(SHOWN_KEY));
    if (Object.keys(stored).some((id) => !keep.has(id))) localStorage.setItem(SHOWN_KEY, JSON.stringify(Object.fromEntries(Object.entries(stored).filter(([id]) => keep.has(id)))));
  } catch {
    // Blocked storage: nothing stored to prune.
  }
  return Object.keys(a).some((id) => !keep.has(id)) ? Object.fromEntries(Object.entries(a).filter(([id]) => keep.has(id))) : a;
}

/** Unread state of a session without a view from its list lastActivity; undefined = unknown (this browser has no record of showing it). */
export const closedUnread = (lastActivity: number, shown: number | undefined): boolean | undefined => (shown === undefined ? undefined : lastActivity > shown);

/** Unread state of a session from its list lastActivity and this browser's shown record. */
export const tabUnread = (lastActivity: number | undefined, shown: number | undefined): boolean | undefined =>
  lastActivity === undefined ? undefined : closedUnread(lastActivity, shown);