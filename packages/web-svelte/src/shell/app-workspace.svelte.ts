// Workspace slice: tabs, the active tab and its derivations, open and close (TUI-only, ADR-0011).
import { pre } from "./app-pre.svelte.ts";
import { untrack } from "svelte";
import { LOCAL_SIDE, type SessionInfo } from "@agent-deck/protocol";
import { hashId, hashTab } from "@web/app-shell.ts";
import { areaOf, loadLayout, type PaneId } from "@web/layout.ts";
import { phaseOf } from "@web/lifecycle.ts";
import { editorKey, isItem, isStandalone, kindOf, ownerOf, parseRef, sideOfRef } from "@web/pane-ref.ts";
import { displayTitle } from "@web/sessions.ts";
import { isSession } from "@web/split.ts";
import { NEW_TAB, runFromHash, tabHash } from "@web/tabs.ts";
import { type WorkspaceEffect, createWorkspaceLayout, loadWorkspace, stripOf } from "@web/workspace-layout.ts";
import { minWidth } from "@/lib/runes/layout.svelte";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, WsSlice } from "./app-types.ts";
import { watch } from "./runes.svelte.ts";

export function createWs(app: App): WsSlice {
  const lgRune = minWidth(() => 1024);
  const store = createWorkspaceLayout(
    {
      splitFits: (s) => app.split.fits(s),
      groupOf: (id) => app.tabs.groupOfTab(id),
      exists: (id) => existsTab(id),
      live: (o) => {
        const state = app.conn.list.find((x) => x.id === o)?.state;
        return !!state && state !== "exited";
      },
      grouped: () => app.tabs.keysFinal,
      newKey: () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      perform: (e) => performLayout(e),
    },
    loadWorkspace(location.hash, lgRune.current),
  );
  let lay = $state.raw(store.get());
  const off = store.onChange(() => (lay = store.get()));
  $effect(() => off);
  pre(() => {
    const on = lgRune.current;
    untrack(() => void store.dispatch({ type: "wide", on }));
  });
  $effect(() => store.watchDocked());

  let scrollKeys = $state.raw<Record<string, number>>({});
  let refocus: string | undefined;

  const tabs = $derived(lay.tabs);
  const pinned = $derived(lay.pinned);
  const pinnedSet = $derived(new Set(pinned));
  const activeId = $derived(lay.active);
  const strip = $derived(stripOf(lay));
  const openTabIds = $derived(new Set(tabs));
  const paneRef = $derived(parseRef(activeId));
  const currentId = $derived(paneRef ? paneRef.owner : activeId);
  const stateOf = (id: string | undefined) => (id ? app.conn.tuiStates[id]?.state ?? app.conn.list.find((s) => s.id === id)?.state : undefined);
  const phase = $derived(phaseOf(stateOf(currentId)));
  const justFinished = false;

  const sessionOf = (id: string): SessionInfo | undefined => app.conn.infos[id] ?? app.conn.list.find((s) => s.id === id);
  const active = $derived(currentId && currentId !== NEW_TAB ? sessionOf(currentId) : undefined);
  const viewOf = (_id: string) => undefined;
  const view = $derived(undefined);
  const shown = $derived(active);
  const loadingTab = (_id: string) => false;
  const loadingMain = false;
  const hosted = $derived(shown);
  const mainShown = $derived(!!shown || !!paneRef);

  const cwdOfOwner = (o: string) => sessionOf(o)?.cwd;
  const ownerTitle = (o: string) => displayTitle(app.conn.list.find((s) => s.id === o)?.title || app.conn.titles[o] || "Untitled");
  const existsTab = (id: string) => {
    if (id === NEW_TAB) return true;
    if (isStandalone(id)) {
      // A standalone page or file tab belongs to one Side: it closes only when that Side leaves the configuration (an
      // unavailable, restarting or not-yet-listed Side keeps its tab). The list must be known first.
      const side = sideOfRef(id);
      if (side === undefined || app.conn.sides === undefined) return true;
      return side === LOCAL_SIDE || app.conn.sides.some((s) => s.id === side);
    }
    return app.conn.list.some((s) => s.id === ownerOf(id)) && (!kindOf(id) || isItem(id) || areaOf(loadLayout(), kindOf(id) as PaneId) === "main");
  };

  /** The Side of a tab: standalone refs carry theirs; a Session file tab takes its owner Session's Side. */
  const sideOfTab = (id: string): string | undefined => {
    const own = sideOfRef(id);
    if (own !== undefined) return own;
    const r = parseRef(id);
    if (r?.kind !== "file") return undefined;
    const cwd = sessionOf(r.owner)?.cwd;
    return cwd ? app.conn.sideOf.sideOf(cwd) : undefined;
  };
  /** The editor key of a file ref: its Side and path. */
  const editorKeyOfTab = (id: string): string | undefined => {
    const r = parseRef(id);
    if (r?.kind !== "file") return undefined;
    const side = sideOfTab(id);
    return side === undefined ? undefined : editorKey(side, r.path ?? "");
  };

  function performLayout(e: WorkspaceEffect) {
    if (e.type === "url") e.push ? history.pushState(null, "", e.hash!) : history.replaceState(null, "", e.hash ?? location.pathname + location.search);
    else if (e.type === "tabOpened") requestAnimationFrame(() => app.alerts.tabOpened());
    else if (e.type === "revealDock") (e.area === "side" && (app.panels.bottomMax = false), app.panels.openArea(e.area));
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

  /** An old SDK tab or /clear heir re-keyed to the row that owns the conversation. */
  function follow(from: string, to: string) {
    if (store.get().tabs.includes(from)) {
      const row = app.conn.list.find((x) => x.id === to) ?? app.conn.infos[to];
      if (!app.conn.infos[to] && row) {
        const { title: _title, lastActivity: _last, transcript: _transcript, ...info } = row as SessionInfo & { title?: string; lastActivity?: number; transcript?: boolean };
        app.conn.infos = { ...app.conn.infos, [to]: info };
      }
      if (!app.conn.titles[to]) app.conn.titles = { ...app.conn.titles, [to]: (row as { title?: string } | undefined)?.title ?? "New session" };
    }
    const isShown = hashId() === from;
    if (isShown) openUi(to);
    store.dispatch({ type: "heir", from, to });
    if (hashId() === from) history.replaceState(null, "", tabHash(to));
  }

  function closeTabs(gone: Set<string>) {
    if (!gone.size) return;
    if (gone.has(ownerOf(hashTab() ?? ""))) openUi(undefined);
    store.dispatch({ type: "dropOwners", owners: [...gone] });
  }

  function close(id: string): boolean | void {
    app.docks.forgetCtl(id);
    if (kindOf(id) === "file") {
      if (!app.tabs.askDirtyFiles([id]).length) return false;
      const key = editorKeyOfTab(id);
      if (key && app.panels.editors.get().tabs[key]?.item) app.panels.editors.discard([key]);
    }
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
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  });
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
    get pinned() {
      return pinned;
    },
    get pinnedSet() {
      return pinnedSet;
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
    get docked() {
      return lay.docked;
    },
    get dockSel() {
      return lay.dockSel;
    },
    get dockRun() {
      return lay.dockRun;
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
    get paneRef() {
      return paneRef;
    },
    get currentId() {
      return currentId;
    },
    get phase() {
      return phase;
    },
    get justFinished() {
      return justFinished;
    },
    get active() {
      return active;
    },
    get view() {
      return view;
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
    open,
    openUi,
    afterOpen,
    close,
    closeTabs,
    follow,
    sessionOf,
    sideOfTab,
    editorKeyOfTab,
    cwdOfOwner,
    ownerTitle,
    viewOf,
    loadingTab,
    existsTab,
    focusShownPrompt,
  };
}
