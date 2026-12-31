<script lang="ts">
  // The Files tab's file list: a file tree and the timeline of the shown file. Opening a file calls `onOpenFile` (the app pops the file dialog); no file content renders here.
  // Editor tabs are keyed by Side + normalized path and kept across sessions; the tree reports unsaved files from the shared store. `onSend` gets an `@path#lines` mention.
  // `revealPath` (quick open, file links, changed files) reveals that file in the tree, then `onRevealed` clears it.
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import ChevronsDownUpIcon from "@lucide/svelte/icons/chevrons-down-up";
  import LocateFixedIcon from "@lucide/svelte/icons/locate-fixed";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import { untrack } from "svelte";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { createEditorStore, type EditorStore } from "@web/editor-store.ts";
  import { entryMention, isDirty } from "@web/files.ts";
  import { inDir } from "@web/paths.ts";
  import type { RepoList } from "@web/repo-choice.ts";
  import { Button } from "@/components/ui/button";
  import { editorStore } from "@/lib/runes/editor-store.svelte";
  import { locale as localeRune, t } from "@/lib/runes/i18n.svelte";
  import FileTree from "./file-tree.svelte";
  import type { FileTreeHandle, OpenOptions } from "./file-tree.types.ts";
  import TimelinePanel from "./timeline-panel.svelte";
  import type { Client } from "./files-panel.types.ts";

  interface Props {
    client: Client;
    cwd: string;
    /** The Daemon (Side id) that owns `cwd`, and its name when there are several. */
    side?: string;
    sideLabel?: string;
    onSend: (mention: string) => void;
    /** File tree menu: Copy path / Copy relative path. */
    onCopy?: (text: string, what: string) => void;
    /** Open a file: the app opens it in the file dialog. */
    onOpenFile: (path: string, opts?: OpenOptions) => void;
    /** File tree menu: Show changes. */
    onShowChanges?: (path: string) => void;
    onFindInFiles?: () => void;
    /** The repositories of the cwd: the tree marks each file with its own repository's status. */
    repos?: RepoList;
    /** Show graph on a repository folder (the tree sets the repository selector first). */
    onShowGraph?: () => void;
    /** The file tree's open state is the app's (Toggle file tree, kept per browser). */
    showTree: boolean;
    onToggleTree: () => void;
    /** Defined in a git work tree: a new value reads the tree's git marks again. */
    gitStamp?: string;
    /** The panel is on screen (the tree reads git marks only then). */
    visible?: boolean;
    /** The shared editor state (tabs, drafts, cursor); App owns one so the tree and file dialog see the same. Default: the panel's own. */
    editors?: EditorStore;
    /** Reveal in Files: the tree shows this file (a new `seq` reveals again). */
    revealPath?: { path: string; seq: number; /** A folder. */ dir?: boolean };
    /** The reveal request was carried out: the app clears it, so a later mount does not reveal it again. */
    onRevealed?: () => void;
  }

  let { client, cwd, side, sideLabel, onSend, onCopy, onOpenFile, onShowChanges, onFindInFiles, repos, onShowGraph, showTree, onToggleTree, gitStamp, visible = true, editors, revealPath, onRevealed }: Props = $props();

  const loc = localeRune(); // keys the FileTree: its texts come from helpers that read the module language
  const own = untrack(() => (editors ? undefined : createEditorStore(() => client)));
  const store = $derived((editors ?? own)!);
  const snap = editorStore(() => store);
  const tabs = $derived(snap.current.tabs);
  const activePath = $derived(snap.current.activePath);
  /** The Side of this view: its editor keys carry it (`editorKey(side, path)`). */
  const sideKey = $derived(side ?? LOCAL_SIDE);
  const recent = $derived(snap.current.recent);
  const gitNudge = $derived(snap.current.gitNudge);
  const error = $derived(snap.current.error);
  let treeKey = $state(0);
  /** The header Refresh: re-lists the root and every expanded folder and reads the git marks again. */
  const refreshNow = () => (treeKey += 1);
  let filtering = $state(false);
  let tree = $state<FileTreeHandle | undefined>();

  const paths = $derived(Object.keys(tabs));
  // Editor keys (`editorKey(side, path)`): this view lists the files of its Side inside `cwd`.
  const shown = $derived(
    paths.filter((k) => {
      const tab = tabs[k]!;
      return tab.side === sideKey && inDir(tab.path, cwd);
    }),
  );
  // The store has one global activePath (an editor key): a folder whose active file is elsewhere shows its most recent file.
  const recentShown = $derived(recent.find((k) => shown.includes(k)));
  const activeKey = $derived(activePath && shown.includes(activePath) ? activePath : (recentShown ?? shown[0]));
  const active = $derived(activeKey ? tabs[activeKey] : undefined);

  const treeShown = $derived(!!showTree);
  /** A reveal requested while the tree is hidden: runs once `showTree` turns it on. */
  let pendingReveal: { path: string; isDir: boolean } | undefined;
  $effect(() => {
    if (!showTree || !pendingReveal) return;
    const { path, isDir } = pendingReveal;
    pendingReveal = undefined;
    requestAnimationFrame(() => void tree?.reveal(path, true, isDir));
  });
  // Reveal in Files: the tree shows the file of a tab (or a folder).
  // Keyed on the number alone: the same request handed in again as a new object does not reveal twice.
  const revealSeq = $derived(revealPath?.seq);
  $effect(() => {
    void revealSeq;
    untrack(() => {
      if (!revealPath) return;
      const { path, dir } = revealPath;
      if (showTree) requestAnimationFrame(() => void tree?.reveal(path, true, !!dir));
      else {
        pendingReveal = { path, isDir: !!dir };
        onToggleTree();
      }
      onRevealed?.();
    });
  });
</script>

{#snippet treeNav()}
  <nav class="flex min-h-0 flex-1 flex-col overflow-auto py-1 font-mono text-xs" id="file-tree" data-testid="file-tree" data-part="file-tree" aria-label={t("files.panel.tree")}>
    {#key `${cwd}\u0000${loc.locale}`}
      <FileTree
        bind:this={tree}
        {client}
        {cwd}
        {side}
        {sideLabel}
        activePath={active?.path}
        reloadKey={treeKey}
        {gitStamp}
        visible={visible && treeShown}
        {gitNudge}
        onFilter={(f: boolean) => (filtering = f)}
        {onCopy}
        {onShowChanges}
        {onFindInFiles}
        {repos}
        {onShowGraph}
        onMention={(es) => onSend(entryMention(es, cwd))}
        onReload={() => (treeKey += 1)}
        onChanged={store.nudge}
        onMoved={(from, to) => store.moved(sideKey, from, to)}
        onDeleted={(path) => store.deleted(sideKey, path)}
        dirtyUnder={(path: string) => Object.values(store.get().tabs).filter((tab) => isDirty(tab) && tab.side === sideKey && inDir(tab.path, path)).length}
        onOpen={(path, o) => onOpenFile(path, o)}
      />
    {/key}
  </nav>
{/snippet}

<!-- Timeline (GH-565): under the tree. -->
{#snippet timeline()}
  <TimelinePanel {client} {cwd} path={active?.path} {repos} stamp={`${gitNudge}:${gitStamp ?? ""}:${active?.mtime ?? ""}`} dirty={!!active && isDirty(active)} mtime={active?.mtime} />
{/snippet}

<div class="flex min-h-0 flex-1 flex-col" data-testid="files-panel" data-part="files-panel">
  <div class="flex items-center gap-1 border-b px-2 py-1 text-xs">
    <Button size="xs" variant="ghost" onclick={onToggleTree} class="max-md:h-11 pointer-coarse:h-11" aria-expanded={treeShown} aria-controls="file-tree" data-testid="toggle-tree">
      {#if treeShown}<ChevronDownIcon />{:else}<ChevronRightIcon />{/if}
      {t("files.title")}
    </Button>
    {#if treeShown}
      <Button
        size="xs"
        variant="ghost"
        class="ml-auto max-md:size-11 pointer-coarse:size-11"
        onclick={() => tree?.collapseAll()}
        disabled={filtering}
        title={t("files.panel.collapseAll")}
        aria-label={t("files.panel.collapseAll")}
        data-testid="tree-collapse-all"
      >
        <ChevronsDownUpIcon />
      </Button>
      <Button
        size="xs"
        variant="ghost"
        class="max-md:size-11 pointer-coarse:size-11"
        onclick={() => active && void tree?.reveal(active.path, true)}
        disabled={!active}
        title={t("files.panel.reveal")}
        aria-label={t("files.panel.reveal")}
        data-testid="tree-reveal"
      >
        <LocateFixedIcon />
      </Button>
    {/if}
    {#if !treeShown}<span class="ml-auto"></span>{/if}
    <Button
      size="icon-sm"
      variant="ghost"
      class="max-md:size-11 pointer-coarse:size-11"
      onclick={refreshNow}
      title={t("app.dock.refresh")}
      aria-label={t("app.dock.refresh")}
      data-testid="files-refresh"
    >
      <RefreshCwIcon />
    </Button>
  </div>
  {#if error}<p class="px-2 py-1 text-destructive text-xs">{error}</p>{/if}
  {#if treeShown}
    <div class="flex min-h-0 flex-1 flex-col">
      {@render treeNav()}
      {@render timeline()}
    </div>
  {:else}
    <p class="m-auto p-4 text-muted-foreground text-sm" data-testid="files-empty">{t("files.panel.openFromTree")}</p>
  {/if}
</div>
