<script lang="ts">
  // The `sidebar` snippet: drawer tools, the single TUI session list, the settings button.
  import DatabaseIcon from "@lucide/svelte/icons/database";
  import FolderTreeIcon from "@lucide/svelte/icons/folder-tree";
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import SunIcon from "@lucide/svelte/icons/sun";
  import { isStandalone, sideOfRef } from "@web/pane-ref.ts";
  import { quickOpenLabel } from "@web/quick-open-key.ts";
  import { machineSideOf, sideReadyForMachine } from "@web/side-info.ts";
  import { nextPref } from "@web/theme.ts";
  import KeepAwakeButton from "@/composer/keep-awake-button.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import SessionList from "@/chrome/sidebar.svelte";
  import { t, locale } from "@/lib/runes/i18n.svelte";
  import { afterFrame } from "@/lib/runes/after-frame.svelte";
  import { narrow } from "@/lib/runes/narrow.svelte";
  import { useApp } from "./app-context.ts";
  import { machineInfoFor, probeMachineInfo } from "./machine-info.svelte.ts";

  const app = useApp();
  const loc = locale();
  const ThemeIcon = $derived({ system: MonitorIcon, light: SunIcon, dark: MoonIcon }[app.ui.theme]);
  // Same Side resolution and availability as the header entries; the drawer is their narrow-screen home.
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
  const homeReason = $derived(machineInfo && machineInfo !== "unavailable" && !machineInfo.terminalUsable ? machineInfo.reason ?? "read_only" : undefined);
  const homeOk = $derived(machineOk && homeReason === undefined);
  const sideOrder = $derived(app.conn.sides?.map((x) => x.id));
  const isNarrow = narrow();
  const listLate = afterFrame(() => app.conn.list.length > 0);
  const listShown = $derived((isNarrow.current ? app.ui.drawer : app.ui.sidebar) || listLate.current);
</script>

<div class="flex items-center gap-2 sm:hidden" data-testid="drawer-tools">
  {#if app.cmds.canQuickOpen}
    <IconButton
      label={quickOpenLabel()}
      onClick={() => {
        app.ui.drawer = false;
        app.cmds.showQuickOpen();
      }}
      testId="drawer-quick-open"
    >
      <SearchIcon />
    </IconButton>
  {/if}
  <KeepAwakeButton status={app.alerts.awake.status} error={app.alerts.awake.error} onToggle={app.alerts.toggleScreen} testId="drawer-keep-awake" />
  <IconButton label={t("app.main.themeLabel", { theme: t(`app.main.theme.${app.ui.theme}`) })} onClick={() => (app.ui.theme = nextPref(app.ui.theme))} testId="drawer-theme">
    <ThemeIcon />
  </IconButton>
  <IconButton
    label={t("app.main.openFilesystem")}
    disabled={!machineOk}
    onClick={() => {
      app.ui.drawer = false;
      app.paneTab.openFilesystem(machineSide);
    }}
    testId="drawer-filesystem"
    command="filesystem.open"
  >
    <FolderTreeIcon />
  </IconButton>
  <IconButton
    label={homeReason ? `${t("app.main.openHomeTerminal")} — ${t(`app.homeTerminal.error.${homeReason}` as "app.homeTerminal.error.home_outside_roots")}` : t("app.main.openHomeTerminal")}
    disabled={!homeOk}
    onClick={() => {
      app.ui.drawer = false;
      app.paneTab.openHomeTerminal(machineSide);
    }}
    testId="drawer-home-terminal"
    command="homeTerminal.open"
  >
    <SquareTerminalIcon />
  </IconButton>
  <IconButton
    label={t("app.main.openDatabases")}
    onClick={() => {
      app.ui.drawer = false;
      app.paneTab.openDatabases();
    }}
    testId="drawer-databases"
    command="databases.open"
  >
    <DatabaseIcon />
  </IconButton>
</div>
{#if app.conn.status !== "unauthorized"}
  {#key loc.locale}
    {#if listShown}
      <SessionList
        onCopy={(text, what) => app.ui.copyText(text, what)}
        list={app.conn.list}
        projects={app.conn.projects}
        worktrees={app.conn.worktrees}
        origins={app.conn.origins}
        {sideOrder}
        state={(s) => app.actions.rowStateOf(s)}
        titleLoading={(s) => app.actions.rowLoadingOf(s)}
        resuming={(s) => app.actions.rowResumingOf(s)}
        unread={app.tabs.unread as Set<string>}
        activeId={app.ws.currentId}
        onOpen={(id) => app.actions.openSessionRow(id)}
        onNew={(cwd) => app.send.newSession(cwd)}
        onRemove={(cwd, all) => {
          app.actions.removing = cwd;
          app.actions.removingAll = all;
        }}
        onNewWorktree={(cwd, quick) => {
          app.ui.drawer = false;
          if (quick) void app.actions.newWorktree(cwd);
          else app.actions.creatingWt = cwd;
        }}
        onRemoveWorktree={(project, path) => void app.actions.askRemoveWorktree(project, path)}
        onWarmWorktree={(project, path) => app.actions.warmWorktree(project, path)}
        removing={(path) => app.actions.removingPath(path)}
        onCleanUp={(scope) => {
          app.ui.drawer = false;
          app.actions.cleanup = scope;
        }}
        onEditProject={(cwd) => {
          app.ui.drawer = false;
          app.actions.labeling = cwd;
        }}
        onProjectSettings={(cwd, side) => {
          app.ui.drawer = false;
          app.actions.projectSettings = { open: true, cwd, side };
        }}
        onDatabases={(cwd) => {
          app.ui.drawer = false;
          app.paneTab.openDatabases(cwd);
        }}
        onOpenProject={() => {
          app.ui.drawer = false;
          app.actions.openingProject = "open";
        }}
        renaming={app.actions.renaming?.in === "list" ? app.actions.renaming.id : undefined}
        renamingFromMenu={app.actions.renaming?.menu}
        onAction={app.actions.sessionAction("list")}
        onRenamed={(id, title) => app.actions.renamed(id, title)}
        search={app.cmds.resumeSearch}
        reveal={app.tabs.revealSeq}
      />
    {/if}
  {/key}
{/if}
<button
  type="button"
  onclick={() => {
    app.ui.drawer = false;
    app.paneTab.openDatabases();
  }}
  class="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
  data-testid="sidebar-databases"
  data-command="databases.open"
>
  <DatabaseIcon class="size-4" />
  {t("app.main.openDatabases")}
</button>
<button
  type="button"
  onclick={() => {
    app.ui.drawer = false;
    app.cmds.settingsOpen = true;
  }}
  class="mt-auto flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
  data-testid="open-settings"
  data-command="settings.open"
>
  <SettingsIcon class="size-4" />
  {t("app.main.settings")}
</button>
