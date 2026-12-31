<script lang="ts">
  // The `sidebar` snippet: drawer tools, the single TUI session list, the settings button.
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import SunIcon from "@lucide/svelte/icons/sun";
  import WrenchIcon from "@lucide/svelte/icons/wrench";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { quickOpenLabel } from "@web/quick-open-key.ts";
  import { machineSideOf, usableSides } from "@web/side-info.ts";
  import { nextPref } from "@web/theme.ts";
  import KeepAwakeButton from "@/composer/keep-awake-button.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import SessionList from "@/chrome/sidebar.svelte";
  import { t, locale } from "@/lib/runes/i18n.svelte";
  import { afterFrame } from "@/lib/runes/after-frame.svelte";
  import { narrow } from "@/lib/runes/narrow.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const loc = locale();
  const ThemeIcon = $derived({ system: MonitorIcon, light: SunIcon, dark: MoonIcon }[app.ui.theme]);
  // Same default Side as the header entry; the drawer is the Tools entry's narrow-screen home.
  const machineSide = $derived(
    machineSideOf({
      shownCwd: app.ws.shown?.cwd,
      shownSide: app.ws.activeSessionSide,
      draftCwd: app.send.draftShown ? app.send.draftProject : undefined,
      sideOf: app.conn.sideOf.sideOf,
    }),
  );
  // The sidebar's Side selector: this Hub and ready Configured Sides only (ADR-0046); offline or blocked Sides stay in Settings.
  const sides = $derived(usableSides(app.conn.sides));
  const sideLabel = (id: string) => app.conn.sideOf.titleOf(id) ?? app.conn.sides?.find((x) => x.id === id)?.label ?? id;
  const sideTitle = (id: string) => {
    const label = sideLabel(id);
    const host = id === LOCAL_SIDE ? app.conn.sides?.find((x) => x.id === LOCAL_SIDE)?.hostname : undefined;
    return host ? `${label} · ${host}` : label;
  };
  const isNarrow = narrow();
  const listLate = afterFrame(() => app.conn.list.length > 0);
  const listShown = $derived((isNarrow.current ? app.ui.drawer : app.ui.sidebar) || listLate.current);
</script>

<div class="flex items-center gap-2 sm:hidden" data-testid="drawer-toolbar">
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
    label={t("app.main.openTools")}
    onClick={() => {
      app.ui.drawer = false;
      app.paneTab.openTools(machineSide);
    }}
    testId="drawer-tools"
    command="tools.open"
  >
    <WrenchIcon />
  </IconButton>
</div>
{#if app.conn.status !== "unauthorized"}
  {#if sides.length}
    <div class="flex items-center gap-2 px-1.5 pb-1" data-testid="sidebar-side-selector">
      <select
        class="h-7 w-full min-w-0 cursor-pointer truncate rounded-md border bg-background px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
        aria-label={t("sidebar.sideSelector")}
        title={sideTitle(app.conn.sidebarSide)}
        value={app.conn.sidebarSide}
        onchange={(e) => app.conn.setSidebarSide(e.currentTarget.value)}
        data-testid="sidebar-side-select"
      >
        {#each sides as s (s.id)}
          <option value={s.id} title={sideTitle(s.id)}>{sideLabel(s.id)}</option>
        {/each}
      </select>
    </div>
  {/if}
  {#key loc.locale}
    {#if listShown}
      <SessionList
        onCopy={(text, what) => app.ui.copyText(text, what)}
        list={app.conn.list}
        projects={app.conn.projects}
        worktrees={app.conn.worktrees}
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
          else {
            // The dialog acts on the current sidebar target (ADR-0046), even if the active tab is on another Side with the same path.
            app.actions.creatingWtSide = app.conn.cwdSides[cwd] ?? app.conn.sidebarSide;
            app.actions.creatingWt = cwd;
          }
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
    app.cmds.settingsOpen = true;
  }}
  class="mt-auto flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
  data-testid="open-settings"
  data-command="settings.open"
>
  <SettingsIcon class="size-4" />
  {t("app.main.settings")}
</button>
