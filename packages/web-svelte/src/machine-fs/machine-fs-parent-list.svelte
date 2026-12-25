<script lang="ts">
  import SearchIcon from "@lucide/svelte/icons/search";
  import { untrack } from "svelte";
  import type { MachineEntry } from "@agent-deck/protocol";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";
  import { ft } from "./i18n";
  import type { ErrorInfo } from "./machine-fs-model";
  import MachineFsParentRow from "./machine-fs-parent-row.svelte";

  type Props = {
    side: string;
    /** The parent level currently listed: a folder path, the synthetic Roots list (null), or no parent (undefined). */
    path: string | null | undefined;
    /** Entries of the parent folder of the folder shown in the right-hand contents list. */
    entries: MachineEntry[];
    loading: boolean;
    failure?: { info: ErrorInfo; message: string };
    /** The folder shown on the right; its entry in this parent list is highlighted and scrolled into view. */
    currentPath: string | null;
    canOpen?: boolean;
    /** False at the top boundary (whole-machine `/` or a single Remote root): there is no parent list. */
    hasParent: boolean;
    onNavigate: (path: string) => void;
    onOpen: (entry: MachineEntry) => void;
    onRetry: () => void;
  };

  let { side, path, entries, loading, failure, currentPath, canOpen = true, hasParent, onNavigate, onOpen, onRetry }: Props = $props();

  let filter = $state("");
  let lastPath = untrack(() => path);
  $effect(() => {
    if (path === lastPath) return;
    lastPath = path;
    filter = "";
  });
  const query = $derived(filter.trim().toLowerCase());
  const shown = $derived(query ? entries.filter((e) => e.name.toLowerCase().includes(query)) : entries);
  const failureText = $derived(failure ? ft(failure.info.key, { ...failure.info.vars, message: failure.message }) : "");
  const coarse = "max-md:h-11 pointer-coarse:h-11";
</script>

<aside class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="machine-fs-parent">
  {#if hasParent}
    <div class="border-b px-2 py-1">
      <div class="relative flex items-center">
        <SearchIcon class="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" aria-hidden="true" />
        <input
          type="search"
          bind:value={filter}
          placeholder={t("files.filter")}
          aria-label={t("files.filter")}
          autocomplete="off"
          spellcheck={false}
          data-testid="machine-fs-parent-filter"
          class={`h-7 w-full rounded-md border bg-background pr-2 pl-7 text-base outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring md:text-xs ${coarse}`}
          onkeydown={(e) => {
            if (e.key === "Escape" && filter) {
              e.stopPropagation();
              filter = "";
            }
          }}
        />
      </div>
    </div>
    <div class="min-h-0 flex-1 overflow-auto p-1.5">
      {#if loading}
        <p class="px-2 py-2 text-xs text-muted-foreground" role="status">{ft("app.filesystem.loadingDir")}</p>
      {:else if failure}
        <div class="flex items-center gap-2 px-2 py-2 text-xs text-destructive" role="alert">
          <span class="min-w-0 flex-1 truncate">{failureText}</span>
          <Button variant="ghost" size="xs" onclick={onRetry}>{t("files.retry")}</Button>
        </div>
      {:else if shown.length === 0}
        {#if query}
          <p class="px-2 py-2 text-xs text-muted-foreground" role="status" data-testid="machine-fs-parent-no-match">{t("files.tree.noMatch")}</p>
        {:else}
          <p class="px-2 py-2 text-xs text-muted-foreground">{ft("app.filesystem.emptyDir")}</p>
        {/if}
      {:else}
        {#each shown as entry (entry.path)}
          <MachineFsParentRow {side} {entry} {currentPath} {canOpen} {onNavigate} {onOpen} />
        {/each}
      {/if}
    </div>
  {/if}
</aside>
