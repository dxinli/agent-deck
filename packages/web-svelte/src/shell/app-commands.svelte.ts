// Commands slice: the command list, palette, shortcuts, prefix key, quick open, find in files and config dialogs (TUI-only, ADR-0011).
import type { FsGrepResult, FsReplaceResult, McpListResult, SlashCommand } from "@agent-deck/protocol";
import { appCommands, shortcutFor } from "@web/app-commands.ts";
import { gapReason } from "@web/cli-capabilities.ts";
import { askCommitBox } from "@web/commit-ask.ts";
import { choose, dialogArg, dialogOf, type DialogName } from "@web/commands.ts";
import { isImeKey } from "@web/ime.ts";
import { flipSide, areaOf, saveLayout } from "@web/layout.ts";
import { LEADER_MS, leaderStep } from "@web/leader.ts";
import { markKeyUsed, resetAllKeyTips } from "@web/key-tips.ts";
import { paletteOrder, statusIcon, statusLabel } from "@web/mcp.ts";
import { askPanel } from "@web/panel-ask.ts";
import { inDir } from "@web/paths.ts";
import { isPaneRef, isStandalone, sideOfRef } from "@web/pane-ref.ts";
import type { PaletteItem } from "@web/palette-types.ts";
import { foregroundShells } from "@web/status-totals.ts";
import { defaultCliOf } from "@web/project-settings.ts";
import { resumeSearchText, projectOf } from "@web/sessions.ts";
import { OPEN_SETTINGS_EVENT, saveGroup as saveSettingsGroup } from "@web/settings-group.ts";
import { matchesKey } from "@web/shortcuts.ts";
import { machineSideOf, sideReadyForMachine } from "@web/side-info.ts";
import { machineInfoFor, probeMachineInfo } from "./machine-info.svelte.ts";
import { isSession, nextSplit } from "@web/split.ts";
import { FOCUS_TAB, NEW_TAB, closeTargets, projectName } from "@web/tabs.ts";
import { canSplit } from "@web/workspace-layout.ts";
import { checkError } from "@web/update.ts";
import type { FindQuery, FindReplace } from "@/files/find-in-files.types.ts";
import { changesFocus } from "@/lib/runes/changes-focus.svelte";
import { editorStore } from "@/lib/runes/editor-store.svelte";
import { locale, t } from "@/lib/runes/i18n.svelte";
import { keymap } from "@/lib/runes/keymap.svelte";
import type { App, CmdsSlice, Owner } from "./app-types.ts";

export function createCmds(app: App): CmdsSlice {
  let palette = $state.raw<{ start?: string }>();
  let paletteOpener: Element | null = null;
  let prefixOn = $state.raw(false);
  let quickOpen = $state.raw(false);
  let quickOpenQuery = $state.raw("");
  let quickOpenOwner = $state.raw<Owner>();
  let quickOpener: Element | null = null;
  let findOpen = $state.raw(false);
  let findQuery = $state.raw<string>();
  let findReplace = $state.raw(false);
  let findOpener: Element | null = null;
  let shortcutsOpen = $state.raw(false);
  let shortcutsEdit = $state.raw<string>();
  let mcp = $state.raw<CmdsSlice["mcp"]>();
  let skillsDialog = $state.raw<CmdsSlice["skillsDialog"]>();
  let shellsDialog = $state.raw<CmdsSlice["shellsDialog"]>();
  let plugins = $state.raw<CmdsSlice["plugins"]>();
  let settingsOpen = $state.raw(false);
  let addonsOpen = $state.raw(false);
  let resumeSearch = $state.raw<{ text: string; seq: number }>();

  const specOf = keymap();
  const loc = locale();
  const ed = editorStore(() => app.panels.editors);
  const changesNow = changesFocus();

  const status = () => app.conn.status;
  const client = () => app.conn.client!;
  const setError = (m: string | undefined) => (app.conn.error = m);
  const setToast = (m: Parameters<App["ui"]["setToast"]>[0]) => app.ui.setToast(m);

  const canQuickOpen = $derived(!!app.ws.shown && status() !== "unauthorized");

  function openSettingsGroup(id: string) {
    saveSettingsGroup(id);
    settingsOpen = true;
  }
  $effect(() => {
    const open: EventListener = (e) => openSettingsGroup(String((e as unknown as { detail?: string }).detail));
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, open);
  });

  const connectedOr = <T,>(run: () => Promise<T>) => (status() === "connected" ? run() : Promise.reject(new Error(`the daemon is ${status()}`)));
  const grep = (cwd: string) => (q: FindQuery) => connectedOr(() => client().request<FsGrepResult>({ type: "fs.grep", cwd, ...q }, { timeoutMs: 15_000 }));
  const replaceFiles = (cwd: string) => (r: FindReplace) => connectedOr(() => client().request<FsReplaceResult>({ type: "fs.replace", cwd, ...r }, { timeoutMs: 30_000 }));
  const undoReplace = (cwd: string) => (id: string, unsaved: string[]) => connectedOr(() => client().request<FsReplaceResult>({ type: "fs.replaceUndo", cwd, id, unsaved }, { timeoutMs: 30_000 }));
  function showFind(withReplace = false) {
    if (!findOpen) {
      findOpener = document.activeElement;
      findQuery = undefined;
      findReplace = withReplace;
    }
    findOpen = true;
  }
  function hideFind(restoreFocus: boolean) {
    findOpen = false;
    if (restoreFocus && findOpener instanceof HTMLElement) findOpener.focus();
  }
  function showQuickOpen() {
    if (!quickOpen) quickOpener = document.activeElement;
    quickOpen = true;
  }
  function hideQuickOpen(restoreFocus: boolean) {
    quickOpen = false;
    quickOpenQuery = "";
    quickOpenOwner = undefined;
    if (restoreFocus && quickOpener instanceof HTMLElement) quickOpener.focus();
  }

  const project = () => app.send.project;
  /** GH-54: the capability table that applies to the current view: the shown Session's, or on the new-session tab
   *  (no shown Session) the resolved default CLI's from `cliCapabilities`. */
  const capsNow = () => {
    if (app.ws.shown) return app.ws.shown.capabilities;
    if (!app.send.draftShown) return undefined;
    const cli = defaultCliOf(app.conn.settingsView ?? {}, app.conn.cwdSides, app.send.draftProject, app.conn.worktrees);
    return app.conn.cliCapabilities?.[cli];
  };
  /** GH-54: the config dialogs are Claude-only; a CLI whose table lacks them opens none (its own terminal configures it). */
  const configDialogsGapNow = () => gapReason(capsNow(), "configDialogs");
  const openMcp = (_server?: string) => void (project() && !configDialogsGapNow() && (mcp = { open: true, cwd: project()! }));
  const openPlugins = () => void (project() && !configDialogsGapNow() && (plugins = { open: true, cwd: project()! }));
  const openSkills = () => void (project() && !configDialogsGapNow() && (skillsDialog = { open: true, cwd: project()! }));
  const openShells = (_sessionId?: string) => {};
  function openResume(arg?: string) {
    const p = project();
    if (!p) return;
    if (app.ui.wide(768)) app.ui.sidebar = true;
    else app.ui.drawer = true;
    const name = projectName(projectOf(p, app.conn.worktrees));
    resumeSearch = { text: resumeSearchText(name, arg), seq: (resumeSearch?.seq ?? 0) + 1 };
  }
  const openAddons = () => (addonsOpen = true);
  const openDialog = (d: DialogName, arg?: string) => (d === "mcp" ? openMcp() : d === "plugins" ? openPlugins() : d === "addons" ? openAddons() : d === "resume" ? openResume(arg) : d === "shells" ? openShells() : openSkills());
  const skillsCommands = $derived<SlashCommand[]>([]);
  function runCommand(r: ReturnType<typeof choose>) {
    if ("text" in r) return void (app.send.insert = r.text.trimEnd());
  }
  const mcpRows = async (): Promise<PaletteItem[]> => {
    const cwd = project();
    if (!cwd || gapReason(capsNow(), "configDialogs")) return [];
    const r = await client().request<McpListResult>({ type: "mcp.list", cwd });
    return paletteOrder(r.servers).map((x) => ({
      id: `mcp:${x.name}`,
      groupId: "mcp",
      group: t("app.cmd.mcp"),
      title: x.name,
      description: t("app.main.mcpDetails"),
      meta: `${statusIcon(x.status)} ${statusLabel(x.status)}`,
      searchOnly: true,
      run: () => openMcp(x.name),
    })) as PaletteItem[];
  };
  const gitProject = $derived(project() ? projectOf(project()!, app.conn.worktrees) : undefined);
  const canWorktree = $derived(!!gitProject && !!app.conn.worktrees[gitProject]?.some((w) => w.main && !w.outsideRoots));

  const ownerOnScreen = $derived(!app.ws.paneRef || (app.split.splitShown && app.ws.split!.ids.includes(app.ws.currentId!)));
  const filesTab = $derived(ed.current.tabs[ed.current.activePath ?? ""]);
  const activeFilesPath = $derived.by(() => {
    const pn = app.panels;
    const owner = pn.paneOwner;
    return pn.inSight("files") && filesTab && filesTab.transport === "fs" && !filesTab.item && owner && inDir(filesTab.path, app.ws.cwdOfOwner(owner) ?? "\0") ? filesTab.path : undefined;
  });
  // The Side whose machine pages (Filesystem, HOME Terminal) apply: the shown Session's, else the active machine page's, else the new-session project's, else the Hub's.
  const machineSide = $derived(
    machineSideOf({
      shownCwd: app.ws.shown?.cwd,
      activeSide: isStandalone(app.ws.activeId ?? "") ? sideOfRef(app.ws.activeId!) : undefined,
      draftCwd: app.send.draftShown ? app.send.draftProject : undefined,
      sideOf: app.conn.sideOf.sideOf,
    }),
  );
  const machineOk = $derived(sideReadyForMachine(app.conn.sides, machineSide));
  $effect(() => {
    if (machineOk) probeMachineInfo(app.conn.client, machineSide);
  });
  const machineInfo = $derived(machineInfoFor(machineSide));
  const homeOk = $derived(machineOk && !(machineInfo && machineInfo !== "unavailable" && !machineInfo.terminalUsable));
  const changesShown = $derived(app.panels.inSight("changes"));
  const selectedChange = $derived(changesShown && changesNow.current.selected ? changesNow.current.selected : undefined);
  const revealCwd = $derived(app.panels.panelTarget?.cwd ?? app.send.project ?? app.ws.shown?.cwd);
  const revealPath = $derived(activeFilesPath ?? selectedChange?.path ?? revealCwd);
  const gitAsk = (pane: "changes" | "graph", ask: Parameters<typeof askPanel>[0]) => () => (app.panels.reveal(pane), askPanel(ask));

  const commands = $derived.by(() => {
    void specOf("palette.open");
    void loc.locale;
    const { ui, conn, ws, send, tabs: tb, panels: pn, term, docks, split, actions, paneTab, alerts } = app;
    const shown = ws.shown;
    const draftShown = send.draftShown;
    const paneRef = ws.paneRef;
    const activeId = ws.activeId;
    const lay = ws.lay;
    const layout = pn.layout;
    const strip = ws.strip;
    const splitShown = split.splitShown;
    const sp = ws.split;
    const openExternal = pn.openExternal;
    const lg = ws.lg;
    // GH-54: the config dialogs are Claude-only; hide them for a CLI whose capability table lacks them (no CLI-name check).
    // The new-session tab (no shown Session) reads the resolved default CLI's table from `cliCapabilities`.
    const configDialogsGap = gapReason(
      shown?.capabilities ?? (draftShown ? conn.cliCapabilities?.[defaultCliOf(conn.settingsView ?? {}, conn.cwdSides, send.draftProject, conn.worktrees)] : undefined),
      "configDialogs",
    );
    const focusSplitContent = (t: string) => split.focusSplitContent(t);
    return appCommands({
      newWorktree: canWorktree ? () => (actions.creatingWt = gitProject) : undefined,
      cleanUp: Object.values(conn.worktrees).some((l) => l.some((w) => !w.main)) ? () => (actions.cleanup = { kind: "all" }) : undefined,
      tabs: strip,
      openIds: ws.tabs,
      activeId,
      panels: pn.panelHost && !pn.machinePageActive,
      openFilesystem: machineOk ? () => void app.paneTab.openFilesystem(machineSide) : undefined,
      openHomeTerminal: homeOk ? () => void app.paneTab.openHomeTerminal(machineSide) : undefined,
      dockSession: lg && shown && !paneRef && !draftShown ? (a) => docks.dockSession(shown.id, a) : undefined,
      splitRight: lg && canSplit(lay, activeId ?? "", "row") ? () => split.splitTab(activeId!, "row") : undefined,
      splitDown: lg && canSplit(lay, activeId ?? "", "col") ? () => split.splitTab(activeId!, "col") : undefined,
      splitNext: splitShown
        ? () => {
            const t = nextSplit(ws.split!, 1);
            split.focusSplit(t);
            focusSplitContent(t);
          }
        : undefined,
      splitPrev: splitShown
        ? () => {
            const t = nextSplit(ws.split!, -1);
            split.focusSplit(t);
            focusSplitContent(t);
          }
        : undefined,
      joinSplits: sp ? () => split.joinSplits() : undefined,
      sessions: conn.list,
      canQuickOpen,
      newSession: () => send.newSession(),
      selectTab: (id) => ws.open(id),
      closeTab: (id) => void ws.close(id),
      closeGroup: tb.grouping !== "none" && activeId && tb.groupOfTab(activeId) && (tb.compact || new Set(strip.map(tb.groupOfTab).filter(Boolean)).size > 1) ? () => tb.requestCloseGroup(tb.groupOfTab(activeId), strip.filter((id) => tb.groupOfTab(id) === tb.groupOfTab(activeId))) : undefined,
      closeOthers: activeId && closeTargets(strip, ws.pinnedSet, activeId, "others").length && strip.includes(activeId) ? () => tb.tabCommand(activeId, "closeOthers") : undefined,
      closeRight: activeId && closeTargets(strip, ws.pinnedSet, activeId, "right").length && strip.includes(activeId) ? () => tb.tabCommand(activeId, "closeRight") : undefined,
      closeAll: closeTargets(strip, ws.pinnedSet, activeId ?? "", "all").length ? () => tb.tabCommand(activeId ?? strip[0]!, "closeAll") : undefined,
      tabCleanup: tb.cleanupInfo(),
      cleanUpTabs: (rule) => tb.cleanUp(rule),
      togglePin: activeId && activeId !== NEW_TAB && activeId !== FOCUS_TAB && strip.includes(activeId) ? () => tb.togglePin(activeId) : undefined,
      pinned: !!activeId && ws.pinnedSet.has(activeId),
      quickOpen: showQuickOpen,
      openPath: () => (paneTab.pathDialog = { value: "" }),
      findInFiles: () => showFind(),
      replaceInFiles: () => showFind(true),
      toggleSidebar: () => (ui.wide(768) ? (ui.sidebar = !ui.sidebar) : (ui.drawer = !ui.drawer)),
      toggleFileTree: () => pn.toggleFileTree(),
      toggleSidePanel: () => {
        if (pn.sideEmpty) return;
        pn.bottomMax = false;
        if (ui.wide(1024)) pn.panel = !pn.panel;
        else pn.setPane(pn.pane === "session" ? "files" : "session");
      },
      toggleTerminal: () => term.toggleTerminal(),
      showPane: (p) => {
        if (areaOf(layout, p) === "main") return pn.reveal(p);
        if (pn.inSight(p)) return ws.focusShownPrompt();
        pn.reveal(p);
      },
      newTerminal: () => {
        if (term.termHome === "main") return term.showTerminal(true);
        if (pn.inSight("terminal")) return void (term.terminalTick += 1);
        term.askTerminal();
        if (pn.shows("terminal")) term.termFocusReq += 1;
        pn.reveal("terminal");
      },
      commitBox: (what) => (pn.reveal("changes"), askCommitBox(what)),
      rollback: gitAsk("changes", { kind: "rollback" }),
      newBranch: gitAsk("graph", { kind: "branch", action: "new" }),
      checkout: gitAsk("graph", { kind: "branch", action: "checkout" }),
      smartCheckout: gitAsk("graph", { kind: "branch", action: "checkoutSmart" }),
      stash: gitAsk("graph", { kind: "stash" }),
      merge: gitAsk("graph", { kind: "branch", action: "merge" }),
      rebase: gitAsk("graph", { kind: "branch", action: "rebase" }),
      annotate: activeFilesPath ? () => askPanel({ kind: "annotate", path: activeFilesPath }) : undefined,
      revealFile: openExternal && revealCwd && revealPath && openExternal.canOpen(revealCwd) ? () => openExternal.run(revealPath, "reveal", revealCwd) : undefined,
      resetLayout: () => docks.resetPanes(),
      flipSide: () => saveLayout(flipSide(layout)),
      side: layout.side,
      canReopen: !!tb.reopen,
      reopenTab: () => tb.reopenClosed(),
      openShortcuts: () => (shortcutsOpen = true),
      isGit: pn.isGit,
      openFileTab: activeFilesPath ? () => paneTab.openFileTab(activeFilesPath) : undefined,
      homes: { files: areaOf(layout, "files"), graph: areaOf(layout, "graph"), terminal: term.termHome, plan: areaOf(layout, "plan"), tickets: areaOf(layout, "tickets"), artifacts: areaOf(layout, "artifacts") },
      moveKind: (p, to) => void docks.move(p, to),
      focusPrompt: (id?: string) => {
        const s = !id && splitShown && isPaneRef(activeId) ? ws.split!.ids.find(isSession) : undefined;
        if (s) split.focusSplit(s);
        ws.focusShownPrompt(id ?? s);
      },
      toggleKeepAwake: alerts.awake.supported ? () => alerts.toggleScreen() : undefined,
      toggleComputerAwake: conn.computerAwake?.supported ? () => void alerts.setComputer(!conn.computerAwake!.on) : undefined,
      openSettings: () => (settingsOpen = true),
      checkUpdate: () => void conn.checkUpdate().then((r) => !r.latest && setToast(t("app.update.upToDate", { version: r.current })), (e) => setToast(checkError(e))),
      startGuide: () => app.guide.startGuide("palette"),
      resetKeyTips: () => (resetAllKeyTips(), setToast(t("app.main.tipsReset"))),
      openMcp: project() ? () => openMcp() : undefined,
      openSkills: project() ? openSkills : undefined,
      openPlugins: project() ? openPlugins : undefined,
      ...(configDialogsGap && { configDialogsGap }),
      openAddons,
      newProject: () => ((ui.drawer = false), (actions.openingProject = "new")),
      cloneRepo: () => ((ui.drawer = false), (actions.openingProject = "clone")),
    });
  });

  $effect(() => {
    if (status() === "unauthorized") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeKey(e) || document.querySelector('[aria-modal="true"]')) return;
      const isPalette = [specOf("palette.open"), specOf("palette.alt")].some((k) => k && matchesKey(k, e));
      const c = isPalette ? undefined : shortcutFor(commands, e);
      if (!isPalette && !c) return;
      e.preventDefault();
      if (c) markKeyUsed(c.id);
      if (c && "run" in c) return c.run();
      paletteOpener = document.activeElement;
      palette = { start: c?.id };
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  $effect(() => {
    if (status() === "unauthorized") return;
    let armed: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => ((armed = undefined), (prefixOn = false));
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]') || isImeKey(e)) return armed !== undefined ? disarm() : undefined;
      const spec = specOf("leader");
      const r = leaderStep(armed, e, Date.now(), !!spec && matchesKey(spec, e));
      if (r.armedAt !== armed) {
        clearTimeout(timer);
        if (r.armedAt !== undefined) timer = setTimeout(disarm, LEADER_MS);
      }
      armed = r.armedAt;
      prefixOn = armed !== undefined;
      if (r.swallow) (e.preventDefault(), e.stopPropagation());
      if (!r.run) return;
      if (r.run === "palette.open") {
        paletteOpener = document.activeElement;
        return void (palette = {});
      }
      markKeyUsed(r.run);
      const c = commands.find((i) => i.id === r.run);
      if (c && "run" in c) c.run();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      clearTimeout(timer);
    };
  });

  return {
    get commands() {
      return commands;
    },
    get palette() {
      return palette;
    },
    set palette(v) {
      palette = v;
    },
    get paletteOpener() {
      return paletteOpener;
    },
    set paletteOpener(v) {
      paletteOpener = v;
    },
    get prefixOn() {
      return prefixOn;
    },
    get quickOpen() {
      return quickOpen;
    },
    set quickOpen(v) {
      quickOpen = v;
    },
    get quickOpenQuery() {
      return quickOpenQuery;
    },
    set quickOpenQuery(v) {
      quickOpenQuery = v;
    },
    get quickOpenOwner() {
      return quickOpenOwner;
    },
    set quickOpenOwner(v) {
      quickOpenOwner = v;
    },
    get canQuickOpen() {
      return canQuickOpen;
    },
    showQuickOpen,
    hideQuickOpen,
    get findOpen() {
      return findOpen;
    },
    set findOpen(v) {
      findOpen = v;
    },
    get findQuery() {
      return findQuery;
    },
    get findReplace() {
      return findReplace;
    },
    showFind,
    hideFind,
    grep,
    replaceFiles,
    undoReplace,
    get shortcutsOpen() {
      return shortcutsOpen;
    },
    set shortcutsOpen(v) {
      shortcutsOpen = v;
    },
    get shortcutsEdit() {
      return shortcutsEdit;
    },
    set shortcutsEdit(v) {
      shortcutsEdit = v;
    },
    closeShortcuts: () => ((shortcutsOpen = false), (shortcutsEdit = undefined)),
    get mcp() {
      return mcp;
    },
    set mcp(v) {
      mcp = v;
    },
    get skillsDialog() {
      return skillsDialog;
    },
    set skillsDialog(v) {
      skillsDialog = v;
    },
    get shellsDialog() {
      return shellsDialog;
    },
    set shellsDialog(v) {
      shellsDialog = v;
    },
    get plugins() {
      return plugins;
    },
    set plugins(v) {
      plugins = v;
    },
    get settingsOpen() {
      return settingsOpen;
    },
    set settingsOpen(v) {
      settingsOpen = v;
    },
    get addonsOpen() {
      return addonsOpen;
    },
    set addonsOpen(v) {
      addonsOpen = v;
    },
    openSettingsGroup,
    openDialog,
    openMcp,
    openPlugins,
    openSkills,
    openShells,
    openResume,
    runCommand,
    mcpRows,
    get resumeSearch() {
      return resumeSearch;
    },
    get gitProject() {
      return gitProject;
    },
    get canWorktree() {
      return canWorktree;
    },
  };
}
