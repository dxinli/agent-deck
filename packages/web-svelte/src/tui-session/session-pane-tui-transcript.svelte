<script lang="ts">
  import type { ContextUsage, TuiTranscriptMediaResult } from "@agent-deck/protocol";
  import { tick as nextTick } from "svelte";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { MediaContext } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import ContextGroup from "@/transcript/tool-card-context-group.svelte";
  import PartView from "@/transcript/timeline-part-view.svelte";
  import { resultOf, timelineKey } from "@/transcript/timeline.ts";
  import VirtualTimeline from "@/transcript/virtual-timeline.svelte";
  import { timeline, type TimelineItem } from "@web/store.ts";
  import TurnNavigator from "./turn-navigator.svelte";
  import { TuiTranscript } from "./tui-transcript.svelte.ts";

  /** The read-only Transcript view of a TUI Session (GH-7 plan §2.6, DESIGN §9): request/reply pages from the
   *  transcript file, the images of human prompts inside their messages, the shared timeline renderers and the Turn
   *  navigator. It has no composer, no permission buttons and no SDK subscription: the terminal owns the conversation
   *  (C1/C13). `tick` is the transcript.changed counter; a change refetches and merges (or refreshes the navigator
   *  while a detached anchor window is shown). */
  interface Props {
    client: Client;
    sessionId: string;
    /** `app.conn.transcriptTicks[sessionId]`; 0 before the first change. */
    tick: number;
    /** An external TUI row: the daemon reads the transcript from this cwd (no record). */
    cwd?: string;
    /** The pane's shared latest context usage (tui.context), so the header and this view show the same value; when
     *  absent (an older daemon without tui.context), the Transcript's own usage stays the source. */
    contextUsage?: ContextUsage;
    /** Reports the Transcript's own context usage up to the Session header (the separate Transcript header is gone). */
    onContextUsage?: (usage: ContextUsage | undefined) => void;
  }
  let { client, sessionId, tick, cwd, contextUsage, onContextUsage }: Props = $props();
  const store = new TuiTranscript();
  const view = $derived(store.view);
  const items = $derived(timeline(view));
  /** The newest context window usage a CLI reported (shared with the header; the store covers an older daemon's page). */
  const context = $derived(contextUsage ?? store.contextUsage);
  $effect(() => {
    const usage = context;
    onContextUsage?.(usage);
  });
  $effect(() => () => onContextUsage?.(undefined));
  // Images a transcript page left out (large prompt images, Read screenshots) load on demand from the transcript file.
  MediaContext.set((partId, index) =>
    client
      .request<TuiTranscriptMediaResult>({ type: "tui.transcriptMedia", sessionId, partId, index, ...(cwd !== undefined && { cwd }) })
      .then((r) => ({ url: r.url, bytes: r.size })),
  );
  // Load on mount and on every transcript.changed; a tick after the first merges (the user may have scrolled up).
  let loadedKey = "";
  $effect(() => {
    const key = `${sessionId}:${tick}`;
    if (key === loadedKey) return;
    loadedKey = key;
    void store.load(client, sessionId, { merge: tick > 0, cwd });
    void store.loadPrompts(client, sessionId, { cwd });
  });
  /** An external row has no agent-deck record, so the daemon polls no transcript for it: refresh the newest page and
   *  the navigator while the terminal keeps writing (a reader scrolled up stays where it is). */
  const EXTERNAL_POLL_MS = 3000;
  $effect(() => {
    if (cwd === undefined) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || store.loading || store.loadingOlder || store.loadingNewer) return;
      void store.load(client, sessionId, { merge: true, cwd });
      void store.loadPrompts(client, sessionId, { cwd });
    }, EXTERNAL_POLL_MS);
    return () => clearInterval(timer);
  });

  let reveal = $state<{ key: string } | undefined>();
  let highlightId = $state<string | undefined>();
  let activeAnchorId = $state<string | undefined>();
  let endSeq = $state(0);
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const flash = (id: string) => {
    highlightId = id;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (highlightId === id) highlightId = undefined;
    }, 1400);
  };
  $effect(() => () => clearTimeout(flashTimer));
  const markerKeys = $derived(new Set(store.prompts.map((p) => p.id)));

  const jumpTo = async (id: string, keyboard: boolean) => {
    activeAnchorId = id;
    if (!store.parts.some((p) => p.id === id)) {
      const ok = await store.loadAnchor(client, id);
      if (!ok) return;
    }
    reveal = { key: id };
    flash(id);
    if (keyboard) {
      void nextTick().then(() => {
        const row = document.querySelector<HTMLElement>(`[data-testid="tui-transcript-panel"] [data-key="${CSS.escape(id)}"]`);
        row?.focus({ preventScroll: true });
      });
    }
  };
  const jumpLatest = async () => {
    await store.jumpLatest(client);
    endSeq += 1;
  };
</script>

{#snippet renderRow(item: TimelineItem)}
  {#if item.kind === "part"}
    <PartView part={item.part} {view} />
  {:else}
    <ContextGroup calls={item.calls} result={(c) => resultOf(view, c)} />
  {/if}
{/snippet}

<div class="relative flex h-full min-h-0 flex-1" data-testid="tui-transcript-panel">
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    {#if !store.parts.length}
      <p class="p-4 text-xs text-muted-foreground" data-testid="tui-transcript-unavailable">
        {store.loading ? t("tui.transcript.loading") : t("tui.transcript.unavailable")}
      </p>
    {:else}
      {#if store.error}
        <p class="px-3 py-1 text-xs text-destructive" data-testid="tui-transcript-error">{t("tui.transcript.unavailable")}</p>
      {/if}
      <!-- A flex column: VirtualTimeline fills this box and scrolls inside it. As a plain block it grew to the
           transcript's full height (14k px), so nothing scrolled and the newest messages were unreachable. -->
      <div class="flex min-h-0 flex-1 flex-col">
        <VirtualTimeline
          {items}
          itemKey={timelineKey}
          renderItem={renderRow}
          onReachTop={store.older ? () => void store.olderPage(client) : undefined}
          loadingOlder={store.loadingOlder}
          onReachBottom={store.newer !== undefined ? () => void store.newerPage(client) : undefined}
          loadingNewer={store.loadingNewer}
          {markerKeys}
          onActiveMarker={(k) => (activeAnchorId = k)}
          highlightKey={highlightId}
          {reveal}
          hasNewer={store.newer !== undefined}
          onJumpLatest={() => void jumpLatest()}
          {endSeq}
        />
      </div>
    {/if}
    {#if store.error && !store.parts.length}
      <p class="px-3 py-1 text-xs text-destructive" data-testid="tui-transcript-error">{t("tui.transcript.unavailable")}</p>
    {/if}
  </div>
  {#if store.prompts.length > 0}
    <TurnNavigator anchors={store.prompts} activeId={activeAnchorId} onJump={(id, keyboard) => void jumpTo(id, keyboard)} />
  {/if}
</div>
