<script lang="ts">
  // Below lg: the full-screen Pane sheet opened from the Session header. Its top row is the PaneTabs row (all fixed panes,
  // filtered by availability and addon phone rules); the body reuses the same pane hosts as the fixed desktop panels.
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import XIcon from "@lucide/svelte/icons/x";
  import type { RefreshBlock } from "@web/layout.ts";
  import PaneSlot from "@/chrome/dock-area-pane-slot.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";
  import PaneTabs from "./pane-tabs.svelte";

  const app = useApp();
  const pn = app.panels;
  const sheetShown = $derived(pn.sheetShown);
  const panes = $derived(pn.sheetPanes);
  const sheetPane = $derived(pn.sheetPane);
  const refreshBlock = $derived<RefreshBlock | undefined>(pn.refreshBlock(sheetPane));

  let el = $state<HTMLElement | null>(null);
  let focused = false;
  $effect(() => {
    if (!sheetShown) {
      focused = false;
      return;
    }
    if (focused) return;
    focused = true;
    queueMicrotask(() => {
      if (!el) return;
      const pane = pn.sheetPane;
      const tab = pane ? el.querySelector<HTMLElement>(`[data-testid="pane-${CSS.escape(pane)}"]`) : null;
      (tab ?? el).focus();
    });
  });
  $effect(() => {
    if (!sheetShown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // A modal inside a pane (e.g. the Artifacts preview) closes first with its own Escape handling.
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      pn.closeSheet();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
</script>

{#if sheetShown && sheetPane}
  <section
    bind:this={el}
    class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border bg-card shadow-raised"
    data-testid="pane-sheet"
    aria-label={t("app.main.panes")}
    tabindex="-1"
  >
    <div class="flex min-w-0 shrink-0 items-center gap-1 border-b px-2 py-1">
      <IconButton label={t("app.main.backToSession")} onClick={() => pn.closeSheet()} testId="pane-sheet-back">
        <ArrowLeftIcon />
      </IconButton>
      <PaneTabs
        {panes}
        value={sheetPane}
        onChange={(p) => pn.selectPane(p)}
        changes={pn.changeCount}
        refreshDisabled={!!refreshBlock}
        refreshReason={refreshBlock}
        onRefresh={() => pn.refresh(sheetPane)}
      />
      <IconButton label={t("app.main.closePanes")} onClick={() => pn.closeSheet()} testId="pane-sheet-close">
        <XIcon />
      </IconButton>
    </div>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      {#each panes as p (p)}
        <PaneSlot host={pn.hosts[p]} />
      {/each}
    </div>
  </section>
{/if}
