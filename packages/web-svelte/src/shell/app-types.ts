// The shell state, split in slices (docs: development-docs/GH-1153/shell-design.md). Every slice is built by app-<slice>.svelte.ts.
// TUI-only (ADR-0011): no SDK session view, follow, aside, discussion, worker or plan state exists.
import type { CliCapabilities, CliName, GitRepo, ListResult, PermissionCard, RecentProject, SessionInfo, SessionListItem, SessionState, SideInfo, UpdateCheckResult, Worktree, WorktreeStatusResult } from "@agent-deck/protocol";
import type { connect, ConnectionStatus, Request, RequestOptions } from "@web/client.ts";
import type { createWorkspaceLayout, WorkspaceState } from "@web/workspace-layout.ts";
import type { SettingsView } from "@web/settings-projection.ts";
import type { AutoClose, CleanupRule, TabFacts, cleanupMenu } from "@web/tab-cleanup.ts";
import type { Seen } from "@web/unread.ts";
import type { TabCommand } from "@web/tab-menu.ts";
import type { CleanupScope } from "@web/cleanup.ts";
import type { DockArea, PaneId, Layout } from "@web/layout.ts";
import type { Split, SplitDir } from "@web/split.ts";
import type { DropState } from "@web/split-drop.ts";
import type { OpenViewer, ViewerState } from "@web/viewer.ts";
import type { OpenExternal } from "@web/open-external-menu.ts";
import type { AddonApi, AddonsState, AddonCommandRun } from "@web/addons.ts";
import type { ThemePref } from "@web/theme.ts";
import type { UpdateInfo } from "@web/update.ts";
import type { RepoList } from "@web/repo-choice.ts";
import type { UploadOwner } from "@web/upload-owner.ts";
import type { EditorStore } from "@web/editor-store.ts";
import type { ChapterId, GuideHost } from "@web/guide.ts";
import type { Card } from "@web/notify.ts";
import type { Phase } from "@web/lifecycle.ts";
import type { sideLookup } from "@web/side-info.ts";
import type { CardItem } from "@/chrome/notifications.types.ts";
import type { TabInfo } from "@/chrome/tabs-bar.ts";
import type { CloneProgress, ProjectMode } from "@/git/open-project.types.ts";
import type { ToolOpen, ToolQuery, ToolTrigger, ToolView } from "@web/tool-routes.ts";
import type { Readable } from "@web/open-path.ts";
import type { TabSnapshot } from "@web/tabs.ts";
import type { DirectoryPickerOption } from "@web/resume-directory.ts";
import type { TranscriptScrollState } from "@/tui-session/tui-transcript.svelte.ts";

export type { TranscriptScrollState };
export type SessionViewMode = "tui" | "transcript";

export type Client = ReturnType<typeof connect>;
export type WorkspaceStore = ReturnType<typeof createWorkspaceLayout>;
/** The pane target of the active tab or new-session draft; `side` is the owning Side (or `local` for this Hub) the panes act on (ADR-0048). */
export type PanelTarget = { key: string; cwd: string; sessionId?: string; side: string };
/** A pane selection of the fixed Side / Bottom panel, or the Pane sheet's "back to session" entry. */
export type PanelPane = PaneId | "session";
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
  /** Configured Sides and this Hub from `side.list` (local first); undefined until fetched or on an older daemon. */
  readonly sides: SideInfo[] | undefined;
  /** True once `side.list` answered (or an older daemon had no such message). */
  readonly sidesLoaded: boolean;
  /** Bumped after every `side.list` refresh, so open tabs on other Sides hydrate again when a Side returns. */
  readonly sidesRefresh: number;
  /** The target the sidebar shows (ADR-0048): this Hub (`local`) or a ready Configured Side; remembered per browser. */
  readonly sidebarSide: string;
  setSidebarSide(id: string): void;
  /** Session ownership learned from list replies and Side-stamped events/attach results (session id -> side id). */
  readonly sessionSides: Record<string, string>;
  rememberSessionSide(id: string, side: string): void;
  /** Resolves the owning side of a session, asking ready Configured Sides' `session.list` when it is not known yet; caches rows. */
  resolveSessionSide(id: string): Promise<string | undefined>;
  /** Pulls one Side's list once when an open tab on another Side needs its session rows (re-fetched when a Side returns or the list changed). */
  hydrateSide(side: string): Promise<void>;
  /** The last list data of one Side (projects / worktrees / rows) cached for inactive-Side tabs and the resume directory picker. */
  sideData(side: string): { projects: string[]; recentProjects: RecentProject[]; worktrees: Record<string, Worktree[]>; sessions: SessionListItem[] } | undefined;
  /** Switches the sidebar selector to `side` when it is this Hub or a ready Configured Side; false leaves it unchanged. */
  selectSideIfAvailable(side: string): boolean;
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
  readonly sideOf: ReturnType<typeof sideLookup>; readonly sideState: { of: (cwd: string) => SideInfo | undefined; act: (side: string, setup?: "needed" | "updateRemote") => void };
  sideArg(cwd: string): { side?: string };
  request<T = unknown>(m: Request, o?: RequestOptions): Promise<T>;
  refreshList(): Promise<void>;
  /** O(1) index of the current cleaned list rows (rebuilt once per list change). */
  rowOf(id: string): SessionListItem | undefined;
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
  readonly tabs: string[]; readonly activeId: string | undefined;
  readonly run: WorkspaceState["run"]; readonly split: Split | undefined; readonly tabKeys: Record<string, string>; readonly heirOf: Record<string, string>; readonly closedTabs: WorkspaceState["closed"];
  readonly strip: string[]; readonly openTabIds: ReadonlySet<string>;
  readonly currentId: string | undefined; readonly phase: Phase;
  readonly active: SessionInfo | undefined; readonly shown: SessionInfo | undefined;
  readonly hosted: SessionInfo | undefined; readonly loadingMain: boolean; readonly mainShown: boolean;
  /** The active Session tab's owning side; undefined for the new-session tab / empty workspace. */
  readonly activeSessionSide: string | undefined;
  /** An active Session tab whose owning Side is offline/removed: the tab stays with an offline overlay (ADR-0048). */
  readonly offlineTab: { id: string; side: string; title?: string } | undefined;
  /** Offline / unavailable-Side tabs by tab id (including inactive splits): each keeps its overlay instead of a stale session pane. */
  readonly offlineTabs: Readonly<Record<string, { id: string; side: string; title?: string }>>;
  readonly tabSnapshots: Readonly<Record<string, TabSnapshot>>;
  /** The owning side recorded for a tab (snapshot or learned session side), undefined when unknown. */
  tabSnapshotSide(id: string): string | undefined;
  /** The owning side of a tab, defaulting to this Hub. */
  tabSide(id: string): string;
  /** The last title snapshot of a tab (offline / inactive Side display). */
  tabTitleSnapshot(id: string): string | undefined;
  /** Records side/title snapshot fields for a tab (persisted in browser storage). */
  noteTabMeta(id: string, patch: TabSnapshot): void;
  /** Drops a tab's snapshot (e.g. the session was deleted); other-Side / offline tabs never go through this. */
  dropTabMeta(id: string): void;
  /** Whether a tab is intentionally retained without a current list row (another Side / offline Side). */
  tabRetained(id: string): boolean;
  scrollKeys: Record<string, number>; bumpScroll(id: string): void;
  refocus: string | undefined;
  /** Whether this Session tab may attach now (hidden tabs stay gated after a /tools round trip until first visible). */
  sessionAttachAllowed(id: string, onScreen: boolean): boolean;
  /** Notes that this Session tab first became visible (clears its lazy-attach gate after /tools). */
  noteSessionVisible(id: string): void;
  /** In-memory view mode of a Session tab (survives the /tools workspace unmount). */
  sessionMode(id: string): SessionViewMode;
  setSessionMode(id: string, mode: SessionViewMode): void;
  /** In-memory Transcript reading position of a Session (top visible anchor + bottom-follow state). */
  transcriptScrollOf(id: string): TranscriptScrollState | undefined;
  saveTranscriptScroll(id: string, state: TranscriptScrollState): void;
  /** In-memory Files tree expanded folders for a Session/panel scope. */
  fileTreeExpandedOf(key: string): ReadonlySet<string>;
  saveFileTreeExpanded(key: string, dirs: ReadonlySet<string>): void;
  open(id: string | undefined, keepHash?: boolean): void; openUi(id: string | undefined): void; afterOpen(before: string | undefined): void;
  /** Opens from a session entry (sidebar, deep link, notification, palette): also switches the sidebar Side selector to the session's side. */
  openFrom(id: string | undefined, opts?: { side?: string; keepHash?: boolean }): void;
  /** Resolves a session's side and switches the sidebar selector when it is this Hub or a ready Configured Side. */
  syncSideForSession(id: string, hint?: string): Promise<void>;
  close(id: string): boolean | void; closeTabs(gone: Set<string>): void; follow(from: string, to: string): void;
  sessionOf(id: string): SessionInfo | undefined; cwdOfOwner(o: string): string | undefined; ownerTitle(o: string): string;
  existsTab(id: string): boolean;
  focusShownPrompt(id?: string): void;
}

export interface SendSlice {
  newSession(cwd?: string, side?: string): void;
  createSession(cwd: string, opts: { name?: string; cli?: CliName }): Promise<void>;
  newPrompt: HTMLElement | null;
  draftCwd: string | undefined; draftTitle: string | undefined;
  /** The prompt draft key of the new-session tab of the selected target (ADR-0048). */
  readonly draftKey: string;
  readonly draftShown: boolean; readonly startable: string[]; readonly draftProject: string | undefined;
  readonly project: string | undefined;
  upload(owner: () => UploadOwner, cwd?: string, rotate?: () => void): (file: File) => Promise<string>;
  readonly uploadDraft: (file: File) => Promise<string>;
  search(cwd: string, side?: string): (query: string) => Promise<string[]>;
}

export interface TabsSlice {
  autoClose: AutoClose;
  readonly keysFinal: boolean;
  readonly seen: Record<string, Seen>; readonly unread: ReadonlySet<string>; readonly used: Record<string, number>;
  revealSeq: number;
  tabInfo(id: string): TabInfo; tabLabel(id: string): string;
  closeFromList(id: string): void; closeGroup(ids: string[]): { id: string; at: number }[];
  closeSeveral(ids: string[], message?: (n: number, title: string | undefined) => string, onUndo?: () => void): void;
  tabFacts(): TabFacts[]; cleanUp(rule: CleanupRule): void; cleanupInfo(): ReturnType<typeof cleanupMenu>;
  tabCommand(id: string, c: TabCommand): void; revealTab(id: string): void;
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
  creatingWt: string | undefined; /** The sidebar target (Hub or Side) that opened the Create worktree dialog; undefined follows the active tab/draft. */
  creatingWtSide: string | undefined; openInWorktree(project: string, path: string, side?: string): Promise<void>;
  removingWt: import("@web/app-shell.ts").RemovingWt | undefined; askRemoveWorktree(project: string, path: string): Promise<void>;
  removeWorktree(w: { project: string; path: string; branch?: string; status?: WorktreeStatusResult; side?: string }): Promise<void>; warmWorktree(project: string, path: string): void;
  removingPath(path: string): boolean; markRemoving(path: string, on: boolean): void;
  cleanup: CleanupScope | undefined; cleanupRequest<T>(m: Request): Promise<T>; labeling: string | undefined;
  projectSettings: { open: boolean; cwd: string; side?: string } | undefined;
  /** The resume directory picker for a Missing-cwd Session (shared with External conversations). */
  resumeDir: { sessionId: string; initial?: string; options?: readonly DirectoryPickerOption[] } | undefined;
  askResumeDir(sessionId: string): void; confirmResumeDir(cwd: string): Promise<void>; cancelResumeDir(): void;
  readonly last: { readonly removing: string | undefined; readonly removingAll: string[] | undefined; readonly removingWt: import("@web/app-shell.ts").RemovingWt | undefined };
  confirmRemoveProject(): void; takeRemovedRow(): { next?: string } | undefined;
  confirmRemoveWorktree(): void; cancelRemoveWorktree(): void; takeRemovedWt(): string | undefined;
  rowStateOf(s: SessionListItem): SessionState; rowLoadingOf(s: SessionListItem): boolean; rowResumingOf(s: SessionListItem): boolean; listState(s: SessionListItem): SessionState;
}

export interface PanelsSlice {
  readonly layout: Layout; readonly addonPanes: PaneId[]; readonly hosts: Record<PaneId, HTMLDivElement>;
  paneHist: Record<string, PanelPane[]>; readonly pane: PanelPane; setPane(p: PanelPane): void; reveal(p: PanelPane): void; selectPane(p: PanelPane): void;
  /** Below lg: the full-screen Pane sheet opened from the Session header. */
  readonly sheetShown: boolean; readonly sheetPanes: PaneId[]; readonly sheetPane: PaneId | undefined; openSheet(): void; closeSheet(): void;
  panel: boolean; bottomOpen: boolean; bottomMax: boolean; panelWidth: number; terminalHeight: number;
  readonly panelTarget: PanelTarget | undefined; readonly panelHost: boolean; readonly paneOwner: string | undefined;
  /** The owning Side the Side panel / Bottom panel / Pane sheet panes act on (the active tab's side). */
  readonly panelSide: string;
  readonly panelCwd: string | undefined; readonly projectCwd: string | undefined;
  readonly changeCount: number; listedChanges: { id: string; n: number } | undefined;
  readonly repos: GitRepo[] | null | undefined; readonly repoList: RepoList | undefined; readonly isGit: boolean; readonly treeStamp: string | undefined; readonly gitChecked: string | undefined;
  reloadRepos(): void;
  areaPanes(a: DockArea): PaneId[]; selectable(a: DockArea): PaneId[]; activeOf(a: DockArea): PaneId | undefined;
  readonly sideShown: boolean; readonly bottomShown: boolean; readonly sideEmpty: boolean;
  shows(p: PaneId): boolean; inSight(p: PaneId): boolean; toggleDatabases(): void; closeBottomPane(p: PaneId): boolean; openArea(a: DockArea, v?: boolean): void; showSession(): void;
  readonly editors: EditorStore; readonly editorTabs: ReturnType<EditorStore["get"]>["tabs"]; readonly openFiles: string[];
  treeReveal: { path: string; seq: number; dir?: boolean } | undefined; changesReveal: { path: string; seq: number } | undefined;
  /** File tree commit / timeline jump: the Git pane selects this commit. */
  gitCommitReveal: { hash: string; seq: number; repoPath?: string } | undefined;
  /** Bumped by the palette Commit / Push command: the Git pane selects Current changes (its commit box's Uncommitted mode). */
  readonly gitChangesSeq: number;
  showGitChanges(): void;
  viewer: ViewerState | undefined; fileDialog: { opener: HTMLElement | null } | undefined;
  popFile(path?: string, line?: number, opener?: HTMLElement | null, opts?: { preview?: boolean; focusEditor?: boolean }): void;
  openFileLink(path: string, line?: number): void; readonly openViewer: OpenViewer; openInPanel(p: string, line?: number): void; openInFiles(path: string, line?: number): void;
  openCommit(repo: GitRepo, hash: string): void;
  readonly openExternal: OpenExternal | undefined;
}

export interface RouteSlice {
  readonly tool: ToolView | undefined;
  /** The Side, path and project target query parameters of the current Tool view URL. */
  readonly query: ToolQuery;
  /** One-shot region trigger after a legacy redirect or deep link; region containers read and clear it. */
  readonly trigger: ToolTrigger | undefined;
  open(next?: ToolOpen): void;
  replaceQuery(next?: ToolQuery): void;
  clearTrigger(): void;
  close(): void;
  rememberWorkspace(): void;
}

export interface PaneTabSlice {
  openByPath(path: string): Promise<void>;
  openTools(side?: string): void;
  openDatabases(projectCwd?: string): void;
  pathDialog: { value: string; error?: string } | undefined; outsideAsk: { path: string; done: (ok: boolean) => void } | undefined; readonly lastOutsideAsk: { path: string } | undefined;
  folderAsk: string | undefined; readonly lastFolderAsk: string | undefined; submitPath(): void; ensureFile(path: string): Promise<Readable>;
}

export interface TermSlice {
  terminalTick: number; termFocusReq: number; loginAsk: CliName | undefined; runAsk: { command: string; n: number } | undefined;
  hasShells: Record<string, boolean>; termWanted: ReadonlySet<string>; spawnFor: string | undefined; readonly termAvail: boolean;
  readonly termMounted: boolean;
  wantTerminal(cwd: string): void; askTerminal(): void;
  openLogin(cli?: CliName): void; runInTerminal(command: string): void; toggleTerminal(): void; newTerminal(): void;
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
  quickOpen: boolean; quickOpenQuery: string; readonly canQuickOpen: boolean; showQuickOpen(): void; hideQuickOpen(restoreFocus: boolean): void;
  findOpen: boolean; readonly findQuery: string | undefined; readonly findReplace: boolean; showFind(withReplace?: boolean): void; hideFind(restoreFocus: boolean): void;
  grep(cwd: string, side?: string): (q: import("@/files/find-in-files.types.ts").FindQuery) => Promise<import("@agent-deck/protocol").FsGrepResult>; replaceFiles(cwd: string, side?: string): (r: import("@/files/find-in-files.types.ts").FindReplace) => Promise<import("@agent-deck/protocol").FsReplaceResult>; undoReplace(cwd: string, side?: string): (id: string, unsaved: string[]) => Promise<import("@agent-deck/protocol").FsReplaceResult>;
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
  ui: UiSlice; conn: ConnSlice; ws: WsSlice; route: RouteSlice; send: SendSlice; tabs: TabsSlice; actions: ActionsSlice; panels: PanelsSlice; paneTab: PaneTabSlice; term: TermSlice;
  split: SplitSlice; alerts: AlertsSlice; cmds: CmdsSlice; addons: AddonsSlice; guide: GuideSlice; cache: CacheSlice;
}
