<script lang="ts">
  // The `headerActions` snippet (App.tsx 4189-4211): the theme toggle and the side panel toggle (S4). The plan meter and quick open come first.
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import PanelRightIcon from "@lucide/svelte/icons/panel-right";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SunIcon from "@lucide/svelte/icons/sun";
  import WrenchIcon from "@lucide/svelte/icons/wrench";
  import { machineSideOf } from "@web/side-info.ts";
  import { withKey } from "@web/shortcuts.ts";
  import { nextPref } from "@web/theme.ts";
  import { quickOpenLabel } from "@web/quick-open-key.ts";
  import KeepAwakeButton from "@/composer/keep-awake-button.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { keymap } from "@/lib/runes/keymap.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const specOf = keymap();
  const pn = app.panels;
  const ThemeIcon = $derived({ system: MonitorIcon, light: SunIcon, dark: MoonIcon }[app.ui.theme]);
  // The default Side the unified Tool view opens on: the active Session tab's owning side (ADR-0048), else the shown cwd's side, else the new-session project's, else the Hub's.
  const machineSide = $derived(
    machineSideOf({
      shownCwd: app.ws.shown?.cwd,
      shownSide: app.ws.activeSessionSide,
      draftCwd: app.send.draftShown ? app.send.draftProject : undefined,
      sideOf: app.conn.sideOf.sideOf,
    }),
  );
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
<IconButton class="max-sm:hidden" label={t("app.main.openTools")} onClick={() => app.paneTab.openTools(machineSide)} testId="tools-toggle" command="tools.open">
  <WrenchIcon />
</IconButton>
{#if pn.panelHost}
  <IconButton
    class="max-lg:hidden aria-expanded:bg-transparent aria-expanded:text-faint aria-expanded:shadow-none aria-expanded:hover:bg-accent aria-expanded:hover:text-foreground"
    label={pn.sideEmpty ? t("app.main.noSidePanes") : withKey(t("app.main.toggleSidePanel"), specOf("panel.toggle"))}
    disabled={pn.sideEmpty}
    expanded={pn.panel && !pn.sideEmpty}
    controls="side-panel"
    onClick={() => ((pn.bottomMax = false), (pn.panel = !pn.panel))}
    testId="panel-toggle"
    command="panel.toggle"
  >
    <PanelRightIcon />
  </IconButton>
{/if}
