// Tabs slice: grouping, close variants, Undo, Clean up tabs, auto-close, unread marks, tab menu commands, Reopen closed tab (TUI-only, ADR-0011).
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { draftKeys, NEW_TAB_DRAFT } from "@web/drafts.ts";
import { isDirty } from "@web/files.ts";
import { baseName, dirName, relPath } from "@web/paths.ts";
import { PER_CWD, isItem, isPaneRef, isStandalone, kindOf, ownerOf, paneTabTitle, pathOf, sideOfRef } from "@web/pane-ref.ts";
import { externalHow, isExternalId } from "@web/open-external-menu.ts";
import { count, offer } from "@web/recommendations.ts";
import { displayTitle, loadSidebarView, VIEW_EVENT, worktreeName, type MergeContext } from "@web/sessions.ts";
import { tuiSessionState } from "@web/tab-status.ts";
import { autoCloseDue, autoCloseTargets, cleanupMenu as buildCleanupMenu, cleanupTargets, loadAutoClose, saveAutoClose, type AutoClose, type CleanupContext, type CleanupRule, type TabFacts } from "@web/tab-cleanup.ts";
import { loadTabCompact, loadTabGrouping, saveTabCompact, saveTabGrouping, tabGroup, type TabGrouping } from "@web/tab-grouping.ts";
import type { TabCommand } from "@web/tab-menu.ts";
import { loadUsed, pruneUsed, saveUsed, seedUsed, stampUsed } from "@web/tab-used.ts";
import { NEW_TAB, keysFinal as tabKeysFinal, closeTargets, projectName } from "@web/tabs.ts";
import { loadSeen, loadShownActivity, pruneShownActivity, saveSeen, saveShownActivity, type Seen } from "@web/unread.ts";
import { reopenable, stripOf } from "@web/workspace-layout.ts";
import { t } from "@/lib/runes/i18n.svelte";
import type { PaneId } from "@web/layout.ts";
import type { App, TabsSlice } from "./app-types.ts";
import { stable, sticky, watch } from "./runes.svelte.ts";
import { groupedTabs } from "@/chrome/tabs-bar.svelte.ts";

type UndoPart = { entries: { id: string; at: number }[]; wasActive?: string; onUndo?: () => void };

export function createTabs(app: App): TabsSlice {
  let grouping = $state.raw<TabGrouping>(loadTabGrouping());
  let compact = $state.raw(loadTabCompact());
  let autoClose = $state.raw<AutoClose>(loadAutoClose());
  let used = $state.raw(loadUsed());
  let seen = $state.raw<Record<string, Seen>>(loadSeen());
  let shownActivity = $state.raw(loadShownActivity());
  let mergeOn = $state.raw(loadSidebarView().merge);
  let revealSeq = $state.raw(0);
  let closingGroup = $state.raw<{ ids: string[]; name: string }>();
  const lastClosing = sticky(() => closingGroup);
  let undoToast: { key: number; parts: UndoPart[] } | undefined;

  $effect(() => {
    const sync = () => (mergeOn = loadSidebarView().merge);
    window.addEventListener(VIEW_EVENT, sync);
    return () => window.removeEventListener(VIEW_EVENT, sync);
  });

  const tabMerge = $derived<MergeContext | undefined>(mergeOn ? { origins: app.conn.origins, sideOf: (cwd) => app.conn.sideState.of(cwd)?.id ?? LOCAL_SIDE, sideOrder: app.conn.sides?.map((x) => x.id) ?? [], worktrees: app.conn.worktrees } : undefined);

  const groupOfTab = (id: string) => (id === NEW_TAB ? "" : tabGroup(app.ws.sessionOf(ownerOf(id))?.cwd, grouping, app.conn.worktrees, tabMerge).key);
  const keysFinal = $derived(tabKeysFinal(app.ws.tabs, app.conn.listShown, (id) => !!app.ws.sessionOf(id)));
  groupedTabs(
    () => app.ws.tabs,
    (tabs) => void app.ws.store.dispatch({ type: "reorder", tabs }),
    groupOfTab,
    () => keysFinal,
    () => app.ws.pinnedSet,
  );

  const stateOf = (id: string) => app.conn.tuiStates[id]?.state ?? app.conn.list.find((s) => s.id === id)?.state;
  const visibleOnScreen = $derived(new Set(app.split.visibleIds.filter((id) => id && app.ws.tabs.includes(id))));
  const lastActivityKey = $derived([...visibleOnScreen].map((id) => `${id}:${app.conn.list.find((s) => s.id === id)?.lastActivity ?? ""}`).join());
  watch(
    () => [app.ui.focused, lastActivityKey],
    () => {
      if (!app.ui.focused) return;
      let nextShown = shownActivity;
      let nextSeen = seen;
      for (const id of [...visibleOnScreen]) {
        const item = app.conn.list.find((s) => s.id === id);
        if (!item) continue;
        if ((nextShown[id] ?? -Infinity) < item.lastActivity) nextShown = { ...nextShown, [id]: item.lastActivity };
        if ((nextSeen[id]?.at ?? -Infinity) < item.lastActivity) nextSeen = { ...nextSeen, [id]: { ...nextSeen[id], at: item.lastActivity } };
      }
      if (nextShown !== shownActivity) {
        shownActivity = nextShown;
        saveShownActivity(nextShown);
      }
      if (nextSeen !== seen) {
        seen = nextSeen;
        saveSeen(nextSeen);
      }
    },
  );
  // Unread: a listed session whose last activity is newer than the record of showing it, or which needs input off screen.
  const unread = stable(
    () =>
      new Set(
        app.conn.list
          .filter((s) => {
            if (visibleOnScreen.has(s.id)) return false;
            if ((stateOf(s.id) ?? s.state) === "needs_input") return true;
            const shown = shownActivity[s.id] ?? seen[s.id]?.at;
            return shown !== undefined && s.lastActivity > shown;
          })
          .map((s) => s.id),
      ),
    (a, b) => a.size === b.size && [...a].every((x) => b.has(x)),
  );

  const changeGrouping = (g: TabGrouping) => {
    grouping = g;
    saveTabGrouping(g);
  };
  const changeCompact = (on: boolean) => {
    compact = on;
    saveTabCompact(on);
  };
  const changeAutoClose = (v: AutoClose) => {
    autoClose = v;
    saveAutoClose(v);
  };

  // Clean up tabs (GH-378): stamp the tab that was shown and the one that is shown now.
  let prevActive = app.ws.activeId;
  watch(
    () => app.ws.activeId,
    () => {
      const active = app.ws.activeId;
      used = stampUsed(used, [prevActive, active], Date.now());
      prevActive = active;
    },
  );
  watch(
    () => [app.ws.tabs, app.ws.closedTabs],
    () => {
      const keep = new Set([...app.ws.tabs, ...app.ws.closedTabs.map((c) => c.id)]);
      used = pruneUsed(seedUsed(used, app.ws.tabs, Date.now()), keep);
      shownActivity = pruneShownActivity(shownActivity, keep);
    },
  );
  watch(
    () => used,
    () => saveUsed(used),
  );
  $effect(() => {
    const onVis = () => document.visibilityState === "visible" && (used = stampUsed(used, [app.ws.store.get().active], Date.now()));
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  });

  const sideLabel = (side: string) => app.conn.sideOf.titleOf(side) ?? app.conn.sides?.find((x) => x.id === side)?.label ?? side;
  const ownerTitle = (o: string) => app.ws.ownerTitle(o);
  const paneTitle = (ref: string) => {
    const k = kindOf(ref)!;
    if (k === "file") {
      const path = pathOf(ref) ?? "";
      const name = baseName(path);
      const side = app.ws.sideOfTab(ref);
      // A basename shared by two Sides reads ambiguous: append the Side (ADR 0015).
      const clash = side !== undefined && app.ws.tabs.some((t) => t !== ref && kindOf(t) === "file" && baseName(pathOf(t) ?? "") === name && app.ws.sideOfTab(t) !== side);
      return clash ? `${name} · ${sideLabel(side)}` : name;
    }
    if (k === "filesystem" || k === "home-terminal") return paneTabTitle(k, sideLabel(sideOfRef(ref) ?? LOCAL_SIDE));
    const c = PER_CWD.includes(k) ? app.ws.cwdOfOwner(ownerOf(ref)) : undefined;
    return paneTabTitle(k, c ? (worktreeName(c, app.conn.worktrees) ?? projectName(c)) : ownerTitle(ownerOf(ref)));
  };
  /** The editor entry of a file ref (Session or standalone): keyed by its Side + path. */
  const editorTabOf = (id: string) => {
    const key = app.ws.editorKeyOfTab(id);
    return key ? app.panels.editors.get().tabs[key] : undefined;
  };
  const tabLabel = (id: string) => (isPaneRef(id) ? paneTitle(id) : ownerTitle(id));

  function tabInfo(id: string) {
    const s = app.ws.sessionOf(ownerOf(id));
    if (id === NEW_TAB) return { title: app.send.draftTitle || t("app.main.newSession"), unread: false };
    const g = tabGroup(s?.cwd, grouping, app.conn.worktrees, tabMerge);
    const groupInfo = keysFinal ? { group: g.key, groupLabel: g.label || undefined, groupSub: g.sub, groupColor: g.color || undefined, groupSides: g.multiSide } : { group: "" };
    const pk = kindOf(id);
    if (pk === "file" && isStandalone(id)) {
      const tab = editorTabOf(id);
      return { title: paneTitle(id) + (tab && isDirty(tab) ? " ●" : ""), kind: pk, path: pathOf(id), standalone: true, group: "", unread: false, transcript: false };
    }
    if (pk === "file") {
      const tab = editorTabOf(id);
      return { title: paneTitle(id) + (tab && isDirty(tab) ? " ●" : ""), kind: pk, path: pathOf(id), cwd: s?.cwd, ...groupInfo, worktree: s?.cwd ? worktreeName(s.cwd, app.conn.worktrees) : undefined, unread: false, transcript: false };
    }
    if (pk) return { title: paneTitle(id), kind: pk, standalone: isStandalone(id) || undefined, cwd: s?.cwd, ...groupInfo, worktree: s?.cwd ? worktreeName(s.cwd, app.conn.worktrees) : undefined, unread: false, transcript: false };
    const item = app.conn.list.find((l) => l.id === id);
    const raw = item?.title || app.conn.titles[id] || "Untitled";
    const tuiState = app.conn.tuiStates[id]?.state ?? item?.state;
    return { title: displayTitle(raw), cwd: s?.cwd, ...groupInfo, worktree: s?.cwd ? worktreeName(s.cwd, app.conn.worktrees) : undefined, state: tuiSessionState(tuiState) ?? s?.state, unread: unread.current.has(id), external: item?.external, cli: item?.cli, transcript: item?.transcript };
  }

  const dirtyFiles = (ids: string[]) =>
    ids.filter((id) => {
      const tab = kindOf(id) === "file" ? editorTabOf(id) : undefined;
      return !!tab && isDirty(tab);
    });
  const dirtyFileCount = (ids: string[]) => dirtyFiles(ids).length;
  function askDirtyFiles(ids: string[]): string[] {
    const dirty = dirtyFiles(ids);
    if (!dirty.length) return ids;
    const name = baseName(editorTabOf(dirty[0]!)?.path ?? pathOf(dirty[0]!) ?? "");
    const text = dirty.length === 1 ? t("app.main.discardOne", { name }) : t("app.main.discardMany", { count: dirty.length });
    return confirm(text) ? ids : ids.filter((id) => !dirty.includes(id));
  }

  function closeFromList(id: string) {
    const title = tabLabel(id);
    const wasActive = app.ws.store.get().active === id;
    if (app.ws.close(id) === false) return;
    if (id === NEW_TAB) return;
    app.ui.setToast({
      message: t("app.main.closed", { title }),
      action: {
        label: t("app.main.undo"),
        onClick: () => {
          if (!app.ws.existsTab(id)) return;
          if (wasActive) app.ws.openUi(id);
          app.ws.store.dispatch({ type: "restore", id, show: wasActive });
        },
      },
    });
  }

  function closeGroup(ids: string[], asked = false) {
    if (!asked) ids = askDirtyFiles(ids);
    const editors = app.panels.editors;
    editors.discard(
      ids.flatMap((id) => {
        if (kindOf(id) !== "file") return [];
        const key = app.ws.editorKeyOfTab(id);
        return key && editors.get().tabs[key]?.item ? [key] : [];
      }),
    );
    const before = app.ws.store.get().active;
    const { closed } = app.ws.store.dispatch({ type: "closeMany", ids });
    app.ws.afterOpen(before);
    return closed!;
  }

  function requestCloseGroup(key: string, ids: string[]) {
    const own = ids.filter((id) => id !== NEW_TAB && app.ws.strip.includes(id) && !app.ws.pinnedSet.has(id));
    if (own.length < 2) return void closeGroup(own);
    const g = tabGroup(app.ws.sessionOf(own[0]!)?.cwd, grouping, app.conn.worktrees, tabMerge);
    closingGroup = { ids: own, name: `${g.label || projectName(key)}${g.sub ? ` (${g.sub})` : ""}` };
  }

  function closeSeveral(ids: string[], message?: (n: number, title: string | undefined) => string, onUndo?: () => void) {
    ids = askDirtyFiles(ids).filter((id) => app.ws.store.get().tabs.includes(id));
    if (!ids.length) return;
    const wasActive = app.ws.store.get().active;
    const one = ids.length === 1 ? ids[0] : undefined;
    const title = one && (one === NEW_TAB ? t("app.main.newSession") : tabLabel(one));
    const entries = closeGroup(ids, true);
    const prev = undoToast;
    const joined = prev && app.ui.toast?.key === prev.key && app.ui.toast.action ? prev.parts : [];
    const parts = [...joined, { entries, wasActive, onUndo }];
    const total = parts.reduce((n, p) => n + p.entries.length, 0);
    app.ui.setToast({
      message: joined.length ? t("app.main.closedTabs", { count: total }) : message ? message(entries.length, title) : one ? t("app.main.closed", { title: title ?? "" }) : t("app.main.closedTabs", { count: entries.length }),
      action: {
        label: t("app.main.undo"),
        onClick: () => {
          if (undoToast?.parts === parts) undoToast = undefined;
          for (const p of parts) p.onUndo?.();
          const before = app.ws.store.get().active;
          const { restored } = app.ws.store.dispatch({ type: "undoClose", parts: parts.map((p) => ({ entries: p.entries, wasActive: p.wasActive })) });
          used = stampUsed(used, restored!, Date.now());
          app.ws.afterOpen(before);
        },
      },
    });
    undoToast = { key: app.ui.toastKey, parts };
  }

  function tabFacts(): TabFacts[] {
    const drafts = draftKeys();
    const stored = loadUsed();
    const usedAt = (id: string) => Math.max(used[id] ?? 0, stored[id] ?? 0) || undefined;
    const shown = loadShownActivity();
    const shownAt = (id: string) => ((shownActivity[id] ?? shown[id]) === undefined ? undefined : Math.max(shownActivity[id] ?? 0, shown[id] ?? 0));
    const editors = app.panels.editors;
    const visible = new Set(app.split.visibleIds);
    return stripOf(app.ws.store.get()).map((id): TabFacts => {
      if (id === NEW_TAB) return { id, unread: false, draft: drafts.has(NEW_TAB_DRAFT), listed: true, transcript: false, busy: false, lastUsed: usedAt(id) };
      if (isPaneRef(id)) {
        const owner = app.conn.list.find((s) => s.id === ownerOf(id));
        const fileTab = kindOf(id) === "file" ? editorTabOf(id) : undefined;
        return { id, unread: false, draft: !!fileTab && isDirty(fileTab), listed: !!owner || isStandalone(id), transcript: false, busy: false, lastUsed: usedAt(id) };
      }
      const item = app.conn.list.find((s) => s.id === id);
      const at = shownAt(id);
      return {
        id,
        state: stateOf(id),
        unread: unread.current.has(id),
        draft: drafts.has(id),
        listed: !!item,
        transcript: !!item?.transcript,
        busy: false,
        unknown: !!item && at === undefined && !visible.has(id),
        lastUsed: usedAt(id),
      };
    });
  }
  const cleanupCtx = (): CleanupContext => {
    const lay = app.ws.store.get();
    return { activeId: lay.active, shown: app.split.splitOn && lay.split ? new Set(lay.split.ids) : undefined, pinned: new Set(lay.pinned), listLoaded: app.conn.listLoaded, now: Date.now() };
  };
  function cleanUp(rule: CleanupRule, scope?: string[]) {
    const ids = cleanupTargets(rule, tabFacts(), cleanupCtx(), scope && new Set(scope));
    if (!ids.length) return app.ui.setToast(t("app.main.noTabsToClose"));
    closeSeveral(ids);
    offer("autoClose", { autoClose, n: count("cleanups") }, () => changeAutoClose("1d"));
  }
  const cleanupInfo = (scope?: string[]) => buildCleanupMenu(tabFacts(), cleanupCtx(), scope && new Set(scope));

  let autoRan: number | undefined;
  const autoRun = () => {
    if (autoClose === "off" || document.visibilityState !== "visible" || !autoCloseDue(Date.now(), autoRan)) return;
    const facts = tabFacts();
    if (!facts.some((f) => f.loading)) autoRan = Date.now();
    const ids = autoCloseTargets(facts, cleanupCtx(), autoClose);
    if (ids.length) closeSeveral(ids, (n, title) => (n === 1 ? t("app.main.autoClosedOne", { title: title ?? "" }) : t("app.main.autoClosedMany", { count: n })));
  };
  watch(
    () => [autoClose, app.conn.status, app.conn.listLoaded, keysFinal, app.conn.list],
    () => {
      if (autoClose === "off" || app.conn.status !== "connected" || !app.conn.listLoaded || !keysFinal) return;
      autoRun();
      const timer = setInterval(autoRun, 60_000);
      document.addEventListener("visibilitychange", autoRun);
      return () => (clearInterval(timer), document.removeEventListener("visibilitychange", autoRun));
    },
  );

  function togglePin(id: string) {
    app.ws.store.dispatch({ type: "pin", id, on: !app.ws.store.get().pinned.includes(id) });
  }

  function revealTab(id: string) {
    if (id !== app.ws.store.get().active) app.ws.open(id);
    if (app.ui.wide(768)) app.ui.sidebar = true;
    else app.ui.drawer = true;
    revealSeq++;
  }

  function tabCommand(id: string, c: TabCommand) {
    const kind = c === "closeOthers" ? "others" : c === "closeRight" ? "right" : c === "closeAll" ? "all" : undefined;
    if (kind) {
      const lay = app.ws.store.get();
      const targets = closeTargets(stripOf(lay), app.ws.pinnedSet, id, kind);
      const activeGone = !!lay.active && targets.includes(lay.active);
      closeSeveral(targets);
      if (kind === "others" && activeGone) app.ws.open(id);
    } else if (c === "pin" || c === "unpin") togglePin(id);
    else if (c === "reopen") reopenClosed();
    else if (c === "copyCwd") {
      if (isStandalone(id)) return;
      app.ui.copyText(kindOf(id) === "file" ? dirName(pathOf(id) ?? "") : app.ws.sessionOf(ownerOf(id))?.cwd, "cwd path");
    } else if (c === "reveal") revealTab(id);
    else if (c === "splitRight" || c === "splitDown") app.split.splitTab(id, c === "splitRight" ? "row" : "col");
    else if (c === "moveSide" || c === "moveBottom") {
      // Standalone pages and item tabs live in the main area only (ADR 0015): no dock home.
      if (isStandalone(id) || isItem(id)) return;
      isPaneRef(id) ? app.docks.move(kindOf(id) as PaneId, c === "moveSide" ? "side" : "bottom") : app.docks.dockSession(id, c === "moveSide" ? "side" : "bottom");
    } else if (c === "moveToFiles") app.paneTab.moveToFiles(id);
    else if (c === "revealInFiles") app.paneTab.revealInFiles(id);
    else if (c === "copyPath") (count("copyPath"), app.ui.copyText(pathOf(id), "path"));
    else if (c === "copyRel") {
      const path = pathOf(id);
      if (path && !isStandalone(id)) app.ui.copyText(relPath(path, app.ws.cwdOfOwner(ownerOf(id)) ?? ""), "relative path");
    } else if (isExternalId(c)) {
      if (isStandalone(id)) return;
      const cwd = app.ws.cwdOfOwner(ownerOf(id));
      if (cwd) app.panels.openExternal?.run(pathOf(id) ?? "", externalHow(c), cwd, { isDir: false });
    } else if (c === "goToSession") {
      if (!isStandalone(id)) (app.ws.open(ownerOf(id)), app.ws.focusShownPrompt(ownerOf(id)));
    }
  }

  function reopenClosed() {
    const before = app.ws.store.get().active;
    const { reopened: id } = app.ws.store.dispatch({ type: "reopen" });
    if (!id) return;
    app.ws.afterOpen(before);
    if (isPaneRef(id)) app.paneTab.focusTabOf(id);
    else app.ws.focusShownPrompt(id);
  }
  const reopen = $derived(reopenable(app.ws.lay, app.ws.existsTab));

  return {
    get grouping() {
      return grouping;
    },
    set grouping(v) {
      changeGrouping(v);
    },
    get compact() {
      return compact;
    },
    set compact(v) {
      changeCompact(v);
    },
    get autoClose() {
      return autoClose;
    },
    set autoClose(v) {
      changeAutoClose(v);
    },
    get mergeOn() {
      return mergeOn;
    },
    get tabMerge() {
      return tabMerge;
    },
    get keysFinal() {
      return keysFinal;
    },
    get seen() {
      return seen;
    },
    get unread() {
      return unread.current;
    },
    get used() {
      return used;
    },
    get revealSeq() {
      return revealSeq;
    },
    set revealSeq(v) {
      revealSeq = v;
    },
    groupOfTab,
    tabInfo,
    paneTitle,
    tabLabel,
    closeFromList,
    closeGroup,
    closeSeveral,
    requestCloseGroup,
    get closingGroup() {
      return closingGroup;
    },
    set closingGroup(v) {
      closingGroup = v;
    },
    get lastClosingGroup() {
      return lastClosing.current ?? { ids: [], name: "" };
    },
    dirtyFileCount,
    askDirtyFiles,
    tabFacts,
    cleanUp,
    cleanupInfo,
    tabCommand,
    togglePin,
    revealTab,
    reopenClosed,
    get reopen() {
      return reopen;
    },
  };
}
