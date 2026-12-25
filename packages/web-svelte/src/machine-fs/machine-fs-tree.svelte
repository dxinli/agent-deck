<script lang="ts">
  import FolderIcon from "@lucide/svelte/icons/folder";
  import SearchIcon from "@lucide/svelte/icons/search";
  import type { MachineEntry, MachineInfoResult } from "@agent-deck/protocol";
  import type { Client } from "./machine-fs.types";
  import { cn } from "@web/lib/utils";
  import { t } from "@/lib/runes/i18n.svelte";
  import { ft } from "./i18n";
  import MachineFsTreeNode from "./machine-fs-tree-node.svelte";

  type Props = {
    client: Client;
    side: string;
    info: MachineInfoResult;
    /** Whether the Side is ready to open an app (passed to the entry menus). */
    canOpen?: boolean;
    topPath: string | null;
    topEntries: MachineEntry[];
    expanded: ReadonlySet<string>;
    refreshKey: number;
    currentPath: string | null;
    onToggle: (path: string, open: boolean) => void;
    onNavigate: (path: string | null) => void;
    onOpen: (entry: MachineEntry) => void;
    onMounts: (paths: string[]) => void;
  };

  let { client, side, info, canOpen = true, topPath, topEntries, expanded, refreshKey, currentPath, onToggle, onNavigate, onOpen, onMounts }: Props = $props();

  let filter = $state("");
  const query = $derived(filter.trim().toLowerCase());
  // Listings loaded by expanded nodes: the filter finds matches in the whole loaded tree and keeps their ancestors.
  let loaded = $state.raw<Record<string, MachineEntry[]>>({});
  const remember = (path: string, entries: MachineEntry[]) => (loaded = { ...loaded, [path]: entries });
  const addAncestors = (path: string, out: Set<string>) => {
    let p = path;
    for (;;) {
      out.add(p);
      const at = p.lastIndexOf("/");
      if (at <= 0) return;
      p = p.slice(0, at);
    }
  };
  const visible = $derived.by(() => {
    if (!query) return undefined;
    const out = new Set<string>();
    const scan = (entries: MachineEntry[]) => {
      for (const entry of entries) if (entry.name.toLowerCase().includes(query)) addAncestors(entry.path, out);
    };
    scan(topEntries);
    for (const entries of Object.values(loaded)) scan(entries);
    return out;
  });
  const hasMatch = $derived(!query || topEntries.some((e) => visible?.has(e.path)));
  const coarse = "max-md:h-11 pointer-coarse:h-11";
</script>

<aside class="flex min-h-0 min-w-0 flex-col border-r bg-card" data-testid="machine-fs-tree">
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
        data-testid="machine-fs-tree-filter"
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
    {#if query && !hasMatch}
      <p class="px-2 py-2 text-xs text-muted-foreground" role="status" data-testid="machine-fs-tree-no-match">{t("files.tree.noMatch")}</p>
    {:else if topPath !== null}
      {#if topPath !== "/"}
        <div class="mb-1 flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground">
          <FolderIcon class="size-3.5" />
          <button type="button" class="min-w-0 truncate rounded text-left hover:text-foreground" onclick={() => onNavigate(topPath)}>{topPath}</button>
        </div>
      {/if}
      {#if topEntries.length === 0}
        <div class="px-2 py-2 text-xs text-muted-foreground">{ft("app.filesystem.emptyDir")}</div>
      {:else}
        {#each topEntries as entry (entry.path)}
          <MachineFsTreeNode
            {client}
            {side}
            {canOpen}
            {entry}
            depth={0}
            topLevel={false}
            {expanded}
            {refreshKey}
            {currentPath}
            {info}
            {visible}
            onLoaded={remember}
            {onToggle}
            {onNavigate}
            {onOpen}
            {onMounts}
          />
        {/each}
      {/if}
    {:else}
      <div class={cn("mb-1 px-2 py-1 text-xs font-medium", currentPath === null ? "text-foreground" : "text-muted-foreground")}>{ft("app.filesystem.roots")}</div>
      {#if topEntries.length === 0}
        <div class="px-2 py-2 text-xs text-muted-foreground">{ft("app.filesystem.noRoots")}</div>
      {:else}
        {#each topEntries as entry (entry.path)}
          <MachineFsTreeNode
            {client}
            {side}
            {canOpen}
            {entry}
            depth={0}
            topLevel
            {expanded}
            {refreshKey}
            {currentPath}
            {info}
            {visible}
            onLoaded={remember}
            {onToggle}
            {onNavigate}
            {onOpen}
            {onMounts}
          />
        {/each}
      {/if}
    {/if}
  </div>
</aside>
