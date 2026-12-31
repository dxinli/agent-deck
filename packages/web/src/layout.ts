// Fixed pane layout: the Side panel is fixed on the right with the session panes, the Bottom panel is fixed at the bottom with Shell Terminal and Project Databases.
// Addon pane views append to the Side panel. The last selected pane per panel is remembered per browser (GH-381).
import { t } from "./i18n.ts";

export type BuiltinPaneId = "files" | "git" | "work" | "terminal" | "databases";
/** `addon:<addon name>:<view id>` (GH-516): a pane view an addon declares. */
export type AddonPaneId = `addon:${string}:${string}`;
export type PaneId = BuiltinPaneId | AddonPaneId;
export type DockArea = "side" | "bottom";
export type Layout = { areas: Record<DockArea, PaneId[]> };

/** All built-in panes, e.g. for pane hosts and the Pane sheet. */
export const PANE_IDS: BuiltinPaneId[] = ["files", "git", "work", "terminal", "databases"];
/** The fixed Side panel panes, in tab order. */
export const SIDE_PANES: readonly BuiltinPaneId[] = ["files", "git", "work"];
/** The fixed Bottom panel panes. */
export const BOTTOM_PANES: readonly BuiltinPaneId[] = ["terminal", "databases"];
export const PANE_LABEL: Record<BuiltinPaneId, string> = {
  get files() {
    return t("app.layout.pane.files");
  },
  get git() {
    return t("app.layout.pane.git");
  },
  get work() {
    return t("app.layout.pane.work");
  },
  get terminal() {
    return t("app.layout.pane.terminal");
  },
  get databases() {
    return t("app.layout.pane.databases");
  },
};
export const isAddonPane = (p: string): p is AddonPaneId => /^addon:[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(p);
export const isPaneId = (v: unknown): v is PaneId => PANE_IDS.includes(v as BuiltinPaneId) || (typeof v === "string" && isAddonPane(v));
// The titles of the enabled addons' pane views, set by App on each render (a module value: DockHeader and the strip read labels without props).
let addonTitles = new Map<string, string>();
export const setAddonPaneTitles = (m: Map<string, string>) => void (addonTitles = m);
/** The pane's name: the view title for an addon pane. */
export const paneLabel = (p: PaneId): string => (isAddonPane(p) ? (addonTitles.get(p) ?? p.split(":")[2]!) : PANE_LABEL[p]);
/** The text of a pane tab. */
export const paneTabText = (p: PaneId): string => (isAddonPane(p) ? paneLabel(p) : t(`app.dock.tab.${p}`));
export const AREA_LABEL: Record<DockArea, string> = {
  get side() {
    return t("app.layout.area.side");
  },
  get bottom() {
    return t("app.layout.area.bottom");
  },
};
export const DEFAULT_LAYOUT: Layout = { areas: { side: [...SIDE_PANES], bottom: [...BOTTOM_PANES] } };
/** A pane's fixed panel: Shell Terminal and Project Databases are always in the bottom panel; every other pane (and addon pane) is in the side panel. */
export const areaOf = (p: PaneId): DockArea => (p === "terminal" || p === "databases" ? "bottom" : "side");

/** `l` with the addon panes `ids` that no area holds yet appended to the side panel (in memory). */
export function withPanes(l: Layout, ids: readonly AddonPaneId[]): Layout {
  const held = new Set([...l.areas.side, ...l.areas.bottom]);
  const add = ids.filter((p) => !held.has(p));
  return add.length ? { ...l, areas: { ...l.areas, side: [...l.areas.side, ...add] } } : l;
}

/** The pane an area shows: the newest of `hist` that it holds, else the browser's `remembered` one if it holds it, else files, else its first. */
export function activePane(panes: PaneId[], hist: readonly string[], remembered?: PaneId): PaneId | undefined {
  for (const h of hist) if (panes.includes(h as PaneId)) return h as PaneId;
  if (remembered && panes.includes(remembered)) return remembered;
  return panes.includes("files") ? "files" : panes[0];
}

/** GH-381: the last selected pane per panel, and overall (the Pane sheet's value), per browser. */
export type PaneTabs = Partial<Record<DockArea, PaneId>> & { narrow?: PaneId | "session" };
const TABS_KEY = "agent-deck.paneTabs";
const NO_TABS: PaneTabs = {};

/** Never throws: bad input reads as empty; unknown panes and panes remembered under the wrong fixed panel drop. */
export function parsePaneTabs(raw: string | null): PaneTabs {
  try {
    const v = raw === null ? undefined : (JSON.parse(raw) as Record<string, unknown>);
    if (!v || typeof v !== "object" || Array.isArray(v)) return NO_TABS;
    const t: PaneTabs = {};
    for (const a of ["side", "bottom"] as const) {
      const p = v[a];
      if (isPaneId(p) && areaOf(p) === a) t[a] = p;
    }
    if (isPaneId(v.narrow) || v.narrow === "session") t.narrow = v.narrow;
    return Object.keys(t).length ? t : NO_TABS;
  } catch {
    return NO_TABS;
  }
}

// Storage blocked: the remembered tabs last while the page is open.
let tabsMemory: PaneTabs | undefined;
let tabsCache: { raw: string | null; tabs: PaneTabs } | undefined;

/** The stored tabs; the same object while the stored string is equal. A page reads them once at load (no storage-event sync: another browser tab's picks must not change what this one shows). */
export function loadPaneTabs(): PaneTabs {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!tabsCache || tabsCache.raw !== raw) tabsCache = { raw, tabs: parsePaneTabs(raw) };
    return tabsCache.tabs;
  } catch {
    return tabsMemory ?? NO_TABS;
  }
}

export function savePaneTabs(t: PaneTabs) {
  tabsMemory = Object.keys(t).length ? t : NO_TABS;
  try {
    if (Object.keys(t).length) localStorage.setItem(TABS_KEY, JSON.stringify(t));
    else localStorage.removeItem(TABS_KEY);
  } catch {
    // See `tabsMemory`.
  }
}

/** Remembers a selection per browser: the overall (narrow) pane, and for a panel pane its fixed panel's tab too. */
export const withPane = (t: PaneTabs, p: PaneId | "session"): PaneTabs => (p === "session" ? { ...t, narrow: p } : { ...t, narrow: p, [areaOf(p)]: p });

export function rememberPane(p: PaneId | "session") {
  const t = loadPaneTabs();
  const n = withPane(t, p);
  if (n.narrow === t.narrow && n.side === t.side && n.bottom === t.bottom) return;
  savePaneTabs(n);
}

/** The open Bottom panel tabs, in fixed order, remembered per browser. Absent before independent tabs (legacy: the open flag showed both). */
export const BOTTOM_TABS_KEY = "agent-deck.bottomTabs";

/** Never throws: bad input reads as no open tabs; unknown panes drop and the fixed Bottom order wins. */
export function parseBottomTabs(raw: string | null): PaneId[] {
  try {
    const v = raw === null ? undefined : JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return BOTTOM_PANES.filter((p) => v.includes(p));
  } catch {
    return [];
  }
}

// Storage blocked: the open tabs last while the page is open.
let bottomTabsMemory: PaneId[] | undefined;

/** The stored open Bottom panel tabs; `undefined` when no choice is stored yet (or storage is blocked and none was seen). */
export function loadBottomTabs(): PaneId[] | undefined {
  let raw: string | null;
  try {
    raw = localStorage.getItem(BOTTOM_TABS_KEY);
  } catch {
    return bottomTabsMemory;
  }
  if (raw === null) return undefined;
  const tabs = parseBottomTabs(raw);
  bottomTabsMemory = tabs;
  return tabs;
}

export function saveBottomTabs(tabs: readonly PaneId[]) {
  const list = BOTTOM_PANES.filter((p) => tabs.includes(p));
  bottomTabsMemory = list;
  try {
    localStorage.setItem(BOTTOM_TABS_KEY, JSON.stringify(list));
  } catch {
    // See `bottomTabsMemory`.
  }
}

const LEGACY_LAYOUT_KEYS = ["agent-deck.layout", "agent-deck.terminalDock", "agent-deck.dockedSessions"];

/** Drops the stored layout settings of removed features (moved panes, side flip, old terminal dock, docked sessions); blocked storage is ignored. */
export function clearLegacyLayoutKeys() {
  for (const key of LEGACY_LAYOUT_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage blocked: nothing to clean.
    }
  }
}
