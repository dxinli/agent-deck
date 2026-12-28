<script lang="ts">
  // Spec pane: GitHub Spec issues (when the project uses the GitHub tracker) and `.scratch/<feature>/spec.md`;
  // skills own spec, ticket and artifact content (docs/adr/0016-skills-own-spec-tickets-artifacts.md).
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import type { SpecListResult, SpecReadResult, SpecSummary, TrackerState } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { inDir } from "@web/paths.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import { trackerText, workErrorText } from "./work-display.ts";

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
          if (!selected || !r.specs.some((s) => specView(s, cwd).key === selected)) {
            selected = r.specs[0] ? specView(r.specs[0], cwd).key : undefined;
          }
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = workErrorText(e as RequestError, "app.work.spec.listFailed");
        },
      );
    },
  );

  watch(
    () => [client, cwd, selected, reload, visible],
    () => {
      if (!visible || !cwd || !selected) return;
      const spec = specs?.find((s) => specView(s, cwd).key === selected);
      if (!spec) return;
      const view = specView(spec, cwd);
      const seq = ++readSeq;
      reading = true;
      readError = "";
      client.request<SpecReadResult>(view.read).then(
        (r) => {
          if (seq !== readSeq) return;
          reading = false;
          markdown = r.markdown;
        },
        (e: Error) => {
          if (seq !== readSeq) return;
          reading = false;
          readError = workErrorText(e as RequestError, "app.work.spec.readFailed");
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
        {#each specs as spec (specView(spec, cwd).key)}
          {@const view = specView(spec, cwd)}
          <button
            type="button"
            class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${selected === view.key ? "bg-muted" : "hover:bg-muted/50"}`}
            aria-pressed={selected === view.key}
            onclick={() => (selected = view.key)}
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
