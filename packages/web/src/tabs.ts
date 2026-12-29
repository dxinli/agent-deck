// Tabs bar: open sessions as browser-like tabs, plus one new-session tab. Order persists per browser.
import { projectLabel } from "./labels.ts";
import { baseName } from "./paths.ts";
import { isFixedPaneRef, isLegacyDatabasesRef, isLegacyMachineRef, legacyItemOwner, ownerOf, parseRef } from "./pane-ref.ts";

/** Id of the new-session tab; every other tab id is a session id. */
export const NEW_TAB = "new";

export const openTab = (tabs: string[], id: string) => (tabs.includes(id) ? tabs : [...tabs, id]);

/** Closes a tab only (the session's subscription is App's job); closing the active tab focuses its right neighbour, else its left one. */
export function closeTab(tabs: string[], id: string, active?: string) {
  const at = tabs.indexOf(id);
  const rest = tabs.filter((t) => t !== id);
  return { tabs: rest, active: active === id ? (rest[at] ?? rest[at - 1]) : active };
}

/** Closes several tabs at once (a group). An active tab among them is replaced by the first tab after it, else the last one before it (Chrome), else none. */
export function closeMany(tabs: string[], ids: string[], active?: string) {
  const gone = new Set(ids);
  const rest = tabs.filter((t) => !gone.has(t));
  if (!active || !gone.has(active)) return { tabs: rest, active };
  const at = tabs.indexOf(active);
  return { tabs: rest, active: tabs.slice(at + 1).find((t) => !gone.has(t)) ?? tabs.slice(0, at).reverse().find((t) => !gone.has(t)) };
}

/** Bulk close targets (tab menu: Close others / to the right / all) in strip order. */
export function closeTargets(tabs: string[], id: string, kind: "others" | "right" | "all") {
  const from = kind === "right" ? tabs.slice(tabs.indexOf(id) + 1) : tabs;
  return from.filter((t) => kind !== "others" || t !== id);
}

/** The tab one step from `active` in `order` (by +1 or -1); none past either end (no wrap) or when `active` is not in the order. */
export const stepNoWrap = (order: string[], active: string | undefined, by: 1 | -1) => {
  const at = active === undefined ? -1 : order.indexOf(active);
  return at < 0 ? undefined : order[at + by];
};

/** Drag reorder: `from` takes the slot of `to`. */
export function moveTab(tabs: string[], from: string, to: string) {
  const at = tabs.indexOf(to);
  if (!tabs.includes(from) || at < 0) return tabs;
  const rest = tabs.filter((t) => t !== from);
  rest.splice(at, 0, from);
  return rest;
}

/**
 * True when every tab's session is resolved, so auto-close may run (GH-196): needs the first session list (`listLoaded`)
 * and, per tab, either its session known (`known`) or its subscribe failed (`failed`: any error but unknown_session and a
 * dropped connection; there is no timeout, so such a tab would otherwise wait forever; it settles like a known one). The
 * new-session tab and removed standalone refs have no session and are always settled.
 */
export function keysFinal(tabs: string[], listLoaded: boolean, known: (id: string) => boolean, failed: ReadonlySet<string> = new Set()) {
  return listLoaded && tabs.every((id) => id === NEW_TAB || isLegacyDatabasesRef(id) || isLegacyMachineRef(id) || known(ownerOf(id)) || failed.has(ownerOf(id)));
}

/** Opens a pane tab right of its owner's tab; without one at the end. Unchanged when open, and fixed panel panes / removed standalone and item tabs never open as tabs. */
export function insertPaneTab(tabs: string[], ref: string) {
  if (isFixedPaneRef(ref) || isLegacyDatabasesRef(ref) || isLegacyMachineRef(ref) || legacyItemOwner(ref) || tabs.includes(ref)) return tabs;
  const at = tabs.indexOf(ownerOf(ref));
  if (at < 0) return [...tabs, ref];
  const next = [...tabs];
  next.splice(at + 1, 0, ref);
  return next;
}

export function replaceTab(tabs: string[], old: string, id: string) {
  const at = tabs.indexOf(old);
  if (at < 0) return openTab(tabs, id);
  return tabs.includes(id) ? tabs.filter((t) => t !== old) : tabs.map((t, i) => (i === at ? id : t));
}

/** Session tabs the daemon does not list, e.g. never prompted before a daemon restart; removed standalone and item refs are always stale. */
export const staleTabs = (tabs: string[], known: Set<string>) =>
  tabs.filter((id) => id !== NEW_TAB && (isLegacyDatabasesRef(id) || isLegacyMachineRef(id) || legacyItemOwner(id) !== undefined || !known.has(ownerOf(id))));

/** Project avatar color (OpenCode project-avatar-v2 palette). */
export const AVATAR_COLORS = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple", "gray"] as const;
export type AvatarColor = (typeof AVATAR_COLORS)[number];

function hashSlot(cwd: string) {
  let h = 0;
  for (const c of cwd) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h) % AVATAR_COLORS.length;
}

/** Distinct colors for up to 9 known projects (OpenCode picks an unused one): each takes its hashed color or the next free one. */
export function avatarColors(cwds: Iterable<string>) {
  const colors = new Map<string, AvatarColor>();
  const used = new Set<number>();
  for (const cwd of [...new Set(cwds)].sort()) {
    let i = hashSlot(cwd);
    for (let k = 0; k < AVATAR_COLORS.length && used.has(i); k++) i = (i + 1) % AVATAR_COLORS.length;
    used.add(i);
    colors.set(cwd, AVATAR_COLORS[i]!);
  }
  return colors;
}

export const avatarColor = (cwd: string, known?: Map<string, AvatarColor>) => known?.get(cwd) ?? AVATAR_COLORS[hashSlot(cwd)]!;

// The active tab lives in the URL hash, so a reload reopens it: a session id, "#new" for the new-session tab, or a pane ref.
export const tabHash = (id: string) => `#${encodeURIComponent(id)}`;
// A subagent view adds its run: `#<session id>/agent/<subagent part id>`.
const SESSION_HASH = /^#([0-9a-f-]{36}|ses_[A-Za-z0-9]+)(?:\/agent\/([^/]+))?$/i;
const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return "";
  }
};
/** A pane ref's hash is `#plan%3A<uuid>` (`#plan:<uuid>` reads too). Removed standalone/machine hashes open nothing; legacy pane and item hashes fall back to their owner Session. */
export const tabFromHash = (hash: string) => {
  if (hash === tabHash(NEW_TAB)) return NEW_TAB;
  const raw = safeDecode(hash.slice(1));
  if (isLegacyDatabasesRef(raw) || isLegacyMachineRef(raw)) return undefined;
  const legacy = legacyItemOwner(raw);
  if (legacy) return legacy;
  const ref = parseRef(raw);
  if (ref && isFixedPaneRef(raw)) return ref.owner || undefined;
  return ref ? raw : SESSION_HASH.exec(hash)?.[1];
};
/** `#open-file=<path>` / `#open-folder=<path>` (`agent-deck open <path>`, GH-1112); undefined for any other hash. */
export function openFromHash(hash: string): { kind: "file" | "folder"; path: string } | undefined {
  const m = /^#open-(file|folder)=(.*)$/.exec(hash);
  const path = m ? safeDecode(m[2]!) : "";
  return m && path ? { kind: m[1] as "file" | "folder", path } : undefined;
}
/** The subagent run of a subagent view's hash; undefined for the session view. */
export const runFromHash = (hash: string) => {
  const run = SESSION_HASH.exec(hash)?.[2];
  return run && decodeURIComponent(run);
};
export const runHash = (id: string, run?: string) => tabHash(id) + (run ? `/agent/${encodeURIComponent(run)}` : "");

/** The project's custom name (GH-515), else its folder name. */
export const projectName = (cwd: string) => projectLabel(cwd)?.name ?? baseName(cwd);

const KEY = "agent-deck.tabs";

export function loadTabs(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    // Old main-area Pane tabs (built-in or addon pane) and removed Session file / artifact tabs are dropped: fixed panes live in
    // their panels and Session files open in the Files pane.
    return Array.isArray(v) ? [...new Set(v.filter((t): t is string => typeof t === "string" && !isFixedPaneRef(t) && !isLegacyDatabasesRef(t) && !isLegacyMachineRef(t) && !legacyItemOwner(t)))] : [];
  } catch {
    return [];
  }
}

export function saveTabs(tabs: string[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(tabs));
  } catch {
    // Storage blocked: tabs still work for this page.
  }
}

const LEGACY_KEYS = ["agent-deck.pinned-tabs", "agent-deck.tabGrouping", "agent-deck.tabCompact", "agent-deck.tab-groups-collapsed", "agent-deck.tab-groups-collapsed.worktree", "agent-deck.standalone-active"];
const LEGACY_PREFIXES = ["agent-deck.tab-groups-collapsed"];

/** Drops the stored settings of removed tab features (pin, grouping, compact, collapsed) and the removed standalone-active page state; blocked storage is ignored. */
export function clearLegacyTabKeys() {
  const keys = new Set(LEGACY_KEYS);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && LEGACY_PREFIXES.some((p) => key.startsWith(p))) keys.add(key);
    }
  } catch {
    // Storage blocked: only the known keys below are tried.
  }
  for (const key of keys) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage blocked: nothing to clean.
    }
  }
}
