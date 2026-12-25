<script lang="ts">
  import FolderIcon from "@lucide/svelte/icons/folder";
  import type { MachineEntry, MachineInfoResult } from "@agent-deck/protocol";
  import type { Client } from "./machine-fs.types";
  import { cn } from "@web/lib/utils";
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
    protectedSet?: ReadonlySet<string>;
    onToggle: (path: string, open: boolean) => void;
    onNavigate: (path: string | null) => void;
    onOpen: (entry: MachineEntry) => void;
    onMounts: (paths: string[]) => void;
  };

  let { client, side, info, canOpen = true, topPath, topEntries, expanded, refreshKey, currentPath, protectedSet, onToggle, onNavigate, onOpen, onMounts }: Props = $props();
</script>

<aside class="flex min-h-0 min-w-0 flex-col border-r bg-card" data-testid="machine-fs-tree">
  <div class="flex items-center justify-between gap-2 border-b px-3 py-2">
    <span class="truncate text-xs font-medium text-muted-foreground">{ft("app.filesystem.tree")}</span>
  </div>
  <div class="min-h-0 flex-1 overflow-auto p-1.5">
    {#if topPath !== null}
      <div class="mb-1 flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground">
        <FolderIcon class="size-3.5" />
        <button type="button" class="min-w-0 truncate rounded text-left hover:text-foreground" onclick={() => onNavigate(topPath)}>{topPath}</button>
      </div>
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
            {protectedSet}
            {info}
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
            {protectedSet}
            {info}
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
