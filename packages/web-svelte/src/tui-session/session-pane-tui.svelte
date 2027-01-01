<script lang="ts">
  import type { ContextUsage, PermissionCard, SessionInfo, TuiAttachResult, TuiContextResult, TuiImageResult } from "@agent-deck/protocol";
  import { tuiTerminalId } from "@agent-deck/protocol";
  import { gapReason } from "@web/cli-capabilities.ts";
  import type { ConnectionStatus } from "@web/client.ts";
  import type { ActionTarget, SessionAction } from "@web/session-action.ts";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { createResizeThrottle, validSize } from "@web/resize-throttle.ts";
  import { DEFAULT_TRANSCRIPT_REFRESH_COALESCE_MS } from "@web/transcript-window.ts";
  import { decodeTuiOutput } from "@web/tui-output.ts";
  import { sendInputParts } from "@web/terminal-panel-model.ts";
  import TerminalView, { type TerminalController } from "@/lib/terminal-view.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import type { Key } from "@web/i18n.ts";
  import PermissionCardView from "./permission-card.svelte";
  import SessionPaneTuiTranscript from "./session-pane-tui-transcript.svelte";
  import SessionPaneTuiHeader from "./session-pane-tui-header.svelte";
  import TuiMobileKeys from "./tui-mobile-keys.svelte";
  import type { TranscriptScrollState } from "./tui-transcript.svelte.ts";

  /** One TUI Session's pane (DESIGN sections 3/11): the shared xterm view with the TUI wire callbacks. The
   *  Attach PTY is addressed as tui:<sessionId>; replay and live frames are base64, decoded before xterm.write
   *  (raw bytes are not UTF-8, C8). Input and resize go out only from this focused tab (focusedOnly, C4).
   *  M2 adds the display-only permission banner and the read-only transcript side panel; neither enters the
   *  terminal path (C1/C2/C13). */
  interface Props {
    id: string;
    s: SessionInfo;
    client: Client;
    status: ConnectionStatus;
    /** app.conn.connectionEpoch: every real socket open re-attaches, even when `status` stayed "connected". */
    connectionEpoch?: number;
    /** app.conn.tuiStates[s.id]: the state, activity, hook health and the attached overlay (fed by tui.state broadcasts). */
    tuiState: { state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown"; hookTrust?: "pending"; error?: string } | undefined;
    /** The row title (the first human prompt once the transcript names it). */
    title?: string;
    /** app.conn.tuiCards[s.id]: the display-only permission card. */
    card?: PermissionCard;
    /** app.conn.transcriptTicks[s.id]: a transcript.changed refetch trigger. */
    transcriptTick?: number;
    /** The focused split: only the focused pane sends input/resize (C4). */
    active: boolean;
    /** On screen; defaults to `active`. A split's other pane is visible without being focused (R12). */
    visible?: boolean;
    /** Whether this tab may attach now (false for hidden tabs after a /tools round trip until first visible). */
    attachEnabled?: boolean;
    /** Controlled view mode from the workspace slice; omitted: component-local state. */
    mode?: "tui" | "transcript";
    onModeChange?: (mode: "tui" | "transcript") => void;
    /** Saved Transcript reading position for this Session (in-memory slice). */
    transcriptScroll?: TranscriptScrollState;
    onTranscriptScroll?: (state: TranscriptScrollState) => void;
    /** Uploads a pasted/dropped file and answers its local path (the pane types it, or asks the daemon to attach it). */
    onUpload?: (file: File) => Promise<string>;
    /** The header's session menu action (lifecycle only; absent on an external row). */
    onHeaderAction?: (a: SessionAction) => void;
    /** Below lg: opens the full-screen Pane sheet from the Session header. */
    onPanes?: () => void;
  }
  let { id, s, client, status, connectionEpoch, tuiState, title, card, transcriptTick = 0, active, visible, attachEnabled = true, mode, onModeChange, transcriptScroll, onTranscriptScroll, onUpload, onHeaderAction, onPanes }: Props = $props();
  const termId = $derived(s.terminalId || tuiTerminalId(s.id));
  /** A terminal CLI outside agent-deck runs this conversation: no attachable PTY here, only the read-only transcript. */
  const external = $derived(!!s.external);
  const continueSupported = $derived(s.capabilities?.continueInTui?.supported !== false);
  /** The header's `...` menu: lifecycle only (the surface hides Rename and Copy session ID). A live `tui.state` wins over
   *  the row's list state: a restart's idle frame arrives before the list refresh, so Closed clears at once. */
  const exited = $derived(tuiState ? tuiState.state === "exited" : s.state === "exited");
  const headerTarget = $derived<ActionTarget>({
    title: title ?? s.cwd.split("/").pop() ?? s.id,
    exited,
    external,
  });
  /** A5: an exited session has no runtime; the pane shows the exited header + Resume bar and never attaches. */
  const running = $derived(!external && !exited);
  const onScreen = $derived(visible ?? active);
  let error = $state<string | undefined>();
  /** Two mutually exclusive views: the interactive terminal or the full read-only Transcript. The terminal stays
   *  mounted (hidden keepalive) in Transcript mode: no detach/dispose; Input/resize/focus/overlays gate on it being shown. */
  let localMode = $state<"tui" | "transcript">("tui");
  const viewMode = $derived(mode ?? localMode);
  const changeMode = (next: "tui" | "transcript") => {
    if (mode !== undefined) onModeChange?.(next);
    else localMode = next;
  };
  /** The Transcript's own context usage (when the CLI reports it only through the transcript) lifted to the Session header. */
  let transcriptContextUsage = $state<ContextUsage | undefined>();
  /** The latest context usage shared by the header and Transcript panel. Queried (tui.context) only while this pane is
   *  on screen, connected and the CLI's capability table offers a session-scoped context query (Codex); Claude Sessions
   *  and older daemons send no extra request. Hidden tabs never query. */
  let contextUsage = $state<ContextUsage>();
  /** false after a daemon that advertises the query rejects tui.context (unknown_type), or an older daemon has no flag. */
  let contextSupported = $state(true);
  const contextQuery = $derived(s.capabilities?.contextMeter?.contextMeterQuery === true);
  const CONTEXT_COALESCE_MS = DEFAULT_TRANSCRIPT_REFRESH_COALESCE_MS;
  let contextFor = "";
  let contextSeq = 0;
  let contextGen = 0;
  let contextTimer: ReturnType<typeof setTimeout> | undefined;
  let contextQueued = false;
  let contextInFlight = false;
  let contextDirty = false;
  let contextEligible = false;
  let contextCwd = "";
  let contextClient: Client | undefined;
  const clearContextTimer = () => {
    if (contextTimer !== undefined) {
      clearTimeout(contextTimer);
      contextTimer = undefined;
    }
  };
  const cancelContext = () => {
    clearContextTimer();
    contextQueued = false;
    contextInFlight = false;
    contextDirty = false;
    contextEligible = false;
    contextGen++;
    contextSeq++;
  };
  const runContext = () => {
    contextTimer = undefined;
    if (!contextEligible || contextInFlight || !contextClient || !contextFor) return;
    contextDirty = false;
    contextInFlight = true;
    const gen = ++contextGen;
    const seq = ++contextSeq;
    const sid = contextFor;
    const cwd = contextCwd;
    contextClient.request<TuiContextResult>({ type: "tui.context", sessionId: sid, cwd }).then(
      (r) => {
        if (seq !== contextSeq || contextFor !== sid) return;
        contextUsage = r?.contextUsage;
      },
      (e: Error & { code?: string }) => {
        if (seq !== contextSeq || contextFor !== sid) return;
        if (e.code === "unknown_type") {
          contextSupported = false;
          contextEligible = false;
        }
      },
    ).finally(() => {
      if (gen !== contextGen) return;
      contextInFlight = false;
      if (contextDirty && contextEligible) scheduleContext(0);
    });
  };
  const scheduleContext = (delayMs: number) => {
    contextDirty = true;
    if (!contextEligible || contextInFlight) return;
    if (delayMs <= 0) {
      if (contextQueued) return;
      clearContextTimer();
      contextQueued = true;
      queueMicrotask(() => {
        contextQueued = false;
        if (!contextEligible || contextInFlight) return;
        if (contextDirty) runContext();
      });
      return;
    }
    if (contextTimer !== undefined || contextQueued) return;
    contextTimer = setTimeout(() => {
      contextTimer = undefined;
      if (!contextEligible || contextInFlight) return;
      if (contextDirty) runContext();
    }, delayMs);
  };
  let contextLast = { shown: false, connected: false, epoch: undefined as number | undefined, tick: 0, cwd: "", query: false, client: undefined as Client | undefined };
  $effect(() => {
    const sid = s.id;
    const shown = onScreen;
    const connected = status === "connected";
    const query = contextQuery;
    const epoch = connectionEpoch;
    const tickNow = transcriptTick;
    const cwd = s.cwd;
    void client;
    if (contextFor !== sid) {
      contextFor = sid;
      contextUsage = undefined;
      cancelContext();
      contextLast = { shown, connected, epoch, tick: tickNow, cwd, query, client };
      contextCwd = cwd;
      contextClient = client;
      contextEligible = query && shown && connected && contextSupported && !!sid;
      if (contextEligible) scheduleContext(0);
      return;
    }
    const immediate =
      shown !== contextLast.shown ||
      connected !== contextLast.connected ||
      epoch !== contextLast.epoch ||
      cwd !== contextLast.cwd ||
      query !== contextLast.query ||
      client !== contextLast.client;
    const tickChanged = tickNow !== contextLast.tick;
    contextLast = { shown, connected, epoch, tick: tickNow, cwd, query, client };
    contextCwd = cwd;
    contextClient = client;
    contextEligible = query && shown && connected && contextSupported && !!sid;
    if (!contextEligible) {
      cancelContext();
      return;
    }
    if (immediate) scheduleContext(0);
    else if (tickChanged) scheduleContext(CONTEXT_COALESCE_MS);
  });
  $effect(() => () => cancelContext());
  // Attach/replay lifecycle (reconnect, exited→live restart, attached true→false fallback) is owned by TerminalView's
  // pure session controller: this pane only hands it the semantic signals (`enabled`, `sessionState`, `attached`).
  const attach = () =>
    client.request<TuiAttachResult>({ type: "tui.attach", sessionId: s.id }).then(
      (r) => ((error = undefined), r),
      (e: Error) => {
        if (e.message !== "disconnected") error = e.message;
        throw e; // the view keeps its (empty) screen; a reconnect attaches again
      },
    );
  // base64 on the wire (raw pane bytes are not UTF-8): the bytes go to xterm.write as they are. A string would be
  // read as UTF-16 code points, turning CJK/emoji into Latin-1 garbage (C8).
  const replay = (scrollback: string) => decodeTuiOutput(scrollback);
  const subscribeOutput = (listener: (data: string | Uint8Array) => void, onReset?: () => void) =>
    client.onTerminal((m) => {
      if (m.type !== "terminal.output" || m.terminalId !== termId) return;
      if (m.reset) return void onReset?.();
      listener(decodeTuiOutput(m.data));
    }, termId);
  /** Another view resized the pane: live frames are laid out for that grid, so this xterm follows it. */
  const subscribeGeometry = (listener: (cols: number, rows: number) => void) =>
    client.onTerminal((m) => {
      if (m.type !== "terminal.geometry" || m.terminalId !== termId) return;
      listener(m.cols, m.rows);
    }, termId);
  /** `[Image #N]` hover preview: the daemon answers the image of this marker occurrence (turn order) of this session;
   *  any failure: no preview. */
  const imageSrc = (n: number, occurrence?: number) =>
    client
      .request<TuiImageResult>({ type: "tui.image", sessionId: s.id, n, ...(occurrence !== undefined && { occurrence }) })
      .then((r) => r.url, () => undefined);
  /** Image paste is a capability: a CLI whose table lacks it gets neither `[Image #N]` previews nor pasted/dropped files. */
  const imagePasteGap = $derived(gapReason(s.capabilities, "imagePaste"));
  /** The capability says the daemon validates/formats the uploaded image (`tui.imagePaste`); absent: legacy path typing. */
  const daemonImageAttach = $derived(s.capabilities?.imagePaste?.daemonImageAttach === true);
  const onImagePreview = $derived(imagePasteGap ? undefined : imageSrc);
  /** A hook-reported error (Pi extension image attachment failure) shares the header's inline error line. */
  const headerError = $derived(error ?? tuiState?.error);
  const sendInput = (data: string) => {
    void sendInputParts(data, (part) => client.request({ type: "terminal.input", terminalId: termId, data: part })).then(
      () => (error = undefined),
      (e: Error) => e.message !== "disconnected" && (error = e.message),
    );
  };
  /** A3/R14: a pasted or dropped file is uploaded (the existing upload path), then either the daemon attaches the
   *  uploaded path for this CLI (`tui.imagePaste`: validate/format, writing nothing on failure) or, on an older daemon
   *  without it, its LOCAL PATH is typed into the terminal input as a file reference. The screen is never parsed (C2): the
   *  path is the browser's own data. */
  const attachFiles = async (files: File[]) => {
    if (imagePasteGap) return; // GH-54: a CLI without image paste takes no pasted/dropped files
    if (!onUpload || !files.length || !running || status !== "connected") return;
    for (const file of files) {
      try {
        const path = await onUpload(file);
        if (daemonImageAttach) {
          await client.request({ type: "tui.imagePaste", sessionId: s.id, path });
          error = undefined;
        } else sendInput(`${path} `);
      } catch (e) {
        error = (e as Error).message;
      }
    }
  };
  const filesOf = (dt: DataTransfer | null) => {
    if (!dt) return [];
    const files = dt.files ? Array.from(dt.files) : [];
    if (files.length) return files;
    // Some browsers expose a copied image only as a clipboard item, not a file.
    return dt.items
      ? Array.from(dt.items)
          .filter((i) => i.kind === "file")
          .map((i) => i.getAsFile())
          .filter((f): f is File => !!f)
      : [];
  };
  /** Capture phase: xterm's own paste listener on its textarea stops propagation (text-only paste), so a bubble-phase
   *  handler on this wrapper never sees a paste from inside the terminal. A text-only paste stays xterm's own. */
  const onpaste = (e: ClipboardEvent) => {
    const files = filesOf(e.clipboardData);
    if (!files.length) return; // a text paste stays xterm's own (bracketed paste)
    e.preventDefault();
    e.stopPropagation();
    void attachFiles(files);
  };
  const ondragover = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  };
  const ondrop = (e: DragEvent) => {
    const files = filesOf(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    void attachFiles(files);
  };
  // C4 / A7 step 2: one size source per session and one send per 50 ms window; the last size of a storm wins. The
  // view already gates on `active`; the throttle re-checks it at send time and a hidden tab cancels a queued size.
  const resizeThrottle = createResizeThrottle((cols, rows) => {
    if (status !== "connected") return;
    client.request({ type: "terminal.resize", terminalId: termId, cols, rows }).catch(() => {});
  });
  const sendResize = (cols: number, rows: number) => {
    if (!active || status !== "connected" || !validSize(cols, rows)) return void resizeThrottle.cancel();
    resizeThrottle.send(cols, rows);
  };
  $effect(() => {
    if (!active) resizeThrottle.cancel();
  });
  $effect(() => () => resizeThrottle.cancel());
  // M3 (C4): the phone key bar is the same input path (terminal.input on the tui: id), and only the focused tab sends.
  // The Ctrl latch turns the next typed letter into its control byte inside the shared xterm view.
  let ctrlLatched = $state(false);
  let termApi = $state<TerminalController>();
  const sendKey = (seq: string) => {
    if (!active || viewMode !== "tui" || status !== "connected") return;
    sendInput(seq);
  };
</script>

{#snippet actionButton(label: string, action: SessionAction, testId: string)}
  <button
    type="button"
    class="shrink-0 rounded-md border bg-background px-3 py-1 text-sm font-medium transition-colors hover:bg-muted"
    data-testid={testId}
    onclick={() => onHeaderAction?.(action)}>{label}</button>
{/snippet}

<SessionPaneTuiHeader
  session={s}
  {title}
  state={tuiState?.state}
  hooks={tuiState?.hooks}
  hookTrust={tuiState?.hookTrust}
  error={headerError}
  mode={viewMode}
  onModeChange={external ? undefined : changeMode}
  target={headerTarget}
  onAction={onHeaderAction}
  {external}
  contextUsage={contextSupported ? (contextUsage ?? transcriptContextUsage) : transcriptContextUsage}
  {onPanes}
/>

<PermissionCardView card={card} />

{#if !external && exited}
  <!-- A closed session is a state of the tab, not a dead tab: the last screen stays readable and Resume is one explicit
       click away (the same lifecycle action as the header's `...` menu). -->
  <div class="flex shrink-0 items-center gap-3 border-b bg-muted/40 px-4 py-2" data-testid="tui-closed-bar">
    <p class="min-w-0 flex-1 text-sm text-muted-foreground" data-testid="tui-closed-notice">{t("tui.closed")}</p>
    {@render actionButton(t("sidebar.action.restart"), "restart", "tui-resume")}
  </div>
{/if}

{#if external}
  <div class="flex min-h-0 flex-1 flex-col" data-testid="tui-external">
    {#if exited && continueSupported}
      <!-- The outside terminal has exited: the conversation is free, so Resume adopts it into an agent-deck TUI Session
           (an external row has no record to restart; this is the same action as the sidebar menu's Resume). -->
      <div class="flex shrink-0 items-center gap-3 border-b bg-muted/40 px-4 py-2" data-testid="tui-external-exited">
        <p class="min-w-0 flex-1 text-sm text-muted-foreground" data-testid="tui-external-exited-notice">{t("tui.externalExited")}</p>
        {@render actionButton(t("sidebar.action.restart"), "restart", "tui-continue")}
      </div>
    {:else if exited}
      <p class="shrink-0 border-b bg-muted/40 px-3 py-2 text-sm text-muted-foreground" data-testid="tui-external-readonly-notice">{t("tui.externalReadOnly", { cli: t(`tui.cli.${s.cli ?? "claude"}` as Key) })}</p>
    {:else}
      <p class="shrink-0 border-b bg-muted/40 px-3 py-2 text-sm text-muted-foreground" data-testid="tui-external-notice">{t("tui.externalNotice")}</p>
    {/if}
    <div class="min-h-0 flex-1">
      <SessionPaneTuiTranscript
        {client}
        sessionId={s.id}
        tick={transcriptTick}
        cwd={s.cwd}
        poll={external}
        visible={onScreen}
        {contextUsage}
        onContextUsage={(u) => (transcriptContextUsage = u)}
        savedScroll={transcriptScroll}
        onScrollStateChange={onTranscriptScroll}
      />
    </div>
  </div>
{:else}
  <div class:hidden={viewMode === "transcript"} class="relative flex min-h-0 flex-1">
    <div class="flex min-w-0 flex-1 flex-col" role="presentation" onpastecapture={onpaste} {ondragover} {ondrop}>
      <TerminalView
        {status}
        {connectionEpoch}
        viewKey={s.id}
        title={s.cwd}
        cwd={s.cwd}
        active={!!active && viewMode === "tui"}
        visible={onScreen && viewMode === "tui"}
        enabled={running && attachEnabled}
        focusShell={{ current: true }}
        focusTick={0}
        attached={tuiState?.attached}
        sessionState={tuiState?.state}
        focusedOnly={true}
        mirrorOutput={true}
        attach={attach}
        subscribeOutput={subscribeOutput}
        subscribeGeometry={subscribeGeometry}
        replay={replay}
        input={sendInput}
        resize={sendResize}
        detach={() => client.request({ type: "tui.detach", sessionId: s.id }).catch(() => {})}
        bind:controller={termApi}
        explicitKeyboard
        ctrlLatched={ctrlLatched}
        onCtrlConsumed={() => (ctrlLatched = false)}
        shiftEnterNewline
        imageSrc={onImagePreview}
      />
      {#if tuiState?.state !== "exited"}
        <TuiMobileKeys
          onKey={sendKey}
          hasSelection={() => termApi?.hasSelection() ?? false}
          copySelection={() => termApi?.copySelection()}
          onKeyboard={() => termApi?.toggleKeyboard()}
          ctrl={ctrlLatched}
          onCtrl={(on) => (ctrlLatched = on)}
        />
      {/if}
    </div>
  </div>
  {#if viewMode === "transcript"}
    <div class="flex min-h-0 flex-1 flex-col" data-testid="tui-transcript-mode">
      <SessionPaneTuiTranscript
        {client}
        sessionId={s.id}
        tick={transcriptTick}
        cwd={s.cwd}
        poll={external}
        visible={onScreen && viewMode === "transcript"}
        {contextUsage}
        onContextUsage={(u) => (transcriptContextUsage = u)}
        savedScroll={transcriptScroll}
        onScrollStateChange={onTranscriptScroll}
      />
    </div>
  {/if}
{/if}
