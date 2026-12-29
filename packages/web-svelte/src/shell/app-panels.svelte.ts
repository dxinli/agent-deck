// Panels slice: the side and bottom panel, pane selection per session, Files/Changes/Graph state, the popup viewer and the file dialog (TUI-only, ADR-0011).
import { pre } from "./app-pre.svelte.ts";
import { untrack } from "svelte";
import type { GitRepo, GitStatusResult, FsSearchResult } from "@agent-deck/protocol";
import { isRemoteUriEditor, LOCAL_SIDE } from "@agent-deck/protocol";
import { t as tt } from "@web/i18n.ts";
import { paneIdsOf, enabledAddons, paneTitlesOf } from "@web/addons.ts";
import { FILE_TREE_HIDDEN_KEY, PANEL_HIDDEN_KEY, TERMINAL_HEIGHT_KEY, TERMINAL_KEY, loadFlag, loadNumber, saveFlag } from "@web/app-shell.ts";
import { resolveBareName } from "@web/file-refs.ts";
import { noteRefs } from "@web/git-refs.ts";
import { PANE_IDS, activePane, areaOf, canMain, isAddonPane, isRefreshablePane, loadLayout, loadPaneTabs, paneLabel, rememberPane, setAddonPaneTitles, withPane, withPanes, type DockArea, type PaneId, type RefreshBlock } from "@web/layout.ts";
import { canOpenSide, isAndroidBrowser, isSshSide, loadRemoteSshHost, onDaemonMachine, remoteEditorUri, remoteOpenFolder, remoteOpenHost, REMOTE_EDITORS, type ExternalHow, type OpenExternal } from "@web/open-external-menu.ts";
import { inDir, joinPath } from "@web/paths.ts";
import { isStandalone, kindOf, narrowPaneFor, refOf } from "@web/pane-ref.ts";
import { defaultRepo } from "@web/repos.ts";
import { repoProjectKey, setRepoChoice, type RepoList } from "@web/repo-choice.ts";
import { projectOf } from "@web/sessions.ts";
import { isSession } from "@web/split.ts";
import { NEW_TAB } from "@web/tabs.ts";
import { createEditorStore, type EditorStore } from "@web/editor-store.ts";
import { isFileTarget, type ViewerState } from "@web/viewer.ts";
import { paneHosts } from "@/chrome/dock-area.ts";
import { external } from "@/lib/external.svelte.ts";
import { layout } from "@/lib/runes/layout.svelte";
import { phone } from "@/lib/runes/narrow.svelte";
import { repos as reposOf } from "@/lib/runes/repos.svelte";
import { openViewer as openViewerRune } from "@/lib/runes/viewer.svelte";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, Owner, PanelsSlice, PanelTarget } from "./app-types.ts";
import type { Pane } from "./pane-tabs.svelte";
import { sticky, stable, watch } from "./runes.svelte.ts";

const sameTarget = (a: PanelTarget | undefined, b: PanelTarget | undefined) => a === b || (!!a && !!b && a.key === b.key && a.cwd === b.cwd && a.sessionId === b.sessionId);

export function createPanels(app: App): PanelsSlice {
  const lgOf = () => app.ws.lg;
  const savedLayout = layout();
  const phoneRune = phone();

  let paneHist = $state.raw<Record<string, Pane[]>>({});
  const hist = $derived((app.ws.currentId && paneHist[app.ws.currentId]) || []);
  const histPane = $derived<Pane>(hist[0] ?? "session");
  let paneTabs = $state.raw(loadPaneTabs());
  function setPane(p: Pane) {
    const id = app.ws.currentId;
    if (!id) return;
    rememberPane(p);
    paneTabs = withPane(paneTabs, p, loadLayout());
    paneHist = { ...paneHist, [id]: [p, ...(paneHist[id] ?? []).filter((q) => q !== p)] };
  }
  const restoreTo = loadPaneTabs().narrow;
  let paneRestored = false;
  pre(() => {
    const id = app.ws.currentId;
    untrack(() => {
      if (paneRestored || !id || !isSession(id)) return;
      paneRestored = true;
      if (restoreTo && restoreTo !== "session") paneHist = paneHist[id] ? paneHist : { ...paneHist, [id]: [restoreTo] };
    });
  });

  let panelWidth = $state(480);
  let panel = $state(!loadFlag(PANEL_HIDDEN_KEY));
  watch(() => panel, () => saveFlag(PANEL_HIDDEN_KEY, !panel));
  let fileTree = $state(!loadFlag(FILE_TREE_HIDDEN_KEY));
  watch(() => fileTree, () => saveFlag(FILE_TREE_HIDDEN_KEY, !fileTree));
  let bottomOpen = $state(loadFlag(TERMINAL_KEY));
  watch(() => bottomOpen, () => saveFlag(TERMINAL_KEY, bottomOpen));
  let terminalHeight = $state(loadNumber(TERMINAL_HEIGHT_KEY, 280));
  watch(
    () => terminalHeight,
    () => {
      try {
        localStorage.setItem(TERMINAL_HEIGHT_KEY, String(terminalHeight));
      } catch {
        // Storage blocked: the height lasts until the page reloads.
      }
    },
  );
  let bottomMax = $state(false);

  const addonPanes = $derived(paneIdsOf(enabledAddons(app.addons.addons.addons), phoneRune.current) as PaneId[]);
  const layoutNow = $derived(withPanes(savedLayout.current, addonPanes as never));
  pre(() => setAddonPaneTitles(paneTitlesOf(enabledAddons(app.addons.addons.addons))));
  const hostsOfAddons = paneHosts();
  const hosts = $derived(hostsOfAddons(addonPanes));

  let openFile = $state.raw<PanelsSlice["openFile"]>();
  let treeReveal = $state.raw<PanelsSlice["treeReveal"]>();
  let changesReveal = $state.raw<PanelsSlice["changesReveal"]>();
  let viewer = $state.raw<ViewerState>();
  let fileDialog = $state.raw<PanelsSlice["fileDialog"]>();
  let reposFresh = $state(0);
  const store = createEditorStore(() => app.conn.client);
  const snap = external(store.subscribe, store.get);
  const editors: EditorStore = { ...store, get: () => snap.current };
  const editorTabs = $derived(snap.current.tabs);
  /** The open Files tabs' paths on the host filesystem (the editor keys are not paths). Machine Filesystem tabs stay out of `git.repos`. */
  const openFiles = $derived.by(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const tab of Object.values(editorTabs)) {
      if (tab.transport !== "fs" || seen.has(tab.path)) continue;
      seen.add(tab.path);
      out.push(tab.path);
    }
    return out;
  });
  watch(
    () => app.ws.activeId,
    () => {
      viewer = undefined;
      fileDialog = undefined;
    },
  );

  const draftHost = $derived(lgOf() && app.send.draftShown && !!app.send.draftProject);
  const target = stable<PanelTarget | undefined>(() => {
    const h = app.ws.hosted;
    return h ? { key: h.id, cwd: h.cwd, sessionId: h.id } : draftHost ? { key: NEW_TAB, cwd: app.send.draftProject! } : undefined;
  }, sameTarget);
  const lastTarget = sticky(() => target.current);
  const panelTarget = $derived.by(() => target.current ?? lastTarget.current);
  const panelHost = $derived.by(() => !!target.current || (lgOf() && !!lastTarget.current));
  const lastSession = sticky(() => target.current?.sessionId);
  const paneOwner = $derived.by(() => {
    const last = lastSession.current;
    const id = app.ws.currentId;
    return isSession(id) ? id : last && app.ws.sessionOf(last) ? last : undefined;
  });
  const panelView = $derived(undefined);
  const panelCwd = $derived(panelTarget?.cwd);
  const changedPaths: string[] = [];
  let listedChanges = $state.raw<PanelsSlice["listedChanges"]>();
  const changeCount = $derived(listedChanges && listedChanges.id === panelTarget?.key ? listedChanges.n : 0);

  let gitProbe = $state(false);
  let gitChecked = $state<string>();
  const pane = $derived<Pane>(
    (!!app.ws.activeId && isStandalone(app.ws.activeId)) ||
      (!lgOf() && histPane === "terminal" && !app.term.termAvail) ||
      (histPane !== "session" && canMain(histPane) && areaOf(layoutNow, histPane) === "main")
      ? "session"
      : histPane,
  );
  const knownGit = $derived(!!panelCwd && !!app.conn.worktrees[projectOf(panelCwd, app.conn.worktrees)]);
  const reposRune = reposOf(
    () => app.conn.client,
    () => panelCwd,
    () => ({ connected: app.conn.status === "connected", openFiles, seq: app.conn.reposSeq, fresh: reposFresh }),
  );
  const reposNow = $derived(reposRune.repos);
  const repo = $derived(reposNow ? defaultRepo(reposNow) : undefined);
  const repoKey = $derived(repoProjectKey(panelCwd, app.conn.worktrees, app.conn.listLoaded));
  const repoList = $derived<RepoList | undefined>(panelCwd && reposNow && repoKey ? { list: reposNow, truncated: reposRune.truncated, projectKey: repoKey } : undefined);
  const isGit = $derived(reposNow ? !!repo : gitProbe);
  const treeStamp = $derived(isGit ? `${app.conn.ignoreSubmodules}|${app.conn.list.length}|${app.conn.reposSeq}` : undefined);
  watch(
    () => [panelCwd, reposNow],
    () => void (panelCwd && reposNow !== undefined && reposNow !== null && (gitChecked = panelCwd)),
  );
  const reloadRepos = () => void reposFresh++;
  // The unified refresh entry: a counter per pane; the panel reads its own (a prop) and re-reads like its old button.
  let refreshCounts = $state.raw<Partial<Record<PaneId, number>>>({});
  const refresh = (p: PaneId) => void (refreshCounts = { ...refreshCounts, [p]: (refreshCounts[p] ?? 0) + 1 });
  const refreshSeq = (p: PaneId) => refreshCounts[p] ?? 0;
  const refreshBlock = (p: Pane | undefined): RefreshBlock | undefined => {
    if (p === undefined) return "none";
    if (p === "session") return "session";
    if (p === "terminal") return "terminal";
    if (isAddonPane(p)) return "addon";
    return isRefreshablePane(p) ? undefined : "none";
  };
  const fallback = $derived(reposNow === null);
  watch(
    () => [panelCwd, app.conn.status, knownGit, fallback],
    () => {
      const cwd = panelCwd;
      if (!cwd) return;
      if (knownGit) return void ((gitProbe = true), (gitChecked = cwd));
      if (app.conn.status !== "connected" || !fallback) return;
      let live = true;
      app.conn.client!.request<GitStatusResult>({ type: "git.status", cwd }).then(
        (r) => live && (noteRefs(cwd, r.status?.refs), (gitProbe = !!r.status), (gitChecked = cwd)),
        () => live && ((gitProbe = false), (gitChecked = cwd)),
      );
      return () => void (live = false);
    },
  );
  let graphCwd = $state<string>();

  const available = (p: PaneId) => (isAddonPane(p) ? addonPanes.includes(p) : p !== "graph" || isGit);
  const areaPanes = (a: DockArea): PaneId[] => (lgOf() ? layoutNow.areas[a] : a === "side" ? [...PANE_IDS, ...addonPanes].filter((p) => areaOf(layoutNow, p) !== "main") : []).filter(available);
  const selectable = (a: DockArea) => areaPanes(a).filter((p) => p !== "terminal" || app.term.termAvail);
  const activeOf = (a: DockArea) => activePane(selectable(a), hist, paneTabs[a]);
  const sideShown = $derived(lgOf() && panel && (selectable("side").length > 0 || app.docks.dockedHere("side").length > 0));
  const bottomShown = $derived(lgOf() && bottomOpen && (selectable("bottom").length > 0 || app.docks.dockedHere("bottom").length > 0));
  const shows = (p: PaneId) => {
    if (!lgOf()) return p === "files" ? pane === "files" || (pane === "graph" && !isGit) : pane === p && available(p);
    const a = areaOf(layoutNow, p);
    return a !== "main" && (a === "side" ? sideShown : bottomShown) && activeOf(a as DockArea) === p && !app.docks.dockSelOf(a as DockArea);
  };
  const inSight = (p: PaneId) => (areaOf(layoutNow, p) === "main" ? kindOf(app.ws.activeId ?? "") === p && (lgOf() || pane === "session") : shows(p) && !(bottomMax && lgOf() && areaOf(layoutNow, p) === "side"));
  /** The active main-area tab is a machine page (Filesystem, HOME Terminal or Databases): no session, no dock, no sidebar. */
  const machinePageActive = $derived(["filesystem", "home-terminal", "databases"].includes(kindOf(app.ws.activeId ?? "") ?? ""));
  const sideEmpty = $derived(lgOf() && areaPanes("side").length === 0 && app.docks.dockedHere("side").length === 0);
  watch(() => bottomShown, () => void (!bottomShown && (bottomMax = false)));
  watch(() => openFile, () => void (openFile && (bottomMax = false)));
  watch(
    () => [shows("graph"), panelCwd],
    () => void (shows("graph") && panelCwd && (graphCwd = panelCwd)),
  );

  const openArea = (a: DockArea, v = true) => (a === "side" ? (panel = v) : (bottomOpen = v));
  function reveal(p: Pane) {
    setPane(p);
    if (p === "session") return;
    const a = areaOf(layoutNow, p);
    if (a === "main") {
      const id = app.ws.currentId;
      if (isAddonPane(p)) return void (lgOf() && id && isSession(id) && app.paneTab.openPaneTab(refOf({ kind: p, owner: id })));
      return void ((p === "files" || p === "graph" || p === "plan" || p === "tickets" || p === "artifacts") && app.paneTab.showKind(p));
    }
    if (!lgOf()) return;
    if (a === "side") bottomMax = false;
    openArea(a);
  }
  function openCommit(r: GitRepo, hash: string) {
    if (repoList?.projectKey) setRepoChoice(repoList.projectKey, r.rel);
    reveal("graph");
  }
  function selectPane(p: Pane) {
    if (p !== "session" && areaOf(layoutNow, p) !== "main") app.ws.store.dispatch({ type: "pickDocked", area: areaOf(layoutNow, p) as DockArea, id: undefined });
    if (p === "terminal") (app.term.askTerminal(), (app.term.termFocusReq = app.term.termFocusReq + 1));
    setPane(p);
  }
  function switchPane(p: Pane) {
    const ref = app.ws.paneRef;
    if (p !== "session" && areaOf(layoutNow, p) === "main") {
      if (ref?.kind === p) return setPane("session");
      if (isAddonPane(p)) {
        const m = app.paneTab.mainTab(p);
        return void (m && app.paneTab.openPaneTab(m));
      }
      return p === "terminal" ? app.term.showTerminal() : app.paneTab.showKind(p as "files" | "graph" | "plan" | "tickets" | "artifacts");
    }
    if (p === "session" && ref) return app.ws.open(ref.owner);
    selectPane(p);
  }
  const narrowPanes = $derived<Pane[]>(["session", "changes", "files", ...(isGit ? (["graph"] as const) : []), "terminal", "plan", "tickets", "artifacts", ...addonPanes]);
  const narrowValue = $derived.by<Pane>(() => narrowPaneFor(pane, app.ws.activeId, isGit) as Pane);

  const showSession = () => ((bottomMax = false), !app.ui.wide(1024) && setPane("session"));
  function openInPanel(p: string, line?: number) {
    const cwd = app.ws.shown?.cwd;
    if (!cwd) return;
    openFile = { path: joinPath(cwd, p), line, focus: true };
    reveal("files");
  }
  function popFile(path?: string, line?: number, opener?: HTMLElement | null, owner?: Owner) {
    const cwd = owner?.cwd ?? panelTarget?.cwd;
    if (path && cwd) void editors.open(path, { cwd, line, outside: !inDir(path, cwd), side: app.conn.sideOf.sideOf(cwd), transport: "fs" });
    fileDialog = { opener: opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null), owner };
  }
  const openViewer = openViewerRune(
    () => app.ws.shown,
    (v) => (isFileTarget(v.target) ? popFile(v.target.path, v.target.line, v.opener) : (viewer = v)),
  );
  function openFileLink(path: string, line?: number, owner?: Owner) {
    const cwd = owner?.cwd ?? panelTarget?.cwd;
    // A machine page has no Session folder: a bare name cannot be resolved with the host `fs.search`.
    if (!cwd || machinePageActive) return popFile(path, line, undefined, owner);
    const open = (p: string) => popFile(p, line, undefined, owner);
    resolveBareName(path, cwd, (query) => app.conn.client!.request<FsSearchResult>({ type: "fs.search", cwd, query }, { timeoutMs: 10_000 }).then((r) => r.paths)).then(
      (r) => {
        if (!r) open(path);
        else if ("open" in r) open(r.open);
        else if ("pick" in r) ((app.cmds.quickOpenQuery = r.pick), (app.cmds.quickOpenOwner = owner), app.cmds.showQuickOpen());
        else app.ui.setToast(tt("files.notFound", { name: r.missing }));
      },
      () => open(path),
    );
  }
  function toggleFileTree() {
    bottomMax = false;
    if (fileTree && inSight("files")) return void (fileTree = false);
    fileTree = true;
    reveal("files");
  }

  /** Opens a client-side editor URI (Remote browser); the daemon is not asked and starts nothing. */
  const launchClientUri = (uri: string) => {
    if (typeof document === "undefined") return;
    const a = document.createElement("a");
    a.href = uri;
    a.rel = "noreferrer";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const openExternal = $derived.by<OpenExternal | undefined>(() => {
    // Android cannot launch a desktop editor (ADR 0032): no Open in app entries at all.
    if (isAndroidBrowser()) return undefined;
    // A Remote browser opens its own URI-capable editor (VS Code / Cursor / OpenIDEA) via Remote-SSH; the daemon machine never starts an app for it.
    if (!onDaemonMachine()) {
      const open = (path: string, how: ExternalHow, side: string, isDir: boolean | undefined, root: string | undefined) => {
        if (!isRemoteUriEditor(how)) {
          app.ui.setToast(t("files.menu.openRemoteUnsupported"));
          return;
        }
        const alias = remoteOpenHost(side, loadRemoteSshHost());
        if (!alias) {
          app.ui.setToast(t("files.menu.openRemoteNoHost"));
          return;
        }
        // Remote URIs open a folder (and its terminal): files open their project root or parent folder.
        launchClientUri(remoteEditorUri(how, alias, remoteOpenFolder(path, isDir, root)));
      };
      return {
        editors: REMOTE_EDITORS,
        remoteBrowser: true,
        canOpen: (cwd) => canOpenSide(app.conn.sideOf.sideOf(cwd)) && (app.conn.sideState.of(cwd)?.state ?? "ready") === "ready",
        isLocal: () => false,
        isRemote: () => true,
        run: (path, how, cwd, opts) => open(path, how, app.conn.sideOf.sideOf(cwd), opts?.isDir, cwd),
        runOnSide: (side, path, how, opts) => open(path, how, side, opts?.isDir, undefined),
      };
    }
    const appEditors = app.conn.appEditors;
    if (!appEditors) return undefined;
    const onError = (how: Parameters<OpenExternal["run"]>[1], e: { code?: string; message: string }) => {
      if (e.code === "not_local") return app.ui.setToast(t("files.menu.openNotLocal"));
      const ed = appEditors.find((x) => x.id === how);
      app.ui.setToast(e.code === "open_failed" && ed ? t("files.menu.openFailed", { app: ed.label, reason: e.message }) : e.message);
    };
    return {
      editors: appEditors,
      canOpen: (cwd) => canOpenSide(app.conn.sideOf.sideOf(cwd)) && (app.conn.sideState.of(cwd)?.state ?? "ready") === "ready",
      isLocal: (cwd) => app.conn.sideOf.sideOf(cwd) === LOCAL_SIDE,
      isRemote: (cwd) => isSshSide(app.conn.sideOf.sideOf(cwd)),
      run: (path, how, cwd) => void app.conn.client?.request({ type: "fs.openExternal", path, cwd, with: how }).catch((e: { code?: string; message: string }) => onError(how, e)),
      runOnSide: (side, path, how) => void app.conn.client?.request({ type: "machine.openExternal", side, path, with: how }).catch((e: { code?: string; message: string }) => onError(how, e)),
    };
  });

  return {
    resetPaneTabs() {
      paneTabs = {};
    },
    get layout() {
      return layoutNow;
    },
    get addonPanes() {
      return addonPanes;
    },
    get hosts() {
      return hosts;
    },
    get paneHist() {
      return paneHist;
    },
    set paneHist(v) {
      paneHist = v;
    },
    get pane() {
      return pane;
    },
    setPane,
    reveal,
    selectPane,
    switchPane,
    get narrowPanes() {
      return narrowPanes;
    },
    get narrowValue() {
      return narrowValue;
    },
    get panel() {
      return panel;
    },
    set panel(v) {
      panel = v;
    },
    get fileTree() {
      return fileTree;
    },
    set fileTree(v) {
      fileTree = v;
    },
    get bottomOpen() {
      return bottomOpen;
    },
    set bottomOpen(v) {
      bottomOpen = v;
    },
    get bottomMax() {
      return bottomMax;
    },
    set bottomMax(v) {
      bottomMax = v;
    },
    get panelWidth() {
      return panelWidth;
    },
    set panelWidth(v) {
      panelWidth = v;
    },
    get terminalHeight() {
      return terminalHeight;
    },
    set terminalHeight(v) {
      terminalHeight = v;
    },
    get panelTarget() {
      return panelTarget;
    },
    get panelHost() {
      return panelHost;
    },
    get paneOwner() {
      return paneOwner;
    },
    get panelView() {
      return panelView;
    },
    get panelCwd() {
      return panelCwd;
    },
    get changedPaths() {
      return changedPaths;
    },
    get changeCount() {
      return changeCount;
    },
    get listedChanges() {
      return listedChanges;
    },
    set listedChanges(v) {
      listedChanges = v;
    },
    get repos() {
      return reposNow;
    },
    get repoList() {
      return repoList;
    },
    get isGit() {
      return isGit;
    },
    get treeStamp() {
      return treeStamp;
    },
    get gitChecked() {
      return gitChecked;
    },
    reloadRepos,
    refresh,
    refreshSeq,
    refreshBlock,
    get graphCwd() {
      return graphCwd;
    },
    areaPanes,
    selectable,
    activeOf,
    get sideShown() {
      return sideShown;
    },
    get bottomShown() {
      return bottomShown;
    },
    get machinePageActive() {
      return machinePageActive;
    },
    get sideEmpty() {
      return sideEmpty;
    },
    shows,
    inSight,
    openArea,
    showSession,
    editors,
    get editorTabs() {
      return editorTabs;
    },
    get openFiles() {
      return openFiles;
    },
    get openFile() {
      return openFile;
    },
    set openFile(v) {
      openFile = v;
    },
    get treeReveal() {
      return treeReveal;
    },
    set treeReveal(v) {
      treeReveal = v;
    },
    get changesReveal() {
      return changesReveal;
    },
    set changesReveal(v) {
      changesReveal = v;
    },
    get viewer() {
      return viewer;
    },
    set viewer(v) {
      viewer = v;
    },
    get fileDialog() {
      return fileDialog;
    },
    set fileDialog(v) {
      fileDialog = v;
    },
    popFile,
    openFileLink,
    openViewer,
    openInPanel,
    openCommit,
    toggleFileTree,
    get openExternal() {
      return openExternal;
    },
  };
}
