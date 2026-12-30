<script lang="ts">
  // Whole-page unified Tool view frame (ADR-0042): Back / Close, the page title Tools and one page-level Side selector.
  // The workspace tree is unmounted while this renders; the shared App / WebSocket stays alive, so tool page requests keep working.
  // Filesystem is the main region and always shown; HOME Terminal is a collapsible bottom dock (default collapsed).
  // One Side is shown at a time; each visited Side's panel stays mounted (hidden) so its browse state and shells survive.
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import XIcon from "@lucide/svelte/icons/x";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { CARD } from "@web/app-layout.ts";
  import { TOOL_TERMINAL_HEIGHT_KEY, TOOL_TERMINAL_OPEN_KEY, loadFlag, loadNumber, saveFlag } from "@web/app-shell.ts";
  import { machineSideOf } from "@web/side-info.ts";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";
  import { watch } from "./runes.svelte.ts";
  import TerminalResizer from "./terminal-resizer.svelte";

  const app = useApp();
  const tool = $derived(app.route.tool);
  const client = $derived(app.conn.client);
  const sides = $derived(app.conn.sides);
  const fallbackSide = $derived(
    machineSideOf({
      shownCwd: app.ws.shown?.cwd,
      draftCwd: app.send.draftShown ? app.send.draftProject : undefined,
      sideOf: app.conn.sideOf.sideOf,
    }),
  );
  const side = $derived(app.route.query.side ?? fallbackSide);
  const sideLabel = (id: string) => app.conn.sideOf.titleOf(id) ?? sides?.find((s) => s.id === id)?.label ?? id;
  // Visited Sides stay mounted so each keeps its own browse state, editor tabs and HOME Terminal shells; the current Side renders first.
  let visited = $state.raw<string[]>([]);
  const shownSides = $derived([side, ...visited.filter((s) => s !== side)]);
  $effect(() => {
    const s = side;
    if (!tool) return;
    if (!visited.includes(s)) visited = [...visited, s];
  });
  // A Side removed from the configuration falls back to the Hub's local Side (offline Sides keep their view, disabled in the selector).
  $effect(() => {
    const list = sides;
    const current = side;
    if (!list || !tool) return;
    const known = new Set([LOCAL_SIDE, ...list.map((s) => s.id)]);
    if (!known.has(current)) {
      app.route.replaceQuery({ ...app.route.query, side: LOCAL_SIDE, path: undefined });
      return;
    }
    const kept = visited.filter((s) => known.has(s));
    if (kept.length !== visited.length) visited = kept;
    const keptTerminal = terminalSides.filter((s) => known.has(s));
    if (keptTerminal.length !== terminalSides.length) terminalSides = keptTerminal;
  });
  const selectSide = (next: string) => {
    if (!tool || next === side) return;
    app.route.replaceQuery({ ...app.route.query, side: next, path: undefined });
  };
  const locatePath = $derived(app.route.query.path && (!app.route.query.side || app.route.query.side === side) ? app.route.query.path : undefined);

  // Terminal dock: open state and height live in browser storage separate from the workbench bottom panel (default collapsed).
  const lg = $derived(app.ws.lg);
  const initialTerminalOpen = loadFlag(TOOL_TERMINAL_OPEN_KEY);
  let terminalOpen = $state(initialTerminalOpen);
  let terminalHeight = $state(loadNumber(TOOL_TERMINAL_HEIGHT_KEY, 280));
  watch(() => terminalOpen, () => saveFlag(TOOL_TERMINAL_OPEN_KEY, terminalOpen));
  watch(
    () => terminalHeight,
    () => {
      try {
        localStorage.setItem(TOOL_TERMINAL_HEIGHT_KEY, String(terminalHeight));
      } catch {
        // Storage blocked: the height lasts until the page reloads.
      }
    },
  );
  // Below lg the dock is a full-screen panel opened from the header toggle; its open state is per page visit, like the Pane sheet.
  let terminalSheetOpen = $state(false);
  // First open mounts the panel; collapsing afterwards only hides it so the shell attachment and scrollback survive.
  let terminalMounted = $state(initialTerminalOpen && app.ws.lg);
  let terminalSides = $state.raw<string[]>([]);
  const terminalShown = $derived(lg ? terminalOpen : terminalSheetOpen);
  const terminalVisible = $derived(terminalMounted && terminalShown);
  const filesystemHidden = $derived(!lg && terminalSheetOpen);
  $effect(() => {
    if (terminalShown) terminalMounted = true;
  });
  // Only Sides whose Terminal has been opened mount a panel; the current Side joins whenever the dock is open.
  $effect(() => {
    if (!terminalMounted || !terminalShown) return;
    const s = side;
    if (!terminalSides.includes(s)) terminalSides = [...terminalSides, s];
  });
  watch(
    () => lg,
    () => {
      if (lg) terminalSheetOpen = false;
    },
  );
  const toggleTerminal = () => {
    if (lg) {
      terminalOpen = !terminalOpen;
      if (terminalOpen) terminalMounted = true;
    } else {
      terminalSheetOpen = !terminalSheetOpen;
      if (terminalSheetOpen) terminalMounted = true;
    }
  };
  // Consume the one-shot Terminal region trigger from a legacy /tools/home-terminal redirect or deep link (no history write).
  $effect(() => {
    const trig = app.route.trigger;
    if (!trig || trig.region !== "terminal") return;
    if (app.ws.lg) terminalOpen = true;
    else terminalSheetOpen = true;
    terminalMounted = true;
    app.route.clearTrigger();
  });
  // Below lg Escape closes the full-screen Terminal panel and returns to Filesystem, like the Pane sheet.
  $effect(() => {
    if (lg || !terminalSheetOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      terminalSheetOpen = false;
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  let backEl = $state<HTMLButtonElement | null>(null);
  let focused = false;
  $effect(() => {
    if (!tool) {
      focused = false;
      return;
    }
    if (focused) return;
    focused = true;
    queueMicrotask(() => backEl?.focus());
  });
</script>

{#if tool}
  <div
    class="app-shell flex flex-col bg-background text-foreground"
    data-testid="tool-view"
    data-tool="tools"
    data-trigger-region={app.route.trigger?.region}
    data-trigger-project={app.route.trigger?.project}
    aria-label={t("app.toolView.title")}
  >
    <header class="flex h-9 shrink-0 items-center gap-1.5 border-b px-2 max-md:h-11 max-md:gap-2 md:pr-3 md:pl-4" data-testid="tool-view-header">
      <IconButton bind:ref={backEl} label={t("app.toolView.back")} onClick={() => app.route.close()} testId="tool-view-back">
        <ArrowLeftIcon />
      </IconButton>
      <h1 class="min-w-0 truncate font-medium text-base" data-testid="tool-view-title">{t("app.toolView.title")}</h1>
      <div class="ml-auto flex shrink-0 items-center gap-1.5">
        {#if sides && sides.length > 1}
          <select
            class="h-7 max-w-44 shrink-0 cursor-pointer truncate rounded-md border bg-background px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
            aria-label={t("app.filesystem.sideSelector")}
            title={sideLabel(side)}
            value={side}
            onchange={(e) => selectSide(e.currentTarget.value)}
            data-testid="tool-view-side-select"
          >
            {#each sides as s (s.id)}
              <option value={s.id} disabled={s.state !== "ready"}>{sideLabel(s.id)}</option>
            {/each}
          </select>
        {:else}
          <span class="max-w-44 shrink-0 truncate px-1 text-muted-foreground text-xs" title={sideLabel(side)} data-testid="tool-view-side-label">{sideLabel(side)}</span>
        {/if}
        <IconButton
          label={t("app.homeTerminal.title")}
          expanded={terminalShown}
          controls="tool-view-terminal-dock"
          onClick={toggleTerminal}
          testId="tool-view-terminal-toggle"
        >
          <TerminalIcon />
        </IconButton>
        <IconButton label={t("app.toolView.close")} onClick={() => app.route.close()} testId="tool-view-close">
          <XIcon />
        </IconButton>
      </div>
    </header>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col" style={`--terminal-h: ${terminalHeight}px`} data-testid="tool-view-body">
      <main class={`flex min-h-0 min-w-0 flex-1 flex-col ${filesystemHidden ? "hidden" : ""}`} data-testid="tool-view-filesystem">
        {#if client}
          {#each shownSides as s (s)}
            <div class={s === side ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"} data-testid="tool-view-side" data-side={s}>
              {#await import("@/machine-fs/machine-fs-panel.svelte")}
                <PaneFallback />
              {:then m}
                {@const MachineFsPanel = m.default}
                <MachineFsPanel
                  {client}
                  side={s}
                  active={s === side}
                  editors={app.panels.editors}
                  {sides}
                  sideLabel={sideLabel(s)}
                  openPath={s === side ? locatePath : undefined}
                />
              {/await}
            </div>
          {/each}
        {/if}
      </main>
      {#if terminalVisible && lg}
        <TerminalResizer height={terminalHeight} onResize={(h) => (terminalHeight = h)} />
      {/if}
      {#if terminalMounted}
        <section
          id="tool-view-terminal-dock"
          class={`${CARD} ${!terminalVisible ? "hidden" : lg ? "h-(--terminal-h) max-h-[60vh] min-h-25 flex-none" : "flex-1"}`}
          data-testid="tool-view-terminal-dock"
          data-region="terminal"
          aria-label={t("app.homeTerminal.title")}
        >
          {#if client}
            {#each terminalSides as s (s)}
              <div class={s === side ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"} data-testid="tool-view-terminal-side" data-side={s}>
                {#await import("@/home-terminal/home-terminal-panel.svelte")}
                  <PaneFallback />
                {:then m}
                  {@const HomeTerminalPanel = m.default}
                  <HomeTerminalPanel {client} side={s} active={s === side} {sides} sideLabel={sideLabel(s)} />
                {/await}
              </div>
            {/each}
          {/if}
        </section>
      {/if}
    </div>
  </div>
{/if}
