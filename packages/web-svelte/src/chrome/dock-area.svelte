<script lang="ts">
  import type { Snippet } from "svelte";
  import { paneCommand } from "@web/app-layout.ts";
  import { AREA_LABEL, paneTabText, type DockArea, type PaneId } from "@web/layout.ts";
  import { ITEM, POPUP } from "@web/session-action.ts";
  import { STATUS_LABEL, status } from "@web/tab-status.ts";
  import { Button } from "@/components/ui/button";
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
  import { t } from "@/lib/runes/i18n.svelte";
  import { keyboardOpen } from "@/lib/runes/menu-keyboard.svelte";
  import OverflowTabs from "../shell/overflow-tabs.svelte";
  import { DOCKED_DRAG_TYPE, type DockedCommand, type DockedSession, type DragEv } from "./dock-area.ts";
  import TabsBarTabIcon from "./tabs-bar-tab-icon.svelte";
  import { touchPrimary } from "./tabs-bar.svelte.ts";

  /** Wide screens only (below lg the panes are the pane switcher). `extra`: area buttons left of the tab strip's overflow menu. */
  interface Props {
    area: DockArea;
    panes: PaneId[];
    active?: PaneId;
    changes: number;
    onSelect: (p: PaneId) => void;
    extra?: Snippet;
    /** GH-402: drags other than a pane tab (a strip tab, a docked session tab) that a pane tab accepts and what dropping one does. */
    accepts?: (e: DragEv) => boolean;
    onDropTab?: (e: DragEv) => void;
    /** GH-402: a docked session tab starts (id) or ends (undefined) a drag. */
    onDragDocked?: (id?: string) => void;
    /** GH-401: sessions docked here, in strip order: a tab each after the pane tabs; `activeSession` is the selected one (no pane tab is then). */
    sessions?: DockedSession[];
    activeSession?: string;
    onSelectSession?: (id: string) => void;
    onSessionCommand?: (id: string, c: DockedCommand) => void;
    /** The terminal is not a tab of this area: a `terminal` text entry at the end of the tab strip, pressed while the terminal shows. */
    terminalEntry?: { label: string; pressed: boolean; command?: string; onClick: () => void };
  }

  let { area, panes, active, changes, onSelect, extra, accepts, onDropTab, onDragDocked, sessions, activeSession, onSelectSession, onSessionCommand, terminalEntry }: Props = $props();

  const coarse = touchPrimary();
  const ctxKb = keyboardOpen();
  const opening = (o: boolean) => ctxKb.onOpenChange(o, window.event ?? new Event(""));

  const keys = $derived([...panes, ...(sessions ?? []).map((s) => `s:${s.id}`)]);
  const selected = $derived(activeSession ? `s:${activeSession}` : active);
  const sessionOf = (k: string) => (k.startsWith("s:") ? sessions?.find((s) => `s:${s.id}` === k) : undefined);
  const menuItem = (k: string) => {
    const tab = sessionOf(k);
    if (tab) return { onSelect: () => onSelectSession?.(tab.id), testId: "docked-tab" };
    const p = k as PaneId;
    return { onSelect: () => onSelect(p), testId: `pane-${p}`, command: paneCommand(p) };
  };
</script>

{#snippet tab(k: string)}
  {@const tab = sessionOf(k)}
  {#if tab}
    {@const label = STATUS_LABEL[status(tab.id, tab)]}
    <ContextMenu onOpenChange={opening} onOpenChangeComplete={ctxKb.onOpenChangeComplete}>
      <ContextMenuTrigger class="contents">
        <Button
          size="sm"
          variant={tab.id === activeSession ? "secondary" : "ghost"}
          class="pointer-coarse:h-11 max-w-48 shrink-0"
          draggable={!coarse.current}
          ondragstart={(e) => {
            e.dataTransfer!.setData(DOCKED_DRAG_TYPE, tab.id);
            e.dataTransfer!.effectAllowed = "move";
            onDragDocked?.(tab.id);
          }}
          ondragend={() => onDragDocked?.(undefined)}
          {...ctxKb.trigger}
          role="tab"
          aria-selected={tab.id === activeSession}
          onclick={() => onSelectSession?.(tab.id)}
          data-testid="docked-tab"
          data-docked-tab={tab.id}
          data-overflow-key="s:{tab.id}"
          title={tab.title}
        >
          <TabsBarTabIcon s={status(tab.id, tab)} cwd={tab.cwd} />
          <span class="truncate">{tab.title}</span>
          {#if label}<span class="sr-only">{label}</span>{/if}
        </Button>
      </ContextMenuTrigger>
      <ContextMenuContent positionerClass="z-50" class={POPUP} bind:ref={ctxKb.popup}>
        <ContextMenuItem class={ITEM} onclick={() => onSessionCommand?.(tab.id, area === "side" ? "moveBottom" : "moveSide")} data-testid="docked-move">
          {t("app.dock.moveTo", { area: AREA_LABEL[area === "side" ? "bottom" : "side"].toLowerCase() })}
        </ContextMenuItem>
        <ContextMenuItem class={ITEM} onclick={() => onSessionCommand?.(tab.id, "main")} data-testid="docked-move-main">
          {t("app.dock.moveToMain")}
        </ContextMenuItem>
        <ContextMenuItem class={ITEM} onclick={() => onSessionCommand?.(tab.id, "close")} data-testid="docked-close">
          {t("app.dock.closeTab")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  {:else}
    {@const p = k as PaneId}
    <Button
      size="sm"
      variant={p === active && !activeSession ? "secondary" : "ghost"}
      class="pointer-coarse:h-11"
      ondragover={(e: DragEvent) => {
        if (!accepts?.(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer!.dropEffect = "move";
      }}
      ondrop={(e: DragEvent) => {
        if (!accepts?.(e)) return;
        e.preventDefault();
        e.stopPropagation();
        onDropTab?.(e as DragEv);
      }}
      role="tab"
      aria-selected={p === active && !activeSession}
      onclick={() => onSelect(p)}
      data-testid="pane-{p}"
      data-pane-tab={p}
      data-overflow-key={p}
      data-command={paneCommand(p)}
    >
      {paneTabText(p)}
      {#if p === "changes" && changes > 0}<span class="text-muted-foreground tabular-nums">{changes}</span>{/if}
    </Button>
  {/if}
{/snippet}

{#snippet menuLabel(k: string)}
  {@const tab = sessionOf(k)}
  {#if tab}
    {tab.title}
  {:else}
    {@const p = k as PaneId}
    {paneTabText(p)}
    {#if p === "changes" && changes > 0}<span class="ml-1 text-muted-foreground tabular-nums">{changes}</span>{/if}
  {/if}
{/snippet}

<div class="hidden items-center gap-1 border-b px-2 py-1 lg:flex">
  <OverflowTabs {keys} {selected} label={AREA_LABEL[area]} {tab} {menuLabel} {menuItem} />
  {#if terminalEntry}
    <Button
      size="sm"
      variant={terminalEntry.pressed ? "secondary" : "ghost"}
      class="pointer-coarse:h-11 shrink-0"
      aria-pressed={terminalEntry.pressed}
      onclick={terminalEntry.onClick}
      data-testid="terminal-tab"
      data-command={terminalEntry.command}
    >
      {terminalEntry.label}
    </Button>
  {/if}
  <div class="ml-auto flex shrink-0 items-center gap-1">
    {@render extra?.()}
  </div>
</div>
