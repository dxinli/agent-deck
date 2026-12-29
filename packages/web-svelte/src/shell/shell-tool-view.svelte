<script lang="ts">
  // Whole-page Tool view frame (ADR-0040): Back / Close, the tool title and (in #162) the Side selector. The workspace
  // tree is unmounted while this renders; the shared App / WebSocket stays alive, so tool page requests keep working.
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import XIcon from "@lucide/svelte/icons/x";
  import type { Key } from "@web/i18n.ts";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const tool = $derived(app.route.tool);
  const titleKey = $derived<Key>(
    tool === "databases" ? "app.databases.title" : tool === "filesystem" ? "app.layout.pane.filesystem" : "app.main.openHomeTerminal",
  );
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
  $effect(() => {
    if (!tool) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // A modal inside the tool page (e.g. the Databases Forget confirmation) closes first with its own Escape handling.
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      app.route.close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
</script>

{#if tool}
  <div class="app-shell flex flex-col bg-background text-foreground" data-testid="tool-view" data-tool={tool} aria-label={t(titleKey)}>
    <header class="flex h-9 shrink-0 items-center gap-1.5 border-b px-2 max-md:h-11 max-md:gap-2 md:pr-3 md:pl-4" data-testid="tool-view-header">
      <IconButton bind:ref={backEl} label={t("app.toolView.back")} onClick={() => app.route.close()} testId="tool-view-back">
        <ArrowLeftIcon />
      </IconButton>
      <h1 class="min-w-0 truncate font-medium text-base" data-testid="tool-view-title">{t(titleKey)}</h1>
      <div class="ml-auto flex shrink-0 items-center gap-1.5">
        <IconButton label={t("app.toolView.close")} onClick={() => app.route.close()} testId="tool-view-close">
          <XIcon />
        </IconButton>
      </div>
    </header>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      {#if tool === "databases"}
        {#if app.conn.client}
          {#await import("@/databases/databases-panel.svelte")}
            <PaneFallback />
          {:then m}
            {@const DatabasesPanel = m.default}
            <DatabasesPanel client={app.conn.client} active projectTarget={app.paneTab.databasesTarget} />
          {/await}
        {/if}
      {:else}
        <!-- Filesystem / HOME Terminal Tool views are plugged in here by ticket #162; until then their routes stay safe. -->
        <p class="m-auto text-muted-foreground text-sm" data-testid="tool-view-placeholder">{t("app.toolView.notAvailable")}</p>
      {/if}
    </div>
  </div>
{/if}
