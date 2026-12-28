<script lang="ts">
  // The `headerActions` snippet (App.tsx 4189-4211): the theme toggle and the side panel toggle (S4). The plan meter and quick open come first.
  import DatabaseIcon from "@lucide/svelte/icons/database";
  import FolderTreeIcon from "@lucide/svelte/icons/folder-tree";
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import PanelRightIcon from "@lucide/svelte/icons/panel-right";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import SunIcon from "@lucide/svelte/icons/sun";
  import { isStandalone, sideOfRef } from "@web/pane-ref.ts";
  import { machineSideOf, sideReadyForMachine } from "@web/side-info.ts";
  import { withKey } from "@web/shortcuts.ts";
  import { nextPref } from "@web/theme.ts";
  import { quickOpenLabel } from "@web/quick-open-key.ts";
  import KeepAwakeButton from "@/composer/keep-awake-button.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { keymap } from "@/lib/runes/keymap.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";
  import { machineInfoFor, probeMachineInfo } from "./machine-info.svelte.ts";

  const app = useApp();
  const specOf = keymap();
  const pn = app.panels;
  const ThemeIcon = $derived({ system: MonitorIcon, light: SunIcon, dark: MoonIcon }[app.ui.theme]);
  // The Side whose Filesystem / HOME Terminal page the header opens: the shown Session's, else the active machine page's, else the new-session project's, else the Hub's.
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
</script>

<!-- Below sm the tab switcher needs the width for the session name: search, theme and the machine pages live in the drawer. -->
{#if app.cmds.canQuickOpen}
  <IconButton class="max-sm:hidden" label={quickOpenLabel()} onClick={() => app.cmds.showQuickOpen()} testId="quick-open-button" command="file.open">
    <SearchIcon />
  </IconButton>
{/if}
<KeepAwakeButton class="max-sm:hidden" status={app.alerts.awake.status} error={app.alerts.awake.error} onToggle={app.alerts.toggleScreen} testId="keep-awake" />
<IconButton class="max-sm:hidden" label={t("app.main.themeLabel", { theme: t(`app.main.theme.${app.ui.theme}`) })} onClick={() => (app.ui.theme = nextPref(app.ui.theme))} testId="theme-toggle">
  <ThemeIcon />
</IconButton>
<IconButton class="max-sm:hidden" label={t("app.main.openFilesystem")} disabled={!machineOk} onClick={() => app.paneTab.openFilesystem(machineSide)} testId="filesystem-toggle" command="filesystem.open">
  <FolderTreeIcon />
</IconButton>
<IconButton
  class="max-sm:hidden"
  label={homeReason ? `${t("app.main.openHomeTerminal")} — ${t(`app.homeTerminal.error.${homeReason}` as "app.homeTerminal.error.home_outside_roots")}` : t("app.main.openHomeTerminal")}
  disabled={!homeOk}
  onClick={() => app.paneTab.openHomeTerminal(machineSide)}
  testId="home-terminal-toggle"
  command="homeTerminal.open"
>
  <SquareTerminalIcon />
</IconButton>
<IconButton class="max-sm:hidden" label={t("app.main.openDatabases")} onClick={() => app.paneTab.openDatabases()} testId="databases-toggle" command="databases.open">
  <DatabaseIcon />
</IconButton>
{#if pn.panelHost}
  <IconButton
    class="max-lg:hidden aria-expanded:bg-transparent aria-expanded:text-faint aria-expanded:shadow-none aria-expanded:hover:bg-accent aria-expanded:hover:text-foreground"
    label={pn.sideEmpty ? t("app.main.noSidePanes") : withKey(t("app.main.toggleSidePanel"), specOf("panel.toggle"))}
    disabled={pn.sideEmpty || pn.machinePageActive}
    expanded={pn.panel && !pn.sideEmpty && !pn.machinePageActive}
    controls="side-panel"
    onClick={() => ((pn.bottomMax = false), (pn.panel = !pn.panel))}
    testId="panel-toggle"
    command="panel.toggle"
  >
    {#if pn.layout.side === "left"}<PanelLeftIcon />{:else}<PanelRightIcon />{/if}
  </IconButton>
{/if}
