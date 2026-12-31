<script lang="ts">
  // The editor view of the file dialog: editor tabs and the active file's FileEditor (media, notices, markdown preview, selection menu).
  // The Files tab itself only lists files; opening one pops this dialog.
  import type { Snippet } from "svelte";
  import { LOCAL_SIDE, type GitRepo } from "@agent-deck/protocol";
  import type { EditorStore } from "@web/editor-store.ts";
  import { isDirty, pin } from "@web/files.ts";
  import { cn } from "@web/lib/utils";
  import { canOpenSide, externalEntries, isSshSide } from "@web/open-external-menu.ts";
  import { baseName, inDir, relPath } from "@web/paths.ts";
  import { count } from "@web/recommendations.ts";
  import type { RepoList } from "@web/repo-choice.ts";
  import { ITEM, POPUP } from "@web/session-action.ts";
  import { openContextMenuFromKey } from "@web/tab-menu.ts";
  import FileIcon from "@/components/app/file-icon.svelte";
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
  import { OpenExternalContext } from "@/lib/context";
  import { editorStore } from "@/lib/runes/editor-store.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import FileEditor from "./files-panel-file-editor.svelte";
  import type { Client } from "./files-panel.types.ts";

  interface Props {
    store: EditorStore;
    client: Client;
    cwd: string;
    /** The Side of the view: its editor keys carry it (`editorKey(side, path)`). */
    side?: string;
    onSend?: (mention: string) => void;
    /** Editor tab menu: Copy path / Copy relative path. */
    onCopy?: (text: string, what: string) => void;
    /** Annotate: the repositories of the cwd and the click on a commit. */
    repos?: RepoList;
    onOpenCommit?: (repo: GitRepo, hash: string) => void;
    /** The header's end: the file dialog's Close. */
    headerEnd?: Snippet;
  }

  let { store, client, cwd, side, onSend, onCopy, repos, onOpenCommit, headerEnd }: Props = $props();

  const snap = editorStore(() => store);
  const tabs = $derived(snap.current.tabs);
  const activePath = $derived(snap.current.activePath);
  const recent = $derived(snap.current.recent);
  const error = $derived(snap.current.error);
  const loading = $derived(snap.current.loading);
  const sideKey = $derived(side ?? LOCAL_SIDE);
  const openExtRef = OpenExternalContext.get();
  const openExt = $derived(openExtRef.current);
  const external = $derived(!side || (canOpenSide(side) && openExt?.canOpen(cwd)) ? openExt : undefined);

  // Editor keys (`editorKey(side, path)`): this view shows only its Side's tabs whose path is inside `cwd` (or opened from outside it).
  const showable = $derived(
    Object.keys(tabs).filter((k) => {
      const tab = tabs[k]!;
      return tab.side === sideKey && (inDir(tab.path, cwd) || !!tab.outside);
    }),
  );
  const recentShown = $derived(recent.find((k) => showable.includes(k)));
  const activeKey = $derived(activePath && showable.includes(activePath) ? activePath : (recentShown ?? showable[0]));
  const active = $derived(activeKey ? tabs[activeKey] : undefined);
  const openLink = (path: string, line?: number) => void store.open(path, { cwd, side: sideKey, line });
</script>

{#if error}<p class="px-2 py-1 text-destructive text-xs">{error}</p>{/if}
<div class="flex h-9 shrink-0 items-stretch border-b bg-card text-xs max-md:h-auto">
  {#if showable.length > 0}
    <div class="flex min-w-0 flex-1 overflow-x-auto" role="tablist" aria-label={t("files.panel.editorTabs")}>
      {#each showable as k (k)}
        {@const tab = tabs[k]!}
        {@const path = tab.path}
        <ContextMenu>
          <ContextMenuTrigger>
            {#snippet child({ props })}
              <div
                {...props}
                role="tab"
                tabindex="-1"
                aria-selected={k === activeKey}
                data-testid="editor-tab"
                class={cn("flex shrink-0 items-center gap-1.5 pl-2 text-muted-foreground hover:bg-accent hover:text-foreground", k === activeKey && "bg-secondary text-foreground")}
                title={path}
                onkeydown={(e: KeyboardEvent & { currentTarget: HTMLElement }) => {
                  openContextMenuFromKey(e, e.currentTarget);
                  if (!e.defaultPrevented) props.onkeydown?.(e);
                }}
              >
                <button
                  class={cn("flex items-center gap-1.5 py-1.5 max-md:min-h-11 max-md:min-w-11", tab.preview && "italic")}
                  aria-label={tab.preview ? t("files.panel.previewTab", { name: baseName(path) }) : undefined}
                  onclick={() => store.setActive(k)}
                  ondblclick={() => store.update(k, pin)}
                  onauxclick={(e) => e.button === 1 && (e.preventDefault(), store.close(k))}
                >
                  <FileIcon {path} class="size-4 shrink-0" />
                  <span>
                    {baseName(path)}{#if isDirty(tab)}<span aria-label={t("files.panel.unsaved")}>{" ●"}</span>{/if}{#if tab.conflict}<span class="text-warning">{" !"}</span>{/if}
                  </span>
                </button>
                <button
                  class="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground hover:text-foreground max-md:size-11 pointer-coarse:size-11"
                  onclick={() => store.close(k)}
                  aria-label={t("files.panel.closeTab", { name: baseName(path) })}
                >
                  ×
                </button>
              </div>
            {/snippet}
          </ContextMenuTrigger>
          <ContextMenuContent positionerClass="z-50" side="right" align="start" sideOffset={2} alignOffset={-5} collisionPadding={5} class={POPUP} data-testid="editor-tab-menu">
            <ContextMenuItem class={ITEM} data-testid="editor-tab-menu-close" onclick={() => store.close(k)}>
              {t("files.close")}
            </ContextMenuItem>
            {#if onCopy}
              <ContextMenuItem class={ITEM} data-testid="editor-tab-menu-copyPath" onclick={() => (count("copyPath"), onCopy(path, "path"))}>
                {t("files.menu.copyPath")}
              </ContextMenuItem>
              <ContextMenuItem class={ITEM} data-testid="editor-tab-menu-copyRel" onclick={() => onCopy(relPath(path, cwd), "relative path")}>
                {t("files.menu.copyRel")}
              </ContextMenuItem>
            {/if}
            {#if external}
              {#each externalEntries({ isDir: false, editors: external.editors, local: !side || side === LOCAL_SIDE, remote: (!!side && isSshSide(side)) || !!external.remoteBrowser }) as x (x.id)}
                <ContextMenuItem class={ITEM} data-testid={`editor-tab-menu-${x.testId}`} title={x.title} onclick={() => external.run(path, x.how, cwd, { isDir: false })}>
                  {x.label}
                </ContextMenuItem>
              {/each}
            {/if}
          </ContextMenuContent>
        </ContextMenu>
      {/each}
    </div>
  {:else}
    <div class="flex-1"></div>
  {/if}
  {#if headerEnd}<div class="flex shrink-0 items-center pr-1">{@render headerEnd()}</div>{/if}
</div>
{#if loading && active}
  <!-- The editor stays mounted (undo history, cursor, scroll) while another file loads. -->
  <p class="shrink-0 border-b px-2 py-1 text-muted-foreground text-xs" role="status" data-testid="file-loading">
    {t("files.loadingFile")}
  </p>
{/if}
{#if loading && !active}
  <p class="m-auto p-4 text-muted-foreground text-sm" role="status" data-testid="file-loading">
    {t("files.loadingFile")}
  </p>
{:else if active}
  <FileEditor {store} path={active.path} {cwd} side={active.side} {client} viewRef={store.view} {onSend} onLink={openLink} {repos} {onOpenCommit} />
{:else}
  <p class="m-auto p-4 text-muted-foreground text-sm" data-testid="files-empty">{t("files.panel.openFromTree")}</p>
{/if}
