<script lang="ts">
  // Spec pane: GitHub Spec issues (when the project uses the GitHub tracker) and `.scratch/<feature>/spec.md`;
  // skills own spec, ticket and artifact content (docs/adr/0016-skills-own-spec-tickets-artifacts.md).
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import type { SpecListResult, SpecReadResult, SpecSummary, TrackerState } from "@agent-deck/protocol";
  import { inDir } from "@web/paths.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { watch } from "@/shell/runes.svelte.ts";

  let { client, cwd, visible = true }: { client: Client; cwd: string; visible?: boolean } = $props();

  let specs = $state<SpecSummary[]>();
  let tracker = $state<TrackerState>();
  let fallback = $state(false);
  let listError = $state("");
  let selected = $state<string>();
  let markdown = $state("");
  let reading = $state(false);
  let readError = $state("");
  let reload = $state(0);

  let loadedFor: string | undefined;
  let listSeq = 0;
  let readSeq = 0;

  const bump = () => void (reload += 1);
  const specKey = (spec: SpecSummary) => (spec.source === "github" ? `github:${spec.id}` : `scratch:${spec.path}`);
  const specSubtitle = (spec: SpecSummary) => (spec.source === "github" ? `#${spec.id} · ${spec.status}` : spec.slug);
  const specPath = (spec: SpecSummary) => (spec.source === "scratch" ? spec.path : undefined);
  const specId = (spec: SpecSummary) => (spec.source === "github" ? spec.id : undefined);

  function trackerText(state: TrackerState): string {
    if (state.kind === "github") {
      if (!state.available && state.reason) return t("app.work.spec.trackerUnavailable", { reason: state.reason });
      return state.repo ? t("app.work.spec.tracker.github", { repo: state.repo }) : t("app.work.spec.tracker.githubGeneric");
    }
    if (state.kind === "local") return t("app.work.spec.tracker.local");
    return t("app.work.spec.tracker.none");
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
        selected = undefined;
        markdown = "";
        readError = "";
        readSeq += 1;
      }
      const seq = ++listSeq;
      listError = "";
      client.request<SpecListResult>({ type: "spec.list", cwd }).then(
        (r) => {
          if (seq !== listSeq) return;
          specs = r.specs;
          tracker = r.tracker;
          fallback = r.fallback;
          if (!selected || !r.specs.some((s) => specKey(s) === selected)) selected = r.specs[0] ? specKey(r.specs[0]) : undefined;
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = e.message;
        },
      );
    },
  );

  watch(
    () => [client, cwd, selected, reload, visible],
    () => {
      if (!visible || !cwd || !selected) return;
      const spec = specs?.find((s) => specKey(s) === selected);
      if (!spec) return;
      const seq = ++readSeq;
      reading = true;
      readError = "";
      const req =
        spec.source === "github"
          ? { type: "spec.read" as const, cwd, id: spec.id }
          : { type: "spec.read" as const, cwd, path: spec.path };
      client.request<SpecReadResult>(req).then(
        (r) => {
          if (seq !== readSeq) return;
          reading = false;
          markdown = r.markdown;
        },
        (e: Error) => {
          if (seq !== readSeq) return;
          reading = false;
          readError = e.message;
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

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="spec-panel">
  <div class="flex shrink-0 items-center gap-2 border-b px-3 py-2">
    <span class="text-sm font-medium">{t("app.work.spec.title")}</span>
    <span class="flex-1"></span>
    <Button size="xs" variant="ghost" onclick={bump} aria-label={t("app.work.refresh")} title={t("app.work.refresh")}>
      <RotateCwIcon class="size-3.5" aria-hidden="true" />
    </Button>
  </div>
  {#if tracker}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-muted-foreground text-xs" data-testid="spec-tracker">
      <span>{trackerText(tracker)}</span>
      {#if fallback}<span role="status">{t("app.work.spec.fallback")}</span>{/if}
    </div>
  {/if}
  <div class="flex min-h-0 flex-1">
    <nav class="flex w-44 shrink-0 flex-col overflow-auto border-r p-1" aria-label={t("app.work.spec.title")}>
      {#if listError}
        <p role="alert" class="p-2 text-destructive text-xs">{listError}</p>
      {:else if !specs}
        <p aria-live="polite" class="p-2 text-muted-foreground text-xs">{t("app.work.spec.loading")}</p>
      {:else if specs.length === 0}
        <p class="p-2 text-muted-foreground text-xs">{t("app.work.spec.empty")}</p>
      {:else}
        {#each specs as spec (specKey(spec))}
          <button
            type="button"
            class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${selected === specKey(spec) ? "bg-muted" : "hover:bg-muted/50"}`}
            aria-pressed={selected === specKey(spec)}
            onclick={() => (selected = specKey(spec))}
            data-testid="spec-row"
            data-spec-key={specKey(spec)}
            data-spec-source={spec.source}
            data-spec-path={specPath(spec)}
            data-spec-id={specId(spec)}
          >
            <span class="max-w-full truncate text-sm">{spec.title}</span>
            <span class="max-w-full truncate text-muted-foreground text-xs">{specSubtitle(spec)}</span>
          </button>
        {/each}
      {/if}
    </nav>
    <section class="min-h-0 min-w-0 flex-1 overflow-auto p-3" data-testid="spec-detail" aria-label={t("app.work.spec.title")}>
      {#if readError}
        <p role="alert" class="text-destructive text-xs">{readError}</p>
      {:else if reading}
        <p aria-live="polite" class="text-muted-foreground text-xs">{t("app.work.spec.reading")}</p>
      {:else if !selected}
        <p class="text-muted-foreground text-sm">{t("app.work.spec.select")}</p>
      {:else}
        <MessageResponse mode="static" tableMaxHeight={0} children={markdown} />
      {/if}
    </section>
  </div>
</div>
