<script lang="ts">
  // Spec detail dialog of the Work pane: Markdown preview and edit/save for `.scratch` specs (GitHub Spec issues stay read-only).
  import type { EditorView } from "@codemirror/view";
  import { withSide } from "@web/side-client.ts";
  import { LOCAL_SIDE, type FsWriteResult, type SpecReadResult, type WorkSpecSummary, type WorkflowActionDef } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { workSpecKey } from "@web/work-keys.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import CodeEditor from "@/files/files-panel-code-editor.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import WorkDetailDialog from "./work-detail-dialog.svelte";
  import { workErrorText } from "./work-display.ts";

  interface Props {
    client: Client;
    cwd: string;
    /** The Side of the pane (ADR 0048): requests name it explicitly. */
    side?: string;
    /** The open Spec; undefined closes the dialog. */
    spec?: WorkSpecSummary;
    opener?: HTMLElement | null;
    /** Bumped by the Work pane's Refresh / matching file changes to re-read the open spec. */
    refreshSeq?: number;
    onClose: () => void;
    /** Called after a save so the list can revalidate. */
    onChanged?: () => void;
    /** Workflow actions offered on this Spec (shared with the row menu). */
    actions?: WorkflowActionDef[];
    actionBusy?: boolean;
    workflowError?: string;
    onAction?: (action: WorkflowActionDef) => void;
  }

  let { client: rawClient, cwd, side = LOCAL_SIDE, spec, opener, refreshSeq = 0, onClose, onChanged, actions = [], actionBusy = false, workflowError = "", onAction }: Props = $props();
  const client = $derived(withSide(rawClient, side));

  let mode: "preview" | "edit" = $state("preview");
  let disk = $state("");
  let draft = $state("");
  let baseMtime = $state<number | undefined>();
  let reading = $state(false);
  let readError = $state("");
  let conflict = $state(false);
  let saveError = $state("");
  let saving = $state(false);
  const viewRef: { current: EditorView | undefined } = { current: undefined };
  let readSeq = 0;
  let lastKey: string | undefined;
  let lastRefresh = 0;

  const keyOf = (s: WorkSpecSummary) => workSpecKey(s);
  const key = $derived(spec ? keyOf(spec) : undefined);
  const editable = $derived(spec?.source === "scratch" && !readError && !reading);
  const dirty = $derived(editable && draft !== disk);
  const dialogTitle = $derived(spec?.title ?? t("app.work.spec.title"));

  function readRequest(s: WorkSpecSummary) {
    return s.source === "github" ? { type: "spec.read" as const, cwd, id: s.id } : { type: "spec.read" as const, cwd, path: s.path };
  }

  function reset() {
    mode = "preview";
    disk = "";
    draft = "";
    baseMtime = undefined;
    reading = false;
    readError = "";
    conflict = false;
    saveError = "";
    saving = false;
    readSeq += 1;
  }

  function loadInitial(s: WorkSpecSummary) {
    mode = "preview";
    disk = "";
    draft = "";
    baseMtime = undefined;
    readError = "";
    conflict = false;
    saveError = "";
    saving = false;
    reading = true;
    const seq = ++readSeq;
    const k = keyOf(s);
    client.request<SpecReadResult>(readRequest(s)).then(
      (r) => {
        if (seq !== readSeq || key !== k) return;
        reading = false;
        disk = r.markdown;
        draft = r.markdown;
        baseMtime = r.source === "scratch" ? r.mtime : undefined;
      },
      (e: Error) => {
        if (seq !== readSeq || key !== k) return;
        reading = false;
        readError = workErrorText(e as RequestError, "app.work.spec.readFailed");
      },
    );
  }

  // A newer version arrives while the dialog is open: Preview follows it; a dirty draft is kept with its base mtime.
  function refreshDisk(s: WorkSpecSummary) {
    const k = keyOf(s);
    const seq = readSeq;
    client.request<SpecReadResult>(readRequest(s)).then(
      (r) => {
        if (key !== k || seq !== readSeq) return;
        const mtime = r.source === "scratch" ? r.mtime : undefined;
        if (r.markdown === disk && mtime === baseMtime) return;
        const wasDirty = dirty;
        disk = r.markdown;
        if (!wasDirty) {
          draft = r.markdown;
          baseMtime = mtime;
        }
      },
      () => {},
    );
  }

  async function save(overwrite = false) {
    const s = spec;
    if (!s || s.source !== "scratch" || saving) return;
    const k = keyOf(s);
    const sent = draft;
    saving = true;
    saveError = "";
    try {
      const r = await client.request<FsWriteResult>({
        type: "fs.write",
        path: s.path,
        content: sent,
        ...(overwrite ? {} : { baseMtime }),
      });
      if (key !== k) return;
      disk = sent;
      baseMtime = r.mtime;
      conflict = false;
      saveError = "";
      onChanged?.();
    } catch (e) {
      if (key !== k) return;
      const err = e as RequestError;
      if (err.code === "conflict") conflict = true;
      else saveError = workErrorText(err, "app.work.spec.saveFailed");
    } finally {
      saving = false;
    }
  }

  function reloadFromDisk() {
    const s = spec;
    if (!s) return;
    const seq = ++readSeq;
    reading = true;
    readError = "";
    conflict = false;
    saveError = "";
    client.request<SpecReadResult>(readRequest(s)).then(
      (r) => {
        if (seq !== readSeq) return;
        reading = false;
        disk = r.markdown;
        draft = r.markdown;
        baseMtime = r.source === "scratch" ? r.mtime : undefined;
      },
      (e: Error) => {
        if (seq !== readSeq) return;
        reading = false;
        readError = workErrorText(e as RequestError, "app.work.spec.readFailed");
      },
    );
  }

  function closeDialog() {
    reset();
    lastKey = undefined;
    onClose();
  }

  watch(
    () => [client, cwd, key, refreshSeq],
    () => {
      if (!spec) {
        if (lastKey !== undefined) {
          lastKey = undefined;
          reset();
        }
        return;
      }
      const k = key!;
      if (lastKey !== k) {
        lastKey = k;
        lastRefresh = refreshSeq;
        reset();
        loadInitial(spec);
        return;
      }
      if (refreshSeq !== lastRefresh) {
        lastRefresh = refreshSeq;
        refreshDisk(spec);
      }
    },
  );
</script>

<WorkDetailDialog
  open={spec !== undefined}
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
      <div class="flex shrink-0 flex-wrap items-center gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs" role="alert" data-testid="spec-conflict">
        <span class="flex-1">{t("app.work.dialog.conflict")}</span>
        <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" onclick={reloadFromDisk} data-testid="spec-reload">
          {t("app.work.dialog.reload")}
        </Button>
        <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" disabled={saving} onclick={() => void save(true)} data-testid="spec-overwrite">
          {t("app.work.dialog.overwrite")}
        </Button>
      </div>
    {/if}
    {#if saveError}
      <p class="shrink-0 border-b px-3 py-1.5 text-destructive text-xs" role="alert" data-testid="spec-save-error">{saveError}</p>
    {/if}
  {/snippet}
  {#snippet preview()}
    <div class="p-4" data-testid="spec-preview">
      {#if readError}
        <p role="alert" class="text-destructive text-xs">{readError}</p>
      {:else if reading}
        <p aria-live="polite" class="text-muted-foreground text-xs">{t("app.work.spec.reading")}</p>
      {:else}
        <MessageResponse mode="static" tableMaxHeight={0} children={disk} />
      {/if}
    </div>
  {/snippet}
  {#snippet edit()}
    {#if spec && spec.source === "scratch"}
      <CodeEditor path={spec.path} doc={draft} {viewRef} onChange={(d) => (draft = d)} onSave={() => void save()} />
    {/if}
  {/snippet}
  {#snippet footer()}
    {#if spec && actions.length > 0}
      <div class="flex shrink-0 flex-wrap items-center gap-1.5 border-t px-3 py-2" data-testid="spec-workflow-actions">
        {#each actions as action (action.id)}
          <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" disabled={actionBusy} onclick={() => onAction?.(action)} data-testid={`work-action-${action.id}`}>{action.label}</Button>
        {/each}
        {#if workflowError}<p role="alert" class="text-destructive text-xs" data-testid="workflow-action-error">{workflowError}</p>{/if}
      </div>
    {/if}
  {/snippet}
</WorkDetailDialog>
