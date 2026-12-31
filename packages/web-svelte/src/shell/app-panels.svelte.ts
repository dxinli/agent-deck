// Panels slice: the side and bottom panel, pane selection per session, Files/Changes/Graph state, the popup viewer and the file dialog (TUI-only, ADR-0011).
import { pre } from "./app-pre.svelte.ts";
import { untrack } from "svelte";
import type { GitRepo, GitStatusResult, FsSearchResult } from "@agent-deck/protocol";
import { isRemoteUriEditor, LOCAL_SIDE } from "@agent-deck/protocol";
import { t as tt } from "@web/i18n.ts";
import { paneIdsOf, enabledAddons, paneTitlesOf } from "@web/addons.ts";
import { TERMINAL_HEIGHT_KEY, TERMINAL_KEY, loadFlag, loadNumber, loadSidePanelOpen, saveFlag, saveSidePanelOpen } from "@web/app-shell.ts";
import { resolveBareName } from "@web/file-refs.ts";
import { noteRefs } from "@web/git-refs.ts";
import { BOTTOM_PANES, DEFAULT_LAYOUT, PANE_IDS, activePane, areaOf, isAddonPane, loadBottomTabs, loadPaneTabs, rememberPane, saveBottomTabs, setAddonPaneTitles, withPane, withPanes, type DockArea, type PaneId } from "@web/layout.ts";
import { canOpenSide, isAndroidBrowser, isSshSide, loadRemoteSshHost, onDaemonMachine, remoteEditorUri, remoteOpenFolder, remoteOpenHost, REMOTE_EDITORS, type ExternalHow, type OpenExternal } from "@web/open-external-menu.ts";
import { inDir, joinPath } from "@web/paths.ts";
import { defaultRepo } from "@web/repos.ts";
import { repoProjectKey, setRepoChoice, type RepoList } from "@web/repo-choice.ts";
import { projectOf } from "@web/sessions.ts";
import { isSession } from "@web/split.ts";
import { NEW_TAB } from "@web/tabs.ts";
import { createEditorStore, type EditorStore } from "@web/editor-store.ts";
import { isFileTarget, type ViewerState } from "@web/viewer.ts";
import { paneHosts } from "@/chrome/dock-area.ts";
import { external } from "@/lib/external.svelte.ts";
import { phone } from "@/lib/runes/narrow.svelte";
import { repos as reposOf } from "@/lib/runes/repos.svelte";
import { openViewer as openViewerRune } from "@/lib/runes/viewer.svelte";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, PanelPane, PanelsSlice, PanelTarget } from "./app-types.ts";
import { sticky, stable, watch } from "./runes.svelte.ts";

const sameTarget = (a: PanelTarget | undefined, b: PanelTarget | undefined) => a === b || (!!a && !!b && a.key === b.key && a.cwd === b.cwd && a.sessionId === b.sessionId && a.side === b.side);

export function createPanels(app: App): PanelsSlice {
  const lgOf = () => app.ws.lg;
  const phoneRune = phone();

  let paneHist = $state.raw<Record<string, PanelPane[]>>({});
  const hist = $derived((app.ws.currentId && paneHist[app.ws.currentId]) || []);
  const histPane = $derived<PanelPane>(hist[0] ?? "session");
  let paneTabs = $state.raw(loadPaneTabs());
  let sheetOpen = $state(false);
  let sheetOpener: HTMLElement | null = null;
  function setPane(p: PanelPane) {
    const id = app.ws.currentId;
    if (!id) return;
    rememberPane(p);
    paneTabs = withPane(paneTabs, p);
    paneHist = { ...paneHist, [id]: [p, ...(paneHist[id] ?? []).filter((q) => q !== p)] };
    if (p === "session" && !lgOf()) silentClose();
  }
  function silentClose() {
    sheetOpen = false;
    sheetOpener = null;
  }
  function openSheet() {
    // Narrow: a session's panes, or the Pane sheet's Project Databases jump on a new-session draft.
    if (lgOf() || (!target.current && !sheetDraft)) return;
    if (!sheetOpen) sheetOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheetOpen = true;
  }
  function closeSheet() {
    if (!sheetOpen) return;
    const opener = sheetOpener;
    silentClose();
    const fallback = () => {
      const activeId = app.ws.activeId;
      const scoped = activeId ? document.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(activeId)}"] [data-testid="panes-button"]`) : null;
      return scoped ?? document.querySelector<HTMLElement>('[data-testid="panes-button"]');
    };
    queueMicrotask(() => {
      if (lgOf()) return;
      const el = opener && opener !== document.body && opener.isConnected ? opener : fallback();
      el?.focus();
    });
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
  let panel = $state(loadSidePanelOpen());
  watch(() => panel, () => saveSidePanelOpen(panel));
  const bottomInitiallyOpen = loadFlag(TERMINAL_KEY);
  let bottomOpen = $state(bottomInitiallyOpen);
  watch(() => bottomOpen, () => saveFlag(TERMINAL_KEY, bottomOpen));
  const storedBottomTabs = loadBottomTabs();
  let bottomTabs = $state.raw<PaneId[]>(storedBottomTabs ?? (bottomInitiallyOpen ? [...BOTTOM_PANES] : []));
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
  const layoutNow = $derived(withPanes(DEFAULT_LAYOUT, addonPanes as never));
  pre(() => setAddonPaneTitles(paneTitlesOf(enabledAddons(app.addons.addons.addons))));
  const hostsOfAddons = paneHosts();
  const hosts = $derived(hostsOfAddons(addonPanes));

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
      silentClose();
    },
  );
  watch(
    () => lgOf(),
    () => {
      if (lgOf()) silentClose();
    },
  );

  // Wide screens only: the desktop panels hang off the new-session draft project (GH-430). Narrow uses the Pane sheet.
  const draftHost = $derived(lgOf() && app.send.draftShown && !!app.send.draftProject);
  const sheetDraft = $derived(app.send.draftShown && !!app.send.draftProject);
  // The active tab's owning side drives the Side panel / Bottom panel / Pane sheet target, not the sidebar selector (ADR-0046).
  const activeTabSide = $derived(app.ws.activeId && app.ws.activeId !== NEW_TAB ? app.ws.tabSide(app.ws.activeId) : undefined);
  // A cached row keeps its Side panel open (each pane shows its own Side clearance error, e.g. an offline Shell Terminal);
  // a fresh offline placeholder with no row suppresses panels so no wrong-node content shows.
  const offlineActive = $derived(!!app.ws.offlineTab && app.ws.offlineTab.id === app.ws.activeId && !app.ws.hosted);
  const target = stable<PanelTarget | undefined>(() => {
    if (offlineActive) return undefined;
    const h = app.ws.hosted;
    return h ? { key: h.id, cwd: h.cwd, sessionId: h.id, side: app.ws.tabSide(h.id) } : draftHost ? { key: NEW_TAB, cwd: app.send.draftProject!, side: app.conn.sidebarSide } : undefined;
  }, sameTarget);
  const lastTarget = sticky(() => target.current);
  const lastForPanel = $derived.by(() => {
    const lt = lastTarget.current;
    if (!lt || offlineActive) return undefined;
    if (activeTabSide && lt.side !== activeTabSide) return undefined;
    return lt;
  });
  const panelTarget = $derived(target.current ?? lastForPanel);
  const panelHost = $derived(!!target.current || (lgOf() && !!lastForPanel));
  const panelSide = $derived(panelTarget?.side ?? LOCAL_SIDE);
  const lastSession = sticky(() => target.current?.sessionId);
  const paneOwner = $derived.by(() => {
    const last = lastSession.current;
    const id = app.ws.currentId;
    return isSession(id) ? id : last && app.ws.sessionOf(last) ? last : undefined;
  });
  const panelCwd = $derived(panelTarget?.cwd);
  /** The owning side for a cwd inside the active workbench target (falls back to the path's side for legacy callers). */
  const sideForCwd = (cwd: string) => {
    if (panelTarget?.cwd === cwd) return panelTarget.side;
    const s = app.ws.shown;
    if (s && s.cwd === cwd) return app.ws.tabSide(s.id);
    return app.conn.sideOf.sideOf(cwd);
  };
  /** The Project of the shown Session or new-session draft (a worktree path maps to its main Project): Project Databases shows only its sources. */
  const currentProject = $derived(app.send.project ? projectOf(app.send.project, app.conn.worktrees) : undefined);
  const changedPaths: string[] = [];
  let listedChanges = $state.raw<PanelsSlice["listedChanges"]>();
  const changeCount = $derived(listedChanges && listedChanges.id === panelTarget?.key ? listedChanges.n : 0);

  let gitProbe = $state(false);
  let gitChecked = $state<string>();
  const pane = $derived<PanelPane>(histPane);
  const knownGit = $derived(!!panelCwd && !!app.conn.worktrees[projectOf(panelCwd, app.conn.worktrees)]);
  const reposRune = reposOf(
    () => app.conn.client,
    () => panelCwd,
    () => ({ connected: app.conn.status === "connected", openFiles, seq: app.conn.reposSeq, fresh: reposFresh, side: panelTarget?.side ?? LOCAL_SIDE }),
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
  const fallback = $derived(reposNow === null);
  const panelCwdSide = $derived(panelCwd ? sideForCwd(panelCwd) : LOCAL_SIDE);
  watch(
    () => [panelCwd, panelCwdSide, app.conn.status, knownGit, fallback],
    () => {
      const cwd = panelCwd;
      if (!cwd) return;
      if (knownGit) return void ((gitProbe = true), (gitChecked = cwd));
      if (app.conn.status !== "connected" || !fallback) return;
      const side = panelCwdSide;
      let live = true;
      app.conn.client!.request<GitStatusResult>({ type: "git.status", cwd, ...(side !== LOCAL_SIDE && { side }) }).then(
        (r) => live && (noteRefs(cwd, r.status?.refs), (gitProbe = !!r.status), (gitChecked = cwd)),
        () => live && ((gitProbe = false), (gitChecked = cwd)),
      );
      return () => void (live = false);
    },
  );
  const available = (p: PaneId) => (isAddonPane(p) ? addonPanes.includes(p) : p === "databases" ? !!currentProject : true);
  const areaPanes = (a: DockArea): PaneId[] => layoutNow.areas[a].filter((p) => available(p) && (a !== "bottom" || bottomTabs.includes(p)));
  const selectable = (a: DockArea) => areaPanes(a).filter((p) => p !== "terminal" || app.term.termAvail);
  const sheetPanes = $derived<PaneId[]>([...PANE_IDS, ...addonPanes].filter(available));
  const sheetPane = $derived.by<PaneId | undefined>(() => {
    const usable = sheetPanes.filter((p) => p !== "terminal" || app.term.termAvail);
    for (const h of hist) if (usable.includes(h as PaneId)) return h as PaneId;
    for (const r of [paneTabs.narrow, paneTabs.side, paneTabs.bottom]) if (r && r !== "session" && usable.includes(r)) return r;
    return usable.includes("files") ? "files" : usable[0];
  });
  const sheetShown = $derived(!lgOf() && sheetOpen && (!!target.current || sheetDraft));
  const activeOf = (a: DockArea) => activePane(selectable(a), hist, paneTabs[a]);
  const sideShown = $derived(lgOf() && panel && selectable("side").length > 0);
  const bottomShown = $derived(lgOf() && bottomOpen && selectable("bottom").length > 0);
  const shows = (p: PaneId) => {
    if (!lgOf()) return sheetShown && sheetPane === p;
    const a = areaOf(p);
    return (a === "side" ? sideShown : bottomShown) && activeOf(a) === p;
  };
  const inSight = (p: PaneId) => shows(p) && !(bottomMax && lgOf() && areaOf(p) === "side");
  const sideEmpty = $derived(lgOf() && areaPanes("side").length === 0);
  watch(() => bottomShown, () => void (!bottomShown && (bottomMax = false)));
  const openArea = (a: DockArea, v = true) => (a === "side" ? (panel = v) : (bottomOpen = v));
  const attachBottom = (p: PaneId) => {
    if ((p !== "terminal" && p !== "databases") || bottomTabs.includes(p)) return;
    bottomTabs = BOTTOM_PANES.filter((x) => x === p || bottomTabs.includes(x));
    saveBottomTabs(bottomTabs);
  };
  /** Closes one Bottom panel tab; the panel closes when no other tab remains visible. Returns true when it closed the panel. */
  function closeBottomPane(p: PaneId): boolean {
    if (!bottomTabs.includes(p)) return false;
    const next = BOTTOM_PANES.filter((x) => x !== p && bottomTabs.includes(x));
    bottomTabs = next;
    saveBottomTabs(bottomTabs);
    if (next.some((x) => available(x) && (x !== "terminal" || app.term.termAvail))) return false;
    bottomOpen = false;
    return true;
  }
  function reveal(p: PanelPane) {
    setPane(p);
    if (p === "session") return;
    if (!lgOf()) return void openSheet();
    const a = areaOf(p);
    if (a === "side") bottomMax = false;
    else attachBottom(p);
    openArea(a);
  }
  let gitCommitReveal = $state.raw<PanelsSlice["gitCommitReveal"]>();
  let gitChangesSeq = $state(0);
  function openCommit(r: GitRepo, hash: string) {
    const key = repoList?.projectKey ?? repoKey;
    if (key) setRepoChoice(key, r.rel);
    gitCommitReveal = { hash, seq: (gitCommitReveal?.seq ?? 0) + 1, repoPath: r.path };
    reveal("git");
  }
  /** Palette Commit / Push: select the Git pane's Current changes and let its commit box answer the ask. */
  function showGitChanges() {
    gitChangesSeq += 1;
    reveal("git");
  }
  function selectPane(p: PanelPane) {
    if (p === "terminal") (app.term.askTerminal(), (app.term.termFocusReq = app.term.termFocusReq + 1));
    setPane(p);
  }
  /** The side header's Database toggle: opens/switches to Project Databases, or collapses the bottom panel when it is already in sight (narrow: the Pane sheet). */
  function toggleDatabases() {
    if (!available("databases")) return;
    if (!lgOf()) {
      if (sheetShown && sheetPane === "databases") return closeSheet();
      selectPane("databases");
      openSheet();
      return;
    }
    if (inSight("databases")) {
      if (closeBottomPane("databases")) app.ws.focusShownPrompt();
      return;
    }
    reveal("databases");
  }
  const showSession = () => {
    bottomMax = false;
    if (!lgOf()) silentClose();
  };
  function openInFiles(path: string, line?: number) {
    treeReveal = { path, seq: (treeReveal?.seq ?? 0) + 1 };
    reveal("files");
    popFile(path, line);
  }
  function openInPanel(p: string, line?: number) {
    const cwd = app.ws.shown?.cwd;
    if (!cwd) return;
    openInFiles(joinPath(cwd, p), line);
  }
  function popFile(path?: string, line?: number, opener?: HTMLElement | null, opts: { preview?: boolean; focusEditor?: boolean } = {}) {
    const cwd = panelTarget?.cwd;
    if (path && cwd)
      void editors.open(path, { cwd, line, outside: !inDir(path, cwd), side: sideForCwd(cwd), transport: "fs", preview: opts.preview ?? true, focusEditor: opts.focusEditor });
    fileDialog = { opener: opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null) };
  }
  const openViewer = openViewerRune(
    () => app.ws.shown,
    (v) => (isFileTarget(v.target) ? popFile(v.target.path, v.target.line, v.opener) : (viewer = v)),
  );
  function openFileLink(path: string, line?: number) {
    const cwd = panelTarget?.cwd;
    if (!cwd) return popFile(path, line);
    // A file link opens the file dialog.
    const open = (p: string) => openInFiles(p, line);
    const side = sideForCwd(cwd);
    resolveBareName(path, cwd, (query) => app.conn.client!.request<FsSearchResult>({ type: "fs.search", cwd, query, ...(side !== LOCAL_SIDE && { side }) }, { timeoutMs: 10_000 }).then((r) => r.paths)).then(
      (r) => {
        if (!r) open(path);
        else if ("open" in r) open(r.open);
        else if ("pick" in r) ((app.cmds.quickOpenQuery = r.pick), app.cmds.showQuickOpen());
        else app.ui.setToast(tt("files.notFound", { name: r.missing }));
      },
      () => open(path),
    );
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
        canOpen: (cwd) => canOpenSide(sideForCwd(cwd)) && (app.conn.sides?.find((s) => s.id === sideForCwd(cwd))?.state ?? "ready") === "ready",
        isLocal: () => false,
        isRemote: () => true,
        run: (path, how, cwd, opts) => open(path, how, sideForCwd(cwd), opts?.isDir, cwd),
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
      canOpen: (cwd) => canOpenSide(sideForCwd(cwd)) && (app.conn.sides?.find((s) => s.id === sideForCwd(cwd))?.state ?? "ready") === "ready",
      isLocal: (cwd) => sideForCwd(cwd) === LOCAL_SIDE,
      isRemote: (cwd) => isSshSide(sideForCwd(cwd)),
      run: (path, how, cwd) => {
        const side = sideForCwd(cwd);
        void app.conn.client?.request({ type: "fs.openExternal", path, cwd, with: how, ...(side !== LOCAL_SIDE && { side }) }).catch((e: { code?: string; message: string }) => onError(how, e));
      },
      runOnSide: (side, path, how) => void app.conn.client?.request({ type: "machine.openExternal", side, path, with: how }).catch((e: { code?: string; message: string }) => onError(how, e)),
    };
  });

  return {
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
    get sheetShown() {
      return sheetShown;
    },
    get sheetPanes() {
      return sheetPanes;
    },
    get sheetPane() {
      return sheetPane;
    },
    openSheet,
    closeSheet,
    get panel() {
      return panel;
    },
    set panel(v) {
      panel = v;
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
    get panelSide() {
      return panelSide;
    },
    get paneOwner() {
      return paneOwner;
    },
    get panelCwd() {
      return panelCwd;
    },
    get projectCwd() {
      return currentProject;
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
    areaPanes,
    selectable,
    activeOf,
    get sideShown() {
      return sideShown;
    },
    get bottomShown() {
      return bottomShown;
    },
    get sideEmpty() {
      return sideEmpty;
    },
    shows,
    inSight,
    toggleDatabases,
    closeBottomPane,
    openArea,
    showSession,
    editors,
    get editorTabs() {
      return editorTabs;
    },
    get openFiles() {
      return openFiles;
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
    openInFiles,
    openCommit,
    showGitChanges,
    get gitCommitReveal() {
      return gitCommitReveal;
    },
    set gitCommitReveal(v) {
      gitCommitReveal = v;
    },
    get gitChangesSeq() {
      return gitChangesSeq;
    },
    get openExternal() {
      return openExternal;
    },
  };
}
