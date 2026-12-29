// The shell state, split in slices (docs: development-docs/GH-1153/shell-design.md). Every slice is built by app-<slice>.svelte.ts.
// TUI-only (ADR-0011): no SDK session view, follow, aside, discussion, worker or plan state exists.
import type { CliCapabilities, CliName, GitRepo, ListResult, PermissionCard, RecentProject, SessionInfo, SessionListItem, SessionState, UpdateCheckResult, Worktree, WorktreeStatusResult } from "@agent-deck/protocol";
import type { connect, ConnectionStatus, Request } from "@web/client.ts";
import type { createWorkspaceLayout, WorkspaceState } from "@web/workspace-layout.ts";
import type { SessionView } from "@web/store.ts";
import type { SettingsView } from "@web/settings-projection.ts";
import type { MergeContext } from "@web/sessions.ts";
import type { TabGrouping } from "@web/tab-grouping.ts";
import type { AutoClose, CleanupRule, TabFacts, cleanupMenu } from "@web/tab-cleanup.ts";
import type { Seen } from "@web/unread.ts";
import type { TabCommand } from "@web/tab-menu.ts";
import type { CleanupScope } from "@web/cleanup.ts";
import type { Area, DockArea, PaneId, Layout, RefreshBlock } from "@web/layout.ts";
import type { parseRef } from "@web/pane-ref.ts";
import type { Drag, DropCtx, MainDrop } from "@web/pane-drop.ts";
import type { Split, SplitDir, SplitRefusal, DropZone } from "@web/split.ts";
import type { DropState } from "@web/split-drop.ts";
import type { OpenViewer, ViewerState } from "@web/viewer.ts";
import type { OpenExternal } from "@web/open-external-menu.ts";
import type { AddonApi, AddonsState, AddonCommandRun } from "@web/addons.ts";
import type { ThemePref } from "@web/theme.ts";
import type { UpdateInfo } from "@web/update.ts";
import type { RepoList } from "@web/repo-choice.ts";
import type { Readable } from "@web/open-path.ts";
import type { UploadOwner } from "@web/upload-owner.ts";
import type { EditorStore } from "@web/editor-store.ts";
import type { ChapterId, GuideHost } from "@web/guide.ts";
import type { Card } from "@web/notify.ts";
import type { Phase } from "@web/lifecycle.ts";
import type { sideLookup } from "@web/side-info.ts";
import type { CardItem } from "@/chrome/notifications.types.ts";
import type { DockedCommand, DockedSession, DropAt } from "@/chrome/dock-area.ts";
import type { TabInfo } from "@/chrome/tabs-bar.ts";
import type { CloneProgress, ProjectMode } from "@/git/open-project.types.ts";
import type { Pane } from "./pane-tabs.svelte";

export type Client = ReturnType<typeof connect>;
export type WorkspaceStore = ReturnType<typeof createWorkspaceLayout>;
export type PanelTarget = { key: string; cwd: string; sessionId?: string };
export type Owner = { id: string; cwd: string };
export type ToastAction = { label: string; onClick: () => void };
export type ToastState = { key: number; message: string; action?: ToastAction };
export type ToastInput = string | { message: string; action: ToastAction } | undefined;
export type DialogOf<T> = (T & { open: boolean }) | undefined;

export interface UiSlice { // S1, app-ui.svelte.ts: 527-545, 570, 576-586, 656, 1557-1563, 2987, 3036
  readonly toast: ToastState | undefined; readonly toastKey: number;
  setToast(t: ToastInput): void; closeToast(): void;
  drawer: boolean; sidebar: boolean; sidebarWidth: number;           // sidebarWidth setter persists (580-586)
  theme: ThemePref;                                                   // effect 1799 applyTheme
  readonly focused: boolean;                                          // pageFocused()
  copyText(text: string | undefined, what: string): void;
  wide(px: number): boolean;
}

export interface ConnSlice {
  readonly client: Client | undefined;
  readonly status: ConnectionStatus; readonly connected: boolean;
  /** Incremented on every socket open (each real reconnect): views re-attach even when `status` stays "connected". */
  readonly connectionEpoch: number;
  error: string | undefined;
  /** Session rows created this page or renamed locally before the list refresh reaches them. */
  infos: Record<string, SessionInfo>; titles: Record<string, string>;
  list: SessionListItem[]; readonly listLoaded: boolean; readonly listCached: boolean; readonly listShown: boolean;
  projects: string[]; readonly recentProjects: RecentProject[];
  readonly sides: ListResult["sides"]; readonly docker: ListResult["docker"]; readonly ssh: ListResult["ssh"];
  readonly cwdSides: Record<string, string>; readonly origins: Record<string, string>; readonly worktrees: Record<string, Worktree[]>;
  /** Per-CLI capability tables from `session.list` (GH-54): gates controls for a CLI before any Session exists. */
  readonly cliCapabilities: Partial<Record<CliName, CliCapabilities>>;
  settingsView: SettingsView | undefined;
  readonly ignoreSubmodules: boolean;
  readonly computerAwake: SettingsView["computerAwake"];
  readonly claudeAccount: string; readonly claudeAccounts: NonNullable<SettingsView["claudeAccounts"]>; readonly claudeEnvToken: boolean; readonly appEditors: SettingsView["appEditors"];
  readonly settingsChanged: number; readonly configChanged: Record<string, number>; reloadFailed: Set<string>; reposSeq: number;
  /** TUI Session state per session id, fed by the tui.state broadcasts. */
  readonly tuiStates: Record<string, { state: SessionState; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown"; hookTrust?: "pending"; error?: string }>;
  /** The display-only permission card per TUI Session (M2): the web never answers it. */
  readonly tuiCards: Record<string, PermissionCard>;
  /** transcript.changed counters per TUI Session: the read-only panel refetches on a bump. */
  readonly transcriptTicks: Record<string, number>;
  update: UpdateInfo | undefined; readonly updateShown: number; stale: string | undefined; dismissStale(): void;
  readonly sideOf: ReturnType<typeof sideLookup>; readonly sideState: { of: (cwd: string) => NonNullable<ListResult["sides"]>[number] | undefined; act: (side: string, setup?: "needed" | "updateRemote") => void };
  sideArg(cwd: string): { side?: string };
  request<T = unknown>(m: Request, o?: { timeoutMs?: number }): Promise<T>;
  refreshList(): Promise<void>;
  applyList(reply: ListResult, sessions: ListResult["sessions"], gen?: number): void;
  /** View cache: keeps the list cursor (the SDK event-view cache is gone, ADR-0011). */
  setListCursor(rows: ListResult["sessions"] | undefined, version: string | undefined, full?: ListResult): void;
  readonly listFull: ListResult | undefined;
  forget(sessionId: string, deleted?: boolean): void;
  /** The row an open shows: an old SDK-era id is the external row with that Claude Session ID when one is listed. */
  resolveId(id: string | undefined): string | undefined;
  checkUpdate(): Promise<UpdateCheckResult>;
  fileImage(path: string, cwd: string, sessionId?: string): Promise<string>;
  globalKey(): string;
  start(): () => void;
}

export interface WsSlice {
  readonly store: WorkspaceStore; readonly lay: WorkspaceState; readonly lg: boolean;
  readonly tabs: string[]; readonly pinned: string[]; readonly pinnedSet: ReadonlySet<string>; readonly activeId: string | undefined;
  readonly run: WorkspaceState["run"]; readonly split: Split | undefined; readonly docked: WorkspaceState["docked"]; readonly dockSel: WorkspaceState["dockSel"];
  readonly dockRun: WorkspaceState["dockRun"]; readonly tabKeys: Record<string, string>; readonly heirOf: Record<string, string>; readonly closedTabs: WorkspaceState["closed"];
  readonly strip: string[]; readonly openTabIds: ReadonlySet<string>;
  readonly paneRef: ReturnType<typeof parseRef>; readonly currentId: string | undefined; readonly phase: Phase; readonly justFinished: boolean;
  readonly active: SessionInfo | undefined; readonly view: SessionView | undefined; readonly shown: SessionInfo | undefined;
  readonly hosted: SessionInfo | undefined; readonly loadingMain: boolean; readonly mainShown: boolean;
  scrollKeys: Record<string, number>; bumpScroll(id: string): void;
  refocus: string | undefined;
  open(id: string | undefined, keepHash?: boolean): void; openUi(id: string | undefined): void; afterOpen(before: string | undefined): void;
  close(id: string): boolean | void; closeTabs(gone: Set<string>): void; follow(from: string, to: string): void;
  sessionOf(id: string): SessionInfo | undefined; sideOfTab(id: string): string | undefined; editorKeyOfTab(id: string): string | undefined; cwdOfOwner(o: string): string | undefined; ownerTitle(o: string): string;
  viewOf(id: string): SessionView | undefined; loadingTab(id: string): boolean; existsTab(id: string): boolean;
  focusShownPrompt(id?: string): void;
}

export interface SendSlice {
  newSession(cwd?: string): void;
  createSession(cwd: string, opts: { name?: string; cli?: CliName }): Promise<void>;
  newPrompt: HTMLElement | null;
  draftCwd: string | undefined; draftTitle: string | undefined;
  readonly draftShown: boolean; readonly startable: string[]; readonly draftProject: string | undefined;
  readonly project: string | undefined;
  upload(owner: () => UploadOwner, cwd?: string, rotate?: () => void): (file: File) => Promise<string>;
  readonly uploadDraft: (file: File) => Promise<string>;
  search(cwd: string): (query: string) => Promise<string[]>;
}

export interface TabsSlice {
  grouping: TabGrouping; compact: boolean; autoClose: AutoClose;
  readonly mergeOn: boolean; readonly tabMerge: MergeContext | undefined; readonly keysFinal: boolean;
  readonly seen: Record<string, Seen>; readonly unread: ReadonlySet<string>; readonly used: Record<string, number>;
  revealSeq: number;
  groupOfTab(id: string): string; tabInfo(id: string): TabInfo; paneTitle(ref: string): string; tabLabel(id: string): string;
  closeFromList(id: string): void; closeGroup(ids: string[], asked?: boolean): { id: string; at: number }[];
  closeSeveral(ids: string[], message?: (n: number, title: string | undefined) => string, onUndo?: () => void): void;
  requestCloseGroup(key: string, ids: string[]): void;
  closingGroup: { ids: string[]; name: string } | undefined; readonly lastClosingGroup: { ids: string[]; name: string };
  dirtyFileCount(ids: string[]): number; askDirtyFiles(ids: string[]): string[];
  tabFacts(): TabFacts[]; cleanUp(rule: CleanupRule, scope?: string[]): void; cleanupInfo(scope?: string[]): ReturnType<typeof cleanupMenu>;
  tabCommand(id: string, c: TabCommand): void; togglePin(id: string): void; revealTab(id: string): void;
  reopenClosed(): void; readonly reopen: ReturnType<typeof import("@web/workspace-layout.ts").reopenable>;
}

export interface ActionsSlice {
  renaming: { id: string; in: "list" | "tab"; menu: boolean } | undefined; deleting: string | undefined;
  removing: string | undefined; removingAll: string[] | undefined;
  sessionAction(where: "list" | "tab"): (sessionId: string, a: string) => void; openSessionRow(sessionId: string): void; renamed(sessionId: string, title: string | undefined): void;
  deleteSession(sessionId: string): void; removeProject(cwd: string, all?: string[]): Promise<void>;
  openingProject: false | ProjectMode; openProject(path: string, side?: string): Promise<void>;
  createProject(a: { parent: string; name: string; gitInit: boolean; side?: string }): Promise<void>;
  cloneRepo(a: { parent: string; url: string; name: string; id: string; side?: string }, onProgress: (p: CloneProgress) => void): Promise<void>;
  worktreeJob: { project: string; error?: string } | undefined; newWorktree(project: string, branch?: string): Promise<string | undefined>;
  creatingWt: string | undefined; openInWorktree(project: string, path: string): Promise<void>;
  removingWt: import("@web/app-shell.ts").RemovingWt | undefined; askRemoveWorktree(project: string, path: string): Promise<void>;
  removeWorktree(w: { project: string; path: string; branch?: string; status?: WorktreeStatusResult }): Promise<void>; warmWorktree(project: string, path: string): void;
  removingPath(path: string): boolean; markRemoving(path: string, on: boolean): void;
  cleanup: CleanupScope | undefined; cleanupRequest<T>(m: Request): Promise<T>; labeling: string | undefined;
  projectSettings: { open: boolean; cwd: string; side?: string } | undefined;
  /** The resume directory picker for a Missing-cwd Session (shared with External conversations). */
  resumeDir: { sessionId: string; initial?: string } | undefined;
  askResumeDir(sessionId: string): void; confirmResumeDir(cwd: string): Promise<void>; cancelResumeDir(): void;
  readonly last: { readonly removing: string | undefined; readonly removingAll: string[] | undefined; readonly removingWt: import("@web/app-shell.ts").RemovingWt | undefined };
  confirmRemoveProject(): void; takeRemovedRow(): { next?: string } | undefined;
  confirmRemoveWorktree(): void; cancelRemoveWorktree(): void; takeRemovedWt(): string | undefined;
  rowStateOf(s: SessionListItem): SessionState; rowLoadingOf(s: SessionListItem): boolean; rowResumingOf(s: SessionListItem): boolean; listState(s: SessionListItem): SessionState;
}

export interface PanelsSlice {
  readonly layout: Layout; readonly addonPanes: PaneId[]; readonly hosts: Record<PaneId, HTMLDivElement>;
  paneHist: Record<string, Pane[]>; readonly pane: Pane; setPane(p: Pane): void; reveal(p: Pane): void; selectPane(p: Pane): void; switchPane(p: Pane): void;
  readonly narrowPanes: Pane[]; readonly narrowValue: Pane;
  panel: boolean; fileTree: boolean; bottomOpen: boolean; bottomMax: boolean; panelWidth: number; terminalHeight: number;
  readonly panelTarget: PanelTarget | undefined; readonly panelHost: boolean; readonly paneOwner: string | undefined;
  readonly panelView: SessionView | undefined; readonly panelCwd: string | undefined;
  readonly changedPaths: string[]; readonly changeCount: number; listedChanges: { id: string; n: number } | undefined;
  readonly repos: GitRepo[] | null | undefined; readonly repoList: RepoList | undefined; readonly isGit: boolean; readonly treeStamp: string | undefined; readonly gitChecked: string | undefined;
  reloadRepos(): void; readonly graphCwd: string | undefined; resetPaneTabs(): void;
  /** The unified refresh: bumps the pane's signal; its panel re-reads like its old refresh button. */
  refresh(p: PaneId): void; refreshSeq(p: PaneId): number;
  /** Undefined when the pane supports refresh; else why the refresh button is disabled. */
  refreshBlock(p: Pane | undefined): RefreshBlock | undefined;
  areaPanes(a: DockArea): PaneId[]; selectable(a: DockArea): PaneId[]; activeOf(a: DockArea): PaneId | undefined;
  readonly sideShown: boolean; readonly bottomShown: boolean; readonly sideEmpty: boolean; readonly machinePageActive: boolean;
  shows(p: PaneId): boolean; inSight(p: PaneId): boolean; openArea(a: DockArea, v?: boolean): void; showSession(): void;
  readonly editors: EditorStore; readonly editorTabs: ReturnType<EditorStore["get"]>["tabs"]; readonly openFiles: string[];
  openFile: { path: string; line?: number; focus?: boolean } | undefined;
  treeReveal: { path: string; seq: number; dir?: boolean } | undefined; changesReveal: { path: string; seq: number } | undefined;
  viewer: ViewerState | undefined; fileDialog: { opener: HTMLElement | null; owner?: Owner } | undefined;
  popFile(path?: string, line?: number, opener?: HTMLElement | null, owner?: Owner): void;
  openFileLink(path: string, line?: number, owner?: Owner): void; readonly openViewer: OpenViewer; openInPanel(p: string, line?: number): void;
  openCommit(repo: GitRepo, hash: string): void;
  toggleFileTree(): void;
  readonly openExternal: OpenExternal | undefined;
}

export interface PaneTabSlice {
  fileFocus: { ref: string; seq: number } | undefined;
  showFiles(owner?: string): void; openFileTab(path: string, owner?: string): void; openByPath(path: string): Promise<void>;
  focusFileTab(path: string, side?: string): void; revealInFiles(ref: string, dir?: string): void; moveToFiles(ref: string): void;
  showKind(p: "files" | "graph" | "plan" | "tickets" | "artifacts", sid?: string): void;
  openFilesystem(side: string): string; openHomeTerminal(side: string): string; openMachineFileTab(side: string, path: string): Promise<string>;
  openDatabases(projectCwd?: string): string;
  readonly databasesTarget: { cwd: string; seq: number } | undefined;
  focusTabOf(ref: string): void; openPaneTab(ref: string, focus?: boolean): string;
  mainTab(p: PaneId): string | undefined;
  pathDialog: { value: string; error?: string } | undefined; outsideAsk: { path: string; done: (ok: boolean) => void } | undefined; readonly lastOutsideAsk: { path: string } | undefined;
  folderAsk: string | undefined; readonly lastFolderAsk: string | undefined; submitPath(): void; ensureFile(path: string): Promise<Readable>;
}

export interface TermSlice {
  terminalTick: number; termFocusReq: number; loginAsk: CliName | undefined; runAsk: { command: string; n: number } | undefined;
  hasShells: Record<string, boolean>; termWanted: ReadonlySet<string>; spawnFor: string | undefined; readonly termAvail: boolean;
  readonly termHome: Area; readonly termDock: DockArea; readonly termMounted: boolean; readonly termTabs: string[]; readonly carryRef: string | undefined;
  termCarry: string | undefined; termSpawn: string | undefined; readonly termSeen: ReadonlySet<string>; readonly termLoud: string | undefined;
  readonly termReq: Record<string, { add: number; focus: number }>; moving: boolean; readonly termMoveShow: boolean;
  hostOf(ref: string): HTMLDivElement; wantTerminal(cwd: string): void; askTerminal(): void;
  focusTerminal(ref: string): void; loudTerminal(ref: string, o?: { spawn?: boolean; add?: boolean }): void; showTerminal(add?: boolean): void;
  openLogin(cli?: CliName): void; runInTerminal(command: string): void; toggleTerminal(): void; newTerminal(): void;
}

export interface DocksSlice {
  drag: PaneId | undefined; dropAt: DropAt | undefined; stripDrag: Drag | undefined; stripOver: boolean;
  sideEl: HTMLElement | null; bottomEl: HTMLElement | null;
  move(p: PaneId, to: Area, before?: PaneId, focus?: boolean): string | undefined; leaveMain(p: PaneId): void; resetPanes(): void;
  dockSession(id: string, area: DockArea): void; undockSession(id: string): void;
  dockedHere(a: DockArea): string[]; dockSelOf(a: DockArea): string | undefined; readonly dockedVisible: string[];
  dockedProps(a: DockArea): { sessions: DockedSession[]; activeSession: string | undefined; onSelectSession: (id: string) => void; onSessionCommand: (id: string, c: DockedCommand) => void };
  dockCtl(id: string): { viewer: OpenViewer; link: (path: string, line?: number) => void; quote: (q: string) => void }; forgetCtl(id: string): void;
  readonly dropCtx: DropCtx; readonly dragged: Drag | undefined; dragging(a: DockArea): boolean; takes(a: DockArea): (e: { dataTransfer: DataTransfer | null }) => boolean;
  dropTab(a: DockArea, before?: PaneId): void; tabDrop(a: DockArea): { accepts: (e: { dataTransfer: DataTransfer | null }) => boolean | "before"; onDropTab: (e: unknown, before?: PaneId) => void; onDragDocked: (id?: string) => void };
  runMain(r: MainDrop | undefined): void; mainRefusal(d: Drag, zone: DropZone, over: number): SplitRefusal | undefined; stripDropOf(): MainDrop | undefined;
  dropCls(a: DockArea): string; dropPane(a: DockArea): (p: PaneId) => void;
}

export interface SplitSlice {
  areaEl: HTMLElement | null;
  fits(split: Split): boolean;
  readonly splitFits: boolean; readonly splitCramped: boolean; readonly splitOn: boolean; readonly splitShown: boolean; readonly drawnRatio: number;
  readonly visibleIds: string[];
  onScreen(id: string): boolean; inSplit(id: string): boolean;
  splitProps(id: string): { class: string; style: string; id: string; role: "group"; "aria-label": string; "data-testid": "split"; "data-active"?: ""; onpointerdowncapture: () => void; onfocuscapture: () => void };
  readonly drop: { readonly state: DropState | undefined };
  focusSplit(id: string): void; splitTab(t: string, dir: SplitDir, before?: boolean): void; showInSplit(t: string, i: number): void; joinSplits(): void; focusSplitContent(t: string): void;
}

export interface AlertsSlice {
  readonly waitingN: number;
  readonly inApp: boolean; readonly cards: Card[]; readonly cardItems: CardItem[]; readonly cardsNow: number; cardFocus: number; dismissCard(sessionId: string): void;
  readonly statusText: string;
  pushOn: boolean; readonly pushBusy: boolean; readonly pushError: string | undefined; togglePush(): Promise<void>;
  readonly awake: ReturnType<typeof import("@/lib/runes/keep-awake.svelte").keepAwake>; toggleScreen(): void; setComputer(on: boolean): Promise<unknown>;
  rec: ToastState | undefined;
  tabOpened(): void; offerKeepAwake(): void; offerPush(): boolean; noteSlept(): void;
}

export interface CmdsSlice {
  readonly commands: ReturnType<typeof import("@web/app-commands.ts").appCommands>;
  palette: { start?: string } | undefined; paletteOpener: Element | null; readonly prefixOn: boolean;
  quickOpen: boolean; quickOpenQuery: string; quickOpenOwner: Owner | undefined; readonly canQuickOpen: boolean; showQuickOpen(): void; hideQuickOpen(restoreFocus: boolean): void;
  findOpen: boolean; readonly findQuery: string | undefined; readonly findReplace: boolean; showFind(withReplace?: boolean): void; hideFind(restoreFocus: boolean): void;
  grep(cwd: string): (q: import("@/files/find-in-files.types.ts").FindQuery) => Promise<import("@agent-deck/protocol").FsGrepResult>; replaceFiles(cwd: string): (r: import("@/files/find-in-files.types.ts").FindReplace) => Promise<import("@agent-deck/protocol").FsReplaceResult>; undoReplace(cwd: string): (id: string, unsaved: string[]) => Promise<import("@agent-deck/protocol").FsReplaceResult>;
  shortcutsOpen: boolean; shortcutsEdit: string | undefined; closeShortcuts(): void;
  mcp: DialogOf<{ cwd: string }>; skillsDialog: DialogOf<{ cwd: string }>;
  shellsDialog: DialogOf<{ sessionId?: string }>; plugins: DialogOf<{ cwd: string }>;
  settingsOpen: boolean; addonsOpen: boolean; openSettingsGroup(id: string): void;
  openDialog(d: import("@web/commands.ts").DialogName, arg?: string): void; openMcp(server?: string): void; openPlugins(): void; openSkills(): void; openShells(sessionId?: string): void; openResume(arg?: string): void;
  mcpRows(): Promise<import("@web/palette-types.ts").PaletteItem[]>;
  resumeSearch: { text: string; seq: number } | undefined;
  readonly gitProject: string | undefined; readonly canWorktree: boolean;
}

export interface AddonsSlice {
  readonly addons: AddonsState; readonly addonsReady: boolean; addonsRev: number; readonly addonStatus: Record<string, Record<string, string>>;
  readonly addonLog: ReturnType<typeof import("@/lib/runes/addons.svelte").addonLog>; readonly addonApi: AddonApi;
  runAddonCommand(sid: string, c: AddonCommandRun): void; readonly commandSession: string | undefined;
  registerCommandFrame(key: string, h: unknown | undefined): void;
  previewHash: boolean; leavePreview(): void;
}

export interface GuideSlice {
  readonly guideRun: { n: number; ids: string[]; chapters: ChapterId[]; start?: string; from?: "settings" | "palette" } | undefined;
  readonly guideHost: GuideHost; decide(projects: number): void;
  startGuide(from?: "settings" | "palette"): void; endGuide(outcome: "done" | "skipped"): void; onStep(id: string): void; returnFocus(): (() => HTMLElement | null | undefined) | undefined;
}

export interface CacheSlice {
  readonly enabled: boolean; hydrate(): Promise<import("@web/view-cache.ts").Hydrated | undefined>; applyHydrated(h: import("@web/view-cache.ts").Hydrated): void;
  newer(): void;
  onHello(hello: import("@web/client.ts").DaemonHello, gen: number, resume: () => void): boolean;
  markList(): void; destroy(): void;
}

export interface App {
  ui: UiSlice; conn: ConnSlice; ws: WsSlice; send: SendSlice; tabs: TabsSlice; actions: ActionsSlice; panels: PanelsSlice; paneTab: PaneTabSlice; term: TermSlice;
  docks: DocksSlice; split: SplitSlice; alerts: AlertsSlice; cmds: CmdsSlice; addons: AddonsSlice; guide: GuideSlice; cache: CacheSlice;
}
