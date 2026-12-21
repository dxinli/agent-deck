<script lang="ts">
  import type { TuiTranscriptMediaResult } from "@claude-ui/protocol";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { MediaContext } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import ImageStrip from "@/transcript/images.svelte";
  import ContextGroup from "@/transcript/tool-card-context-group.svelte";
  import PartView from "@/transcript/timeline-part-view.svelte";
  import { resultOf } from "@/transcript/timeline.ts";
  import { timelineKey } from "@/transcript/timeline.ts";
  import VirtualTimeline from "@/transcript/virtual-timeline.svelte";
  import { full, RING_C, RING_R, ringOffset } from "@web/context-meter-logic.ts";
  import { timeline, type TimelineItem } from "@web/store.ts";
  import { TuiTranscript } from "./tui-transcript.svelte.ts";

  /** The read-only Transcript side panel of a TUI Session (GH-7 plan §2.6, DESIGN §9): request/reply pages from the
   *  transcript file, the images of human prompts, and the shared timeline renderers. It has no composer, no permission
   *  buttons and no SDK subscription: the terminal owns the conversation (C1/C13). `tick` is the transcript.changed counter;
   *  a change refetches and merges. On a phone it overlays the terminal (the parent positions it). */
  interface Props {
    client: Client;
    sessionId: string;
    /** `app.conn.transcriptTicks[sessionId]`; 0 before the first change. */
    tick: number;
    /** An external TUI row: the daemon reads the transcript from this cwd (no record). */
    cwd?: string;
  }
  let { client, sessionId, tick, cwd }: Props = $props();
  const store = new TuiTranscript();
  const view = $derived(store.view);
  const imageItems = $derived(store.imageItems);
  /** The newest context window usage a CLI reported in the transcript (Codex `token_count`), if any. */
  const context = $derived(store.contextUsage);
  // Images a transcript page left out (large prompt images, Read screenshots) load on demand from the transcript file.
  MediaContext.set((partId, index) =>
    client
      .request<TuiTranscriptMediaResult>({ type: "tui.transcriptMedia", sessionId, partId, index, ...(cwd !== undefined && { cwd }) })
      .then((r) => r.url),
  );
  // Load on mount and on every transcript.changed; a tick after the first merges (the user may have scrolled up).
  let loadedKey = "";
  $effect(() => {
    const key = `${sessionId}:${tick}`;
    if (key === loadedKey) return;
    loadedKey = key;
    void store.load(client, sessionId, { merge: tick > 0, cwd });
  });
  /** An external row has no claude-ui record, so the daemon polls no transcript for it: refresh the newest page while
   *  the terminal keeps writing (the panel follows the bottom; a reader scrolled up stays where they are). */
  const EXTERNAL_POLL_MS = 3000;
  $effect(() => {
    if (cwd === undefined) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || store.loading || store.loadingOlder) return;
      void store.load(client, sessionId, { merge: true, cwd });
    }, EXTERNAL_POLL_MS);
    return () => clearInterval(timer);
  });
</script>

{#snippet renderRow(item: TimelineItem)}
  {#if item.kind === "part"}
    <PartView part={item.part} {view} />
  {:else}
    <ContextGroup calls={item.calls} result={(c) => resultOf(view, c)} />
  {/if}
{/snippet}

<aside class="flex h-full min-h-0 flex-col border-l bg-background" data-testid="tui-transcript-panel">
  <header class="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-sm">
    <span class="font-medium">{t("tui.transcript")}</span>
    {#if store.title}
      <span class="min-w-0 truncate text-muted-foreground" title={store.title} data-testid="tui-transcript-title">{store.title}</span>
    {/if}
    {#if context}
      <span
        class="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
        data-testid="context-meter"
        data-percent={context.percentage}
        title={t("tui.contextMeter.title", { used: full.format(context.totalTokens), max: full.format(context.maxTokens), percent: context.percentage })}
        aria-label={t("tui.contextMeter.title", { used: full.format(context.totalTokens), max: full.format(context.maxTokens), percent: context.percentage })}>
        <svg viewBox="0 0 16 16" class="-rotate-90 size-4" aria-hidden="true">
          <circle cx="8" cy="8" r={RING_R} fill="none" stroke="var(--faint)" stroke-width="1.5" />
          <circle cx="8" cy="8" r={RING_R} fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray={RING_C} stroke-dashoffset={ringOffset(context.percentage)} />
        </svg>
        <span>{t("tui.contextMeter.label", { percent: context.percentage })}</span>
      </span>
    {/if}
    <span class="{context ? '' : 'ml-auto '}text-xs text-muted-foreground" data-testid="tui-transcript-count">{store.parts.length}</span>
  </header>
  <div class="flex min-h-0 flex-1 flex-col">
    {#if !store.parts.length}
      <p class="p-4 text-xs text-muted-foreground" data-testid="tui-transcript-unavailable">
        {store.loading ? t("tui.transcript.loading") : t("tui.transcript.unavailable")}
      </p>
    {:else}
      {#if imageItems.length}
        <div class="shrink-0 border-b px-3 py-2" data-testid="tui-transcript-images">
          <ImageStrip images={imageItems.map((i) => i.src)} sources={imageItems.map(({ partId, index }) => ({ partId, index }))} />
        </div>
      {/if}
      {#if store.error}
        <p class="px-3 py-1 text-xs text-destructive" data-testid="tui-transcript-error">{t("tui.transcript.unavailable")}</p>
      {/if}
      <!-- A flex column: VirtualTimeline fills this box and scrolls inside it. As a plain block it grew to the
           transcript's full height (14k px), so nothing scrolled and the newest messages were unreachable. -->
      <div class="flex min-h-0 flex-1 flex-col">
        <VirtualTimeline
          items={timeline(view)}
          itemKey={timelineKey}
          renderItem={renderRow}
          onReachTop={store.older ? () => void store.olderPage(client) : undefined}
          loadingOlder={store.loadingOlder}
        />
      </div>
    {/if}
  </div>
</aside>
