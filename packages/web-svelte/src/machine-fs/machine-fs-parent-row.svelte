<script lang="ts">
  import FileQuestionIcon from "@lucide/svelte/icons/file-question";
  import FolderIcon from "@lucide/svelte/icons/folder";
  import LinkIcon from "@lucide/svelte/icons/link";
  import { LOCAL_SIDE, type MachineEntry } from "@agent-deck/protocol";
  import { cn } from "@web/lib/utils";
  import { canOpenSide, externalEntries, isSshSide } from "@web/open-external-menu.ts";
  import { ITEM, POPUP } from "@web/session-action.ts";
  import FileIcon from "@/components/app/file-icon.svelte";
  import { Badge } from "@/components/ui/badge";
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
  import { OpenExternalContext } from "@/lib/context";
  import { ft } from "./i18n";

  type Props = {
    side: string;
    entry: MachineEntry;
    /** The folder whose contents are shown on the right; its row in the parent list is highlighted. */
    currentPath: string | null;
    /** Whether the Side is ready to open an app. */
    canOpen?: boolean;
    onNavigate: (path: string) => void;
    onOpen: (entry: MachineEntry) => void;
  };

  let { side, entry, currentPath, canOpen = true, onNavigate, onOpen }: Props = $props();

  const activate = () => {
    if (entry.kind === "special" || entry.outside || entry.loop) return;
    if (entry.kind === "dir") onNavigate(entry.path);
    else onOpen(entry);
  };
  const rowTitle = $derived(
    entry.kind === "special"
      ? ft("app.filesystem.special")
      : entry.kind === "link" && entry.target && !entry.outside
        ? `${entry.name} · ${ft("app.filesystem.linkTarget", { target: entry.target })}`
        : entry.name,
  );
  let rowEl = $state<HTMLElement>();
  $effect(() => {
    if (currentPath !== entry.path || !rowEl) return;
    if (typeof rowEl.scrollIntoView === "function") rowEl.scrollIntoView({ block: "nearest" });
  });
  const openExtRef = OpenExternalContext.get();
  const openExt = $derived(openExtRef.current);
  const appEntries = $derived(
    openExt && canOpen && canOpenSide(side)
      ? externalEntries({ isDir: entry.kind === "dir", editors: openExt.editors, local: side === LOCAL_SIDE, remote: isSshSide(side) || !!openExt.remoteBrowser, disabled: entry.kind === "special" || !!entry.outside || !!entry.loop })
      : [],
  );
</script>

<div class="min-w-0">
  <ContextMenu>
    <ContextMenuTrigger>
      {#snippet child({ props })}
      <div
        {...props}
        bind:this={rowEl}
        class={cn("group flex min-h-7 items-center gap-1 rounded-md pr-1 pl-1 text-sm hover:bg-muted/60", currentPath === entry.path && "bg-muted")}
        data-testid="machine-fs-parent-row"
        data-path={entry.path}
        aria-current={currentPath === entry.path ? "true" : undefined}
      >
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-1.5 truncate rounded px-0.5 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={rowTitle}
          disabled={entry.kind === "special" || !!entry.outside || !!entry.loop}
          onclick={activate}
        >
          {#if entry.kind === "file"}
            <FileIcon path={entry.path} class="size-4 shrink-0" />
          {:else if entry.kind === "dir"}
            <FolderIcon class="size-4 shrink-0" />
          {:else if entry.kind === "link"}
            <LinkIcon class="size-4 shrink-0 text-muted-foreground" />
          {:else}
            <FileQuestionIcon class="size-4 shrink-0 text-muted-foreground" />
          {/if}
          <span class="truncate">{entry.name}</span>
        </button>
        {#if entry.outside}
          <Badge variant="destructive" class="shrink-0 text-[10px]">{ft("app.filesystem.linkOutside")}</Badge>
        {/if}
        {#if entry.loop}
          <Badge variant="destructive" class="shrink-0 text-[10px]">{ft("app.filesystem.linkLoop")}</Badge>
        {/if}
        {#if entry.kind === "special"}
          <Badge variant="secondary" class="shrink-0 text-[10px]">{ft("app.filesystem.special")}</Badge>
        {/if}
      </div>
      {/snippet}
    </ContextMenuTrigger>
    {#if appEntries.length}
      <ContextMenuContent positionerClass="z-50" class={cn(POPUP, "max-w-[calc(100vw-2rem)]")} data-testid="machine-fs-open-app-menu">
        {#each appEntries as x (x.id)}
          <ContextMenuItem class={ITEM} disabled={x.disabled} title={x.title} data-testid={`machine-fs-open-app-${x.testId}`} onclick={() => openExt?.runOnSide(side, entry.path, x.how, { isDir: entry.kind === "dir" })}>{x.label}</ContextMenuItem>
        {/each}
      </ContextMenuContent>
    {/if}
  </ContextMenu>
</div>
