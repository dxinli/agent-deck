// The app's commands: palette rows and the shortcuts that run them. Only commands that apply right now are listed.
import type { SessionListItem } from "@agent-deck/protocol";
import { grp, type PaletteItem } from "./palette-types.ts";
import { type Area, type DockArea } from "./layout.ts";
import { matchesKey, shortcutById } from "./shortcuts.ts";
import { specOf } from "./keymap.ts";
import type { CleanupMenu, CleanupRule } from "./tab-cleanup.ts";
import { displayTitle, timeAgo } from "./sessions.ts";
import { t } from "./i18n.ts";
import { projectName } from "./tabs.ts";

export type CommandContext = {
  tabs: string[];
  /** Every open session tab, docked ones included (`tabs` is the strip: next/previous/goto). */
  openIds: string[];
  activeId?: string;
  sessions: SessionListItem[];
  /** The side and bottom panel show for the current tab: a session, or the new-session tab on wide screens (GH-430). */
  panels: boolean;
  canQuickOpen: boolean;
  newSession: () => void;
  /** Opens the New worktree name dialog for the shown project's repository; none outside git. */
  newWorktree?: () => void;
  /** Opens the Clean up dialog for all projects; none while there is no linked worktree or worker. */
  cleanUp?: () => void;
  selectTab: (id: string) => void;
  closeTab: (id: string) => void;
  /** Closes the active tab's group (asks first for 2 or more tabs); none while the active tab is in no named group. */
  closeGroup?: () => void;
  /** Close other tabs / tabs to the right / all tabs (GH-359) relative to the active tab; none while nothing would close. */
  closeOthers?: () => void;
  closeRight?: () => void;
  closeAll?: () => void;
  /** Shows the current session in the side or bottom panel (GH-401); absent on narrow screens and without a session. */
  dockSession?: (area: DockArea) => void;
  /** Pins or unpins the active session tab (GH-359); none on the New session tab. */
  togglePin?: () => void;
  /** Clean up tabs (GH-378): counts per rule for the whole strip; absent: no cleanup commands. */
  tabCleanup?: CleanupMenu;
  cleanUpTabs?: (rule: CleanupRule) => void;
  /** The active tab is pinned: the command reads "Unpin tab". */
  pinned?: boolean;
  /** Split view (GH-356): each is absent while it does not apply (narrow screen, fewer than two sessions, no split). */
  splitRight?: () => void;
  splitDown?: () => void;
  splitNext?: () => void;
  splitPrev?: () => void;
  joinSplits?: () => void;
  quickOpen: () => void;
  /** Asks for an absolute path and opens that file in a standalone tab (GH-1112). */
  openPath: () => void;
  /** Opens the whole-machine Filesystem page of the Side whose machine pages apply (ADR 0015); absent while that Side is not ready. */
  openFilesystem?: () => void;
  /** Opens the HOME Terminal page of that Side (ADR 0015); absent while it is not ready. */
  openHomeTerminal?: () => void;
  /** Opens or focuses the browser's single Databases page (ADR-0036). */
  openDatabases?: () => void;
  /** Opens Find in files (Ctrl+Shift+F), prefilled from the selection. */
  findInFiles: () => void;
  replaceInFiles: () => void;
  toggleSidebar: () => void;
  toggleSidePanel: () => void;
  toggleFileTree: () => void;
  toggleTerminal: () => void;
  /** Shows the pane (files, changes, git graph, spec, tickets, artifacts); where it already shows, focus goes back to the prompt. */
  showPane: (pane: "files" | "changes" | "graph" | "plan" | "tickets" | "artifacts") => void;
  /** Reveals the Changes tab's commit box and focuses its message (`push`: opens the push dialog of HEAD's branch there). */
  commitBox: (what: "commit" | "push") => void;
  /** Adds a terminal to the terminal panel (opens the panel or the terminal tab first). */
  newTerminal: () => void;
  resetLayout: () => void;
  /** Moves the side panel to the other side of the session view. */
  flipSide: () => void;
  side: "left" | "right";
  /** Reopens the tab closed last that still exists; false when there is none. */
  reopenTab: () => void;
  canReopen: boolean;
  /** Opens the Keyboard shortcuts dialog. */
  openShortcuts: () => void;
  /** GH-399: the file the Files editor shows becomes a main-area tab. Absent unless a Files editor shows a file inside the owner's folder. */
  openFileTab?: () => void;
  /** Where the Files, Git graph, terminal, Spec, Tickets and Artifacts panes live, and the move to another home; absent: no move rows. Changes never moves. */
  homes?: Partial<Record<"files" | "graph" | "terminal" | "plan" | "tickets" | "artifacts", Area>>;
  moveKind?: (p: "files" | "graph" | "terminal" | "plan" | "tickets" | "artifacts", to: Area) => void;
  /** Git graph needs a repository. */
  isGit?: boolean;
  /** `id`: the tab just selected; default the shown one. */
  focusPrompt: (id?: string) => void;
  /** Set only where the Screen Wake Lock API works (HTTPS or localhost). */
  toggleKeepAwake?: () => void;
  /** GH-523: set only when the daemon can keep its computer awake. */
  toggleComputerAwake?: () => void;
  /** Opens the Settings dialog. */
  openSettings: () => void;
  /** Asks the daemon for a newer version now; it shows the update notice again, or a toast that this is the latest. */
  checkUpdate?: () => void;
  /** Restarts the guided tour from its first step. */
  startGuide: () => void;
  /** Clears the key promoter's counters and turns tips on (GH-234). */
  resetKeyTips: () => void;
  /** Opens the MCP servers dialog of the shown project; none without a project. */
  openMcp?: () => void;
  /** Opens the "Slash commands" dialog of the shown project; none without a project. */
  openSkills?: () => void;
  /** Opens the Manage Plugins dialog of the shown project; none without a project. */
  openPlugins?: () => void;
  /** Why the Claude config dialogs are unavailable for the shown Session's CLI (GH-54); undefined = available. */
  configDialogsGap?: string;
  openAddons?: () => void;
  /** Opens the New project / Clone repository dialog (the same as the project chip's popup rows). */
  newProject?: () => void;
  cloneRepo?: () => void;
  /** GH-722: git commands of the Changes and Git graph panels; each is set only while it applies (a git repository with panels). They have no default key. */
  rollback?: () => void;
  newBranch?: () => void;
  checkout?: () => void;
  smartCheckout?: () => void;
  stash?: () => void;
  merge?: () => void;
  rebase?: () => void;
  /** Annotate (Blame) of the file the Files editor shows; none without one. */
  annotate?: () => void;
  /** Reveals the shown file, the selected Changes row or the session folder in the OS file manager; none where the browser's machine cannot open it. */
  revealFile?: () => void;
  /** Sends the selected diff lines of the Changes tab; none without a line selection. */
  sendSelection?: () => void;
};

const RECENT_SESSIONS = 5;

const firstLine = (text: string) => text.trim().split("\n")[0]!.slice(0, 80) || t("app.cmd.image");

export function appCommands(c: CommandContext): PaletteItem[] {
  const at = c.activeId ? c.tabs.indexOf(c.activeId) : -1;
  const sessions = c.sessions;
  const step = (d: number) => c.tabs[(at + d + c.tabs.length) % c.tabs.length]!;
  const go = (id: string) => (c.selectTab(id), c.focusPrompt(id));
  // The shortcut's title and its current binding come from the registry (shortcuts.ts, keymap.ts).
  const cmd = (id: string, title: string, run: () => void, searchOnly?: boolean): PaletteItem => ({ id, ...grp("app.palette.groupCommands"), title, keys: specOf(id), run, searchOnly });
  const page = (id: string, title: string, placeholder: string, items: PaletteItem[], keys = specOf(id)): PaletteItem => ({ id, ...grp("app.palette.groupCommands"), title, keys, page: { placeholder, items } });
  const items: (PaletteItem | false | undefined)[] = [
    cmd("session.new", t("app.cmd.sessionNew"), c.newSession),
    c.newWorktree && cmd("worktree.new", t("app.cmd.worktreeNew"), c.newWorktree),
    c.cleanUp && cmd("cleanup.open", t("app.cmd.cleanupOpen"), c.cleanUp),
    c.canQuickOpen && cmd("file.open", t("app.cmd.fileOpen"), c.quickOpen),
    cmd("file.openPath", t("app.cmd.fileOpenPath"), c.openPath),
    c.openFilesystem && cmd("filesystem.open", t("app.cmd.openFilesystem"), c.openFilesystem),
    c.openHomeTerminal && cmd("homeTerminal.open", t("app.cmd.openHomeTerminal"), c.openHomeTerminal),
    c.openDatabases && cmd("databases.open", t("app.cmd.openDatabases"), c.openDatabases),
    c.canQuickOpen && cmd("find.files", t("app.cmd.findFiles"), c.findInFiles),
    c.canQuickOpen && cmd("replace.files", t("app.cmd.replaceFiles"), c.replaceInFiles),
    c.tabs.length > 1 && cmd("tab.next", t("app.cmd.tabNext"), () => go(step(1))),
    c.tabs.length > 1 && cmd("tab.prev", t("app.cmd.tabPrev"), () => go(step(-1))),
    at >= 0 && cmd("tab.close", t("app.cmd.tabClose"), () => c.closeTab(c.activeId!)),
    c.closeGroup && cmd("tab.closeGroup", t("app.cmd.tabCloseGroup"), c.closeGroup),
    c.closeOthers && cmd("tab.closeOthers", t("app.cmd.tabCloseOthers"), c.closeOthers),
    c.closeRight && cmd("tab.closeRight", t("app.cmd.tabCloseRight"), c.closeRight),
    c.closeAll && cmd("tab.closeAll", t("app.cmd.tabCloseAll"), c.closeAll),
    c.tabCleanup &&
      c.cleanUpTabs &&
      page(
        "tab.cleanup",
        t("app.cmd.tabCleanup"),
        t("app.cmd.closeWhich"),
        c.tabCleanup.items.map((i) => ({ id: `cleanup:${i.rule}`, groupId: "cleanup", group: c.tabCleanup!.kept.text || t("app.cmd.rules"), title: i.label, meta: t("app.cmd.tabCount", { count: i.count }), disabled: i.count === 0, run: () => c.cleanUpTabs!(i.rule) })),
      ),
    ...(c.tabCleanup && c.cleanUpTabs ? c.tabCleanup.items.map((i) => cmd(`tab.cleanup.${i.rule}`, i.label, () => c.cleanUpTabs!(i.rule), true)) : []),
    c.togglePin && cmd("tab.pin", t(c.pinned ? "app.cmd.unpin" : "app.cmd.pin"), c.togglePin),
    c.dockSession && cmd("session.dock.side", t("app.cmd.sessionDockSide"), () => c.dockSession!("side")),
    c.dockSession && cmd("session.dock.bottom", t("app.cmd.sessionDockBottom"), () => c.dockSession!("bottom")),
    c.splitRight && cmd("split.right", t("app.cmd.splitRight"), c.splitRight),
    c.splitDown && cmd("split.down", t("app.cmd.splitDown"), c.splitDown),
    c.splitNext && cmd("split.next", t("app.cmd.splitNext"), c.splitNext),
    c.splitPrev && cmd("split.prev", t("app.cmd.splitPrev"), c.splitPrev),
    c.joinSplits && cmd("split.join", t("app.cmd.splitJoin"), c.joinSplits),
    c.canReopen && cmd("tab.reopen", t("app.cmd.tabReopen"), c.reopenTab),
    // Tab N: only for tabs that exist; found by typing "go to tab".
    ...Array.from({ length: Math.min(8, c.tabs.length) }, (_, i) => cmd(`tab.goto${i + 1}`, t("app.cmd.gotoTab", { n: i + 1 }), () => go(c.tabs[i]!), true)),
    c.tabs.length > 0 && cmd("tab.gotoLast", t("app.cmd.tabGotoLast"), () => go(c.tabs.at(-1)!), true),
    cmd("shortcuts.open", t("app.cmd.shortcutsOpen"), c.openShortcuts),
    cmd("settings.open", t("app.cmd.settingsOpen"), c.openSettings),
    c.checkUpdate && cmd("update.check", t("app.cmd.checkUpdate"), c.checkUpdate),
    cmd("guide.start", t("app.cmd.guideStart"), c.startGuide),
    cmd("tips.reset", t("app.cmd.tipsReset"), c.resetKeyTips),
    cmd("sidebar.toggle", t("app.cmd.sidebarToggle"), c.toggleSidebar),
    c.panels && cmd("panel.toggle", t("app.cmd.panelToggle"), c.toggleSidePanel),
    c.panels && cmd("filetree.toggle", t("app.cmd.filetreeToggle"), c.toggleFileTree),
    c.panels && cmd("pane.files", t("app.cmd.paneFiles"), () => c.showPane("files")),
    c.panels && cmd("pane.changes", t("app.cmd.paneChanges"), () => c.showPane("changes")),
    c.panels && c.isGit && cmd("pane.graph", t("app.cmd.paneGraph"), () => c.showPane("graph")),
    c.panels && cmd("pane.plan", t("app.cmd.paneSpec"), () => c.showPane("plan")),
    c.panels && cmd("pane.tickets", t("app.cmd.paneTickets"), () => c.showPane("tickets")),
    c.panels && cmd("pane.artifacts", t("app.cmd.paneArtifacts"), () => c.showPane("artifacts")),
    c.panels && c.isGit && cmd("git.commit", t("app.cmd.gitCommit"), () => c.commitBox("commit")),
    c.panels && c.isGit && cmd("git.push", t("app.cmd.gitPush"), () => c.commitBox("push")),
    // GH-722: no default key; each shows only while its callback is set (App sets them by their conditions).
    c.panels && c.isGit && c.rollback && cmd("git.rollback", t("app.cmd.gitRollback"), c.rollback),
    c.panels && c.isGit && c.newBranch && cmd("git.branchNew", t("app.cmd.gitBranchNew"), c.newBranch),
    c.panels && c.isGit && c.checkout && cmd("git.checkout", t("app.cmd.gitCheckout"), c.checkout),
    c.panels && c.isGit && c.smartCheckout && cmd("git.checkoutSmart", t("app.cmd.gitCheckoutSmart"), c.smartCheckout),
    c.panels && c.isGit && c.stash && cmd("git.stash", t("app.cmd.gitStash"), c.stash),
    c.panels && c.isGit && c.annotate && cmd("git.annotate", t("app.cmd.gitAnnotate"), c.annotate),
    c.panels && c.isGit && c.merge && cmd("git.merge", t("app.cmd.gitMerge"), c.merge),
    c.panels && c.isGit && c.rebase && cmd("git.rebase", t("app.cmd.gitRebase"), c.rebase),
    c.revealFile && cmd("file.reveal", t("app.cmd.fileReveal"), c.revealFile),
    c.sendSelection && cmd("changes.sendSelection", t("app.cmd.changesSendSelection"), c.sendSelection),
    c.openFileTab && cmd("file.openInTab", t("app.cmd.fileOpenInTab"), c.openFileTab),
    ...(c.moveKind && c.homes ? (["files", "graph", "terminal", "plan", "tickets", "artifacts"] as const).flatMap((k) => (c.homes![k] && (k !== "graph" || c.isGit) ? (["main", "side", "bottom"] as const).filter((to) => to !== c.homes![k]).map((to) => cmd(`${k}.move.${to}`, t("app.cmd.move", { pane: t(`app.cmd.pane.${k}`), home: t(`app.cmd.home.${to}`) }), () => c.moveKind!(k, to))) : [])) : []),
    c.panels && cmd("terminal.toggle", t("app.cmd.terminalToggle"), c.toggleTerminal),
    c.toggleKeepAwake && cmd("awake.toggle", t("app.cmd.awakeToggle"), c.toggleKeepAwake),
    c.toggleComputerAwake && cmd("computerAwake.toggle", t("app.cmd.computerAwakeToggle"), c.toggleComputerAwake),
    c.panels && cmd("terminal.new", t("app.cmd.terminalNew"), c.newTerminal),
    cmd("layout.reset", t("app.cmd.layoutReset"), c.resetLayout),
    c.panels && cmd("panel.flip", t(c.side === "left" ? "app.cmd.flipRight" : "app.cmd.flipLeft"), c.flipSide),
    // The extension's command menu section "Customize".
    // GH-54: Claude config dialogs are hidden for a CLI whose support table lacks them, with the reason in the row's description.
    c.openMcp && (c.configDialogsGap ? { id: "mcp.open", ...grp("app.cmd.groupCustomize"), keys: specOf("mcp.open"), title: t("app.cmd.mcp"), description: c.configDialogsGap, disabled: true, run: c.openMcp } : { id: "mcp.open", ...grp("app.cmd.groupCustomize"), keys: specOf("mcp.open"), title: t("app.cmd.mcp"), description: t("app.cmd.mcpDesc"), run: c.openMcp }),
    c.openSkills && (c.configDialogsGap ? { id: "skills.open", ...grp("app.cmd.groupCustomize"), keys: specOf("skills.open"), title: t("app.cmd.skills"), description: c.configDialogsGap, disabled: true, run: c.openSkills } : { id: "skills.open", ...grp("app.cmd.groupCustomize"), keys: specOf("skills.open"), title: t("app.cmd.skills"), description: t("app.cmd.skillsDesc"), run: c.openSkills }),
    c.newProject && cmd("project.new", t("app.cmd.newProject"), c.newProject),
    c.cloneRepo && cmd("project.clone", t("app.cmd.cloneRepo"), c.cloneRepo),
    c.openAddons && { id: "addons.open", ...grp("app.cmd.groupCustomize"), keys: specOf("addons.open"), title: t("app.cmd.addons"), description: t("app.cmd.addonsDesc"), run: c.openAddons },
    c.openPlugins && (c.configDialogsGap ? { id: "plugins.open", ...grp("app.cmd.groupCustomize"), keys: specOf("plugins.open"), title: t("app.cmd.plugins"), description: c.configDialogsGap, disabled: true, run: c.openPlugins } : { id: "plugins.open", ...grp("app.cmd.groupCustomize"), keys: specOf("plugins.open"), title: t("app.cmd.plugins"), description: t("app.cmd.pluginsDesc"), run: c.openPlugins }),
    // Newest first; the recent ones also show before anything is typed (OpenCode lists recent items there, not all).
    ...[...sessions]
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .map((x, i) => ({
        id: `session:${x.id}`,
        ...grp("app.palette.groupSessions"),
        title: displayTitle(x.title) || t("app.palette.untitled"),
        description: projectName(x.cwd),
        cwd: x.cwd,
        open: c.openIds.includes(x.id),
        // OpenCode's palette: "Just now", "2m ago".
        meta: ((ago) => (ago === t("common.time.now") ? t("app.cmd.justNow") : t("app.cmd.ago", { time: ago })))(timeAgo(x.lastActivity)),
        searchOnly: i >= RECENT_SESSIONS,
        run: () => go(x.id),
      })),
  ];
  return items.filter((i): i is PaletteItem => !!i);
}

/** The command a key press runs: a page command opens the palette on its page. Esc and Shift+Tab stay with their own handlers. */
export const shortcutFor = (items: PaletteItem[], e: KeyboardEvent) =>
  items.find((i) => i.keys && shortcutById(i.id) && matchesKey(i.keys, e));

