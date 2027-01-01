<script lang="ts">
  // Artifact detail dialog of the Work pane: sandboxed HTML preview, edit/save for `.scratch` pages, read-only Session artifacts.
  import type { EditorView } from "@codemirror/view";
  import { withSide } from "@web/side-client.ts";
  import { LOCAL_SIDE, type FsReadResult, type FsWriteResult, type HtmlPreviewResult, type ScratchArtifact } from "@agent-deck/protocol";
  import { sessionArtifacts } from "@web/artifacts.ts";
  import type { RequestError } from "@web/client.ts";
  import { baseName } from "@web/paths.ts";
  import type { SessionView } from "@web/store.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import CodeEditor from "@/files/files-panel-code-editor.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import WorkDetailDialog from "./work-detail-dialog.svelte";
  import { artifactDisplayTitle, workErrorText } from "./work-display.ts";

  export type ArtifactSelection = { kind: "scratch"; path: string } | { kind: "session"; partId: string };

  interface Props {
    client: Client;
    cwd: string;
    /** The Side of the pane (ADR 0048): requests name it explicitly. */
    side?: string;
    view?: SessionView;
    /** The open Artifact; undefined closes the dialog. */
    selection?: ArtifactSelection;
    /** The matching `.scratch` artifact summary of a scratch selection. */
    artifact?: ScratchArtifact;
    opener?: HTMLElement | null;
    refreshSeq?: number;
    onClose: () => void;
    onChanged?: () => void;
  }

  let { client: rawClient, cwd, side = LOCAL_SIDE, view, selection, artifact, opener, refreshSeq = 0, onClose, onChanged }: Props = $props();
  const client = $derived(withSide(rawClient, side));

  let mode = $state<"preview" | "edit">("preview");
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
  let lastKey: string | undefined;
  let lastRefresh = 0;

  const selectionKey = $derived(selection ? (selection.kind === "scratch" ? `scratch:${selection.path}` : `session:${selection.partId}`) : undefined);
  const activeScratchPath = $derived(selection?.kind === "scratch" ? selection.path : undefined);
  const activeScratch = $derived(artifact && activeScratchPath && artifact.path === activeScratchPath ? artifact : undefined);
  const sessionRows = $derived(view ? sessionArtifacts(view) : []);
  const activeSession = $derived.by(() => {
    const sel = selection;
    return sel?.kind === "session" ? sessionRows.find((r) => r.partId === sel.partId) : undefined;
  });
  const editable = $derived(activeScratch !== undefined && !readError && !reading);
  const dirty = $derived(editable && draft !== disk);
  const dialogTitle = $derived.by(() => {
    if (selection?.kind === "session") return activeSession?.title || t("files.artifacts.untitled");
    return activeScratch ? artifactDisplayTitle(activeScratch.title, activeScratch.feature) : t("app.work.artifacts.title");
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

  function openScratch(path: string) {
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

  // A newer disk version arrives while the dialog is open: Preview follows it; a dirty draft keeps its base mtime.
  function refreshScratch(path: string) {
    loadPreview(path);
    const seq = readSeq;
    client.request<FsReadResult>({ type: "fs.read", path }).then(
      (r) => {
        if (activeScratchPath !== path || seq !== readSeq) return;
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
    const a = activeScratch;
    if (!a || saving) return;
    const sent = draft;
    saving = true;
    saveError = "";
    try {
      const r = await client.request<FsWriteResult>({
        type: "fs.write",
        path: a.path,
        content: sent,
        ...(overwrite ? {} : { baseMtime }),
      });
      if (activeScratchPath !== a.path) return;
      disk = sent;
      baseMtime = r.mtime;
      conflict = false;
      saveError = "";
      loadPreview(a.path);
      onChanged?.();
    } catch (e) {
      if (activeScratchPath !== a.path) return;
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

  function closeDialog() {
    resetScratch();
    mode = "preview";
    lastKey = undefined;
    onClose();
  }

  watch(
    () => [client, cwd, selectionKey, refreshSeq],
    () => {
      if (!selection) {
        if (lastKey !== undefined) {
          lastKey = undefined;
          resetScratch();
          mode = "preview";
        }
        return;
      }
      const k = selectionKey!;
      if (lastKey !== k) {
        lastKey = k;
        lastRefresh = refreshSeq;
        resetScratch();
        mode = "preview";
        if (selection.kind === "scratch") openScratch(selection.path);
        return;
      }
      if (refreshSeq !== lastRefresh) {
        lastRefresh = refreshSeq;
        if (selection.kind === "scratch") refreshScratch(selection.path);
      }
    },
  );
</script>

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
  onClose={closeDialog}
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
