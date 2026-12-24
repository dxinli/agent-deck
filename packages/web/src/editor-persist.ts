// Open editor tabs survive a reload (docs/spec.md "Editor tabs", GH-366): the tab list in localStorage (per browser), unsaved drafts in sessionStorage
// (this browser tab only). Every storage access is guarded: a blocked or full storage skips the write (the unload warning still guards unsaved edits).
import { LOCAL_SIDE } from "@agent-deck/protocol";
import type { EditorTransport, Tab } from "./files.ts";
import { isDirty } from "./files.ts";
import { editorKey, editorKeyParts } from "./pane-ref.ts";

const LIST_KEY = "agent-deck.editorTabs";
const DRAFTS_KEY = "agent-deck.editorDrafts";

/** `side` + `path`: the editor identity (ADR 0015); `transport` defaults to "fs" (`machine` for the Filesystem page). */
export type SavedTab = { path: string; side: string; transport?: EditorTransport; preview?: boolean; item?: boolean; outside?: boolean; htmlView?: "preview" };
/** Keyed by editor key (`editorKey(side, path)`). `mtime`: the disk version the draft is based on; `conflict`: a newer disk version was already seen (the draft must not overwrite it). */
export type SavedDrafts = Record<string, { draft: string; mtime: number; conflict?: true }>;
/** `active` and `recent` are editor keys. */
export type Saved = { tabs: SavedTab[]; active?: string; recent: string[]; drafts: SavedDrafts };
/** `write` returns false when the drafts could not be kept (full storage). */
export type EditorStorage = { load: () => Saved; write: (s: Saved) => boolean | void };

export const emptySaved = (): Saved => ({ tabs: [], recent: [], drafts: {} });

/** What to persist for the current tabs (dirty text tabs keep a draft; `recent`: most recently active first). */
export function toSaved(s: { tabs: Record<string, Tab>; activePath?: string; recent: string[] }): Saved {
  const tabs = Object.values(s.tabs).map(
    (t): SavedTab => ({
      path: t.path,
      side: t.side,
      ...(t.transport === "machine" ? { transport: "machine" as const } : {}),
      ...(t.preview ? { preview: true } : {}),
      ...(t.item ? { item: true } : {}),
      ...(t.outside ? { outside: true } : {}),
      ...(t.htmlView ? { htmlView: t.htmlView } : {}),
    }),
  );
  const drafts: SavedDrafts = {};
  for (const [key, t] of Object.entries(s.tabs)) if (!t.media && isDirty(t)) drafts[key] = { draft: t.draft, mtime: t.mtime, ...(t.conflict ? { conflict: true as const } : {}) };
  return { tabs, active: s.activePath && s.tabs[s.activePath] ? s.activePath : undefined, recent: s.recent.filter((k) => s.tabs[k]), drafts };
}

const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A v1 key is a bare path (only the local Side had tabs); v2 keys are editor keys. */
const draftKey = (key: string): { key: string; path: string; side: string } => {
  const parts = editorKeyParts(key);
  if (parts) return { key, ...parts };
  return { key: editorKey(LOCAL_SIDE, key), path: key, side: LOCAL_SIDE };
};
const savedTab = (t: Record<string, unknown>, side: string): SavedTab => ({
  path: t.path as string,
  side,
  ...(t.transport === "machine" ? { transport: "machine" as const } : {}),
  ...(t.preview === true ? { preview: true } : {}),
  ...(t.item === true ? { item: true } : {}),
  ...(t.outside === true ? { outside: true } : {}),
  ...(t.htmlView === "preview" ? { htmlView: "preview" as const } : {}),
});

/** Junk or another version yields nothing. v1 (bare paths, local Side only) is read as local `fs` tabs; a draft whose path is missing from the list is appended as a tab. */
export function parseSaved(rawList: string | null, rawDrafts: string | null): Saved {
  const out = emptySaved();
  const parse = (raw: string | null): unknown => {
    try {
      return raw ? JSON.parse(raw) : undefined;
    } catch {
      return undefined;
    }
  };
  const l = parse(rawList);
  if (obj(l) && (l.v === 1 || l.v === 2) && Array.isArray(l.tabs)) {
    const v1 = l.v === 1;
    const seen = new Set<string>();
    for (const raw of l.tabs) {
      if (!obj(raw) || typeof raw.path !== "string") continue;
      const tab = savedTab(raw, v1 ? LOCAL_SIDE : typeof raw.side === "string" && raw.side !== "" ? raw.side : LOCAL_SIDE);
      const key = editorKey(tab.side, tab.path);
      if (seen.has(key)) continue;
      seen.add(key);
      out.tabs.push(tab);
    }
    if (typeof l.active === "string") out.active = v1 ? editorKey(LOCAL_SIDE, l.active) : l.active;
    out.recent = strings(l.recent).map((k) => (v1 ? editorKey(LOCAL_SIDE, k) : k));
  }
  const d = parse(rawDrafts);
  if (obj(d)) {
    for (const [rawKey, v] of Object.entries(d)) {
      if (!obj(v) || typeof v.draft !== "string" || typeof v.mtime !== "number") continue;
      const k = draftKey(rawKey);
      out.drafts[k.key] = { draft: v.draft, mtime: v.mtime, ...(v.conflict === true ? { conflict: true as const } : {}) };
      if (!out.tabs.some((t) => editorKey(t.side, t.path) === k.key)) out.tabs.push({ path: k.path, side: k.side });
    }
  }
  return out;
}

type Area = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const areas = (): { local?: Area; session?: Area } => {
  const pick = (f: () => Area) => {
    try {
      return f();
    } catch {
      return undefined;
    }
  };
  return { local: pick(() => localStorage), session: pick(() => sessionStorage) };
};
const read = (a: Area | undefined, key: string) => {
  try {
    return a?.getItem(key) ?? null;
  } catch {
    return null;
  }
};
const put = (a: Area | undefined, key: string, value: string): boolean => {
  try {
    a?.setItem(key, value);
    return true;
  } catch {
    // Quota or blocked storage: skip. shortcut: no size cap, upgrade when quota errors show up.
    return false;
  }
};

export function loadSaved(): Saved {
  const { local, session } = areas();
  return parseSaved(read(local, LIST_KEY), read(session, DRAFTS_KEY));
}

/** False when the drafts did not fit: the older drafts key goes too, so a stale draft never restores as the current one. */
export function writeSaved(s: Saved): boolean {
  const { local, session } = areas();
  put(local, LIST_KEY, JSON.stringify({ v: 2, tabs: s.tabs, active: s.active, recent: s.recent }));
  if (put(session, DRAFTS_KEY, JSON.stringify(s.drafts))) return true;
  try {
    session?.removeItem(DRAFTS_KEY);
  } catch {
    // blocked storage
  }
  return false;
}

/** Unpaired: the tabs and drafts of this browser go with its token. */
export function clearSaved() {
  const { local, session } = areas();
  for (const [a, k] of [[local, LIST_KEY], [session, DRAFTS_KEY]] as const) {
    try {
      a?.removeItem(k);
    } catch {
      // blocked storage: nothing to clear
    }
  }
}
