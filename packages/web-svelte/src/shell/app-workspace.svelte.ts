// Workspace slice: tabs, the active tab and its derivations, open and close (TUI-only, ADR-0011).
import { pre } from "./app-pre.svelte.ts";
import { untrack } from "svelte";
import { LOCAL_SIDE, type SessionInfo } from "@agent-deck/protocol";
import { hashId, hashTab } from "@web/app-shell.ts";
import { phaseOf } from "@web/lifecycle.ts";
import { displayTitle } from "@web/sessions.ts";
import { usableSides } from "@web/side-info.ts";
import { isSession } from "@web/split.ts";
import { NEW_TAB, type TabSnapshot, type TabSnapshotMap, loadTabSnapshots, openFromHash, patchTabSnapshots, pruneTabSnapshots, runFromHash, saveTabSnapshots, tabHash } from "@web/tabs.ts";
import { type WorkspaceEffect, createWorkspaceLayout, loadWorkspace } from "@web/workspace-layout.ts";
import { minWidth } from "@/lib/runes/layout.svelte";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, SessionViewMode, TranscriptScrollState, WsSlice } from "./app-types.ts";
import { watch } from "./runes.svelte.ts";

/** A notification new-window URL may carry the owning Side (?side=...): apply it before the workspace loads and clean the URL. */
function takeInitialSideHint(): string | undefined {
  if (location.pathname.startsWith("/tools")) return undefined;
  try {
    const url = new URL(location.href);
    const side = url.searchParams.get("side") || undefined;
    if (side) {
      url.searchParams.delete("side");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    return side;
  } catch {
    return undefined;
  }
}

export function createWs(app: App): WsSlice {
  const lgRune = minWidth(() => 1024);
  const initialSide = takeInitialSideHint();
  // Per-tab side / title snapshots persisted in this browser (ADR-0048): offline or inactive-Side tabs keep their identity.
  const loadedSnapshots = loadTabSnapshots();
  let snapshots = $state.raw<TabSnapshotMap>(loadedSnapshots);
  function setSnapshots(next: TabSnapshotMap) {
    if (next === snapshots) return;
    snapshots = next;
    saveTabSnapshots(next);
  }
  function noteTabMeta(id: string, patch: TabSnapshot) {
    setSnapshots(patchTabSnapshots(snapshots, id, patch));
  }
  function dropTabMeta(id: string) {
    if (!(id in snapshots)) return;
    const { [id]: _drop, ...rest } = snapshots;
    setSnapshots(rest);
  }
  const store = createWorkspaceLayout(
    {
      splitFits: (s) => app.split.fits(s),
      exists: (id) => existsTab(id),
      live: (o) => {
        const state = app.conn.rowOf(o)?.state;
        return !!state && state !== "exited";
      },
      newKey: () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      perform: (e) => performLayout(e),
    },
    loadWorkspace(location.hash, lgRune.current),
  );
  // The initial deep link's Side hint is recorded before the first list loads, so a recovered/offline tab keeps its identity.
  if (initialSide) {
    const first = store.get().active;
    if (first && first !== NEW_TAB) setSnapshots(patchTabSnapshots(loadedSnapshots, first, { side: initialSide }));
  }
  let lay = $state.raw(store.get());
  const off = store.onChange(() => (lay = store.get()));
  $effect(() => off);
  pre(() => {
    const on = lgRune.current;
    untrack(() => void store.dispatch({ type: "wide", on }));
  });
  let scrollKeys = $state.raw<Record<string, number>>({});
  let refocus: string | undefined;
  // In-memory per-session view state kept across the /tools workspace unmount (never in localStorage).
  let sessionModes = $state.raw<Record<string, SessionViewMode>>({});
  function sessionMode(id: string): SessionViewMode {
    return sessionModes[id] ?? "tui";
  }
  function setSessionMode(id: string, mode: SessionViewMode) {
    if (mode === "tui") {
      if (!(id in sessionModes)) return;
      const { [id]: _gone, ...rest } = sessionModes;
      sessionModes = rest;
      return;
    }
    if (sessionModes[id] === mode) return;
    sessionModes = { ...sessionModes, [id]: mode };
  }
  let transcriptScrolls = $state.raw<Record<string, TranscriptScrollState>>({});
  function transcriptScrollOf(id: string): TranscriptScrollState | undefined {
    return transcriptScrolls[id];
  }
  function saveTranscriptScroll(id: string, state: TranscriptScrollState) {
    const prev = transcriptScrolls[id];
    if (prev && prev.pinned === state.pinned && prev.anchor === state.anchor) return;
    transcriptScrolls = { ...transcriptScrolls, [id]: state.anchor !== undefined ? { anchor: state.anchor, pinned: state.pinned } : { pinned: state.pinned } };
  }
  const EMPTY_DIRS: ReadonlySet<string> = new Set();
  let fileTreeExpanded = $state.raw<Record<string, ReadonlySet<string>>>({});
  function fileTreeExpandedOf(key: string): ReadonlySet<string> {
    return fileTreeExpanded[key] ?? EMPTY_DIRS;
  }
  function saveFileTreeExpanded(key: string, dirs: ReadonlySet<string>) {
    const prev = fileTreeExpanded[key];
    if (prev && prev.size === dirs.size && [...dirs].every((d) => prev.has(d))) return;
    fileTreeExpanded = { ...fileTreeExpanded, [key]: new Set(dirs) };
  }
  // Returning from /tools: only visible Session tabs attach immediately; hidden tabs stay gated until first visibility.
  let attachPending = $state.raw<ReadonlySet<string>>(new Set());
  watch(
    () => !!app.route?.tool,
    () => {
      if (!app.route?.tool) return;
      attachPending = new Set(lay.tabs.filter((id) => id !== NEW_TAB));
    },
  );
  function sessionAttachAllowed(id: string, onScreen: boolean): boolean {
    return onScreen || !attachPending.has(id);
  }
  function noteSessionVisible(id: string): void {
    if (!attachPending.has(id)) return;
    const next = new Set(attachPending);
    next.delete(id);
    attachPending = next;
  }

  const tabs = $derived(lay.tabs);
  const activeId = $derived(lay.active);
  const strip = $derived(lay.tabs);
  const openTabIds = $derived(new Set(tabs));
  const currentId = $derived(activeId);
  const stateOf = (id: string | undefined) => (id ? app.conn.tuiStates[id]?.state ?? app.conn.rowOf(id)?.state : undefined);
  const phase = $derived(phaseOf(stateOf(currentId)));

  const sessionOf = (id: string): SessionInfo | undefined => app.conn.infos[id] ?? app.conn.rowOf(id);
  /** The owning side recorded/learned for a tab (snapshot, per-Side lists, Side events), undefined when unknown. */
  const knownTabSide = (id: string): string | undefined => {
    const learned = app.conn.sessionSides[id];
    if (learned) return learned;
    const saved = snapshots[id]?.side;
    if (saved) return saved;
    if (app.conn.rowOf(id)) return app.conn.sidebarSide;
    const row = sessionOf(id);
    if (row?.cwd) return app.conn.sideOf.sideOf(row.cwd);
    return undefined;
  };
  const tabSide = (id: string) => knownTabSide(id) ?? LOCAL_SIDE;
  const rawTitleOf = (id: string) => app.conn.rowOf(id)?.title || app.conn.titles[id] || snapshots[id]?.title || (sessionOf(id) as (SessionInfo & { title?: string }) | undefined)?.title;
  const active = $derived(currentId && currentId !== NEW_TAB ? sessionOf(currentId) : undefined);
  const shown = $derived(active);
  const loadingMain = false;
  const hosted = $derived(shown);
  /** The active Session tab's owning side (its tab snapshot/list ownership), independent of the sidebar selector. */
  const activeSessionSide = $derived(currentId && currentId !== NEW_TAB ? tabSide(currentId) : undefined);
  /** A Session tab whose owning Side is offline / blocked / removed keeps its overlay instead of a stale (fake operable) session. */
  const offlineOf = (id: string): { id: string; side: string; title?: string } | undefined => {
    if (!id || id === NEW_TAB) return undefined;
    const side = knownTabSide(id) ?? LOCAL_SIDE;
    if (side === LOCAL_SIDE) return undefined;
    if (usableSides(app.conn.sides).some((s) => s.id === side)) return undefined;
    // Before side.list answers a cached row is not declared offline yet (the previous Side may simply be reconnecting).
    if (!app.conn.sidesLoaded) return undefined;
    const snap = snapshots[id];
    const row = sessionOf(id) as (SessionInfo & { title?: string }) | undefined;
    const title = snap?.title ?? row?.title;
    return { id, side, ...(title ? { title } : {}) };
  };
  const offlineTabs = $derived.by(() => {
    const out: Record<string, { id: string; side: string; title?: string }> = {};
    for (const id of lay.tabs) {
      const off = offlineOf(id);
      if (off) out[id] = off;
    }
    return out;
  });
  const offlineTab = $derived(currentId ? offlineTabs[currentId] : undefined);
  const mainShown = $derived(!!shown || !!offlineTab);

  const cwdOfOwner = (o: string) => sessionOf(o)?.cwd;
  const ownerTitle = (o: string) => displayTitle(rawTitleOf(o) || "Untitled");
  const existsTab = (id: string) => {
    if (id === NEW_TAB) return true;
    if (sessionOf(id)) return true;
    const saved = snapshots[id]?.side;
    return !!saved && saved !== LOCAL_SIDE;
  };
  const tabRetained = (id: string) => id !== NEW_TAB && knownTabSide(id) !== undefined;

  function performLayout(e: WorkspaceEffect) {
    if (e.type === "url") {
      e.push ? history.pushState(null, "", e.hash!) : history.replaceState(null, "", e.hash ?? location.pathname + location.search);
      app.route?.rememberWorkspace();
    } else if (e.type === "tabOpened") requestAnimationFrame(() => app.alerts.tabOpened());
    else if (e.type === "sessionGone") app.conn.error = t("app.main.sessionGone");
  }

  function openUi(id: string | undefined) {
    app.conn.error = undefined;
    app.ui.drawer = false;
    void id;
  }
  function afterOpen(before: string | undefined) {
    if (store.get().active !== before) {
      app.conn.error = undefined;
      app.ui.drawer = false;
    }
  }
  function open(id: string | undefined, keepHash = false) {
    id = app.conn.resolveId(id);
    openUi(id);
    store.dispatch({ type: "open", id, fromUrl: keepHash });
  }

  let syncSeq = 0;
  let deferredSide: { id: string; side: string } | undefined;
  /** Resolves the session's owning side and switches the sidebar Side selector when it is this Hub or a ready Configured Side (ADR-0048). */
  async function syncSideForSession(id: string, hint?: string) {
    if (!id || id === NEW_TAB) return;
    const token = ++syncSeq;
    let side = hint || undefined;
    if (!side) {
      side = knownTabSide(id);
      if (!side) {
        if (app.conn.status !== "connected" || !app.conn.client) return;
        side = await app.conn.resolveSessionSide(id);
        if (!side) return;
        noteTabMeta(id, { side });
        if (token !== syncSeq || store.get().active !== id) return;
        applySide(id, side);
        return;
      }
    }
    noteTabMeta(id, { side });
    if (token !== syncSeq || store.get().active !== id) return;
    applySide(id, side);
  }
  function applySide(id: string, side: string) {
    if (!app.conn.selectSideIfAvailable(side) && !app.conn.sidesLoaded && side !== LOCAL_SIDE) deferredSide = { id, side };
  }
  watch(
    () => app.conn.sidesLoaded,
    () => {
      const d = deferredSide;
      deferredSide = undefined;
      if (d && app.conn.sidesLoaded && store.get().active === d.id) app.conn.selectSideIfAvailable(d.side);
    },
  );

  /** Opening from a session entry (sidebar, deep link, notification, palette): opens the tab and syncs the sidebar Side selector. */
  function openFrom(id: string | undefined, opts: { side?: string; keepHash?: boolean } = {}) {
    const target = app.conn.resolveId(id);
    open(target, opts.keepHash ?? false);
    if (target && target !== NEW_TAB) void syncSideForSession(target, opts.side);
  }

  /** An old SDK tab or /clear heir re-keyed to the row that owns the conversation. */
  function follow(from: string, to: string) {
    const prevSnap = snapshots[from];
    if (prevSnap?.side) noteTabMeta(to, { side: prevSnap.side });
    if (store.get().tabs.includes(from)) {
      const row = app.conn.rowOf(to) ?? app.conn.infos[to];
      if (!app.conn.infos[to] && row) {
        const { title: _title, lastActivity: _last, transcript: _transcript, ...info } = row as SessionInfo & { title?: string; lastActivity?: number; transcript?: boolean };
        app.conn.infos = { ...app.conn.infos, [to]: info };
      }
      if (!app.conn.titles[to]) app.conn.titles = { ...app.conn.titles, [to]: (row as { title?: string } | undefined)?.title ?? "New session" };
    }
    const isShown = hashId() === from;
    if (isShown) openUi(to);
    store.dispatch({ type: "heir", from, to });
    if (hashId() === from) {
      history.replaceState(null, "", tabHash(to));
      app.route?.rememberWorkspace();
    }
  }

  function closeTabs(gone: Set<string>) {
    if (!gone.size) return;
    if (gone.has(hashTab() ?? "")) openUi(undefined);
    store.dispatch({ type: "dropOwners", owners: [...gone] });
  }

  function close(id: string): boolean | void {
    const before = store.get().active;
    store.dispatch({ type: "close", id });
    afterOpen(before);
  }

  function focusShownPrompt(id = activeId) {
    if (id !== NEW_TAB) app.panels.showSession();
    else app.panels.bottomMax = false;
  }

  // Browser Back / Forward between session and subagent views.
  $effect(() => {
    const onPop = () => {
      const tab = app.conn.resolveId(hashTab());
      if (tab) {
        openUi(tab);
        bumpScroll(tab);
      }
      store.dispatch({ type: "url", tab, run: runFromHash(location.hash) });
      if (tab && tab !== NEW_TAB && !app.route?.tool) void syncSideForSession(tab);
    };
    const onHash = () => {
      if (app.route?.tool || openFromHash(location.hash)) return;
      const tab = app.conn.resolveId(hashTab());
      if (!tab) return;
      openUi(tab);
      bumpScroll(tab);
      store.dispatch({ type: "url", tab, run: runFromHash(location.hash) });
      if (tab !== NEW_TAB) void syncSideForSession(tab);
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("hashchange", onHash);
    return () => (window.removeEventListener("popstate", onPop), window.removeEventListener("hashchange", onHash));
  });
  // Tab snapshots: keep the owning side and last title for every open / closed tab (offline and inactive-Side tabs stay identified).
  function syncSnapshots() {
    let next = snapshots;
    const keep = new Set([...lay.tabs, ...lay.closed.map((c) => c.id)]);
    for (const id of keep) {
      if (id === NEW_TAB) continue;
      const row = sessionOf(id) as (SessionInfo & { title?: string }) | undefined;
      const item = app.conn.rowOf(id);
      const title = item?.title || app.conn.titles[id] || row?.title || snapshots[id]?.title;
      const side = app.conn.sessionSides[id] ?? (item ? app.conn.sidebarSide : undefined) ?? snapshots[id]?.side ?? (row?.cwd ? app.conn.sideOf.sideOf(row.cwd) : undefined);
      const patch: TabSnapshot = {};
      if (side) patch.side = side;
      if (title) patch.title = title;
      if (patch.side || patch.title) next = patchTabSnapshots(next, id, patch);
    }
    next = pruneTabSnapshots(next, keep);
    setSnapshots(next);
  }
  watch(
    () => [lay.tabs, lay.closed, app.conn.list, app.conn.titles, app.conn.sessionSides, app.conn.sidebarSide, app.conn.infos],
    () => syncSnapshots(),
  );
  // Inactive-Side / restored tabs on ready Sides pull their Side's list when needed (cached until the Side changes), so they
  // render without switching the sidebar; a Side that returned re-fetches its rows and titles.
  watch(
    () => [lay.tabs, snapshots, app.conn.connected, app.conn.sidesLoaded, app.conn.sidesRefresh, app.conn.listShown, app.conn.list, app.conn.sides, app.conn.infos, app.conn.sessionSides],
    () => {
      if (!app.conn.connected || !app.conn.sidesLoaded || !app.conn.listShown) return;
      for (const id of lay.tabs) {
        if (id === NEW_TAB) continue;
        const side = knownTabSide(id);
        if (!side) continue;
        if (side === LOCAL_SIDE || usableSides(app.conn.sides).some((s) => s.id === side)) void app.conn.hydrateSide(side);
      }
    },
  );
  // An initial deep link (#session) resolves its Side once the hub knows its Sides and its own list.
  let initialSynced = false;
  watch(
    () => [app.conn.connected, app.conn.sidesLoaded, app.conn.listShown],
    () => {
      if (initialSynced || !app.conn.connected || !app.conn.sidesLoaded || !app.conn.listShown) return;
      initialSynced = true;
      const id = store.get().active;
      if (id && id !== NEW_TAB) void syncSideForSession(id);
    },
  );
  // A hash written before this page's list knew the link: replace that tab with the row that owns the conversation, once the list has it.
  watch(
    () => app.conn.listLoaded,
    () => {
      if (!app.conn.listLoaded) return;
      const id = store.get().active;
      const owner = id ? app.conn.resolveId(id) : id;
      if (!id || !owner || owner === id) return;
      follow(id, owner);
    },
  );

  function bumpScroll(id: string) {
    const target = app.conn.resolveId(id) ?? id;
    scrollKeys = { ...scrollKeys, [target]: (scrollKeys[target] ?? 0) + 1 };
  }

  return {
    store,
    get lay() {
      return lay;
    },
    get lg() {
      return lgRune.current;
    },
    get tabs() {
      return tabs;
    },
    get activeId() {
      return activeId;
    },
    get run() {
      return lay.run;
    },
    get split() {
      return lay.split;
    },
    get tabKeys() {
      return lay.tabKeys;
    },
    get heirOf() {
      return lay.heirOf;
    },
    get closedTabs() {
      return lay.closed;
    },
    get strip() {
      return strip;
    },
    get openTabIds() {
      return openTabIds;
    },
    get currentId() {
      return currentId;
    },
    get phase() {
      return phase;
    },
    get active() {
      return active;
    },
    get shown() {
      return shown;
    },
    get hosted() {
      return hosted;
    },
    get loadingMain() {
      return loadingMain;
    },
    get mainShown() {
      return mainShown;
    },
    get activeSessionSide() {
      return activeSessionSide;
    },
    get offlineTab() {
      return offlineTab;
    },
    get offlineTabs() {
      return offlineTabs;
    },
    get tabSnapshots() {
      return snapshots;
    },
    tabSnapshotSide: (id) => snapshots[id]?.side,
    tabSide,
    tabTitleSnapshot: (id) => snapshots[id]?.title,
    noteTabMeta,
    dropTabMeta,
    tabRetained,
    get scrollKeys() {
      return scrollKeys;
    },
    set scrollKeys(v) {
      scrollKeys = v;
    },
    bumpScroll,
    get refocus() {
      return refocus;
    },
    set refocus(v) {
      refocus = v;
    },
    sessionAttachAllowed,
    noteSessionVisible,
    sessionMode,
    setSessionMode,
    transcriptScrollOf,
    saveTranscriptScroll,
    fileTreeExpandedOf,
    saveFileTreeExpanded,
    open,
    openFrom,
    syncSideForSession,
    openUi,
    afterOpen,
    close,
    closeTabs,
    follow,
    sessionOf,
    cwdOfOwner,
    ownerTitle,
    existsTab,
    focusShownPrompt,
  };
}
