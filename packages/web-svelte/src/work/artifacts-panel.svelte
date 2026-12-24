<script lang="ts">
  // Artifacts pane: the Project's local `.scratch/<feature>/<name>.html` pages (previewed through `fs.htmlPreview`) and the
  // Session's Claude artifact publishes. Skills own artifact content (docs/terminal-first/adr/0016-skills-own-spec-tickets-artifacts.md).
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import type { ArtifactListResult, HtmlPreviewResult, ScratchArtifact } from "@agent-deck/protocol";
  import { sessionArtifacts, type ArtifactRow } from "@web/artifacts.ts";
  import { baseName, inDir } from "@web/paths.ts";
  import type { SessionView } from "@web/store.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { watch } from "@/shell/runes.svelte.ts";

  let { client, cwd, view, visible = true }: { client: Client; cwd: string; view?: SessionView; visible?: boolean } = $props();

  type Selection = { kind: "scratch"; path: string } | { kind: "session"; partId: string };

  let artifacts = $state<ScratchArtifact[]>();
  let listError = $state("");
  let selection = $state<Selection>();
  let preview = $state<HtmlPreviewResult>();
  let previewLoading = $state(false);
  let previewError = $state("");
  let reload = $state(0);

  let loadedFor: string | undefined;
  let listSeq = 0;
  let previewSeq = 0;

  const bump = () => void (reload += 1);
  const sessionRows = $derived<ArtifactRow[]>(view ? sessionArtifacts(view) : []);
  const selectedSession = $derived.by(() => {
    const sel = selection;
    return sel?.kind === "session" ? sessionRows.find((r) => r.partId === sel.partId) : undefined;
  });

  watch(
    () => [client, cwd, reload, visible],
    () => {
      if (!visible || !cwd) return;
      if (loadedFor !== cwd) {
        loadedFor = cwd;
        artifacts = undefined;
        selection = undefined;
        preview = undefined;
        previewError = "";
        previewSeq += 1;
      }
      const seq = ++listSeq;
      listError = "";
      client.request<ArtifactListResult>({ type: "artifact.list", cwd }).then(
        (r) => {
          if (seq !== listSeq) return;
          artifacts = r.artifacts;
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = e.message;
        },
      );
    },
  );

  watch(
    () => [client, cwd, selection?.kind === "scratch" ? selection.path : undefined, reload, visible],
    () => {
      const sel = selection;
      preview = undefined;
      previewError = "";
      if (!visible || !cwd || !sel || sel.kind !== "scratch") {
        previewLoading = false;
        previewSeq += 1;
        return;
      }
      const seq = ++previewSeq;
      previewLoading = true;
      client.request<HtmlPreviewResult>({ type: "fs.htmlPreview", path: sel.path, cwd }).then(
        (r) => {
          if (seq !== previewSeq) return;
          previewLoading = false;
          preview = r;
        },
        (e: Error) => {
          if (seq !== previewSeq) return;
          previewLoading = false;
          previewError = e.message;
        },
      );
    },
  );

  watch(
    () => [client, cwd],
    () => {
      if (!cwd) return;
      return client.onFsChanged((m) => {
        if (inDir(m.path, cwd)) bump();
      });
    },
  );
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="artifacts-panel">
  <div class="flex shrink-0 items-center gap-2 border-b px-3 py-2">
    <span class="text-sm font-medium">{t("app.work.artifacts.title")}</span>
    <span class="flex-1"></span>
    <Button size="xs" variant="ghost" onclick={bump} aria-label={t("app.work.refresh")} title={t("app.work.refresh")}>
      <RotateCwIcon class="size-3.5" aria-hidden="true" />
    </Button>
  </div>
  <div class="flex min-h-0 flex-1">
    <nav class="flex w-56 shrink-0 flex-col overflow-auto border-r p-1" aria-label={t("app.work.artifacts.title")}>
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
            class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${selection?.kind === "scratch" && selection.path === artifact.path ? "bg-muted" : "hover:bg-muted/50"}`}
            aria-pressed={selection?.kind === "scratch" && selection.path === artifact.path}
            onclick={() => (selection = { kind: "scratch", path: artifact.path })}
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
            onclick={() => (selection = { kind: "session", partId: row.partId })}
            data-testid="session-artifact-row"
            data-artifact-part={row.partId}
          >
            <span class="max-w-full truncate text-sm">{row.title || t("files.artifacts.untitled")}</span>
            {#if row.fileName}<span class="max-w-full truncate text-muted-foreground text-xs">{row.fileName}</span>{/if}
          </button>
        {/each}
      {/if}
    </nav>
    <section class="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto p-3" data-testid="artifact-detail" aria-label={t("app.work.artifacts.title")}>
      {#if !selection}
        <p class="text-muted-foreground text-sm">{t("app.work.artifacts.select")}</p>
      {:else if selection.kind === "session"}
        {#if selectedSession}
          <div class="flex items-center gap-2">
            <span class="font-medium text-base">{selectedSession.title || t("files.artifacts.untitled")}</span>
            {#if selectedSession.fileName}<span class="text-muted-foreground text-xs">{selectedSession.fileName}</span>{/if}
          </div>
          {#if selectedSession.url}
            <a
              href={selectedSession.url}
              target="_blank"
              rel="noreferrer"
              title={t("files.artifacts.opensInNewTab", { url: selectedSession.url })}
              aria-label={t("files.artifacts.opensInNewTab", { url: selectedSession.url })}
              class="text-primary text-sm underline underline-offset-4"
              data-testid="session-artifact-link"
            >{selectedSession.url}</a>
          {:else}
            <p class="text-muted-foreground text-sm" data-testid="session-artifact-no-preview">{t("files.artifacts.noPreview")}</p>
          {/if}
        {:else}
          <p class="text-muted-foreground text-sm">{t("app.work.artifacts.select")}</p>
        {/if}
      {:else if previewError}
        <p role="alert" class="text-destructive text-xs">{previewError}</p>
      {:else if previewLoading || !preview}
        <p aria-live="polite" class="text-muted-foreground text-xs">{t("files.artifact.loading")}</p>
      {:else}
        {#if preview.outside}<p class="text-muted-foreground text-xs">{t("files.html.outside")}</p>{/if}
        <iframe
          data-testid="artifact-preview"
          title={t("files.artifact.frameTitle", { title: baseName(selection.path) })}
          src={preview.url}
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          class="block min-h-0 w-full flex-1 rounded-md border bg-white"
        ></iframe>
      {/if}
    </section>
  </div>
</div>
