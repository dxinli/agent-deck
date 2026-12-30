<script lang="ts">
  // Artifacts pane: the Project's local `.scratch/<feature>/<name>.html` pages (previewed through `fs.htmlPreview`) and the
  // Session's Claude artifact publishes. Skills own artifact content (docs/adr/0016-skills-own-spec-tickets-artifacts.md).
  // A single full-width list; clicking a row opens the shared detail dialog (sandboxed HTML preview, edit + save for `.scratch`,
  // read-only for Session artifacts).
  import type { EditorView } from "@codemirror/view";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import type { ArtifactListResult, FsReadResult, FsWriteResult, HtmlPreviewResult, ScratchArtifact } from "@agent-deck/protocol";
  import { sessionArtifacts, type ArtifactRow } from "@web/artifacts.ts";
  import type { RequestError } from "@web/client.ts";
  import { baseName, inDir } from "@web/paths.ts";
  import type { SessionView } from "@web/store.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import CodeEditor from "@/files/files-panel-code-editor.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import WorkDetailDialog from "./work-detail-dialog.svelte";
  import { workErrorText } from "./work-display.ts";

  let { client, cwd, view, visible = true }: { client: Client; cwd: string; view?: SessionView; visible?: boolean } = $props();

  type Selection = { kind: "scratch"; path: string } | { kind: "session"; partId: string };

  let artifacts = $state<ScratchArtifact[]>();
  let listError = $state("");
  let reload = $state(0);

  let loadedFor: string | undefined;
  let listSeq = 0;

  // The opened detail dialog.
  let selection = $state<Selection>();
  let opener = $state<HTMLElement | null>(null);
  let mode = $state<"preview" | "edit">("preview");
  // Local HTML page: preview (always the disk version) and the editable source.
  let frame = $state<HtmlPreviewResult>();
  let previewLoading = $state(false);
  let previewError = $state("");
  let disk = $state("");
  let draft = $state("");
  let baseMtime = $state<number | undefined>();
  let reading = $state(false);
  let readError = $state("");
  let conflict = $state(false);
  let saveError = $state("");
  let saving = $state(false);
  const viewRef: { current: EditorView | undefined } = { current: undefined };
  let previewSeq = 0;
  let readSeq = 0;

  const bump = () => void (reload += 1);
  const sessionRows = $derived<ArtifactRow[]>(view ? sessionArtifacts(view) : []);
  const activeScratchPath = $derived(selection?.kind === "scratch" ? selection.path : undefined);
  const activeScratch = $derived(activeScratchPath ? artifacts?.find((a) => a.path === activeScratchPath) : undefined);
  const activeSession = $derived.by(() => {
    const sel = selection;
    return sel?.kind === "session" ? sessionRows.find((r) => r.partId === sel.partId) : undefined;
  });
  const editable = $derived(activeScratch !== undefined && !readError && !reading);
  const dirty = $derived(editable && draft !== disk);
  const dialogTitle = $derived.by(() => {
    if (selection?.kind === "session") return activeSession?.title || t("files.artifacts.untitled");
    return activeScratch?.title ?? t("app.work.artifacts.title");
  });

  function resetScratch() {
    frame = undefined;
    previewLoading = false;
    previewError = "";
    disk = "";
    draft = "";
    baseMtime = undefined;
    reading = false;
    readError = "";
    conflict = false;
    saveError = "";
    saving = false;
    previewSeq += 1;
    readSeq += 1;
  }

  function resetDialog() {
    selection = undefined;
    opener = null;
    mode = "preview";
    resetScratch();
  }

  function loadPreview(path: string) {
    const seq = ++previewSeq;
    previewLoading = true;
    previewError = "";
    client.request<HtmlPreviewResult>({ type: "fs.htmlPreview", path, cwd }).then(
      (r) => {
        if (seq !== previewSeq) return;
        previewLoading = false;
        frame = r;
      },
      (e: Error) => {
        if (seq !== previewSeq) return;
        previewLoading = false;
        previewError = workErrorText(e as RequestError, "app.work.artifacts.previewFailed");
      },
    );
  }

  function openScratch(path: string, el: HTMLElement | null) {
    selection = { kind: "scratch", path };
    opener = el;
    mode = "preview";
    resetScratch();
    reading = true;
    frame = undefined;
    previewError = "";
    loadPreview(path);
    const seq = ++readSeq;
    client.request<FsReadResult>({ type: "fs.read", path }).then(
      (r) => {
        if (seq !== readSeq) return;
        reading = false;
        disk = r.content;
        draft = r.content;
        baseMtime = r.mtime;
      },
      (e: Error) => {
        if (seq !== readSeq) return;
        reading = false;
        readError = workErrorText(e as RequestError, "app.work.artifacts.readFailed");
      },
    );
  }

  function openSession(partId: string, el: HTMLElement | null) {
    selection = { kind: "session", partId };
    opener = el;
    mode = "preview";
    resetScratch();
  }

  // A newer disk version arrives while the dialog is open: Preview follows it, a dirty draft is kept and
  // keeps its base mtime so a save reports the conflict.
  function refreshScratch(path: string) {
    loadPreview(path);
    const seq = readSeq;
    client.request<FsReadResult>({ type: "fs.read", path }).then(
      (r) => {
        const sel = selection;
        if (sel?.kind !== "scratch" || sel.path !== path || seq !== readSeq) return;
        if (r.content === disk && r.mtime === baseMtime) return;
        const wasDirty = dirty;
        disk = r.content;
        if (!wasDirty) {
          draft = r.content;
          baseMtime = r.mtime;
        }
      },
      () => {},
    );
  }

  async function save(overwrite = false) {
    const artifact = activeScratch;
    if (!artifact || saving) return;
    const sent = draft;
    saving = true;
    saveError = "";
    try {
      const r = await client.request<FsWriteResult>({
        type: "fs.write",
        path: artifact.path,
        content: sent,
        ...(overwrite ? {} : { baseMtime }),
      });
      // The dialog closed or switched to another row while the write was in flight: nothing to update here.
      if (activeScratchPath !== artifact.path) return;
      disk = sent;
      baseMtime = r.mtime;
      conflict = false;
      saveError = "";
      loadPreview(artifact.path);
      bump();
    } catch (e) {
      if (activeScratchPath !== artifact.path) return;
      const err = e as RequestError;
      if (err.code === "conflict") conflict = true;
      else saveError = workErrorText(err, "app.work.artifacts.saveFailed");
    } finally {
      saving = false;
    }
  }

  function reloadFromDisk() {
    const path = activeScratchPath;
    if (!path) return;
    const seq = ++readSeq;
    reading = true;
    readError = "";
    conflict = false;
    saveError = "";
    loadPreview(path);
    client.request<FsReadResult>({ type: "fs.read", path }).then(
      (r) => {
        if (seq !== readSeq) return;
        reading = false;
        disk = r.content;
        draft = r.content;
        baseMtime = r.mtime;
      },
      (e: Error) => {
        if (seq !== readSeq) return;
        reading = false;
        readError = workErrorText(e as RequestError, "app.work.artifacts.readFailed");
      },
    );
  }

  watch(
    () => [client, cwd, reload, visible],
    () => {
      if (!visible || !cwd) return;
      if (loadedFor !== cwd) {
        loadedFor = cwd;
        artifacts = undefined;
        resetDialog();
      }
      const seq = ++listSeq;
      listError = "";
      client.request<ArtifactListResult>({ type: "artifact.list", cwd }).then(
        (r) => {
          if (seq !== listSeq) return;
          artifacts = r.artifacts;
          const sel = selection;
          if (sel?.kind === "scratch" && !r.artifacts.some((a) => a.path === sel.path)) resetDialog();
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = workErrorText(e as RequestError, "app.work.artifacts.listFailed");
        },
      );
    },
  );

  // The header Refresh: re-lists and re-reads the open artifact, keeping a dirty edit draft.
  const refreshNow = () => {
    bump();
    const sel = selection;
    if (sel?.kind === "scratch") refreshScratch(sel.path);
  };

  watch(
    () => [client, cwd],
    () => {
      if (!cwd) return;
      return client.onFsChanged((m) => {
        if (!inDir(m.path, cwd)) return;
        bump();
        const sel = selection;
        if (sel?.kind === "scratch" && m.path === sel.path) refreshScratch(sel.path);
      });
    },
  );
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="artifacts-panel">
  <div class="flex shrink-0 items-center justify-end border-b px-2 py-1">
    <Button size="icon-sm" variant="ghost" onclick={refreshNow} title={t("app.dock.refresh")} aria-label={t("app.dock.refresh")} data-testid="artifacts-refresh">
      <RefreshCwIcon />
    </Button>
  </div>
  <nav class="flex min-h-0 flex-1 flex-col overflow-auto p-1" aria-label={t("app.work.artifacts.title")}>
    <span class="px-2 py-1 font-medium text-muted-foreground text-xs">{t("app.work.artifacts.project")}</span>
    {#if listError}
      <p role="alert" class="p-2 text-destructive text-xs">{listError}</p>
    {:else if !artifacts}
      <p aria-live="polite" class="p-2 text-muted-foreground text-xs">{t("app.work.artifacts.loading")}</p>
    {:else if artifacts.length === 0}
      <p class="p-2 text-muted-foreground text-xs">{t("app.work.artifacts.empty")}</p>
    {:else}
      {#each artifacts as artifact (artifact.path)}
        <button
          type="button"
          class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${activeScratchPath === artifact.path ? "bg-muted" : "hover:bg-muted/50"}`}
          aria-pressed={activeScratchPath === artifact.path}
          onclick={(e) => openScratch(artifact.path, e.currentTarget)}
          title={artifact.path}
          data-testid="scratch-artifact-row"
          data-artifact-path={artifact.path}
        >
          <span class="max-w-full truncate text-sm">{artifact.title}</span>
          <span class="max-w-full truncate text-muted-foreground text-xs">{artifact.feature}</span>
        </button>
      {/each}
    {/if}
    <span class="mt-2 px-2 py-1 font-medium text-muted-foreground text-xs">{t("app.work.artifacts.session")}</span>
    {#if !view}
      <p class="p-2 text-muted-foreground text-xs">{t("app.work.artifacts.noSession")}</p>
    {:else if sessionRows.length === 0}
      <p class="p-2 text-muted-foreground text-xs">{t("files.artifacts.empty")}</p>
    {:else}
      {#each sessionRows as row (row.partId)}
        <button
          type="button"
          class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${selection?.kind === "session" && selection.partId === row.partId ? "bg-muted" : "hover:bg-muted/50"}`}
          aria-pressed={selection?.kind === "session" && selection.partId === row.partId}
          onclick={(e) => openSession(row.partId, e.currentTarget)}
          data-testid="session-artifact-row"
          data-artifact-part={row.partId}
        >
          <span class="max-w-full truncate text-sm">{row.title || t("files.artifacts.untitled")}</span>
          {#if row.fileName}<span class="max-w-full truncate text-muted-foreground text-xs">{row.fileName}</span>{/if}
        </button>
      {/each}
    {/if}
  </nav>

  <WorkDetailDialog
    open={selection !== undefined}
    title={dialogTitle}
    {opener}
    {editable}
    {mode}
    onModeChange={(m) => (mode = m)}
    {dirty}
    canSave={dirty && !conflict && !saving}
    {saving}
    onSave={() => void save()}
    onClose={resetDialog}
  >
    {#snippet banner()}
      {#if conflict}
        <div class="flex shrink-0 flex-wrap items-center gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs" role="alert" data-testid="artifact-conflict">
          <span class="flex-1">{t("app.work.dialog.conflict")}</span>
          <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" onclick={reloadFromDisk} data-testid="artifact-reload">
            {t("app.work.dialog.reload")}
          </Button>
          <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" disabled={saving} onclick={() => void save(true)} data-testid="artifact-overwrite">
            {t("app.work.dialog.overwrite")}
          </Button>
        </div>
      {/if}
      {#if saveError}
        <p class="shrink-0 border-b px-3 py-1.5 text-destructive text-xs" role="alert" data-testid="artifact-save-error">{saveError}</p>
      {/if}
    {/snippet}
    {#snippet preview()}
      {#if selection?.kind === "session"}
        {#if activeSession}
          <div class="flex flex-col items-start gap-2 p-4" data-testid="session-artifact-detail">
            <span class="font-medium text-base" data-testid="session-artifact-title">{activeSession.title || t("files.artifacts.untitled")}</span>
            {#if activeSession.fileName}<span class="text-muted-foreground text-xs" data-testid="session-artifact-file">{activeSession.fileName}</span>{/if}
            {#if activeSession.url}
              <a
                href={activeSession.url}
                target="_blank"
                rel="noreferrer"
                title={t("files.artifacts.opensInNewTab", { url: activeSession.url })}
                aria-label={t("files.artifacts.opensInNewTab", { url: activeSession.url })}
                class="text-primary text-sm underline underline-offset-4"
                data-testid="session-artifact-link"
              >{activeSession.url}</a>
            {:else}
              <p class="text-muted-foreground text-sm" data-testid="session-artifact-no-preview">{t("files.artifacts.noPreview")}</p>
            {/if}
          </div>
        {/if}
      {:else}
        <div class="flex h-full min-h-0 flex-col gap-2 p-3">
          {#if readError}
            <p role="alert" class="text-destructive text-xs" data-testid="artifact-read-error">{readError}</p>
          {/if}
          {#if previewError}
            <p role="alert" class="text-destructive text-xs" data-testid="artifact-preview-error">{previewError}</p>
          {:else if previewLoading || !frame}
            <p aria-live="polite" class="text-muted-foreground text-xs">{t("files.artifact.loading")}</p>
          {:else}
            {#if frame.outside}
              <p class="text-muted-foreground text-xs" data-testid="artifact-outside">{t("files.html.outside")}</p>
            {/if}
            <iframe
              data-testid="artifact-preview"
              title={t("files.artifact.frameTitle", { title: baseName(activeScratchPath ?? "") })}
              src={frame.url}
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"
              class="block min-h-0 w-full flex-1 rounded-md border bg-white"
            ></iframe>
          {/if}
        </div>
      {/if}
    {/snippet}
    {#snippet edit()}
      {#if activeScratch}
        <CodeEditor path={activeScratch.path} doc={draft} {viewRef} onChange={(d) => (draft = d)} onSave={() => void save()} />
      {/if}
    {/snippet}
  </WorkDetailDialog>
</div>
