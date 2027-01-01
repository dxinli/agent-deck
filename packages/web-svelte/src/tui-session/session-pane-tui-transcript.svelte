<script lang="ts">
  import type { ContextUsage, TuiTranscriptMediaResult } from "@agent-deck/protocol";
  import { tick as nextTick, untrack } from "svelte";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { MediaContext, TranscriptSessionContext } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import ContextGroup from "@/transcript/tool-card-context-group.svelte";
  import PartView from "@/transcript/timeline-part-view.svelte";
  import { resultOf, timelineKey } from "@/transcript/timeline.ts";
  import VirtualTimeline from "@/transcript/virtual-timeline.svelte";
  import { timeline, type TimelineItem } from "@web/store.ts";
  import { DEFAULT_TRANSCRIPT_REFRESH_COALESCE_MS } from "@web/transcript-window.ts";
  import TurnNavigator from "./turn-navigator.svelte";
  import { TuiTranscript, type TranscriptScrollState } from "./tui-transcript.svelte.ts";

  /** The read-only Transcript view of a TUI Session (GH-7 plan §2.6, DESIGN §9): request/reply pages from the
   *  transcript file, the images of human prompts inside their messages, the shared timeline renderers and the Turn
   *  navigator. It has no composer, no permission buttons and no SDK subscription: the terminal owns the conversation
   *  (C1/C13). `tick` is the transcript.changed counter; a visible change coalesces into one ≤100 ms round of
   *  `tui.transcript` + `tui.transcriptPrompts` (in-flight deduped, stale replies dropped); a hidden panel only records
   *  dirty and catches up immediately once on becoming visible. */
  interface Props {
    client: Client;
    sessionId: string;
    /** `app.conn.transcriptTicks[sessionId]`; 0 before the first change. */
    tick: number;
    /** An external TUI row: the daemon reads the transcript from this cwd (no record). */
    cwd?: string;
    /** External terminal conversation: poll the transcript file every 3 s while pane and document are visible. */
    poll?: boolean;
    /** Whether the panel is actually visible (tab shown and the Transcript view active). Hidden: dirty marker only. */
    visible?: boolean;
    /** The pane's shared latest context usage (tui.context), so the header and this view show the same value; when
     *  absent (an older daemon without tui.context), the Transcript's own usage stays the source. */
    contextUsage?: ContextUsage;
    /** Reports the Transcript's own context usage up to the Session header (the separate Transcript header is gone). */
    onContextUsage?: (usage: ContextUsage | undefined) => void;
    /** Saved reading position for this Session (in-memory workspace slice); restored once on mount/session change. */
    savedScroll?: TranscriptScrollState;
    /** Saves the reading position (top visible anchor + bottom-follow state). */
    onScrollStateChange?: (state: TranscriptScrollState) => void;
  }
  let { client, sessionId, tick, cwd, poll = false, visible = true, contextUsage, onContextUsage, savedScroll, onScrollStateChange }: Props = $props();
  TranscriptSessionContext.set({
    get current() {
      return sessionId;
    },
  });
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

  const COALESCE_MS = DEFAULT_TRANSCRIPT_REFRESH_COALESCE_MS;
  let docVisible = $state<boolean>(typeof document === "undefined" ? true : document.visibilityState === "visible");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  let inFlight: Promise<void> | undefined;
  let inFlightGen = 0;
  let roundAgain = false;
  let dirty = true;
  let loadedSession = "";
  let restoreTarget = $state<{ key: string; pinned: false } | undefined>();
  let pendingRestore: TranscriptScrollState | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const cancelRound = () => {
    clearTimer();
    queued = false;
    inFlightGen++;
    inFlight = undefined;
    roundAgain = false;
    store.cancelPending();
  };
  /** Reloads the saved anchored page through the existing anchor path; a stale/invalid anchor falls back to the newest page. */
  const restoreAnchored = async (cl: Client, session: string, anchor: string, cwdNow?: string): Promise<void> => {
    // Set the restore target before the anchored page's parts can mount the timeline (each tab stays unpinned).
    restoreTarget = { key: anchor, pinned: false };
    let ok = false;
    try {
      ok = await store.loadAnchor(cl, anchor, { cwd: cwdNow });
    } catch {
      ok = false;
    }
    if (ok && store.parts.some((p) => p.id === anchor)) return;
    // A stale/invalid anchor falls back to the newest page with bottom-follow semantics.
    restoreTarget = undefined;
    await store.load(cl, session, { merge: false, cwd: cwdNow });
  };
  const runRound = () => {
    timer = undefined;
    if (!visible || !sessionId) return;
    dirty = false;
    const mySession = sessionId;
    const myTick = tick;
    const myCwd = cwd;
    const myClient = client;
    const gen = ++inFlightGen;
    const restore = pendingRestore;
    pendingRestore = undefined;
    const load =
      restore && restore.pinned === false && restore.anchor
        ? restoreAnchored(myClient, mySession, restore.anchor, myCwd)
        : store.load(myClient, mySession, { merge: myTick > 0, cwd: myCwd });
    const prompts = store.loadPrompts(myClient, mySession, { cwd: myCwd });
    inFlight = Promise.all([load, prompts])
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (inFlightGen !== gen) return;
        inFlight = undefined;
        if (roundAgain) {
          roundAgain = false;
          if (visible) scheduleRound(0);
        }
      });
  };
  const scheduleRound = (delayMs: number) => {
    if (!visible) {
      dirty = true;
      return;
    }
    if (inFlight) {
      dirty = true;
      roundAgain = true;
      return;
    }
    if (delayMs <= 0) {
      if (!dirty || queued) return;
      clearTimer();
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!visible || !sessionId) return;
        if (inFlight) {
          dirty = true;
          roundAgain = true;
          return;
        }
        runRound();
      });
      return;
    }
    if (timer !== undefined || queued) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!visible || !sessionId) return;
      if (inFlight) {
        dirty = true;
        roundAgain = true;
        return;
      }
      runRound();
    }, delayMs);
  };

  // Session, visibility and tick changes: hidden only marks dirty; becoming visible immediately catches up once;
  // visible tick changes coalesce into one ≤100 ms window.
  let lastVisible = false;
  let lastTick = 0;
  let lastCwd: string | undefined;
  $effect(() => {
    const sid = sessionId;
    const shown = visible && (!poll || docVisible);
    const tickNow = tick;
    const cwdNow = cwd;
    void client;
    if (sid !== loadedSession) {
      loadedSession = sid;
      cancelRound();
      store.reset(sid);
      restoreTarget = undefined;
      const saved = untrack(() => savedScroll);
      pendingRestore = saved && saved.pinned === false && saved.anchor ? { anchor: saved.anchor, pinned: false } : undefined;
      lastVisible = shown;
      lastTick = tickNow;
      lastCwd = cwdNow;
      dirty = true;
      if (shown) scheduleRound(0);
      return;
    }
    const visibilityChanged = shown !== lastVisible;
    const tickChanged = tickNow !== lastTick;
    const cwdChanged = cwdNow !== lastCwd;
    lastVisible = shown;
    lastTick = tickNow;
    lastCwd = cwdNow;
    if (!shown) {
      if (visibilityChanged || tickChanged || cwdChanged) dirty = true;
      if (visibilityChanged) cancelRound();
      return;
    }
    if (visibilityChanged || cwdChanged) {
      dirty = true;
      scheduleRound(0);
      return;
    }
    if (tickChanged) {
      dirty = true;
      scheduleRound(COALESCE_MS);
    }
  });
  $effect(() => () => cancelRound());

  /** An external row has no agent-deck record, so the daemon polls no transcript for it: refresh the newest page and
   *  the navigator while the terminal keeps writing (a reader scrolled up stays where it is). Paused while the pane
   *  or the document is hidden; returning visible immediately fetches once and restarts one single interval. */
  const EXTERNAL_POLL_MS = 3000;
  $effect(() => {
    if (!poll || typeof document === "undefined") return;
    const sync = () => (docVisible = document.visibilityState === "visible");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  });
  $effect(() => {
    if (!poll) return;
    const shown = visible;
    const doc = docVisible;
    const sid = sessionId;
    const cl = client;
    if (!shown || !doc) return;
    dirty = true;
    scheduleRound(0);
    const pollTimer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (store.loading || store.loadingOlder || store.loadingNewer) return;
      void store.load(cl, sid, { merge: true, cwd });
      void store.loadPrompts(cl, sid, { cwd });
    }, EXTERNAL_POLL_MS);
    return () => clearInterval(pollTimer);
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
          onViewportAnchor={(k) => store.setViewportAnchor(k)}
          onScrollStateChange={(state) => onScrollStateChange?.({ ...(state.anchor !== undefined && { anchor: state.anchor }), pinned: state.pinned })}
          restore={restoreTarget}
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
