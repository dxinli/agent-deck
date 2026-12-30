<script lang="ts">
  // Whole-page unified Tool view frame (ADR-0042): Back / Close, the page title Tools and one page-level Side selector.
  // The workspace tree is unmounted while this renders; the shared App / WebSocket stays alive, so tool page requests keep working.
  // Filesystem is the main region and always shown; the Terminal dock and Databases panel are added by later slices.
  // One Side is shown at a time; each visited Side's panel stays mounted (hidden) so its browse state and shells survive.
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import XIcon from "@lucide/svelte/icons/x";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { machineSideOf } from "@web/side-info.ts";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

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
  });
  const selectSide = (next: string) => {
    if (!tool || next === side) return;
    app.route.replaceQuery({ ...app.route.query, side: next, path: undefined });
  };
  const locatePath = $derived(app.route.query.path && (!app.route.query.side || app.route.query.side === side) ? app.route.query.path : undefined);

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
        <IconButton label={t("app.toolView.close")} onClick={() => app.route.close()} testId="tool-view-close">
          <XIcon />
        </IconButton>
      </div>
    </header>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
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
    </div>
  </div>
{/if}
