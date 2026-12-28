<script lang="ts">
  // The inside of the side panel (`sidePanel` snippet) and the bottom panel (`terminal` snippet): the dock header and the slots of the panes the area holds (App.tsx 4070-4090, 4823-4848).
  // The pane contents render once in `shell-pane-hosts.svelte`; each host sits in the slot of the area that holds the pane. Docked session bodies follow the panes.
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronUpIcon from "@lucide/svelte/icons/chevron-up";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import XIcon from "@lucide/svelte/icons/x";
  import { areaOf, flipSide, paneTabText, refreshLabel, saveLayout, type DockArea, type RefreshBlock } from "@web/layout.ts";
  import DockHeader from "@/chrome/dock-area.svelte";
  import PaneSlot from "@/chrome/dock-area-pane-slot.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";
  import ShellDockedBody from "./shell-docked-body.svelte";

  let { area }: { area: DockArea } = $props();
  const app = useApp();
  const pn = app.panels;
  const panes = $derived(pn.areaPanes(area));
  const active = $derived(pn.activeOf(area));
  // A docked session tab takes the area's content: it has nothing to refresh.
  const refreshBlock = $derived<RefreshBlock | undefined>(app.docks.dockSelOf(area) ? "session" : pn.refreshBlock(active));
  // The terminal toggle lives on the side panel's tab strip as a text tab unless the terminal itself is a side panel tab.
  const terminalEntry = $derived(
    area === "side" && areaOf(pn.layout, "terminal") !== "side"
      ? { label: paneTabText("terminal"), pressed: pn.inSight("terminal"), command: "terminal.toggle", testId: "terminal-tab", onClick: () => app.term.toggleTerminal() }
      : undefined,
  );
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

<DockHeader
  {area}
  {panes}
  active={active}
  changes={pn.changeCount}
  side={area === "side" ? pn.layout.side : undefined}
  onSelect={pn.selectPane}
  onMove={(p, to, before) => app.docks.move(p, to, before)}
  onFlipSide={area === "side" ? () => saveLayout(flipSide(pn.layout)) : undefined}
  onReset={() => app.docks.resetPanes()}
  extra={area === "side" ? sideExtra : bottomExtra}
  {terminalEntry}
  drag={app.docks.drag}
  dropAt={app.docks.dropAt}
  onDrag={(p) => (app.docks.drag = p)}
  onDropAt={(d) => (app.docks.dropAt = d)}
  {...app.docks.tabDrop(area)}
  {...app.docks.dockedProps(area)}
/>
{#each panes as p (p)}
  <PaneSlot host={pn.hosts[p]} />
{/each}
{#each app.docks.dockedHere(area) as id (app.ws.tabKeys[id] ?? id)}
  <ShellDockedBody {id} {area} />
{/each}
