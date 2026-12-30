// Pure helpers of the App shell (App.tsx and the Svelte shell share them).
import type { Worktree, WorktreeStatusResult } from "@agent-deck/protocol";
import { BLOCK_TEXT } from "./cleanup.ts";
import { t as tt } from "./i18n.ts";
import { keepsBranch, removeWorktreeText, timeAgo } from "./sessions.ts";
import { emptySession } from "./store.ts";
import { NEW_TAB, tabFromHash } from "./tabs.ts";

export const TERMINAL_KEY = "agent-deck.terminalOpen";
/** Per-browser Side panel show/hide choice ("1" = open; absent = collapsed by default). */
export const SIDE_PANEL_OPEN_KEY = "agent-deck.sidePanelOpen";
/** Old Side panel hidden flag ("1" = hidden): read only to honor an explicit old choice. */
export const PANEL_HIDDEN_KEY = "agent-deck.sidePanelHidden";
export const FILE_TREE_HIDDEN_KEY = "agent-deck.fileTreeHidden";
export const TERMINAL_HEIGHT_KEY = "agent-deck.terminalHeight";
/** Unified Tool view Terminal dock show/hide choice ("1" = open; absent = collapsed by default). Separate from the workbench bottom panel. */
export const TOOL_TERMINAL_OPEN_KEY = "agent-deck.toolTerminalOpen";
/** Unified Tool view Terminal dock height in pixels, remembered per browser, separate from the workbench bottom panel. */
export const TOOL_TERMINAL_HEIGHT_KEY = "agent-deck.toolTerminalHeight";
export const SIDEBAR_WIDTH_KEY = "agent-deck.sidebarWidth";
/** Per-browser Tool view Databases panel show/hide choice ("1" = open; absent = collapsed). */
export const TOOL_DATABASES_OPEN_KEY = "agent-deck.toolDatabasesOpen";
/** Per-browser Tool view Databases right panel width in pixels. */
export const TOOL_DATABASES_WIDTH_KEY = "agent-deck.toolDatabasesWidth";

/** The active tab lives in the URL hash, so a reload reopens it. */
export const hashTab = () => tabFromHash(location.hash);

export const lastSegment = (p: string) => p.split(/[\\/]/).pop()!;

export type RemovingWt = { project: string; path: string; branch: string; status?: WorktreeStatusResult; cached?: WorktreeStatusResult; checking: boolean; error?: string };

/** The remove dialog's text: Checking… (with the cached status and its age when there is one), the reason when blocked, the error, or the counts. */
export function removeDialogText(w: RemovingWt | undefined, worktrees: Record<string, Worktree[]>) {
  if (!w) return "";
  const text = (st: WorktreeStatusResult) => removeWorktreeText(st, { keepsBranch: keepsBranch(worktrees[w.project], w.path, st) });
  if (w.error !== undefined) return w.error;
  if (w.checking) return w.cached ? (w.cached.checkedAt ? tt("app.main.checkedAgo", { text: text(w.cached), time: timeAgo(w.cached.checkedAt) }) : tt("app.main.checkingCached", { text: text(w.cached) })) : tt("app.main.checkingEllipsis"); // an older daemon sends no checkedAt
  if (w.status?.safety === "blocked") return tt("app.main.worktreeBlocked", { branch: w.status.branch, reason: BLOCK_TEXT[w.status.blocked!] });
  return w.status ? text(w.status) : "";
}

export const loadFlag = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
export const saveFlag = (key: string, on: boolean) => {
  try {
    if (on) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Storage blocked: the state lasts until the page reloads.
  }
};
export const loadNumber = (key: string, fallback: number) => {
  try {
    return Number(localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
};
/** The Side panel's stored show/hide choice; no stored choice starts collapsed. An old stored hidden flag (or explicit "0") is honored and migrated away. */
export const loadSidePanelOpen = () => {
  try {
    const open = localStorage.getItem(SIDE_PANEL_OPEN_KEY);
    if (open !== null) return open === "1";
    const legacy = localStorage.getItem(PANEL_HIDDEN_KEY);
    if (legacy === null) return false;
    const legacyOpen = legacy === "0";
    try {
      if (legacyOpen) localStorage.setItem(SIDE_PANEL_OPEN_KEY, "1");
      localStorage.removeItem(PANEL_HIDDEN_KEY);
    } catch {
      // Storage blocked: the old key cannot be removed now.
    }
    return legacyOpen;
  } catch {
    return false;
  }
};
export const saveSidePanelOpen = (open: boolean) => {
  try {
    if (open) localStorage.setItem(SIDE_PANEL_OPEN_KEY, "1");
    else localStorage.removeItem(SIDE_PANEL_OPEN_KEY);
    localStorage.removeItem(PANEL_HIDDEN_KEY);
  } catch {
    // Storage blocked: the choice lasts until the page reloads.
  }
};
/** `r` without the entry of `id`. */
export const without = <T>(r: Record<string, T>, id: string) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== id));

/** The session in the URL hash; none for the new-session tab and old removed tab hashes. */
export const hashId = () => {
  const t = hashTab();
  return t && t !== NEW_TAB ? t : undefined;
};

export const pageFocusedNow = () => document.visibilityState === "visible" && document.hasFocus();

/** Stable empty view for a session tab shown before its subscribe reply (the memoized pane must not re-render for a fresh object). */
export const EMPTY_VIEW = emptySession();
