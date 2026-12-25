<script lang="ts">
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import FileQuestionIcon from "@lucide/svelte/icons/file-question";
  import FolderIcon from "@lucide/svelte/icons/folder";
  import LinkIcon from "@lucide/svelte/icons/link";
  import { LOCAL_SIDE, type MachineEntry, type MachineInfoResult, type MachineListResult } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import type { Client } from "./machine-fs.types";
  import { cn } from "@web/lib/utils";
  import { canOpenSide, externalEntries, isSshSide } from "@web/open-external-menu.ts";
  import FileIcon from "@/components/app/file-icon.svelte";
  import { Badge } from "@/components/ui/badge";
  import { Button } from "@/components/ui/button";
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
  import { OpenExternalContext } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import MachineFsTreeNode from "./machine-fs-tree-node.svelte";
  import { ft } from "./i18n";
  import { errorInfo, mountsOf, type ErrorInfo } from "./machine-fs-model";

  type Props = {
    client: Client;
    side: string;
    entry: MachineEntry;
    depth: number;
    topLevel?: boolean;
    expanded: ReadonlySet<string>;
    refreshKey: number;
    currentPath: string | null;
    protectedSet?: ReadonlySet<string>;
    info: MachineInfoResult;
    /** Whether the Side is ready to open an app. */
    canOpen?: boolean;
    onToggle: (path: string, open: boolean) => void;
    onNavigate: (path: string) => void;
    onOpen: (entry: MachineEntry) => void;
    onMounts: (paths: string[]) => void;
  };

  let { client, side, entry, depth, topLevel = false, expanded, refreshKey, currentPath, protectedSet, info, canOpen = true, onToggle, onNavigate, onOpen, onMounts }: Props = $props();

  const canExpand = $derived(entry.kind === "dir" && entry.expandable && !(entry.mount && !topLevel));
  const isOpen = $derived(expanded.has(entry.path));
  let retryTick = $state(0);
  let loading = $state(false);
  let children = $state.raw<MachineEntry[] | undefined>(undefined);
  let failure = $state.raw<{ info: ErrorInfo; message: string } | undefined>(undefined);
  let loadedStamp = "";
  let seq = 0;

  const failureText = $derived(failure ? ft(failure.info.key, { ...failure.info.vars, message: failure.message }) : "");

  $effect(() => {
    const open = isOpen;
    const stamp = `${refreshKey}:${retryTick}`;
    const path = entry.path;
    if (!open || !canExpand || loadedStamp === stamp) return;
    loadedStamp = stamp;
    const my = ++seq;
    loading = true;
    failure = undefined;
    void client
      .request<MachineListResult>({ type: "machine.list", side, path })
      .then((r) => {
        if (my !== seq) return;
        children = r.entries;
        onMounts(mountsOf(r.entries));
      })
      .catch((e: RequestError) => {
        if (my !== seq) return;
        failure = { info: errorInfo(e), message: e.message };
        children = undefined;
      })
      .finally(() => {
        if (my === seq) loading = false;
      });
  });

  const toggle = () => onToggle(entry.path, !isOpen);
  const activate = () => {
    if (entry.kind === "special" || entry.outside || entry.loop) return;
    if (entry.kind === "dir") onNavigate(entry.path);
    else onOpen(entry);
  };
  const rowTitle = $derived(entry.kind === "special" ? ft("app.filesystem.special") : entry.name);
  const openExtRef = OpenExternalContext.get();
  const openExt = $derived(openExtRef.current);
  const appEntries = $derived(
    openExt && canOpen && canOpenSide(side)
      ? externalEntries({ isDir: entry.kind === "dir", editors: openExt.editors, local: side === LOCAL_SIDE, remote: isSshSide(side), disabled: entry.kind === "special" || !!entry.outside || !!entry.loop })
      : [],
  );
</script>

<div class="min-w-0">
  <ContextMenu>
    <ContextMenuTrigger>
      {#snippet child({ props })}
      <div
        {...props}
        class={cn("group flex min-h-7 items-center gap-1 rounded-md pr-1 text-sm hover:bg-muted/60", currentPath === entry.path && "bg-muted")}
        style:padding-left={`${depth * 12 + 4}px`}
        data-testid="machine-fs-tree-row"
        data-path={entry.path}
      >
    {#if canExpand}
      <button
        type="button"
        class="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
        aria-label={isOpen ? ft("app.filesystem.collapse") : ft("app.filesystem.expand")}
        aria-expanded={isOpen}
        onclick={toggle}
      >
        {#if isOpen}<ChevronDownIcon class="size-3.5" />{:else}<ChevronRightIcon class="size-3.5" />{/if}
      </button>
    {:else}
      <span class="size-5 shrink-0"></span>
    {/if}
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
        <FolderIcon class={cn("size-4 shrink-0", entry.mount && "text-info")} />
      {:else if entry.kind === "link"}
        <LinkIcon class="size-4 shrink-0 text-muted-foreground" />
      {:else}
        <FileQuestionIcon class="size-4 shrink-0 text-muted-foreground" />
      {/if}
      <span class="truncate">{entry.name}</span>
    </button>
    {#if entry.mount && !topLevel}
      <Badge variant="outline" class="hidden shrink-0 text-[10px] lg:inline-flex" title={ft("app.filesystem.mountNotTraversed")}>{ft("app.filesystem.mount")}</Badge>
    {:else if entry.mount}
      <Badge variant="outline" class="hidden shrink-0 text-[10px] lg:inline-flex">{ft("app.filesystem.mount")}</Badge>
    {/if}
    {#if entry.readOnly}
      <Badge variant="outline" class="hidden shrink-0 text-[10px] xl:inline-flex">{t("files.readOnly")}</Badge>
    {/if}
    {#if protectedSet?.has(entry.path)}
      <Badge variant="secondary" class="hidden shrink-0 text-[10px] xl:inline-flex">{ft("app.filesystem.protected")}</Badge>
    {/if}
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
      <ContextMenuContent positionerClass="z-50" class="max-w-[calc(100vw-2rem)]" data-testid="machine-fs-open-app-menu">
        {#each appEntries as x (x.id)}
          <ContextMenuItem class="text-sm" disabled={x.disabled} title={x.title} data-testid={`machine-fs-open-app-${x.testId}`} onclick={() => openExt?.runOnSide(side, entry.path, x.how)}>{x.label}</ContextMenuItem>
        {/each}
      </ContextMenuContent>
    {/if}
  </ContextMenu>
  {#if entry.kind === "link" && entry.target && !entry.outside}
    <div class="truncate text-[11px] text-muted-foreground" style:padding-left={`${depth * 12 + 34}px`}>{ft("app.filesystem.linkTarget", { target: entry.target })}</div>
  {/if}
  {#if canExpand && isOpen}
    <div class="min-w-0" role="group">
      {#if loading}
        <div class="py-1 text-xs text-muted-foreground" style:padding-left={`${(depth + 1) * 12 + 30}px`}>{ft("app.filesystem.loadingDir")}</div>
      {:else if failure}
        <div class="flex items-center gap-2 py-1 text-xs text-destructive" style:padding-left={`${(depth + 1) * 12 + 30}px`}>
          <span class="truncate">{failureText}</span>
          <Button variant="ghost" size="xs" onclick={() => retryTick++}>{t("files.retry")}</Button>
        </div>
      {:else if children && children.length === 0}
        <div class="py-1 text-xs text-muted-foreground" style:padding-left={`${(depth + 1) * 12 + 30}px`}>{ft("app.filesystem.emptyDir")}</div>
      {:else if children}
        {#each children as child (child.path)}
          <MachineFsTreeNode
            {client}
            {side}
            {canOpen}
            entry={child}
            depth={depth + 1}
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
    </div>
  {/if}
</div>
