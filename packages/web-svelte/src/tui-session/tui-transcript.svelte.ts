// The TUI Session's read-only transcript panel store (GH-7 plan §2.6): request/reply pages on the daemon's `tui.transcript`
// (the transcript file is the store), plus the merge rules for `transcript.changed`, older pages, forward (newer) pages
// and anchored jumps. The Turn navigator's compact full-session prompt list comes from `tui.transcriptPrompts` (prefix
// delta). No SDK session, no `session.subscribe`, no event feed: the panel only ever reads parts (C1/C2/C13).
import type { ContextUsage, Part, PromptAnchor, PromptIndexCursor, TuiTranscriptPromptsResult, TuiTranscriptResult } from "@agent-deck/protocol";
import { emptySession, inheritOrderLineage, type SessionView } from "@web/store.ts";
import {
  DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS,
  appendTranscriptNewerPage,
  commonPartPrefixLength,
  createTranscriptWindow,
  evictTranscriptWindow,
  mergeTranscriptNewestPage,
  prependTranscriptOlderPage,
  replaceTranscriptAnchorPage,
  resetTranscriptWindow,
  windowNewer,
  windowNewerTarget,
  windowOlder,
  windowParts,
  type TranscriptWindow,
} from "@web/transcript-window.ts";
import type { Client } from "@/files/terminal-panel.types.ts";

/** In-memory Transcript reading position kept across /tools or view remounts (never persisted). */
export type TranscriptScrollState = { anchor?: string; pinned: boolean };


type TranscriptRequest = { type: "tui.transcript"; sessionId: string; cwd?: string; before?: string; anchor?: string; after?: string };

export class TuiTranscript {
  /** Oldest first, deduped by id. Immutable `$state.raw` snapshot: merges preserve unchanged Part references. */
  parts = $state.raw<Part[]>([]);
  /** The oldest part id the client holds; `before` of the next older page, absent at the start. */
  older = $state<string | undefined>();
  /** Forward cursor (`after`) of the next newer page; absent when the loaded window reaches the newest part. */
  newer = $state<string | undefined>();
  title = $state<string | undefined>();
  /** The newest context-window usage the transcript reports (Codex token_count); undefined when none. */
  contextUsage = $state<ContextUsage>();
  error = $state<string | undefined>();
  loading = $state(false);
  loadingOlder = $state(false);
  loadingNewer = $state(false);
  /** The Turn navigator's full-session anchors, oldest first. */
  prompts = $state<PromptAnchor[]>([]);
  /** The session this store currently holds; a tick for another session resets it. */
  sessionId = $state<string>();
  /** Numeric loaded-parts budget (default 5,000, configurable by the caller). */
  readonly maxLoadedTranscriptParts: number;
  /** An external TUI row has no daemon record: the request names the row's cwd so the daemon can read the file. */
  private cwd?: string;
  private seq = 0;
  private promptSeq = 0;
  private promptEpoch: string | undefined;
  private promptTranscriptId: string | undefined;
  private promptBranchKey: string | undefined;
  /** Pure page/chunk window backing `parts`/`older`/`newer`. */
  private win: TranscriptWindow = createTranscriptWindow();
  /** The part id currently visible in the panel; eviction keeps its chunk and drops the farthest end. */
  private anchorId: string | undefined;

  constructor(o: { maxLoadedTranscriptParts?: number } = {}) {
    const max = o.maxLoadedTranscriptParts ?? DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS;
    this.maxLoadedTranscriptParts = Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_MAX_LOADED_TRANSCRIPT_PARTS;
  }

  /** Sets the viewport anchor part id used when the window is over budget (virtual timeline reports the top visible row). */
  setViewportAnchor(id: string | undefined): void {
    this.anchorId = id;
  }

  /** Applies a pure window snapshot to the reactive fields. */
  private applyWindow(win: TranscriptWindow): void {
    this.win = win;
    this.parts = windowParts(win);
    this.older = windowOlder(win);
    this.newer = windowNewer(win);
  }

  /** Evicts farthest page chunks until the loaded window fits the configured budget. */
  private trimToWindow(): void {
    if (this.parts.length <= this.maxLoadedTranscriptParts) return;
    const next = evictTranscriptWindow(this.win, { anchorId: this.anchorId, maxParts: this.maxLoadedTranscriptParts });
    if (next !== this.win) this.applyWindow(next);
  }

  /** A synthetic read-only view for the shared renderers: no daemon subscription, no actions. Memoized per `parts`
   *  snapshot and reused incrementally along the unchanged prefix (same order lineage) so derived `timeline(view)`
   *  entries keep their references. */
  private cachedView?: { parts: Part[]; view: SessionView };
  private fullView(parts: Part[]): SessionView {
    const view = emptySession();
    for (const part of parts) {
      view.parts.set(part.id, part);
      view.order.push(part.id);
    }
    return view;
  }
  get view(): SessionView {
    if (this.cachedView?.parts === this.parts) return this.cachedView.view;
    const prev = this.cachedView;
    const parts = this.parts;
    let view: SessionView;
    if (!prev) view = this.fullView(parts);
    else {
      const prevParts = prev.parts;
      const prevView = prev.view;
      const prefix = commonPartPrefixLength(prevParts, parts);
      const sameIds = parts.length === prevView.order.length && parts.every((p, i) => p.id === prevView.order[i]);
      if (sameIds) {
        const map = new Map(prevView.parts);
        let changed = false;
        for (const p of parts) {
          if (map.get(p.id) !== p) {
            map.set(p.id, p);
            changed = true;
          }
        }
        if (!changed) view = prevView;
        else {
          const base = emptySession();
          base.order = prevView.order;
          base.parts = map;
          view = base;
        }
      } else if (parts.length > prevParts.length && prefix === prevParts.length) {
        const order = [...prevView.order, ...parts.slice(prevParts.length).map((p) => p.id)];
        inheritOrderLineage(order, prevView.order);
        const map = new Map(prevView.parts);
        for (let i = prevParts.length; i < parts.length; i++) map.set(parts[i]!.id, parts[i]!);
        const base = emptySession();
        base.order = order;
        base.parts = map;
        view = base;
      } else if (parts.length < prevParts.length && prefix === parts.length) {
        const order = prevView.order.slice(0, parts.length);
        inheritOrderLineage(order, prevView.order);
        const map = new Map<string, Part>();
        for (const p of parts) map.set(p.id, p);
        const base = emptySession();
        base.order = order;
        base.parts = map;
        view = base;
      } else view = this.fullView(parts);
    }
    this.cachedView = { parts, view };
    return view;
  }

  /** The Claude Session ID of the loaded file (`TuiTranscriptResult.transcriptId`); a `/clear` changes it. */
  transcriptId = $state<string | undefined>();
  /** The non-linear branch key (`TuiTranscriptResult.branchKey`, Pi `/tree`); a change replaces the part set. */
  branchKey = $state<string | undefined>();

  reset(sessionId?: string): void {
    this.sessionId = sessionId;
    this.transcriptId = undefined;
    this.branchKey = undefined;
    this.win = createTranscriptWindow();
    this.anchorId = undefined;
    this.parts = [];
    this.older = undefined;
    this.newer = undefined;
    this.title = undefined;
    this.contextUsage = undefined;
    this.error = undefined;
    this.loading = false;
    this.loadingOlder = false;
    this.loadingNewer = false;
    this.prompts = [];
    this.promptEpoch = undefined;
    this.promptTranscriptId = undefined;
    this.promptBranchKey = undefined;
    this.seq++;
    this.promptSeq++;
  }

  /** Drops replies of requests still in flight (a hidden panel stops applying merges; the visible catch-up refetches). */
  cancelPending(): void {
    this.seq++;
    this.promptSeq++;
    this.loading = false;
    this.loadingOlder = false;
    this.loadingNewer = false;
  }

  private request(client: Client, o: { before?: string; anchor?: string; after?: string } = {}): Promise<TuiTranscriptResult> {
    const sessionId = this.sessionId ?? "";
    const msg: TranscriptRequest = {
      type: "tui.transcript",
      sessionId,
      ...(o.before !== undefined && { before: o.before }),
      ...(o.anchor !== undefined && { anchor: o.anchor }),
      ...(o.after !== undefined && { after: o.after }),
      ...(this.cwd !== undefined && { cwd: this.cwd }),
    };
    return client.request<TuiTranscriptResult>(msg as never);
  }

  /** The newest page; a transcript.changed refetch merges new ids without losing the pages the user already scrolled.
   *  A changed `transcriptId` (/clear) or a page that no longer touches what the client holds (the transcript grew past
   *  the page limit) resets to the newest page. While a detached anchor window has a `newer` cursor, live ticks leave
   *  the timeline where it is (the navigator prompts still refresh through loadPrompts). */
  async load(client: Client, sessionId: string, o: { merge?: boolean; cwd?: string } = {}): Promise<void> {
    if (!sessionId) return;
    if (this.sessionId !== sessionId) this.reset(sessionId);
    if (o.cwd !== undefined) this.cwd = o.cwd;
    if (o.merge === true && this.newer !== undefined) return;
    const seq = ++this.seq;
    this.loading = true;
    // A refetch supersedes an older/newer-page request in flight; their seq guards drop the response.
    this.loadingOlder = false;
    this.loadingNewer = false;
    this.error = undefined;
    try {
      const page = await this.request(client);
      if (seq !== this.seq) return;
      const idChanged = page.transcriptId !== undefined && this.transcriptId !== undefined && page.transcriptId !== this.transcriptId;
      const branchChanged = page.branchKey !== this.branchKey;
      const held = new Set(this.parts.map((p) => p.id));
      const overlaps = page.parts.some((p) => held.has(p.id));
      const fresh = idChanged || branchChanged || (o.merge === true && this.parts.length > 0 && page.parts.length > 0 && !overlaps);
      if (fresh || !o.merge || !this.parts.length) {
        this.anchorId = undefined;
        this.applyWindow(resetTranscriptWindow({ parts: page.parts, older: page.older }));
        this.title = page.title;
        this.contextUsage = page.contextUsage;
      } else {
        const next = mergeTranscriptNewestPage(this.win, { parts: page.parts, older: page.older });
        if (next !== this.win) this.applyWindow(next);
        // Keep the oldest id the client already knows: pagination continues from there.
        if (page.title !== undefined) this.title = page.title;
        if (page.contextUsage !== undefined) this.contextUsage = page.contextUsage;
      }
      this.trimToWindow();
      this.transcriptId = page.transcriptId ?? this.transcriptId;
      this.branchKey = page.branchKey;
    } catch (e) {
      if (seq !== this.seq) return;
      this.error = (e as Error).message;
    } finally {
      if (seq === this.seq) this.loading = false;
    }
  }

  /** Loads the page starting at an anchor (Turn navigator jump) and replaces the window with it. Returns false when
   *  the request failed (the previous window stays, the error shows). */
  async loadAnchor(client: Client, anchorId: string, o: { cwd?: string } = {}): Promise<boolean> {
    if (o.cwd !== undefined) this.cwd = o.cwd;
    if (!this.sessionId) return false;
    const seq = ++this.seq;
    this.loading = true;
    this.loadingOlder = false;
    this.loadingNewer = false;
    this.error = undefined;
    try {
      const page = await this.request(client, { anchor: anchorId });
      if (seq !== this.seq) return false;
      this.anchorId = anchorId;
      this.applyWindow(replaceTranscriptAnchorPage({ parts: page.parts, older: page.older, newer: page.newer }));
      this.trimToWindow();
      if (page.title !== undefined) this.title = page.title;
      if (page.contextUsage !== undefined) this.contextUsage = page.contextUsage;
      this.transcriptId = page.transcriptId ?? this.transcriptId;
      this.branchKey = page.branchKey;
      return true;
    } catch (e) {
      if (seq !== this.seq) return false;
      this.error = (e as Error).message;
      return false;
    } finally {
      if (seq === this.seq) this.loading = false;
    }
  }

  /** Appends the next newer page from the `newer` cursor; a branch/conversation change resets to that page. When the
   *  newest pages were evicted without an opaque cursor, reloads them from the recorded anchor part id. */
  async newerPage(client: Client): Promise<void> {
    const target = windowNewerTarget(this.win);
    if (!this.sessionId || !target || this.loadingNewer) return;
    const seq = ++this.seq;
    this.loadingOlder = false;
    this.loadingNewer = true;
    this.error = undefined;
    try {
      const page = await this.request(client, target.kind === "anchor" ? { anchor: target.anchor } : { after: target.cursor });
      if (seq !== this.seq) return;
      const idChanged = page.transcriptId !== undefined && this.transcriptId !== undefined && page.transcriptId !== this.transcriptId;
      const branchChanged = page.branchKey !== this.branchKey;
      if (idChanged || branchChanged) {
        this.anchorId = undefined;
        this.applyWindow(replaceTranscriptAnchorPage({ parts: page.parts, older: page.older, newer: page.newer }));
        this.title = page.title;
        this.contextUsage = page.contextUsage;
        this.transcriptId = page.transcriptId ?? this.transcriptId;
        this.branchKey = page.branchKey;
      } else {
        const next = appendTranscriptNewerPage(this.win, { parts: page.parts, older: page.older, newer: page.newer });
        if (next !== this.win) this.applyWindow(next);
        if (page.title !== undefined) this.title = page.title;
        if (page.contextUsage !== undefined) this.contextUsage = page.contextUsage;
      }
      this.trimToWindow();
    } catch (e) {
      if (seq !== this.seq) return;
      this.error = (e as Error).message;
    } finally {
      if (seq === this.seq) this.loadingNewer = false;
    }
  }

  /** Reloads the newest page and resumes live following (Turn navigator "Jump to latest"). */
  async jumpLatest(client: Client): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.newer = undefined;
    this.win = { ...this.win, newerAnchor: undefined };
    await this.load(client, sessionId, { merge: false });
  }

  /** One older page, prepended; `older` moves to its oldest part (absent when the start is reached). */
  async olderPage(client: Client): Promise<void> {
    if (!this.sessionId || !this.older || this.loadingOlder) return;
    const seq = ++this.seq;
    this.loadingOlder = true;
    this.loadingNewer = false;
    try {
      const page = await this.request(client, { before: this.older });
      if (seq !== this.seq) return;
      // The conversation or branch changed while paging (/clear, Pi /tree): start over from the new page.
      if (
        (page.transcriptId !== undefined && this.transcriptId !== undefined && page.transcriptId !== this.transcriptId) ||
        page.branchKey !== this.branchKey
      ) {
        this.anchorId = undefined;
        this.applyWindow(replaceTranscriptAnchorPage({ parts: page.parts, older: page.older, newer: page.newer }));
        this.trimToWindow();
        this.title = page.title;
        this.contextUsage = page.contextUsage;
        if (page.transcriptId !== undefined) this.transcriptId = page.transcriptId;
        this.branchKey = page.branchKey;
        return;
      }
      const next = prependTranscriptOlderPage(this.win, { parts: page.parts, older: page.older });
      if (next !== this.win) this.applyWindow(next);
      if (page.title !== undefined) this.title = page.title;
      if (page.contextUsage !== undefined) this.contextUsage = page.contextUsage;
      if (!page.parts.length) this.older = undefined; // a stale `before`: stop asking
      this.trimToWindow();
    } catch (e) {
      if (seq === this.seq) this.error = (e as Error).message;
    } finally {
      if (seq === this.seq) this.loadingOlder = false;
    }
  }

  /** Refreshes the Turn navigator prompt anchors with a prefix delta (full reset on a new conversation/branch). */
  async loadPrompts(client: Client, sessionId: string, o: { cwd?: string } = {}): Promise<void> {
    if (!sessionId) return;
    if (this.sessionId !== sessionId) return;
    const my = ++this.promptSeq;
    const known: PromptIndexCursor | undefined =
      this.promptEpoch !== undefined
        ? {
            ...(this.promptTranscriptId !== undefined && { transcriptId: this.promptTranscriptId }),
            ...(this.promptBranchKey !== undefined && { branchKey: this.promptBranchKey }),
            epoch: this.promptEpoch,
            count: this.prompts.length,
            lastId: this.prompts.at(-1)?.id ?? "",
          }
        : undefined;
    try {
      const res = await client.request<TuiTranscriptPromptsResult>({
        type: "tui.transcriptPrompts",
        sessionId,
        ...(o.cwd !== undefined && { cwd: o.cwd }),
        ...(known !== undefined && { known }),
      } as never);
      if (my !== this.promptSeq) return;
      if (res.reset || res.prompts !== undefined) {
        this.prompts = res.prompts ?? [];
      } else {
        const next = this.prompts.slice();
        for (const item of res.updated ?? []) {
          const at = next.findIndex((p) => p.id === item.id);
          if (at >= 0) next[at] = item;
          else next.push(item);
        }
        for (const item of res.added ?? []) {
          const at = next.findIndex((p) => p.id === item.id);
          if (at >= 0) next[at] = item;
          else next.push(item);
        }
        this.prompts = next;
      }
      this.promptEpoch = res.epoch;
      this.promptTranscriptId = res.transcriptId;
      this.promptBranchKey = res.branchKey;
    } catch {
      // A prompt-index failure never breaks the Transcript timeline; the previous anchors stay.
    }
  }
}
