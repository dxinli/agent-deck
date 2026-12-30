<script lang="ts">
  // Spec pane: GitHub Spec issues (when the project uses the GitHub tracker) and `.scratch/<feature>/spec.md`;
  // skills own spec, ticket and artifact content (docs/adr/0016-skills-own-spec-tickets-artifacts.md).
  // A single full-width list; clicking a row opens the shared detail dialog (Markdown preview, edit + save for `.scratch`).
  import type { EditorView } from "@codemirror/view";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
import type { FsWriteResult, SpecListResult, SpecReadResult, SpecSummary, TrackerState } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { inDir } from "@web/paths.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import CodeEditor from "@/files/files-panel-code-editor.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import WorkDetailDialog from "./work-detail-dialog.svelte";
  import { trackerText, workErrorText } from "./work-display.ts";

  let { client, cwd, visible = true }: { client: Client; cwd: string; visible?: boolean } = $props();

  let specs = $state<SpecSummary[]>();
  let tracker = $state<TrackerState>();
  let fallback = $state(false);
  let listError = $state("");
  let reload = $state(0);

  let loadedFor: string | undefined;
  let listSeq = 0;
  let readSeq = 0;

  const bump = () => void (reload += 1);

  type SpecView = {
    key: string;
    title: string;
    subtitle: string;
    path?: string;
    id?: string;
    read: { type: "spec.read"; cwd: string; path?: string; id?: string };
  };

  /** Everything the pane derives from a Spec's source in one place: row identity, labels and read request. */
  function specView(spec: SpecSummary, cwd: string): SpecView {
    if (spec.source === "github") {
      return {
        key: `github:${spec.id}`,
        title: spec.title,
        subtitle: `#${spec.id} · ${spec.status}`,
        id: spec.id,
        read: { type: "spec.read", cwd, id: spec.id },
      };
    }
    return {
      key: `scratch:${spec.path}`,
      title: spec.title,
      subtitle: spec.slug,
      path: spec.path,
      read: { type: "spec.read", cwd, path: spec.path },
    };
  }

  // The opened detail dialog.
  let activeKey = $state<string>();
  let opener = $state<HTMLElement | null>(null);
  let mode = $state<"preview" | "edit">("preview");
  let disk = $state(""); // the version on disk, shown by Preview
  let draft = $state(""); // the edit draft
  let baseMtime = $state<number | undefined>();
  let reading = $state(false);
  let readError = $state("");
  let conflict = $state(false);
  let saveError = $state("");
  let saving = $state(false);
  const viewRef: { current: EditorView | undefined } = { current: undefined };

  const activeSpec = $derived(specs?.find((s) => specView(s, cwd).key === activeKey));
  const activeView = $derived(activeSpec ? specView(activeSpec, cwd) : undefined);
  const editable = $derived(activeSpec?.source === "scratch" && !readError && !reading);
  const dirty = $derived(editable && draft !== disk);

  function resetDialog() {
    activeKey = undefined;
    opener = null;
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

  function openSpec(key: string, el: HTMLElement | null) {
    const spec = specs?.find((s) => specView(s, cwd).key === key);
    if (!spec) return;
    activeKey = key;
    opener = el;
    mode = "preview";
    disk = "";
    draft = "";
    baseMtime = undefined;
    conflict = false;
    saveError = "";
    readError = "";
    reading = true;
    const seq = ++readSeq;
    client.request<SpecReadResult>(specView(spec, cwd).read).then(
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

  // A newer disk version arrives while the dialog is open: Preview follows it, a dirty draft is kept and
  // keeps its base mtime so a save reports the conflict.
  function refreshDisk(spec: SpecSummary) {
    const view = specView(spec, cwd);
    const seq = readSeq;
    client.request<SpecReadResult>(view.read).then(
      (r) => {
        if (activeKey !== view.key || seq !== readSeq) return;
        const mtime = r.source === "scratch" ? r.mtime : undefined;
        if (r.markdown === disk && mtime === baseMtime) return;
        const wasDirty = dirty;
        disk = r.markdown;
        if (!wasDirty) {
          draft = r.markdown;
          baseMtime = mtime;
        } else {
          // The draft stays and keeps the mtime it was based on, so the next save reports the conflict.
        }
      },
      () => {},
    );
  }

  async function save(overwrite = false) {
    const spec = activeSpec;
    if (!spec || spec.source !== "scratch" || saving) return;
    const key = specView(spec, cwd).key;
    const sent = draft;
    saving = true;
    saveError = "";
    try {
      const r = await client.request<FsWriteResult>({
        type: "fs.write",
        path: spec.path,
        content: sent,
        ...(overwrite ? {} : { baseMtime }),
      });
      if (activeKey !== key) return;
      disk = sent;
      baseMtime = r.mtime;
      conflict = false;
      saveError = "";
      bump();
    } catch (e) {
      if (activeKey !== key) return;
      const err = e as RequestError;
      if (err.code === "conflict") conflict = true;
      else saveError = workErrorText(err, "app.work.spec.saveFailed");
    } finally {
      saving = false;
    }
  }

  function reloadFromDisk() {
    const spec = activeSpec;
    if (!spec) return;
    const seq = ++readSeq;
    reading = true;
    readError = "";
    conflict = false;
    saveError = "";
    client.request<SpecReadResult>(specView(spec, cwd).read).then(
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

  watch(
    () => [client, cwd, reload, visible],
    () => {
      if (!visible || !cwd) return;
      if (loadedFor !== cwd) {
        loadedFor = cwd;
        specs = undefined;
        tracker = undefined;
        fallback = false;
        resetDialog();
      }
      const seq = ++listSeq;
      listError = "";
      client.request<SpecListResult>({ type: "spec.list", cwd }).then(
        (r) => {
          if (seq !== listSeq) return;
          specs = r.specs;
          tracker = r.tracker;
          fallback = r.fallback;
          if (activeKey && !r.specs.some((s) => specView(s, cwd).key === activeKey)) resetDialog();
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = workErrorText(e as RequestError, "app.work.spec.listFailed");
        },
      );
    },
  );

  // The header Refresh: re-lists and re-reads the open detail, keeping a dirty edit draft.
  const refreshNow = () => {
    bump();
    const spec = activeSpec;
    if (spec) refreshDisk(spec);
  };

  watch(
    () => [client, cwd],
    () => {
      if (!cwd) return;
      return client.onFsChanged((m) => {
        if (!inDir(m.path, cwd)) return;
        bump();
        const spec = activeSpec;
        if (spec && spec.source === "scratch" && m.path === spec.path) refreshDisk(spec);
      });
    },
  );
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="spec-panel">
  <div class="flex shrink-0 items-center justify-end border-b px-2 py-1">
    <Button size="icon-sm" variant="ghost" onclick={refreshNow} title={t("app.dock.refresh")} aria-label={t("app.dock.refresh")} data-testid="spec-refresh">
      <RefreshCwIcon />
    </Button>
  </div>
  {#if tracker}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-muted-foreground text-xs" data-testid="spec-tracker">
      <span>{trackerText(tracker)}</span>
      {#if fallback}<span role="status">{t("app.work.spec.fallback")}</span>{/if}
    </div>
  {/if}
  <nav class="flex min-h-0 flex-1 flex-col overflow-auto p-1" aria-label={t("app.work.spec.title")}>
    {#if listError}
      <p role="alert" class="p-2 text-destructive text-xs">{listError}</p>
    {:else if !specs}
      <p aria-live="polite" class="p-2 text-muted-foreground text-xs">{t("app.work.spec.loading")}</p>
    {:else if specs.length === 0}
      <p class="p-2 text-muted-foreground text-xs">{t("app.work.spec.empty")}</p>
    {:else}
      {#each specs as spec (specView(spec, cwd).key)}
        {@const view = specView(spec, cwd)}
        <button
          type="button"
          class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${activeKey === view.key ? "bg-muted" : "hover:bg-muted/50"}`}
          aria-pressed={activeKey === view.key}
          onclick={(e) => openSpec(view.key, e.currentTarget)}
          data-testid="spec-row"
          data-spec-key={view.key}
          data-spec-source={spec.source}
          data-spec-path={view.path}
          data-spec-id={view.id}
        >
          <span class="max-w-full truncate text-sm">{view.title}</span>
          <span class="max-w-full truncate text-muted-foreground text-xs">{view.subtitle}</span>
        </button>
      {/each}
    {/if}
  </nav>

  <WorkDetailDialog
    open={activeKey !== undefined}
    title={activeView?.title ?? t("app.work.spec.title")}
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
      {#if activeSpec && activeSpec.source === "scratch"}
        <CodeEditor
          path={activeSpec.path}
          doc={draft}
          {viewRef}
          onChange={(d) => (draft = d)}
          onSave={() => void save()}
        />
      {/if}
    {/snippet}
  </WorkDetailDialog>
</div>
