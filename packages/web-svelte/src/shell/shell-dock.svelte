<script lang="ts">
  // The inside of the side panel (`sidePanel` snippet) and the bottom panel (`terminal` snippet): the dock header and the slots of the fixed panes.
  // The pane contents render once in `shell-pane-hosts.svelte`; each host sits in the slot of its fixed panel.
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronUpIcon from "@lucide/svelte/icons/chevron-up";
  import DatabaseIcon from "@lucide/svelte/icons/database";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import XIcon from "@lucide/svelte/icons/x";
  import type { DockArea } from "@web/layout.ts";
  import DockHeader from "@/chrome/dock-area.svelte";
  import PaneSlot from "@/chrome/dock-area-pane-slot.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  let { area }: { area: DockArea } = $props();
  const app = useApp();
  const pn = app.panels;
  const panes = $derived(pn.areaPanes(area));
  const active = $derived(pn.activeOf(area));
  const databasesReady = $derived(!!pn.projectCwd);
  const databasesLabel = $derived(databasesReady ? t("app.layout.pane.databases") : `${t("app.layout.pane.databases")} — ${t("app.dock.databasesDisabled")}`);
</script>

{#snippet sideExtra()}
  <IconButton
    label={t("app.layout.pane.terminal")}
    pressed={pn.inSight("terminal")}
    onClick={() => app.term.toggleTerminal()}
    testId="side-terminal-toggle"
    command="terminal.toggle"
  >
    <TerminalIcon />
  </IconButton>
  <span class="mx-1 h-4 w-px shrink-0 bg-border" aria-hidden="true" data-testid="side-toggle-divider"></span>
  <IconButton
    label={databasesLabel}
    pressed={databasesReady && pn.inSight("databases")}
    disabled={!databasesReady}
    onClick={() => pn.toggleDatabases()}
    testId="side-databases-toggle"
  >
    <DatabaseIcon />
  </IconButton>
{/snippet}

{#snippet bottomExtra()}
  <IconButton label={pn.bottomMax ? t("app.main.restorePanel") : t("app.main.maximizePanel")} pressed={pn.bottomMax} onClick={() => (pn.bottomMax = !pn.bottomMax)} testId="dock-maximize">
    {#if pn.bottomMax}<ChevronDownIcon />{:else}<ChevronUpIcon />{/if}
  </IconButton>
  <IconButton label={t("app.main.hideBottomPanel")} onClick={() => ((pn.bottomOpen = false), app.ws.focusShownPrompt())} testId="dock-hide">
    <XIcon />
  </IconButton>
{/snippet}

{#if app.ws.lg}
  <!-- Below lg the fixed panels are hidden and the Pane sheet owns the pane hosts. -->
  <DockHeader
    {area}
    {panes}
    active={active}
    changes={pn.changeCount}
    onSelect={pn.selectPane}
    extra={area === "side" ? sideExtra : bottomExtra}
  />
  {#each panes as p (p)}
    <PaneSlot host={pn.hosts[p]} />
  {/each}
{/if}
