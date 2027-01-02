<script lang="ts">
  // The Files tab's file list: a file tree and the timeline of the shown file. Opening a file calls `onOpenFile` (the app pops the file dialog); no file content renders here.
  // Editor tabs are keyed by Side + normalized path and kept across sessions; the tree reports unsaved files from the shared store. `onSend` gets an `@path#lines` mention.
  // `revealPath` (quick open, file links, changed files) reveals that file in the tree, then `onRevealed` clears it.
  import { untrack } from "svelte";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { createEditorStore, type EditorStore } from "@web/editor-store.ts";
  import { entryMention, isDirty } from "@web/files.ts";
  import { inDir } from "@web/paths.ts";
  import type { RepoList } from "@web/repo-choice.ts";
  import { withSide } from "@web/side-client.ts";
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
    /** Per-session tree scope: a new value remounts the tree so its expanded state restores for that session. */
    scopeKey?: string;
    /** Expanded folders restored on mount (in-memory per-session state; default empty). */
    expandedDirs?: ReadonlySet<string> | readonly string[];
    onExpandedChange?: (dirs: ReadonlySet<string>) => void;
  }

  let { client: rawClient, cwd, side, sideLabel, onSend, onCopy, onOpenFile, onShowChanges, onFindInFiles, repos, onShowGraph, gitStamp, visible = true, editors, revealPath, onRevealed, scopeKey, expandedDirs, onExpandedChange }: Props = $props();

  const loc = localeRune(); // keys the FileTree: its texts come from helpers that read the module language
  /** The Side of this view: its editor keys carry it (`editorKey(side, path)`). */
  const sideKey = $derived(side ?? LOCAL_SIDE);
  /** Requests of this pane name its Side explicitly (ADR 0048); the Hub-local view keeps the plain client. */
  const client = $derived(withSide(rawClient, sideKey));
  const own = untrack(() => (editors ? undefined : createEditorStore(() => rawClient)));
  const store = $derived((editors ?? own)!);
  const snap = editorStore(() => store);
  const tabs = $derived(snap.current.tabs);
  const activePath = $derived(snap.current.activePath);
  const recent = $derived(snap.current.recent);
  const gitNudge = $derived(snap.current.gitNudge);
  const error = $derived(snap.current.error);
  let treeKey = $state(0);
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

  // Reveal in Files: the tree shows the file of a tab (or a folder).
  // Keyed on the number alone: the same request handed in again as a new object does not reveal twice.
  const revealSeq = $derived(revealPath?.seq);
  $effect(() => {
    void revealSeq;
    untrack(() => {
      if (!revealPath) return;
      const { path, dir } = revealPath;
      requestAnimationFrame(() => void tree?.reveal(path, true, !!dir));
      onRevealed?.();
    });
  });
</script>

{#snippet treeNav()}
  <nav class="flex min-h-0 flex-1 flex-col overflow-auto font-mono text-xs" id="file-tree" data-testid="file-tree" data-part="file-tree" aria-label={t("files.panel.tree")}>
    {#key `${cwd}\u0000${loc.locale}\u0000${scopeKey ?? ""}`}
      <FileTree
        bind:this={tree}
        {client}
        {cwd}
        {side}
        {sideLabel}
        activePath={active?.path}
        reloadKey={treeKey}
        {gitStamp}
        {visible}
        {gitNudge}
        {expandedDirs}
        {onExpandedChange}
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
  <TimelinePanel {client} {cwd} side={sideKey} path={active?.path} {repos} stamp={`${gitNudge}:${gitStamp ?? ""}:${active?.mtime ?? ""}`} dirty={!!active && isDirty(active)} mtime={active?.mtime} />
{/snippet}

<div class="flex min-h-0 flex-1 flex-col" data-testid="files-panel" data-part="files-panel">
  {#if error}<p class="px-2 py-1 text-destructive text-xs">{error}</p>{/if}
  <div class="flex min-h-0 flex-1 flex-col">
    {@render treeNav()}
    {@render timeline()}
  </div>
</div>
