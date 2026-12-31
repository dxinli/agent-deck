<script lang="ts">
  // Whole-page unified Tool view frame (ADR-0042): Back / Close, the page title Tools and one page-level Side selector.
  // The workspace tree is unmounted while this renders; the shared App / WebSocket stays alive, so tool page requests keep working.
  // Filesystem is the main region and always shown; Databases is a collapsible right panel and HOME Terminal a collapsible bottom dock.
  // One Side is shown at a time; each visited Side's panel stays mounted (hidden) so its browse state and shells survive.
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import DatabaseIcon from "@lucide/svelte/icons/database";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import XIcon from "@lucide/svelte/icons/x";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { CARD } from "@web/app-layout.ts";
  import {
    TOOL_DATABASES_OPEN_KEY,
    TOOL_DATABASES_WIDTH_KEY,
    TOOL_TERMINAL_HEIGHT_KEY,
    TOOL_TERMINAL_OPEN_KEY,
    loadFlag,
    loadNumber,
    saveFlag,
  } from "@web/app-shell.ts";
  import { machineSideOf, usableSides } from "@web/side-info.ts";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";
  import PanelResizer from "./panel-resizer.svelte";
  import { watch } from "./runes.svelte.ts";
  import TerminalResizer from "./terminal-resizer.svelte";

  const app = useApp();
  const wide = $derived(app.ws.lg);

  // Databases right panel: open state and width live in browser storage separate from the workbench side panel (default collapsed).
  let dbOpen = $state(loadFlag(TOOL_DATABASES_OPEN_KEY));
  let dbWidth = $state(loadNumber(TOOL_DATABASES_WIDTH_KEY, 480));
  // Below lg the Databases sheet open state is per page visit: it never overwrites the remembered wide open state.
  let dbSheet = $state(false);
  let dbMounted = $state(false);
  let dbScanKey = $state(0);
  let dbProject = $state.raw<{ cwd: string; seq: number }>();
  const dbVisible = $derived(wide ? dbOpen : dbSheet);

  // Terminal dock: open state and height live in browser storage separate from the workbench bottom panel (default collapsed).
  const initialTerminalOpen = loadFlag(TOOL_TERMINAL_OPEN_KEY);
  let terminalOpen = $state(initialTerminalOpen);
  let terminalHeight = $state(loadNumber(TOOL_TERMINAL_HEIGHT_KEY, 280));
  // Below lg the dock is a full-screen panel opened from the header toggle; its open state is per page visit, like the Pane sheet.
  let terminalSheetOpen = $state(false);
  // First open mounts the panel; collapsing afterwards only hides it so the shell attachment and scrollback survive.
  let terminalMounted = $state(initialTerminalOpen && app.ws.lg);
  let terminalSides = $state.raw<string[]>([]);
  const terminalShown = $derived(wide ? terminalOpen : terminalSheetOpen);
  const terminalVisible = $derived(terminalMounted && terminalShown);
  // Below lg a full-screen sheet hides Filesystem while open (one sheet at a time, like the workbench Pane sheet).
  const filesystemHidden = $derived(!wide && (terminalSheetOpen || dbSheet));

  /** Persist a reactive flag under its browser key (storage blocked: lasts until the page reloads). */
  function persistFlag(get: () => boolean, key: string) {
    watch(get, () => saveFlag(key, get()));
  }
  /** Persist a reactive number under its browser key (storage blocked: lasts until the page reloads). */
  function persistNumber(get: () => number, key: string) {
    watch(get, () => {
      try {
        localStorage.setItem(key, String(get()));
      } catch {
        // Storage blocked: the value lasts until the page reloads.
      }
    });
  }
  /** Below lg each full-screen sheet closes on Escape and returns to Filesystem, like the workbench Pane sheet. */
  function closeSheetOnEscape(shown: () => boolean, close: () => void) {
    $effect(() => {
      if (wide || !shown()) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        if (document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        close();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    });
  }
  /** Below lg only one full-screen sheet is open at a time. */
  const showNarrowSheet = (sheet: "databases" | "terminal") => {
    dbSheet = sheet === "databases";
    terminalSheetOpen = sheet === "terminal";
  };

  persistFlag(() => dbOpen, TOOL_DATABASES_OPEN_KEY);
  persistNumber(() => dbWidth, TOOL_DATABASES_WIDTH_KEY);
  persistFlag(() => terminalOpen, TOOL_TERMINAL_OPEN_KEY);
  persistNumber(() => terminalHeight, TOOL_TERMINAL_HEIGHT_KEY);
  watch(
    () => wide,
    () => {
      if (!wide) return;
      dbSheet = false;
      terminalSheetOpen = false;
    },
  );

  function openDatabases() {
    if (wide) dbOpen = true;
    else showNarrowSheet("databases");
    dbMounted = true;
  }
  function closeDatabasesSheet() {
    dbSheet = false;
  }
  function toggleDatabases() {
    if (wide) dbOpen = !dbOpen;
    else if (dbSheet) closeDatabasesSheet();
    else openDatabases();
  }
  const toggleTerminal = () => {
    if (wide) {
      terminalOpen = !terminalOpen;
      if (terminalOpen) terminalMounted = true;
    } else if (terminalSheetOpen) terminalSheetOpen = false;
    else {
      showNarrowSheet("terminal");
      terminalMounted = true;
    }
  };

  const tool = $derived(app.route.tool);
  const client = $derived(app.conn.client);
  const sides = $derived(app.conn.sides);
  // The page-level selector offers this Hub and ready Configured Sides only (ADR-0046).
  const available = $derived(usableSides(sides));
  const fallbackSide = $derived(
    machineSideOf({
      shownCwd: app.ws.shown?.cwd,
      shownSide: app.ws.activeSessionSide,
      draftCwd: app.send.draftShown ? app.send.draftProject : undefined,
      sideOf: app.conn.sideOf.sideOf,
    }),
  );
  const side = $derived(app.route.query.side ?? fallbackSide);
  const sideLabel = (id: string) => (id === LOCAL_SIDE ? t("side.localHub") : (app.conn.sideOf.titleOf(id) ?? sides?.find((s) => s.id === id)?.label ?? id));
  const sideHost = (id: string) => (id === LOCAL_SIDE ? sides?.find((s) => s.id === LOCAL_SIDE)?.hostname : undefined);
  const sideTitle = (id: string) => (sideHost(id) ? `${sideLabel(id)} · ${sideHost(id)}` : sideLabel(id));
  // Visited Sides stay mounted so each keeps its own browse state, editor tabs and HOME Terminal shells; the current Side renders first.
  let visited = $state.raw<string[]>([]);
  const shownSides = $derived([side, ...visited.filter((s) => s !== side)]);
  $effect(() => {
    const s = side;
    if (!tool) return;
    if (!visited.includes(s)) visited = [...visited, s];
  });
  // A Side that is removed, offline or blocked leaves the normal selector and its view falls back to this Hub.
  $effect(() => {
    const list = sides;
    const current = side;
    if (!list || !tool) return;
    const known = new Set([LOCAL_SIDE, ...available.map((s) => s.id)]);
    if (!known.has(current)) {
      app.route.replaceQuery({ ...app.route.query, side: LOCAL_SIDE, path: undefined, project: undefined });
      return;
    }
    const kept = visited.filter((s) => known.has(s));
    if (kept.length !== visited.length) visited = kept;
    const keptTerminal = terminalSides.filter((s) => known.has(s));
    if (keptTerminal.length !== terminalSides.length) terminalSides = keptTerminal;
  });
  const selectSide = (next: string) => {
    if (!tool || next === side) return;
    // A Side switch drops the previous Side's path and the Databases project target so neither re-fires on reload / popstate.
    app.route.replaceQuery({ ...app.route.query, side: next, path: undefined, project: undefined });
  };
  const locatePath = $derived(app.route.query.path && (!app.route.query.side || app.route.query.side === side) ? app.route.query.path : undefined);
  // Consume the one-shot Filesystem trigger from a legacy /tools/filesystem redirect once the always-shown main region
  // has the path in hand (the region locates `path` itself; the trigger only carries the region intent).
  $effect(() => {
    const trig = app.route.trigger;
    if (!tool || !trig || trig.region !== "filesystem") return;
    if (app.route.query.path && !locatePath) return;
    app.route.clearTrigger();
  });

  // First open mounts the Databases panel; collapsing afterwards only hides it so the scan results survive.
  $effect(() => {
    if (tool && dbVisible) dbMounted = true;
  });
  // Consume the route-level Databases trigger (legacy redirect / project deep link): expand, rescan and target the Project block.
  $effect(() => {
    const trig = app.route.trigger;
    if (!tool || !trig || trig.region !== "databases") return;
    openDatabases();
    dbScanKey = trig.seq;
    dbProject = trig.project ? { cwd: trig.project, seq: trig.seq } : undefined;
    app.route.clearTrigger();
  });
  closeSheetOnEscape(() => dbSheet, closeDatabasesSheet);
  const dbPanelClass = $derived(
    wide
      ? `${dbOpen ? "flex" : "hidden"} min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border bg-card shadow-raised lg:w-(--db-panel-w) lg:flex-none`
      : `${dbSheet ? "flex flex-1" : "hidden"} min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border bg-card shadow-raised`,
  );

  // First open mounts the Terminal panel; collapsing afterwards only hides it so the shell attachment survives.
  $effect(() => {
    if (terminalShown) terminalMounted = true;
  });
  // Only Sides whose Terminal has been opened mount a panel; the current Side joins whenever the dock is open.
  $effect(() => {
    if (!terminalMounted || !terminalShown) return;
    const s = side;
    if (!terminalSides.includes(s)) terminalSides = [...terminalSides, s];
  });
  // Consume the one-shot Terminal region trigger from a legacy /tools/home-terminal redirect or deep link (no history write).
  $effect(() => {
    const trig = app.route.trigger;
    if (!trig || trig.region !== "terminal") return;
    if (wide) terminalOpen = true;
    else showNarrowSheet("terminal");
    terminalMounted = true;
    app.route.clearTrigger();
  });
  closeSheetOnEscape(() => terminalSheetOpen, () => (terminalSheetOpen = false));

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
        {#if available.length > 1}
          <select
            class="h-7 max-w-44 shrink-0 cursor-pointer truncate rounded-md border bg-background px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
            aria-label={t("app.filesystem.sideSelector")}
            title={sideTitle(side)}
            value={side}
            onchange={(e) => selectSide(e.currentTarget.value)}
            data-testid="tool-view-side-select"
          >
            <optgroup label={t("side.local")}>
              <option value={LOCAL_SIDE} title={sideTitle(LOCAL_SIDE)}>{sideLabel(LOCAL_SIDE)}</option>
            </optgroup>
            {#if available.some((s) => s.id !== LOCAL_SIDE)}
              <optgroup label={t("settings.sides.title")}>
                {#each available.filter((s) => s.id !== LOCAL_SIDE) as s (s.id)}
                  <option value={s.id} title={sideTitle(s.id)}>{sideLabel(s.id)}</option>
                {/each}
              </optgroup>
            {/if}
          </select>
        {:else}
          <span class="max-w-44 shrink-0 truncate px-1 text-muted-foreground text-xs" title={sideTitle(side)} data-testid="tool-view-side-label">{sideLabel(side)}</span>
        {/if}
        <button type="button" onclick={() => app.cmds.openSettingsGroup("sides")} class="h-7 shrink-0 rounded-md border px-2 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="tool-view-manage-sides">
          {t("settings.sides.manage")}
        </button>
        <IconButton
          class="aria-expanded:bg-transparent aria-expanded:text-faint aria-expanded:shadow-none aria-expanded:hover:bg-accent aria-expanded:hover:text-foreground"
          label={t("app.toolView.toggleDatabases")}
          expanded={dbVisible}
          controls="tool-databases-panel"
          onClick={toggleDatabases}
          testId="tool-view-databases-toggle"
        >
          <DatabaseIcon />
        </IconButton>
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
      <div class={`${!wide && terminalSheetOpen ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 flex-col lg:flex-row`}>
        <main class={`${filesystemHidden ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 flex-col`} data-testid="tool-view-filesystem">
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
                    sides={available}
                    sideLabel={sideLabel(s)}
                    openPath={s === side ? locatePath : undefined}
                  />
                {/await}
              </div>
            {/each}
          {/if}
        </main>
        {#if wide && dbMounted && dbOpen}
          <PanelResizer width={dbWidth} onResize={(w) => (dbWidth = w)} />
        {/if}
        {#if dbMounted && client}
          <section
            class={dbPanelClass}
            id="tool-databases-panel"
            data-testid="tool-view-databases-panel"
            aria-label={t("app.databases.title")}
            style={`--db-panel-w: ${dbWidth}px`}
          >
            {#if !wide}
              <div class="flex min-w-0 shrink-0 items-center gap-1 border-b px-2 py-1" data-testid="tool-view-databases-sheet-header">
                <IconButton label={t("app.toolView.backToFilesystem")} onClick={closeDatabasesSheet} testId="tool-view-databases-sheet-back">
                  <ArrowLeftIcon />
                </IconButton>
                <h2 class="min-w-0 flex-1 truncate font-medium text-sm" data-testid="tool-view-databases-sheet-title">{t("app.databases.title")}</h2>
                <IconButton label={t("app.toolView.close")} onClick={closeDatabasesSheet} testId="tool-view-databases-sheet-close">
                  <XIcon />
                </IconButton>
              </div>
            {/if}
            {#key dbScanKey}
              {#await import("@/databases/databases-panel.svelte")}
                <PaneFallback />
              {:then m}
                {@const DatabasesPanel = m.default}
                <DatabasesPanel {client} active={true} projectTarget={dbProject} {side} />
              {/await}
            {/key}
          </section>
        {/if}
      </div>
      {#if terminalVisible && wide}
        <TerminalResizer height={terminalHeight} onResize={(h) => (terminalHeight = h)} />
      {/if}
      {#if terminalMounted}
        <section
          id="tool-view-terminal-dock"
          class={`${CARD} ${!terminalVisible ? "hidden" : wide ? "h-(--terminal-h) max-h-[60vh] min-h-25 flex-none" : "flex-1"}`}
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
                  <HomeTerminalPanel {client} side={s} active={s === side} />
                {/await}
              </div>
            {/each}
          {/if}
        </section>
      {/if}
    </div>
  </div>
{/if}
