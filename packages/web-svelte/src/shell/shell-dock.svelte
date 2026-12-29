<script lang="ts">
  // The inside of the side panel (`sidePanel` snippet) and the bottom panel (`terminal` snippet): the dock header and the slots of the fixed panes.
  // The pane contents render once in `shell-pane-hosts.svelte`; each host sits in the slot of its fixed panel.
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronUpIcon from "@lucide/svelte/icons/chevron-up";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import XIcon from "@lucide/svelte/icons/x";
  import { paneTabText, refreshLabel, type DockArea, type RefreshBlock } from "@web/layout.ts";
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
  const refreshBlock = $derived<RefreshBlock | undefined>(pn.refreshBlock(active));
  // The terminal toggle lives on the side panel's tab strip as a text tab (the terminal itself is fixed in the bottom panel).
  const terminalEntry = $derived(area === "side" ? { label: paneTabText("terminal"), pressed: pn.inSight("terminal"), command: "terminal.toggle", onClick: () => app.term.toggleTerminal() } : undefined);
</script>

{#snippet refreshButton(testId: string)}
  <IconButton label={refreshLabel(refreshBlock)} disabled={!!refreshBlock} onClick={() => active && pn.refresh(active)} {testId}>
    <RotateCwIcon />
  </IconButton>
{/snippet}

{#snippet sideExtra()}
  {@render refreshButton("dock-refresh-side")}
{/snippet}

{#snippet bottomExtra()}
  {@render refreshButton("dock-refresh-bottom")}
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
    {terminalEntry}
    {...app.docks.tabDrop(area)}
  />
  {#each panes as p (p)}
    <PaneSlot host={pn.hosts[p]} />
  {/each}
{/if}
