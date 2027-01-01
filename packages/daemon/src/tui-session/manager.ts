// The TUI Session manager (DESIGN sections 3/5): the tmux adapter, the persisted registry (<stateDir>/tui-sessions.json),
// the in-memory records (running and exited) and the startup reconcile. M0: one session end-to-end (create → attach →
// input/resize → replay). M1: the registry is the source of truth for which sessions exist; `start()` reconciles tmux
// reality once, never blocking `listen`, and never attaching or resuming (A1 step 4); `restart()` starts an exited
// session again from transcript reality (Q4/Q5); a 30 s drift poll re-reconciles a `/clear` inside the TUI.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CliName, PromptIndexCursor, ServerMessage, SessionListItem, SessionState, TuiContextResult, TuiTranscriptPromptsResult, TuiTranscriptResult, WorkflowRunMeta } from "@agent-deck/protocol";
import { TUI_PROMPT_RULE, TUI_TRANSCRIPT_PARTS_MAX, isValidTuiPrompt, tuiTerminalId, workflowSessionInfo } from "@agent-deck/protocol";
import { createTuiRuntime, type TuiRuntime } from "./runtime.ts";
import { createAttachSubscriptions } from "./attach-subscriptions.ts";
import type { IPty } from "node-pty";
import { createTmuxAdapter, tmuxMissingMessage, type TmuxAdapter, type TmuxAdapterOptions } from "./tmux.ts";
import { ensureFifo, fifoPath, makeFifo, type FifoSource } from "./fifo.ts";
import { TUI_RING_BUFFER_BYTES, TuiRingBuffer } from "./ring-buffer.ts";
import { renderScreenSnapshot } from "./screen-snapshot.ts";
import { createRegistry, metaOf, PREVIOUS_CLI_SESSION_IDS_MAX, type TuiMeta } from "./registry.ts";
import { cliKey, createKeyedMutex, tuiKey } from "./keyed-mutex.ts";
import { createDismissedConversations } from "./dismissed.ts";
import { decide, tmuxNameOf, type PaneInfo } from "./reconcile.ts";
import type { CliAdapter, CliHookInstallation, CliHookState, CliResumeTarget, CliTranscriptInfo, CliTranscriptProbe } from "../cli/adapter.ts";
import { hookIdleAtPrompt, hookIdleFallback, hookSettleIdle, hookTurnRunning } from "../tui-hooks/state.ts";
import { attachModeOf, outwardStateOf, phaseFromPersistedState, transitionLifecycle, type LifecyclePhase } from "./lifecycle.ts";
import { tuiLog, tuiWarn } from "../tui-log.ts";
import type { MediaLocator } from "../media.ts";

/** One manager failure as the wire sees it (dispatch answers it via r.fail). */
export type TuiManagerFailure = { code: string; message: string };

export type CreateTuiSession = { cwd: string; name: string; /** The CLI adapter id for the new Session (default from the manager/server resolver). */ cli?: CliName; resume?: "new" | "last"; /** Resume this CLI Session ID's conversation into the new TUI Session. */ resumeSessionId?: string; /** Optional initial prompt typed into the terminal after CLI readiness (never as a launch arg). */ prompt?: string };

/** One subscriber of a session's Live Output (its connection is the drop/replay unit). */
export type TuiListener = {
  onOutput: (data: string) => void;
  /** The one reset frame of a paused slow listener (`terminal.output` with `data: ""`, `reset: true`). */
  onReset?: () => void;
  backlog?: () => number;
  onResize?: (cols: number, rows: number) => void;
  detach?: () => void;
};

/** One session's Live Output ring cap (ADR-0007): configurable per manager, 1 MiB default. */
export type TuiManagerOptions = TmuxAdapterOptions & {
  /** The tmux socket's directory: also the FIFO's and the registry's (an isolated instance gets an isolated state, Q3). */
  stateDir: string;
  /** The Claude adapter shorthand (kept for single-CLI tests): registered under its id beside `clis`. */
  cli?: CliAdapter;
  /** The adapter registry keyed by adapter id (map or list); every CLI the daemon supports. */
  clis?: Partial<Record<CliName, CliAdapter>> | readonly CliAdapter[];
  /** The CLI a new Session uses when the request names none (a fixed id or a cwd resolver, e.g. the Project override). */
  defaultCli?: CliName | ((cwd: string) => CliName);
  /** Transcript/discovery poll interval (default 1 s; tests shorten it). */
  transcriptPollMs?: number;
  allowed?: (path: unknown) => string | undefined;
  broadcast?: (m: ServerMessage) => void;
  /** Each running session's cwd is a project, so its row lists in session.list (R15). */
  addProject?: (cwd: string) => void;
  ringBytes?: number;
  /** How long a freshly started pane may report `running` with no prompt of its own before it counts as waiting (default
   *  10 s; tests shorten it). Only the fallback for a CLI without the Notification hook. */
  idleAfterMs?: number;
  /** The /clear drift poll interval (default 30 s; tests shorten it). */
  driftMs?: number;
  /** How often to check whether a CLI's own retention cleanup removed a transcript (default 5 min; tests shorten it):
   *  dismissed conversations and exited records without a transcript are then dropped. */
  housekeepingMs?: number;
  now?: () => number;
  /** Runtime seams (tests): the Attach PTY spawn, the master write, and the FIFO source factory. */
  spawnPty?: (file: string, args: string[], opts: Record<string, unknown>) => IPty;
  writeMaster?: (fd: number, chunk: Buffer) => number;
  makeSource?: (path: string) => FifoSource;
  /** M2: the loopback base URL (`http://127.0.0.1:<port>`); undefined before `listen` or when hooks are off. */
  hookBase?: () => string | undefined;
  /** M2: the per-session settings folder (default `<stateDir>/settings`). */
  hooksDir?: string;
  /** The daemon uploads parent (`<parent>/<sessionId>/u-XXXXXX/<file>`): the only folder `tui.imagePaste` accepts from (C9). */
  uploadRoot?: string;
  /** M2: the no-accepted-hook health window (default 20 s; tests shorten it). */
  hookHealthMs?: number;
  /** M2: the display-only permission card's TTL (default 5 s, matching the CLI's PermissionRequest HTTP timeout). */
  cardTtlMs?: number;
  /** How long a turn must run before its CLI's own `idle` status may end it (default 2 s; tests shorten it). The CLI
   *  writes `busy` a moment after the prompt, so an earlier read would race that write. */
  cliIdleGraceMs?: number;
  /** Slow-listener bufferedAmount threshold (default 4 MiB, ADR-0052 §4). */
  listenerBacklogBytes?: number;
  /** Byte budget of output held while an attach snapshot is captured (default 4 MiB). */
  heldMaxBytes?: number;
  /** Minimum interval between reset frames for one listener (default 1 s). */
  resetMinIntervalMs?: number;
  /** Retry delay after `input_backlog` while delivering a pending prompt (default 1 s; tests shorten it). */
  promptRetryMs?: number;
  /** ADR-0046: Session state/workflow transition notifications for the Workflow monitor (never blocks the manager). */
  onSessionEvent?: (e: { sessionId: string; cwd: string; kind: "state" | "exited" | "deleted" | "workflow" }) => void;
};

/** The registry row the protocol export merges into session.list: a TUI Session owns its conversation. */
export type TuiSessionRow = SessionListItem & { cliSessionId: string };

/** The manager's view of one TUI Session: its persisted fields plus this run's runtime state. */
export type TuiRecord = {
  sessionId: string;
  /** The CLI that owns this Session; fixed at creation. */
  cli: CliName;
  cliSessionId: string;
  /** Earlier CLI conversations switched away from in-process (`/clear`, `/new`, `/fork`, `/resume`); their transcripts
   *  stay on disk but are not listed as separate External rows. */
  previousCliSessionIds?: string[];
  name: string;
  cwd: string;
  createdAt: number;
  /** Explicit lifecycle phase (ADR-0051 §2): the single source for outward state and attach decisions. */
  phase: LifecyclePhase;
  exitCode?: number;
  exitedAt?: number;
  /** A Missing-cwd Session's chosen target directory waiting for the CLI to actually start the conversation (Pi's
   *  native Continue / Fork / Cancel prompt): the record's cwd moves only on the SessionStart hook; Cancel leaves it. */
  pendingRelocation?: { cwd: string; oldDefaultName: string };
  /** M2: the persisted per-session hook token (the loopback credential; never sent to a client). */
  hookToken?: string;
  /** Absent for an exited record (nothing runs; attach is session_not_found). */
  runtime?: TuiRuntime;
  listeners: Map<object, TuiListener>;
  poll?: NodeJS.Timeout;
  /** Single-flight guard for the 500 ms pane exit poll: a tick skips while the previous round's `inspect` is in flight. */
  pollInFlight?: object;
  /** Single-flight guard for this record's 1 s transcript/discovery/idle round: ticks skip until it settles. */
  transcriptPollInFlight?: object;
  /** Consecutive polls that saw a dead pane whose exit status was not readable yet (a signal-killed pane never reports one). */
  deadNoCode?: number;
  /** M2 runtime base state (`running`/`needs_input`/`idle`) and its one display-only card; never persisted. */
  live: CliHookState;
  /** M2 hook channel health for this pane (not the persisted session state). */
  hooks: "ok" | "degraded" | "unknown";
  /** GH-83: the adapter reports hooks installed but awaiting the CLI's first-run trust (read-only; never trusted here). */
  hookTrust?: "pending";
  /** A running CLI restored from the registry at daemon startup: its hooks were configured when the CLI started, so an
   *  idle pane must not be marked degraded just because no hook arrives within the startup health window. */
  restored?: boolean;
  /** M2: the timer that marks the channel degraded when no hook arrives while the runtime starts. */
  hookHealthTimer?: NodeJS.Timeout;
  /** The one-shot that drops a freshly started session to idle when its CLI announced no prompt (fallback for an older
   *  CLI with no Notification hook): a session sitting at its input line must not spin in the sidebar. */
  idleTimer?: NodeJS.Timeout;
  /** M2: the 5 s permission card TTL. */
  cardTimer?: NodeJS.Timeout;
  /** M2: the validated transcript path a hook reported (runtime only; /clear changes it). */
  transcriptPath?: string;
  /** The adapter's conversation-store snapshot at launch (late CLI Session ID discovery). */
  discoverSnapshot?: unknown;
  /** M2: the transcript stamp at the last change broadcast. */
  transcriptStamp?: string;
  /** The last joint title fingerprint (transcript stamp + adapter title-source stamp) a title read ran for. */
  titleFingerprint?: string;
  /** A transcript appeared or changed since this runtime started (the CLI has had a prompt/turn). */
  transcriptActivity?: boolean;
  /** M2: the last transcript.changed broadcast (rate limit). */
  transcriptAt?: number;
  /** M2: the 250 ms debounced transcript check after a hook. */
  transcriptTimer?: NodeJS.Timeout;
  /** Hook-path transcript.changed coalescing timer (one trailing frame per 50 ms window). */
  transcriptChangeTimer?: NodeJS.Timeout;
  /** M2: the last derived title was applied (or the default was reset by /clear). */
  titleAdopted?: boolean;
  /** When the current turn started (a prompt, or a tool of a turn not yet seen): the CLI's own `idle` status may end it
   *  only after the grace, never before the CLI had time to write `busy`. */
  turnStartedAt?: number;
  /** The pane's own CLI pid (`pane_pid`): its holder file `~/.claude/sessions/<pid>.json` is the turn-status read. Read
   *  once, refreshed at a reconnect. */
  panePid?: number;
  /** M3: the operator named this session; the name beats every Transcript-derived title (adoption never overrides it). */
  userTitle?: true;
  /** The ≤5 s grace timer after a real SessionEnd (exitPending -> exited via `markExited`). */
  hookExitTimer?: NodeJS.Timeout;
  /** ADR-0046: the CLI accepted a startup readiness signal (SessionStart); a pending `tui.create` prompt waits for it. */
  ready?: boolean;
  /** ADR-0046: a `tui.create` prompt waiting for CLI readiness / an idle prompt; runtime only. */
  pendingPrompt?: string;
  promptRetryTimer?: NodeJS.Timeout;
  /** ADR-0046: persisted Workflow run metadata (on the Session record; restored with the registry). */
  workflow?: WorkflowRunMeta;
  /** Event-invalidated `existsSync` result for the transcript row flag (no TTL; refreshed by hooks/checks/reads). */
  transcriptExists?: { file: string; exists: boolean };
  /** The last `tui.state` frame actually broadcast: urgent fields change immediately; only activity changes coalesce. */
  sentState?: { state: SessionState; attached: boolean; hooks: "ok" | "degraded" | "unknown"; hookTrust?: "pending"; error?: string; activity?: string };
  /** Pending ≤100 ms trailing activity-only `tui.state` frame (cleared on an immediate state change, exit, delete and close). */
  stateTimer?: NodeJS.Timeout;
};

export type TuiManager = {
  /** Creates a TUI session in `cwd` (the area has already gated the path with `allowed`). */
  create(o: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** Subscribes `owner`'s listener and captures the pane's current screen for replay (falling back to the ring
   *  snapshot); a gone session is session_not_found. Output produced while the snapshot is captured is held and must be
   *  released with `flush()` after the caller sent the snapshot. `cols`/`rows` are the pane geometry of the snapshot and
   *  of the live frames that follow. */
  attach(sessionId: string, owner: object, l: TuiListener): Promise<{ scrollback: string; cols: number; rows: number; flush: () => void } | TuiManagerFailure>;
  detach(sessionId: string, owner: object): void;
  detachAll(owner: object): void;
  /** The input/resize seam of a `tui:` terminal id (area-terminal routes into it, Q1). */
  terminal(id: string): { sessionId: string; write(data: string): "unknown_terminal" | "input_backlog" | "write_failed" | undefined; resize(cols: number, rows: number): void } | undefined;
  /** The protocol-export rows (Q6): every record, stopped ones included (exited maps to the idle row state). */
  list(): TuiSessionRow[];
  /** Every CLI conversation owned by a TUI Session: current plus replaced conversations of each record. */
  conversationIds(): Set<string>;
  /** Conversations hidden by Delete: the single list omits them and they cannot be adopted again. */
  dismissedConversationIds(): ReadonlySet<string>;
  /**
   * M2: one accepted hook payload, synchronously (no fs, no await: the CLI waits on the permission path). Returns
   * `not_found` for an unknown session and `unauthorized` for a bad token; any internal throw after the token check is
   * caught and still answers `ok` (a valid hook can never fail the TUI, C6). State/card frames are broadcast from here;
   * transcript/title work is scheduled, never awaited.
   */
  hook(sessionId: string, token: string, payload: unknown): "ok" | "not_found" | "unauthorized";
  /** M2: the read-only transcript page; fails `session_not_found` / `bad_request` like the wire. */
  transcript(sessionId: string, o?: { before?: string; anchor?: string; after?: string; limit?: number }, cwd?: string): Promise<TuiTranscriptResult | TuiManagerFailure>;
  /** The Turn navigator's full-session prompt anchor index (prefix delta from the reader cache). */
  prompts(sessionId: string, known?: PromptIndexCursor, cwd?: string): Promise<TuiTranscriptPromptsResult | TuiManagerFailure>;
  /** The newest context window usage of one Session's conversation from the adapter reader's cache; fails `session_not_found`
   *  for an unknown record (and an external row without `cwd`); empty when the CLI reports no usage. */
  context(sessionId: string, cwd?: string): Promise<TuiContextResult | TuiManagerFailure>;
  /** One transcript image a page omitted (partId + payload index); errors: `session_not_found`, `bad_request`, `not_found`.
   *  `locator` names the read-only JSONL source for on-demand media reads after issuance. */
  transcriptMedia(sessionId: string, partId: string, index: number, cwd?: string): Promise<{ mime: string; base64: string; locator?: MediaLocator } | TuiManagerFailure>;
  /** Re-reads one transcript media payload from a locator issued earlier (`transcriptMedia`); read-only, undefined when the
   *  transcript file or part is gone (CLI rotation/delete). */
  transcriptMediaAt?(locator: MediaLocator): Promise<{ mime: string; base64: string } | undefined>;
  /** The pasted image file of a record's Claude Session (`[Image #N]`): `<base>/<slug>/<cliSessionId>/images/<N>.<ext>`,
   *  its canonical path and its images folder. Errors: `session_not_found`, `bad_request` (n), `not_found`. */
  image(sessionId: string, n: number, occurrence?: number): { path: string; root: string } | TuiManagerFailure;
  /** Attaches an uploaded image to a running Session's prompt through its CLI adapter (`tui.imagePaste`): the path must
   *  be inside this Session's uploads folder (C9), the adapter validates/formats it, then the manager writes it to the
   *  Attach PTY (C3). Any failure returns before writing, leaving the prompt text unchanged. Errors: `session_not_found`,
   *  `bad_request`, `path_not_allowed`, `not_running`, adapter errors (`image_unsupported`), `pty_write_failed`,
   *  `input_backlog`. */
  attachImage(sessionId: string, path: string): TuiManagerFailure | undefined;
  /** M2: after `listen`, re-inject every record's settings with the real port and sweep orphan files. */
  hooksReady(): void;
  /** The cwd a stored session runs in (the area's `isRemoving` gate on restart); undefined when unknown. */
  sessionCwd(sessionId: string): string | undefined;
  /** The startup reconcile (ADR-0002): idempotent, non-blocking, never attaches or resumes. */
  start(): Promise<void>;
  /** Resolves when the reconcile has applied and broadcast (test seam). */
  readonly ready: Promise<void>;
  /** Starts an exited session again in a new tmux session (same Session ID); resume from transcript reality, or `fresh`.
   *  Without `fresh`, no transcript is `no_transcript` (the row stays exited): Resume never starts a new conversation. */
  /** Restarts an exited session. `cwd` is the chosen target directory for a Missing-cwd Session (validated inside
   *  the roots; ignored when the recorded cwd still exists). */
  restart(sessionId: string, o?: { fresh?: boolean; cwd?: string }): Promise<{ session: SessionListItem; resumed: boolean } | TuiManagerFailure>;
  /** Closes a running session (R1/R15): kills tmux, stops the runtime, keeps the row/record as exited (restartable, C5).
   *  `not_running` for an already exited session; the record stays when the tmux kill fails. */
  closeSession(sessionId: string): Promise<{ session: SessionListItem } | TuiManagerFailure>;
  /** M3: a user title (1..200 characters, trimmed) that wins over the Transcript's; persisted as `userTitle`. */
  rename(sessionId: string, name: string): TuiManagerFailure | undefined;
  /** ADR-0046: types a follow-up Workflow action prompt into an existing running Session's terminal (plus Enter) only
   *  when the CLI is ready and sits idle at its prompt; never during running/needs_input/startup/trust or an exited Session.
   *  Errors: `bad_request`, `session_not_found`, `not_running`, `session_not_idle`, `input_backlog`, `pty_write_failed`. */
  sendPrompt(sessionId: string, prompt: string): TuiManagerFailure | undefined;
  /** ADR-0046: sets/replaces or clears a Session's persisted Workflow run metadata (false: unknown Session). */
  setWorkflow(sessionId: string, workflow: WorkflowRunMeta | undefined): boolean;
  /** ADR-0046: every Session record carrying Workflow run metadata (running and exited), for the monitor/restart rebuild. */
  workflowRuns(): { sessionId: string; cwd: string; workflow: WorkflowRunMeta }[];
  /** Delete: kills tmux/removes a TUI record, or hides an external conversation; both dismiss the CLI conversation ids
   *  (the single list hides them and adoption refuses them) until the CLI's own cleanup removes the transcript. The
   *  Transcript is never touched (C5). */
  delete(sessionId: string): Promise<TuiManagerFailure | undefined>;
  /** Test seam: one FIFO chunk of a live session (the poller's path in production). */
  onFifoChunk(sessionId: string, chunk: Buffer): void;
  /** Never kills tmux (C3): stops the pollers, the FIFO readers and the Attach PTYs, saves the registry. */
  close(): void;
  /** Every process's own exit (main.ts's `process.on("exit")`): kills the Attach PTYs only, never tmux, no I/O beyond saving. */
  closeProcess(): void;
  readonly adapter: TmuxAdapter;
};

const STATE_POLL_MS = 500;
/** Pure activity-summary updates are coalesced into one trailing frame within this window (urgent state changes are immediate). */
const STATE_ACTIVITY_COALESCE_MS = 100;
/** Hook-path transcript.changed invalidation coalescing window (ADR-0053 §5). */
const TRANSCRIPT_CHANGED_COALESCE_MS = 50;
/** The /clear drift poll (plan Q5): a poll, not a watcher; 30 s is inside one manual A7 step. */
const DRIFT_MS = 30_000;
/** How often the CLI's own retention cleanup is observed (transcripts gone -> drop dismissals and exited records). */
const HOUSEKEEPING_MS = 5 * 60_000;

export function createTuiManager(o: TuiManagerOptions): TuiManager {
  const adapter = createTmuxAdapter(o);
  const adapters = new Map<CliName, CliAdapter>();
  if (Array.isArray(o.clis)) for (const a of o.clis) adapters.set(a.id, a);
  else if (o.clis) for (const a of Object.values(o.clis)) if (a) adapters.set(a.id, a);
  if (o.cli) adapters.set(o.cli.id, o.cli);
  if (!adapters.size) throw new Error("createTuiManager needs at least one CLI adapter (cli or clis)");
  const defaultAdapter = [...adapters.values()][0]!;
  const fallbackCli = o.defaultCli ?? (o.cli && !o.clis ? o.cli.id : defaultAdapter.id);
  const resolveDefaultCli = (cwd: string): CliName => (typeof fallbackCli === "function" ? fallbackCli(cwd) : fallbackCli);
  const adapterOf = (cli: CliName): CliAdapter => adapters.get(cli) ?? defaultAdapter;
  const registry = createRegistry({ file: `${o.stateDir}/tui-sessions.json`, now: o.now });
  const now = o.now ?? Date.now;
  const dismissed = createDismissedConversations({ file: join(o.stateDir, "dismissed-conversations.json"), now: o.now });
  const records = new Map<string, TuiRecord>();
  /** Per-(owner, sessionId) attach claims, stale decisions and bounded held windows (ADR-0051 §4, ADR-0054 D3). */
  const attachSubs = createAttachSubscriptions<{ detach: () => void }>({
    ...(o.heldMaxBytes !== undefined && { heldMaxBytes: o.heldMaxBytes }),
  });
  for (const a of adapters.values()) {
    a.setTuiConversationLookup?.(({ tuiSessionId, pid }) => {
      if (tuiSessionId) return records.get(tuiSessionId)?.cliSessionId;
      for (const r of records.values()) if (r.cli === a.id && r.panePid === pid) return r.cliSessionId;
      return undefined;
    });
  }
  const broadcast = (m: ServerMessage) => o.broadcast?.(m);
  /** After close(): no async continuation (a drift tick, a reconcile in flight) may mutate records or save the registry. */
  let closed = false;

  // ---- M2: hook channel, live state and the read-only transcript -------------------------------------------------------

  /** The per-session settings folder (inside the daemon's private state dir; never static-served). */
  const hooksDir = o.hooksDir ?? join(o.stateDir, "settings");
  const hookHealthMs = o.hookHealthMs ?? 20_000;
  const idleAfterMs = o.idleAfterMs ?? 10_000;
  const cardTtlMs = o.cardTtlMs ?? 5_000;
  const cliIdleGraceMs = o.cliIdleGraceMs ?? 2_000;
  const promptRetryMs = o.promptRetryMs ?? 1_000;

  const digest = (t: string) => createHash("sha256").update(t).digest();
  /** Per record: the SHA-256 of its hook token (the expected side of the timing-safe compare), filled on first use. */
  const tokenDigests = new WeakMap<TuiRecord, Buffer>();
  /** Timing-safe token compare (the server's auth pattern): a malformed token is just a mismatch. */
  const tokenOk = (r: TuiRecord, given: string) => {
    if (typeof given !== "string" || !r.hookToken) return false;
    let expected = tokenDigests.get(r);
    if (!expected) tokenDigests.set(r, (expected = digest(r.hookToken)));
    return timingSafeEqual(digest(given), expected);
  };
  const defaultName = (cwd: string) => basename(cwd) || cwd;
  const newHookToken = () => randomBytes(32).toString("hex");
  let settingsWarned = false;

  /** The base state the wire sees: an exited row is `exited`, a running one its live hook state. */
  const stateOf = (r: TuiRecord) => (outwardStateOf(r.phase) === "exited" ? ("exited" as const) : r.live.live);
  type StateFrame = Omit<Extract<ServerMessage, { type: "tui.state" }>, "state" | "attached" | "hooks"> & {
    state: SessionState;
    attached: boolean;
    hooks: "ok" | "degraded" | "unknown";
  };
  /** The tui.state frame: live base state + activity + hook health. `attached` is carried on every frame (the listener
   *  count): a hook-driven state frame without it would erase the badge in a client that merges field by field. */
  const stateFrame = (r: TuiRecord, attached = r.listeners.size > 0): StateFrame => {
    const live = outwardStateOf(r.phase) !== "exited";
    return {
      type: "tui.state",
      sessionId: r.sessionId,
      state: stateOf(r),
      ...(live && r.live.activity !== undefined && { activity: r.live.activity }),
      ...(live && r.live.error !== undefined && { error: r.live.error }),
      hooks: r.hooks,
      ...(live && r.hookTrust !== undefined && { hookTrust: r.hookTrust }),
      attached,
    };
  };
  /** Compares a frame with the last actually sent frame; state/attached/hooks/hookTrust/error changes are urgent (0 ms
   *  and cancel a pending timer), only a pure activity-summary difference waits for the ≤100 ms trailing frame. */
  const broadcastState = (r: TuiRecord, attached?: boolean, force = false) => {
    const frame = stateFrame(r, attached);
    const prev = r.sentState;
    const urgent = force || !prev || frame.state !== prev.state || frame.attached !== prev.attached || frame.hooks !== prev.hooks || frame.hookTrust !== prev.hookTrust || frame.error !== prev.error;
    if (urgent) {
      if (r.stateTimer !== undefined) {
        clearTimeout(r.stateTimer);
        r.stateTimer = undefined;
      }
      r.sentState = frame;
      broadcast(frame);
      return;
    }
    if (frame.activity === prev.activity) {
      // The activity reverted to what the last frame already said: drop a pending trailing frame instead of repeating it.
      if (r.stateTimer !== undefined) {
        clearTimeout(r.stateTimer);
        r.stateTimer = undefined;
      }
      return;
    }
    if (r.stateTimer !== undefined) return;
    r.stateTimer = setTimeout(() => {
      r.stateTimer = undefined;
      if (closed || records.get(r.sessionId) !== r) return;
      const latest = stateFrame(r);
      const sent = r.sentState;
      if (sent && latest.state === sent.state && latest.attached === sent.attached && latest.hooks === sent.hooks && latest.hookTrust === sent.hookTrust && latest.error === sent.error && latest.activity === sent.activity) return;
      r.sentState = latest;
      broadcast(latest);
    }, STATE_ACTIVITY_COALESCE_MS);
    r.stateTimer.unref?.();
  };
  const emitSessionEvent = (r: TuiRecord, kind: "state" | "exited" | "deleted" | "workflow") => {
    try {
      o.onSessionEvent?.({ sessionId: r.sessionId, cwd: r.cwd, kind });
    } catch {
      // A monitor callback can never break the Session lifecycle.
    }
  };
  /** Shared guard for writing a prompt: running with a started runtime, CLI ready and sitting at an idle prompt without a card/trust dialog. */
  const promptBlock = (r: TuiRecord, includePending = false): "not_running" | "session_not_idle" | undefined => {
    if (r.phase !== "running" || !r.runtime) return "not_running";
    if (!r.ready || !hookIdleAtPrompt(r.live) || r.hookTrust !== undefined || (includePending && r.pendingPrompt !== undefined)) return "session_not_idle";
    return undefined;
  };
  /** Delivers a `tui.create` prompt once the CLI is ready and at an idle prompt: never during startup/trust/login or a card. */
  const flushPendingPrompt = (r: TuiRecord) => {
    if (closed || r.pendingPrompt === undefined || promptBlock(r) !== undefined) return;
    const err = r.runtime!.write(`${r.pendingPrompt}\r`);
    if (!err) {
      r.pendingPrompt = undefined;
      clearTimeout(r.promptRetryTimer);
      r.promptRetryTimer = undefined;
      tuiLog("prompt.delivered", { session: r.sessionId });
      return;
    }
    if (err === "input_backlog") {
      if (!r.promptRetryTimer) {
        r.promptRetryTimer = setTimeout(() => {
          r.promptRetryTimer = undefined;
          if (!closed) flushPendingPrompt(r);
        }, promptRetryMs);
        r.promptRetryTimer.unref?.();
      }
      return;
    }
    // A dead terminal or a write failure drops the pending prompt (logged only; the user still has the pane).
    r.pendingPrompt = undefined;
    tuiWarn("prompt.write_failed", { session: r.sessionId, error: err });
  };

  /** Fills a missing token (reconcile migration); true when the registry must be saved. */
  const ensureToken = (r: TuiRecord): boolean => {
    if (r.hookToken) return false;
    r.hookToken = newHookToken();
    return true;
  };

  /** Installs this session's hook configuration through the CLI adapter. Undefined: no base yet or a write failed; never throws. */
  const injectSettings = (r: TuiRecord): CliHookInstallation | undefined => {
    const base = o.hookBase?.();
    if (!base || !r.hookToken) return undefined;
    try {
      return adapterOf(r.cli).hooks.install({
        sessionId: r.sessionId,
        token: r.hookToken,
        baseUrl: base,
        hooksDir,
        ...(o.uploadRoot && { uploadDir: resolve(o.uploadRoot, r.sessionId) }),
      });
    } catch (e) {
      if (!settingsWarned) {
        settingsWarned = true;
        console.warn(`tui: hook settings are unavailable; activity degrades (the terminal is unaffected): ${(e as Error).message}`);
      }
      return undefined;
    }
  };

  /** Removes settings of sessions no longer in the registry (the shared script stays). Never before the registry
   *  records exist (an empty pre-reconcile map would sweep every live session), and never a create still in flight:
   *  `create()` writes its settings before it puts the record in the map. */
  let reconciled = false;
  /** ADR-0051 §3: one namespaced per-key coordinator replaces the old creating/deleting/inFlight Sets.
   *  Lifecycle actions deliberately use non-blocking `tryAcquire` so a concurrent action on the same key answers the
   *  existing `busy` failure immediately (locked by the manager lifecycle tests); different keys still run in parallel.
   *  `run` remains the serial queue for callers that must wait instead of failing busy. */
  const mutex = createKeyedMutex();
  /** The restart's answer after the session was deleted while it waited (nothing of it may survive). */
  const deletedUnder = (): TuiManagerFailure => ({ code: "session_not_found", message: "the TUI session was deleted" });
  /** GH-17: one lifecycle action (restart, close, delete) at a time per TUI record. The coordinator answers `busy` for a
   *  concurrent action on the same `tui:<sessionId>` key even while cleanup is finishing after the record left the map. */
  const busyFailure = (sessionId: string): TuiManagerFailure => ({ code: "busy", message: `another action on TUI session ${sessionId} is in progress` });
  const sweepSettings = () => {
    if (!reconciled) return;
    for (const a of adapters.values()) {
      try {
        // A create holds its `tui:<sessionId>` key from before writing its settings until it finishes: never sweep those.
        a.hooks.sweep(hooksDir, (sessionId) => records.has(sessionId) || mutex.isHeld(tuiKey(sessionId)));
      } catch {}
    }
  };

  /** M2 registry migration: every record gets a token, and orphan settings files go. The caller owns the commit. */
  const ensureAllTokens = (): boolean => {
    let changed = false;
    for (const rec of records.values()) if (ensureToken(rec)) changed = true;
    sweepSettings();
    return changed;
  };

  /** Re-reads the adapter's optional hook-trust metadata (read-only; never trusts hooks). Pending is surfaced only. */
  const refreshHookTrust = (r: TuiRecord) => {
    const trust = adapterOf(r.cli).hooks.trustPending;
    let pending = false;
    if (trust) {
      try {
        pending = trust({ hooksDir });
      } catch {}
    }
    r.hookTrust = pending ? "pending" : undefined;
  };

  /** Marks the channel healthy on the first accepted hook; a later missing event cannot silently keep it "ok". Returns
   *  whether the hook fields changed so the caller can broadcast one state frame after reducing the event. */
  const markHooksOk = (r: TuiRecord): boolean => {
    clearTimeout(r.hookHealthTimer);
    r.hookHealthTimer = undefined;
    const trustCleared = r.hookTrust !== undefined;
    r.hookTrust = undefined;
    if (r.hooks === "ok" && !trustCleared) return false;
    r.hooks = "ok";
    return true;
  };

  /** While a runtime starts, no accepted hook for `hookHealthMs` means the channel is degraded (sidebars only). */
  const armHealth = (r: TuiRecord) => {
    clearTimeout(r.hookHealthTimer);
    r.hookHealthTimer = setTimeout(() => {
      if (closed || outwardStateOf(r.phase) !== "running" || r.hooks === "ok") return;
      // Re-read trust at degrade time: a first-run prompt trusted during the window is not pending any more.
      refreshHookTrust(r);
      // Codex emits no hook until the first prompt: a trusted pane idle at its prompt is not degraded. Keep re-arming
      // until the transcript shows prompt activity (a pending trust prompt still degrades so the UI shows its guidance).
      if (adapterOf(r.cli).hooks.idleUntilFirstPrompt && r.hookTrust !== "pending" && !r.transcriptActivity) {
        armHealth(r);
        return;
      }
      r.hooks = "degraded";
      broadcastState(r);
    }, hookHealthMs);
    r.hookHealthTimer.unref?.();
  };

  /** A runtime at its prompt is idle by construction (hooks set a turn's boundaries). This fallback only ends a stale
   *  `running` whose Stop never arrived; a known turn is never cut short. */
  const armIdle = (r: TuiRecord) => {
    clearTimeout(r.idleTimer);
    r.idleTimer = setTimeout(() => {
      if (closed || outwardStateOf(r.phase) !== "running" || !hookIdleFallback(r.live)) return;
      // A turn of this runtime started: its Stop is the signal that ends it (the idle fallback must not cut a turn short).
      const activity = r.live.activity;
      if (activity !== undefined && activity !== "started" && activity !== "cleared") return;
      // No hook ever arrived: a hookless/orphan pane may idle; one whose channel proved itself waits for its own signal.
      if (activity === undefined && r.hooks === "ok") return;
      r.live = hookSettleIdle(r.live);
      broadcastState(r);
      emitSessionEvent(r, "state");
      flushPendingPrompt(r);
      tuiLog("state", { session: r.sessionId, state: "idle", previous: "running" });
    }, idleAfterMs);
    r.idleTimer.unref?.();
  };

  /** A turn the CLI already ended without a hook: Esc sends no Stop (probed on CLI 2.1.285; the `Interrupt` hook that
   *  newer CLIs emit cannot be registered, since 2.1.285 warns about an unknown event at startup). The CLI's own holder
   *  status is the cross-version signal: `idle` means it sits at its prompt again. Polled with the transcript; the grace
   *  keeps the holder's own `busy` write (a moment after the prompt) from racing it. */
  const settleTurnIfCliIdle = async (r: TuiRecord) => {
    if (closed || outwardStateOf(r.phase) !== "running" || !hookTurnRunning(r.live)) return;
    if (now() - (r.turnStartedAt ?? 0) < cliIdleGraceMs) return;
    const transcript = adapterOf(r.cli).transcript.probe;
    if (!transcript?.holderStatus) return;
    // The pane's own CLI is the precise holder (a resumed conversation may carry an id other records disagree on).
    if (r.panePid === undefined) r.panePid = await adapter.panePid(tmuxNameOf(r.sessionId));
    const live = r.live;
    const status = transcript.holderStatus(r.cliSessionId, r.panePid);
    if (closed || r.live !== live || !hookTurnRunning(live)) return; // the await let the state move on
    if (status !== "idle") return;
    r.live = hookSettleIdle(live, true);
    broadcastState(r);
    emitSessionEvent(r, "state");
    flushPendingPrompt(r);
    tuiLog("state", { session: r.sessionId, state: "idle", previous: "running", via: "cli_idle" });
  };

  /** Resolves the open card (if any) and broadcasts its outcome; clears the TTL. */
  const closeCard = (r: TuiRecord, decision: "allow" | "deny" | "timeout", cardId?: string) => {
    clearTimeout(r.cardTimer);
    r.cardTimer = undefined;
    const card = r.live.card;
    if (!card || (cardId !== undefined && card.cardId !== cardId)) return;
    r.live = { ...r.live, card: undefined };
    broadcast({ type: "permission.resolved", sessionId: r.sessionId, cardId: card.cardId, decision });
  };

  /** Drops a deferred relocated cwd (Cancel, exit or a failed restart): the record keeps its old cwd. */
  const clearPendingRelocation = (rec: TuiRecord) => {
    if (rec.pendingRelocation !== undefined) delete rec.pendingRelocation;
  };

  /** A real SessionEnd: UI exits now, the runtime stays at most 5 s so pane_dead_status can still fill the exit code. */
  const onHookExit = (r: TuiRecord) => {
    if (r.phase !== "running" && r.phase !== "starting") return;
    closeCard(r, "timeout");
    clearTimeout(r.cardTimer);
    clearPendingRelocation(r);
    r.phase = transitionLifecycle(r.phase, { type: "hookExit" });
    r.pendingPrompt = undefined;
    clearTimeout(r.promptRetryTimer);
    r.promptRetryTimer = undefined;
    clearTimeout(r.transcriptChangeTimer);
    r.transcriptChangeTimer = undefined;
    if (r.exitedAt === undefined) r.exitedAt = now();
    commit();
    broadcastState(r);
    emitSessionEvent(r, "exited");
    clearTimeout(r.hookExitTimer);
    r.hookExitTimer = setTimeout(() => {
      // markExited is idempotent: it finalizes this hook exit (the state is already exited, the runtime still open).
      if (!closed) markExited(r);
    }, 5_000);
    r.hookExitTimer.unref?.();
  };

  /** The transcript path of a record: an adopted hook path (only while it still names this record's conversation),
   *  else the adapter's canonical path. It NEVER adopts a probe candidate: a fresh session's own file does not exist
   *  until its first prompt, and the newest file in the folder can be a previous conversation (and its title). The
   *  hookless /clear safety net is the 30 s drift poll, which only adopts a transcript a live CLI holds. */
  const resolveTranscriptPath = (r: TuiRecord): string | undefined => {
    const tx = adapterOf(r.cli).transcript;
    if (r.transcriptPath) {
      // A `/clear` without hooks (drift) or an id adopted from SessionStart invalidates the old path.
      if (tx.ownsPath(r.transcriptPath, r.cwd, r.cliSessionId)) return r.transcriptPath;
      r.transcriptPath = undefined;
      r.transcriptStamp = undefined;
      r.transcriptExists = undefined;
      r.titleFingerprint = undefined;
    }
    return tx.file(r.cwd, r.cliSessionId);
  };

  /** Drops a record's cached transcript reader entry on delete / empty-record cleanup; the transcript file is untouched (C5). */
  const dropRecordTranscript = (rec: TuiRecord) => {
    const a = adapterOf(rec.cli);
    const reader = a.transcript.reader;
    if (!reader) return;
    const files = new Set<string>();
    const own = resolveTranscriptPath(rec);
    if (own) files.add(own);
    for (const id of new Set([rec.cliSessionId, ...(rec.previousCliSessionIds ?? [])])) {
      if (!id) continue;
      try {
        const file = a.transcript.file(rec.cwd, id);
        if (file) files.add(file);
      } catch {}
    }
    for (const file of files) reader.drop(file);
  };

  /** Drops one external conversation's cached transcript reader entry (the file itself is untouched). */
  const dropExternalTranscript = (a: CliAdapter | undefined, cwd: string, id: string, file?: string) => {
    const reader = a?.transcript.reader;
    if (!reader) return;
    const files = new Set<string>();
    if (file) files.add(file);
    try {
      const path = a.transcript.file(cwd, id);
      if (path) files.add(path);
    } catch {}
    for (const path of files) reader.drop(path);
  };

  /** Another record that already holds this Claude conversation, if any. A session's own transcript is its identity:
   *  adopting or resuming a sibling's id makes two rows show one history (and one title). An exited record still owns the
   *  conversation it would restart, so it counts too (deleting a session removes the record, which frees the id). */
  const ownsConversation = (r: Pick<TuiRecord, "cliSessionId" | "previousCliSessionIds">, cliSessionId: string) =>
    r.cliSessionId === cliSessionId || !!r.previousCliSessionIds?.includes(cliSessionId);

  /** The holder process a record itself owns: its pane pid and stable TUI Session marker are never an "external" CLI,
   *  even while the just-closed CLI lingers for a moment after its pane/tmux session is gone. */
  const ownHolderExclude = (rec: Pick<TuiRecord, "sessionId" | "panePid">) => ({
    tuiSessionId: rec.sessionId,
    ...(rec.panePid !== undefined && { pid: rec.panePid }),
  });

  const otherOwner = (cliSessionId: string, self: TuiRecord, cli: CliName = self.cli): TuiRecord | undefined => {
    for (const other of records.values()) if (other !== self && other.cli === cli && ownsConversation(other, cliSessionId)) return other;
    return undefined;
  };

  const capPreviousIds = (ids: Iterable<string>): string[] => [...ids].slice(-PREVIOUS_CLI_SESSION_IDS_MAX);

  /** Remembers a CLI conversation this record switched away from: its transcript stays on disk but is hidden from the
   *  External list while this record exists (one owner per conversation). */
  const rememberConversation = (rec: TuiRecord, cliSessionId: string, next: string) => {
    if (!cliSessionId || cliSessionId === next) return;
    const previous = new Set(rec.previousCliSessionIds ?? []);
    previous.add(cliSessionId);
    previous.delete(next);
    rec.previousCliSessionIds = capPreviousIds(previous);
  };

  /** Adds one earlier conversation id to a record without changing its current conversation. */
  const rememberPrevious = (rec: TuiRecord, cliSessionId: string): boolean => {
    if (cliSessionId === rec.cliSessionId || !adapterOf(rec.cli).isSessionId(cliSessionId)) return false;
    const previous = new Set(rec.previousCliSessionIds ?? []);
    if (previous.has(cliSessionId)) return false;
    previous.add(cliSessionId);
    rec.previousCliSessionIds = capPreviousIds(previous);
    return true;
  };

  const sameTranscriptCwd = (a: string | undefined, b: string) => !!a && resolve(a) === resolve(b);
  /** A transcript created this close to the record's launch is its first conversation (Pi writes the header on launch;
   *  Claude/Codex write the file on the first prompt). Used only to recover records switched before previous-id tracking. */
  const BACKFILL_INITIAL_WINDOW_MS = 60_000;
  /** A conversation replaced in-process stops being written when the next one starts (same folder/CLI): recover that
   *  chain from the transcript timestamps when the switch happened before previous-id tracking existed. */
  const BACKFILL_SWITCH_WINDOW_MS = 5_000;

  /** Startup migration: old records that switched conversations before `previousCliSessionIds` existed still leave their
   *  replaced transcripts listed as read-only External rows (e.g. a session row that cannot be closed). Recover those
   *  earlier conversations from transcript metadata so the single list keeps one row per Session. Read-only/best-effort. */
  const backfillPreviousConversations = async (): Promise<boolean> => {
    if (closed || !records.size) return false;
    const infos = new Map<CliName, CliTranscriptInfo[]>();
    await Promise.all(
      [...adapters.values()].map(async (a) => {
        if (!a.transcript.available) return;
        try {
          const rows = await a.transcript.list();
          if (!closed) infos.set(a.id, rows);
        } catch {
          // A broken transcript store leaves the registry as is.
        }
      }),
    );
    if (closed || !infos.size) return false;
    const keyOf = (cli: CliName, id: string) => `${cli}\0${id}`;
    const byId = new Map<string, CliTranscriptInfo>();
    for (const [cli, rows] of infos) for (const info of rows) byId.set(keyOf(cli, info.sessionId), info);
    const claimed = new Set<string>();
    for (const rec of records.values()) {
      claimed.add(keyOf(rec.cli, rec.cliSessionId));
      for (const id of rec.previousCliSessionIds ?? []) claimed.add(keyOf(rec.cli, id));
    }
    let changed = false;

    // 1. The initial conversation of a freshly created Session: transcript creation is close to the record's creation,
    //    and the record's current conversation started later (so the initial one was replaced).
    const initial: { rec: TuiRecord; info: CliTranscriptInfo; delta: number }[] = [];
    for (const rec of records.values()) {
      const current = byId.get(keyOf(rec.cli, rec.cliSessionId));
      for (const info of infos.get(rec.cli) ?? []) {
        if (info.sessionId === rec.cliSessionId || claimed.has(keyOf(rec.cli, info.sessionId))) continue;
        if (!sameTranscriptCwd(info.cwd, rec.cwd) || info.createdAt === undefined) continue;
        if (current?.createdAt !== undefined && current.createdAt <= info.createdAt) continue;
        const delta = Math.abs(info.createdAt - rec.createdAt);
        if (delta > BACKFILL_INITIAL_WINDOW_MS) continue;
        initial.push({ rec, info, delta });
      }
    }
    initial.sort((a, b) => a.delta - b.delta);
    for (const { rec, info } of initial) {
      const key = keyOf(rec.cli, info.sessionId);
      if (claimed.has(key)) continue;
      if (rememberPrevious(rec, info.sessionId)) changed = true;
      claimed.add(key);
    }

    // 2. A replaced conversation's last write is right when the next conversation starts. Walk backward from every
    //    conversation the record owns; newly recovered conversations can reveal older ones in turn.
    let grew = true;
    while (grew) {
      grew = false;
      for (const rec of records.values()) {
        const owned = [rec.cliSessionId, ...(rec.previousCliSessionIds ?? [])];
        for (const id of owned) {
          const next = byId.get(keyOf(rec.cli, id));
          if (!next || next.createdAt === undefined) continue;
          let best: { info: CliTranscriptInfo; delta: number } | undefined;
          for (const info of infos.get(rec.cli) ?? []) {
            if (info.sessionId === id || owned.includes(info.sessionId) || claimed.has(keyOf(rec.cli, info.sessionId))) continue;
            if (!sameTranscriptCwd(info.cwd, rec.cwd) || info.createdAt === undefined || info.createdAt > next.createdAt) continue;
            const delta = Math.abs(info.lastModified - next.createdAt);
            if (delta > BACKFILL_SWITCH_WINDOW_MS) continue;
            if (!best || delta < best.delta) best = { info, delta };
          }
          if (!best) continue;
          if (rememberPrevious(rec, best.info.sessionId)) changed = true;
          claimed.add(keyOf(rec.cli, best.info.sessionId));
          grew = true;
        }
      }
    }
    return changed;
  };

  /** Re-baselines late CLI Session ID discovery after a conversation switch: the old thread's rollout/lock files are still
   *  in the store and must not be adopted back as a "fresh" file on the next poll. Read-only; best-effort. */
  const refreshDiscoverSnapshot = (rec: TuiRecord) => {
    const d = adapterOf(rec.cli).discover;
    if (!d) return;
    try {
      rec.discoverSnapshot = d.snapshot(rec.cwd);
    } catch {}
  };

  /** The directory a record's runtime works in: while a relocated Resume waits for the CLI's own Continue/Fork choice
   *  (Pi), its tmux pane already runs in the chosen directory though the record's `cwd` has not moved yet. */
  const runtimeCwdOf = (rec: Pick<TuiRecord, "cwd" | "pendingRelocation">) => rec.pendingRelocation?.cwd ?? rec.cwd;

  /** Moves a record's cwd to the directory a Missing-cwd Resume chose: a default title follows the folder name, and the
   *  old transcript path/stamp belong to the old folder. */
  const moveRecordCwd = (rec: TuiRecord, cwd: string, oldDefaultName: string): boolean => {
    if (rec.cwd === cwd) return false;
    if (!rec.userTitle && rec.name === oldDefaultName) rec.name = defaultName(cwd);
    rec.cwd = cwd;
    rec.transcriptPath = undefined;
    rec.transcriptStamp = undefined;
    rec.transcriptExists = undefined;
    rec.titleFingerprint = undefined;
    return true;
  };

  /** Applies a deferred relocated cwd once its CLI started the conversation (Pi's Continue/Fork SessionStart). */
  const commitPendingRelocation = (rec: TuiRecord): boolean => {
    const pending = rec.pendingRelocation;
    if (!pending) return false;
    clearPendingRelocation(rec);
    const moved = moveRecordCwd(rec, pending.cwd, pending.oldDefaultName);
    if (moved) refreshDiscoverSnapshot(rec);
    return moved;
  };

  /** Re-points a record at another conversation of its own: drops the old transcript path/stamp, refreshes discovery
   *  and resets a title taken from the old conversation back to the folder name (a user title survives). Returns
   *  whether a title was reset (the caller broadcasts `sessions.changed`). */
  const resetConversation = (rec: TuiRecord, cliSessionId: string): boolean => {
    rememberConversation(rec, rec.cliSessionId, cliSessionId);
    rec.cliSessionId = cliSessionId;
    rec.transcriptPath = undefined;
    rec.transcriptStamp = undefined;
    rec.transcriptExists = undefined;
    rec.titleFingerprint = undefined;
    refreshDiscoverSnapshot(rec);
    const hadAdoptedTitle = !rec.userTitle && (rec.titleAdopted || rec.name !== defaultName(rec.cwd));
    rec.titleAdopted = false;
    if (hadAdoptedTitle) rec.name = defaultName(rec.cwd);
    return hadAdoptedTitle;
  };

  /** Switches a record to another conversation of its own (a `/clear` or `/new`, or a `continued-in` fork): the old file
   *  path/stamp is dropped and a title taken from the old conversation goes back to the folder name until the new one
   *  names it. */
  const adoptConversation = (rec: TuiRecord, cliSessionId: string, event: string) => {
    const old = rec.cliSessionId;
    const hadAdoptedTitle = resetConversation(rec, cliSessionId);
    commitMetadata();
    broadcast({ type: "transcript.changed", sessionId: rec.sessionId });
    if (hadAdoptedTitle) broadcast({ type: "sessions.changed" });
    tuiLog(event, { session: rec.sessionId, from: old, to: cliSessionId });
  };

  /** The current Claude Session ID when `id` was continued into another transcript (`continued-in`, the CLI's background
   *  fork): a TUI Session follows its conversation to the new Claude Session ID instead of leaving it to show as an
   *  External conversation. Undefined when it did not continue, or another record already owns the target. */
  const continuedFrom = async (rec: TuiRecord, id: string): Promise<string | undefined> => {
    const transcript = adapterOf(rec.cli).transcript.probe;
    if (!transcript?.continuedIn) return undefined;
    let next: string | undefined;
    try {
      next = await transcript.continuedIn(rec.cwd, id);
    } catch {
      return undefined;
    }
    return next && next !== id && !otherOwner(next, rec) ? next : undefined;
  };

  /** Follows a `continued-in` fork for every restored record (a running pane or a stored exited row): the record and the
   *  session list name the continuation, never the finalized source beside it. */
  const followContinuations = async () => {
    for (const rec of records.values()) {
      if (closed) return;
      const next = await continuedFrom(rec, rec.cliSessionId);
      if (!next) continue;
      adoptConversation(rec, next, "continued.reconciled");
    }
  };

  /** Whether a resumed conversation's transcript lives outside the target `cwd` (a moved or deleted original directory):
   *  the launch is a relocation, so Pi gets the transcript's absolute jsonl path for its native Continue / Fork / Cancel. */
  const resumeTranscriptElsewhere = async (a: CliAdapter, cwd: string, cliSessionId: string): Promise<boolean> => {
    if (!a.transcript.available) return false;
    try {
      const hit = await a.transcript.find(cliSessionId, cwd);
      return !!hit && (!hit.cwd || resolve(hit.cwd) !== resolve(cwd));
    } catch {
      return false;
    }
  };

  /** The resume target both restart and handoff resolve (plan Q5): the newest transcript within the creation floor, the
   *  stored id only when its file exists, else `fresh` (restart only) or no transcript. Another live CLI's transcript
   *  and a sibling record's conversation are never the target. */
  const resumeTargetOf = (rec: TuiRecord, fresh = false): Promise<CliResumeTarget> => {
    const a = adapterOf(rec.cli);
    const transcript = a.transcript.probe;
    if (transcript && a.transcript.available)
      return a.transcript.resumeTarget({
        cwd: rec.cwd,
        stored: rec.cliSessionId,
        fresh,
        createdAt: rec.createdAt,
        held: (id) => transcript.heldByAny(rec.cwd, id, ownHolderExclude(rec)),
        claimed: (id) => !!otherOwner(id, rec),
        newId: () => a.newSessionId(),
      });
    return Promise.resolve(
      fresh
        ? { cliSessionId: a.newSessionId(), resumed: false, reason: "fresh" }
        : { cliSessionId: rec.cliSessionId, resumed: true, reason: "stored" },
    );
  };

  /** Applies the current conversation's derived title (from its transcript) to a row that has no explicit user title.
   *  The derived title is not frozen: a later AI/custom title or a conversation switch replaces it. */
  const adoptTitle = (r: TuiRecord, title: string | undefined): boolean => {
    if (!title || r.userTitle || r.name === title) return false;
    r.name = title;
    r.titleAdopted = true;
    commitMetadata();
    broadcast({ type: "sessions.changed" });
    return true;
  };

  /** The transcript stat: stamps the baseline, broadcasts a relevant change (at most once per 500 ms) and adopts a title. */
  const checkTranscript = async (r: TuiRecord) => {
    if (closed || outwardStateOf(r.phase) !== "running") return;
    const file = resolveTranscriptPath(r);
    if (!file || closed) return;
    let stamp = "";
    let exists = false;
    try {
      const st = statSync(file);
      stamp = `${st.size}:${st.mtimeMs}`;
      exists = true;
    } catch {}
    r.transcriptExists = { file, exists };
    if (r.transcriptStamp === undefined) {
      r.transcriptStamp = stamp;
      // The conversation's rollout just appeared (a new session's first prompt, or the first prompt after /new adopted
      // the new lock before its rollout existed): the panel needs a refetch trigger for the new file.
      if (stamp !== "") {
        r.transcriptActivity = true;
        broadcast({ type: "transcript.changed", sessionId: r.sessionId });
      }
    } else if (stamp !== r.transcriptStamp) {
      r.transcriptStamp = stamp;
      r.transcriptActivity = true;
      const at = now();
      if (r.transcriptAt === undefined || at - r.transcriptAt >= 500) {
        r.transcriptAt = at;
        broadcast({ type: "transcript.changed", sessionId: r.sessionId });
      }
    }
    // A title may only come from this record's OWN transcript, never from a stale/other conversation's file. The
    // joint fingerprint (transcript stamp + the adapter's external title-source stamp, e.g. Codex session_index
    // mtime/size) skips repeated title reads while both are unchanged; resets clear the fingerprint so a /clear or
    // /new drift still re-derives its title from the new file.
    const a = adapterOf(r.cli);
    const reader = a.transcript.reader;
    const conversationId = r.cliSessionId;
    if (reader && a.transcript.ownsPath(file, r.cwd, conversationId)) {
      const ref = { file, id: conversationId, cwd: r.cwd };
      let titleStamp = "";
      try {
        titleStamp = reader.titleStamp?.(ref) ?? "";
      } catch {}
      const joint = `${stamp}\0${titleStamp}`;
      if (r.titleFingerprint !== joint) {
        r.titleFingerprint = joint;
        try {
          const title = await reader.title(ref);
          // A /clear or /new may switch the conversation while the title read is in flight: the old thread's title must
          // never land on the new thread.
          if (r.cliSessionId === conversationId && r.titleFingerprint === joint) adoptTitle(r, title);
        } catch {
          if (r.titleFingerprint === joint) r.titleFingerprint = undefined;
        }
      }
    }
  };
  /** An accepted hook schedules a check 250 ms later (the transcript is written just after the event). */
  const scheduleTranscriptCheck = (r: TuiRecord) => {
    clearTimeout(r.transcriptTimer);
    r.transcriptTimer = setTimeout(() => void checkTranscript(r), 250);
    r.transcriptTimer.unref?.();
  };
  /** Hook-path transcript invalidation: one trailing `transcript.changed` frame per session across a 50 ms window. The
   *  1 s poll / 500 ms checkTranscript rate limit keep their own intervals and broadcasts. */
  const broadcastTranscriptChangedSoon = (r: TuiRecord) => {
    if (closed || r.transcriptChangeTimer) return;
    r.transcriptChangeTimer = setTimeout(() => {
      r.transcriptChangeTimer = undefined;
      if (closed || records.get(r.sessionId) !== r) return;
      broadcast({ type: "transcript.changed", sessionId: r.sessionId });
    }, TRANSCRIPT_CHANGED_COALESCE_MS);
    r.transcriptChangeTimer.unref?.();
  };

  /** The 1 s transcript stamp poll while any record runs (the side panel refetches on its frames, never pushes), and with
   *  it the CLI-idle settle: both read per live session, one stat and one small file read. */
  let transcriptPoll: NodeJS.Timeout | undefined;
  /** One late CLI Session ID discovery attempt (a CLI that assigns the id after launch). Never blocks create/restart. */
  const discoverOnce = async (rec: TuiRecord) => {
    if (closed || outwardStateOf(rec.phase) !== "running" || !rec.runtime || !cwdOk(rec.cwd)) return;
    const a = adapterOf(rec.cli);
    const d = a.discover;
    if (!d) return;
    const current = rec.cliSessionId;
    let found;
    try {
      found = await d.find({ cwd: rec.cwd, since: rec.createdAt, snapshot: rec.discoverSnapshot, current, claimed: (id) => !!otherOwner(id, rec) });
    } catch {
      return;
    }
    if (closed || outwardStateOf(rec.phase) !== "running" || records.get(rec.sessionId) !== rec || !cwdOk(rec.cwd)) return;
    // A hook may have switched the conversation while find() was in flight: that result named the old snapshot.
    if (rec.cliSessionId !== current) return;
    if (!found || !a.isSessionId(found.cliSessionId)) return;
    if (found.cliSessionId === rec.cliSessionId) return;
    if (otherOwner(found.cliSessionId, rec)) return;
    adoptConversation(rec, found.cliSessionId, "conversation.discovered");
    if (found.transcriptPath && a.transcript.ownsPath(found.transcriptPath, rec.cwd, found.cliSessionId)) {
      rec.transcriptPath = resolve(found.transcriptPath);
      rec.transcriptStamp = undefined;
      rec.transcriptExists = undefined;
      rec.titleFingerprint = undefined;
    }
  };

  const needsPoll = () =>
    [...adapters.values()].some((a) => a.transcript.available || a.transcript.probe?.holderStatus || a.discover);
  const startTranscriptPoll = () => {
    if (closed || transcriptPoll || !needsPoll()) return;
    transcriptPoll = setInterval(() => {
      for (const rec of records.values()) {
        if (outwardStateOf(rec.phase) !== "running" || !rec.runtime) continue;
        // Per-record single-flight: a slow discovery/transcript read must not stack another round on every tick.
        if (rec.transcriptPollInFlight) continue;
        const token = {};
        rec.transcriptPollInFlight = token;
        void Promise.allSettled([discoverOnce(rec), settleTurnIfCliIdle(rec), checkTranscript(rec)]).then(() => {
          if (rec.transcriptPollInFlight === token) rec.transcriptPollInFlight = undefined;
        });
      }
    }, o.transcriptPollMs ?? 1_000);
    transcriptPoll.unref?.();
  };

  /** A fresh runtime starts with the current stamp as its baseline: only writes from now on are "changed". */
  const baselineTranscript = (r: TuiRecord) => {
    r.transcriptStamp = undefined;
    r.transcriptExists = undefined;
    r.titleFingerprint = undefined;
    const file = r.transcriptPath ?? adapterOf(r.cli).transcript.file(r.cwd, r.cliSessionId);
    if (!file) return;
    try {
      const st = statSync(file);
      r.transcriptStamp = `${st.size}:${st.mtimeMs}`;
      r.transcriptExists = { file, exists: true };
    } catch {
      r.transcriptStamp = "";
      r.transcriptExists = { file, exists: false };
    }
  };

  /** One accepted payload: token-checked by `hook`, applied synchronously; transcript/title work is scheduled. */
  const applyHook = (r: TuiRecord, payload: unknown) => {
    if (outwardStateOf(r.phase) === "exited") return;
    const hooks = adapterOf(r.cli).hooks;
    const ev = hooks.parse(payload);
    if (!ev) return;
    // Any accepted hook is a transcript event: let the next list re-check its existence instead of keeping a stale flag.
    r.transcriptExists = undefined;
    const hooksChanged = markHooksOk(r);
    // After /new, Codex keeps the old thread for ~60 s and then closes it, emitting a SessionEnd for the OLD thread id:
    // only the conversation the record currently runs may end the Session.
    if (ev.kind === "SessionEnd" && ev.sessionId && r.cliSessionId && ev.sessionId !== r.cliSessionId) {
      tuiLog("hook.stale", { session: r.sessionId, from: ev.sessionId, to: r.cliSessionId });
      if (hooksChanged) broadcastState(r);
      return;
    }
    // Pi's native Continue/Fork choice on a relocated Resume is this SessionStart: only now does the record move to the
    // chosen directory. Cancel exits without a SessionStart, so the record keeps its cwd.
    if (ev.kind === "SessionStart" && r.pendingRelocation && commitPendingRelocation(r)) {
      commitMetadata();
      broadcast({ type: "sessions.changed" });
    }
    if (ev.kind === "SessionStart") r.ready = true;
    const prev = r.live;
    const { next, effect } = hooks.reduce(prev, ev, { now: now(), newId: () => randomUUID() });

    // SessionStart is the authoritative id (including /clear's and /new's new one). A transcript_path is trusted only
    // inside this record's own project folder and named after that id.
    let conversationChanged = false;
    if (effect.adopt) {
      const id = effect.adopt.cliSessionId;
      const owner = adapterOf(r.cli).isSessionId(id) ? otherOwner(id, r) : undefined;
      if (owner) tuiWarn("adopt.refused", { session: r.sessionId, reason: "another session runs that conversation" });
      if (adapterOf(r.cli).isSessionId(id) && !owner && id !== r.cliSessionId) {
        // A title that came from the previous conversation must not stick: the row goes back to its folder name until
        // the new conversation's first prompt names it. A user title (M3) survives the /clear and /new.
        const hadAdoptedTitle = resetConversation(r, id);
        conversationChanged = true;
        if (hadAdoptedTitle) broadcast({ type: "sessions.changed" });
        commitMetadata();
      }
    }
    if (ev.transcriptPath && ev.sessionId && adapterOf(r.cli).transcript.available) {
      try {
        const file = resolve(ev.transcriptPath);
        if (adapterOf(r.cli).transcript.ownsPath(file, r.cwd, ev.sessionId)) {
          r.transcriptPath = file;
          r.transcriptExists = undefined;
        }
      } catch {}
    }
    r.live = next;
    // A turn's own start: the CLI-idle settle may not act on the first moments of it (its holder writes `busy` shortly after).
    if (ev.kind === "UserPromptSubmit" || (next.turn && !prev.turn)) r.turnStartedAt = now();
    if (next.live !== prev.live) {
      tuiLog("state", { session: r.sessionId, state: next.live, previous: prev.live });
      emitSessionEvent(r, "state");
    }
    // A prompt starts a turn: the idle fallback must not fire behind it.
    if (ev.kind === "UserPromptSubmit") {
      clearTimeout(r.idleTimer);
      r.idleTimer = undefined;
    }

    if (effect.titleReset !== undefined && !r.userTitle) {
      r.name = effect.titleReset;
      r.titleAdopted = false;
      commitMetadata();
      broadcast({ type: "sessions.changed" });
    }
    if (effect.resolveCard) {
      // The reducer already removed the card from `next`; the previous card's id is in the effect.
      clearTimeout(r.cardTimer);
      r.cardTimer = undefined;
      broadcast({ type: "permission.resolved", sessionId: r.sessionId, cardId: effect.resolveCard.cardId, decision: effect.resolveCard.decision });
    }
    if (effect.openCard) {
      broadcast({ type: "permission", sessionId: r.sessionId, card: effect.openCard });
      clearTimeout(r.cardTimer);
      r.cardTimer = setTimeout(() => {
        if (closed) return;
        const expired = hooks.expireCard(r.live);
        if (expired.effect.resolveCard) {
          r.live = expired.next;
          broadcast({ type: "permission.resolved", sessionId: r.sessionId, cardId: expired.effect.resolveCard.cardId, decision: "timeout" });
        }
      }, cardTtlMs);
      r.cardTimer.unref?.();
    }
    if (effect.transcriptChanged || conversationChanged) broadcastTranscriptChangedSoon(r);
    // Broadcast the base state only when it (or the card/activity/hook health) actually changed, and after a card frame.
    if (hooksChanged || (next !== prev && (next.live !== prev.live || next.activity !== prev.activity || next.card?.cardId !== prev.card?.cardId || next.error !== prev.error))) broadcastState(r);
    if (effect.exited) {
      onHookExit(r);
      return;
    }
    flushPendingPrompt(r);
    scheduleTranscriptCheck(r);
  };

  const hook = (sessionId: string, token: string, payload: unknown): "ok" | "not_found" | "unauthorized" => {
    const r = records.get(sessionId);
    if (!r) return "not_found";
    if (!tokenOk(r, token)) return "unauthorized";
    try {
      applyHook(r, payload);
    } catch (e) {
      // A valid-token hook can never fail the CLI: log one redacted line, still answer 200. Never the body/token.
      // No session id/path here either (the hook endpoint's rule: logs carry no per-session secret-bearing path).
      console.warn(`tui: hook handling failed: ${(e as Error).message}`);
    }
    return "ok";
  };

  /** The wire row of one record (Q6 shape): an exited session is the idle row state (protocol list semantics), a running
   *  one carries its live hook state so a fresh page shows the right header before the first broadcast. */
  const row = (r: TuiRecord): TuiSessionRow => {
    const a = adapterOf(r.cli);
    const file = resolveTranscriptPath(r);
    let transcript = false;
    if (file) {
      const cached = r.transcriptExists;
      if (cached?.file === file) transcript = cached.exists;
      else r.transcriptExists = { file, exists: (transcript = existsSync(file)) };
    }
    return {
      id: r.sessionId,
      cwd: r.cwd,
      state: stateOf(r),
      cli: r.cli,
      capabilities: a.capabilities,
      ...(r.workflow && { workflow: workflowSessionInfo(r.workflow) }),
      terminalId: tuiTerminalId(r.sessionId),
      cliSessionId: r.cliSessionId,
      title: r.name,
      lastActivity: r.createdAt,
      transcript,
    };
  };

  const record = (sessionId: string): TuiRecord | undefined => records.get(sessionId);

  /** The persisted row of a record: the outward state is derived from its lifecycle phase. */
  const metaFor = (r: TuiRecord): TuiMeta =>
    metaOf({
      sessionId: r.sessionId,
      cli: r.cli,
      cliSessionId: r.cliSessionId,
      name: r.name,
      cwd: r.cwd,
      createdAt: r.createdAt,
      state: outwardStateOf(r.phase),
      ...(r.previousCliSessionIds !== undefined && { previousCliSessionIds: r.previousCliSessionIds }),
      ...(r.exitCode !== undefined && { exitCode: r.exitCode }),
      ...(r.exitedAt !== undefined && { exitedAt: r.exitedAt }),
      ...(r.hookToken !== undefined && { hookToken: r.hookToken }),
      ...(r.userTitle === true && { userTitle: true as const }),
      ...(r.workflow !== undefined && { workflow: r.workflow }),
    });

  const registryRows = () => [...records.values()].map(metaFor);
  /** Structural lifecycle commit (create/close/delete/restart completion, startup migration/claim, exit): atomically
   *  persisted synchronously before the operation resolves, flushing pending non-critical metadata in the same snapshot. */
  const commit = () => {
    if (closed) return; // close() saved the last-good rows; an async continuation must not write an empty registry
    try {
      registry.change((d) => (d.sessions = registryRows()));
    } catch (e) {
      console.warn(`tui: saving the registry failed, keeping it in memory:`, e);
    }
  };
  /** Non-critical metadata (title adopt/reset, previousCliSessionIds, relocation): coalesced into one atomic async write
   *  per ≤100ms window (ADR-0053 §5), serialized so an older snapshot can never overwrite a newer one. */
  const commitMetadata = () => {
    if (closed) return;
    try {
      registry.schedule((d) => (d.sessions = registryRows()));
    } catch (e) {
      console.warn(`tui: saving the registry failed, keeping it in memory:`, e);
    }
  };
  /** Flushes pending coalesced metadata (startup migrations must be durable before `start()` resolves). */
  const flushMetadata = async () => {
    if (closed) return;
    try {
      await registry.flush();
    } catch (e) {
      console.warn(`tui: saving the registry failed, keeping it in memory:`, e);
    }
  };
  const flushMetadataSync = () => {
    try {
      registry.flushSync();
    } catch (e) {
      console.warn(`tui: saving the registry failed, keeping it in memory:`, e);
    }
  };

  /** A cwd still usable: exists and inside the allowlisted roots. */
  const cwdOk = (cwd: string) => {
    if (o.allowed && !o.allowed(cwd)) return false;
    try {
      return statSync(cwd).isDirectory();
    } catch {
      return false;
    }
  };

  /** Removes a session's FIFO once nothing can write to it again (prune/tombstone/gone); restart recreates it. */
  const sweepFifo = (sessionId: string) => {
    try {
      rmSync(fifoPath(o.stateDir, sessionId), { force: true });
    } catch {}
  };

  /** The runtime of one running session (create, reconcile #1, restart): FIFO reader, ring, one Attach PTY, listeners. */
  const wireRuntime = (rec: TuiRecord) => {
    const fifo = fifoPath(o.stateDir, rec.sessionId);
    const runtime = createTuiRuntime({
      sessionId: rec.sessionId,
      tmuxName: tmuxNameOf(rec.sessionId),
      attachArgv: adapter.attachArgv(tmuxNameOf(rec.sessionId)),
      cwd: runtimeCwdOf(rec),
      fifoPath: fifo,
      ring: new TuiRingBuffer(o.ringBytes ?? TUI_RING_BUFFER_BYTES),
      // Liveness for the runtime's retry-exhaustion check: the tmux session must exist AND its pane's Driver must not
      // be dead (remain-on-exit keeps the session after the CLI process exits). A failed pane read is unconfirmed and
      // stays alive so a probe hiccup never falsely marks a running session exited; the 500 ms pane poll still wins.
      hasSession: async (n) => {
        if (!(await adapter.hasSession(n))) return false;
        try {
          return !(await adapter.inspect(n)).dead;
        } catch {
          return true;
        }
      },
      // A6: the runtime reconnects a lost FIFO once; the manager re-establishes the pipe-pane writer that closed with it.
      repairFifo: async () => {
        await ensureFifo(fifo);
        await adapter.runPipePane(tmuxNameOf(rec.sessionId), fifo);
      },
      // Only a confirmed tmux/Driver exit transitions the runtime to exited (pipe exhaustion with a live pane degrades
      // inside the runtime and stops here); the pane poll stops with markExited.
      onState: (state) => {
        if (state === "exited") markExited(rec);
      },
      ...(o.spawnPty && { spawnPty: o.spawnPty }),
      ...(o.writeMaster && { writeMaster: o.writeMaster }),
      ...(o.makeSource && { makeSource: o.makeSource }),
      ...(o.listenerBacklogBytes !== undefined && { listenerBacklogBytes: o.listenerBacklogBytes }),
      ...(o.resetMinIntervalMs !== undefined && { resetMinIntervalMs: o.resetMinIntervalMs }),
      ...(o.now && { now: o.now }),
    });
    rec.runtime = runtime;
    return runtime;
  };

  /** Starts the runtime: capture-pane seeds the ring before any live draw (Q6.7), then the Attach PTY and the FIFO reader.
   *  `capture`: the screen read by the caller before it touched the pane's pipe (the reconcile), else read here. */
  const startRuntime = async (rec: TuiRecord, capture?: string) => {
    const runtime = wireRuntime(rec);
    let screen = capture ?? "";
    if (capture === undefined)
      try {
        screen = await adapter.capturePane(tmuxNameOf(rec.sessionId));
      } catch {}
    if (screen) runtime.seedRing(Buffer.from(screen));
    runtime.start();
    rec.phase = transitionLifecycle(rec.phase, { type: "runtimeStarted" });
    // A SessionStart that arrived while the runtime was starting may already have made the prompt deliverable.
    flushPendingPrompt(rec);
    // M2: the transcript baseline, and the no-hook health window (a hookless/orphan pane degrades, never blocks).
    // A restored CLI already loaded its hooks before this daemon started: while it is idle no hook is due (the startup
    // window would report a healthy conversation as stale until the next prompt).
    rec.transcriptActivity = false;
    baselineTranscript(rec);
    if (rec.hooks !== "degraded" && !rec.restored) armHealth(rec);
    armIdle(rec);
    // The exit poll (DESIGN section 6.3): pane_dead is the signal; unref'd, cleared on exit and close.
    clearInterval(rec.poll);
    rec.poll = setInterval(() => void pollExit(rec), STATE_POLL_MS);
    rec.poll.unref?.();
    o.addProject?.(runtimeCwdOf(rec));
  };

  /** Every per-record timer (the exit poll, hook health/exit, the debounced transcript check, the card TTL). */
  const clearTimers = (rec: TuiRecord) => {
    clearInterval(rec.poll);
    rec.poll = undefined;
    rec.pollInFlight = undefined;
    rec.transcriptPollInFlight = undefined;
    clearTimeout(rec.hookExitTimer);
    clearTimeout(rec.hookHealthTimer);
    clearTimeout(rec.idleTimer);
    clearTimeout(rec.transcriptTimer);
    clearTimeout(rec.transcriptChangeTimer);
    clearTimeout(rec.cardTimer);
    clearTimeout(rec.promptRetryTimer);
    clearTimeout(rec.stateTimer);
    rec.hookExitTimer = rec.hookHealthTimer = rec.transcriptTimer = rec.transcriptChangeTimer = rec.cardTimer = rec.promptRetryTimer = rec.stateTimer = undefined;
  };

  /** Detaches every live listener of a record and cancels all its attach claims (pending holders included). */
  const clearListeners = (rec: TuiRecord) => {
    const detached = new Set<() => void>();
    for (const l of rec.listeners.values()) {
      if (!l.detach) continue;
      detached.add(l.detach);
      l.detach();
    }
    rec.listeners.clear();
    for (const sub of attachSubs.cancelAllForSession(rec.sessionId)) {
      const d = sub.resource?.detach;
      if (d && !detached.has(d)) d();
    }
  };

  /** Drops the runtime of a record (listeners are told nothing extra: the state frame follows) and stops its poll. */
  const dropRuntime = (rec: TuiRecord) => {
    clearTimers(rec);
    rec.pendingPrompt = undefined;
    rec.ready = undefined;
    // An exitPending grace ends when its runtime goes away: the phase is now fully exited.
    if (rec.phase === "exitPending") rec.phase = transitionLifecycle(rec.phase, { type: "finalizeExit" });
    clearListeners(rec);
    rec.runtime?.close();
    rec.runtime = undefined;
  };

  const create = async ({ cwd, name, cli: requestedCli, resume, resumeSessionId, prompt }: CreateTuiSession): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (o.allowed && !o.allowed(cwd)) return { code: "cwd_not_allowed", message: `not inside the allowlisted roots: ${cwd}` };
    const cliName = requestedCli ?? resolveDefaultCli(cwd);
    const a = adapters.get(cliName);
    if (!a) return { code: "bad_request", message: `no CLI adapter for ${cliName}` };
    if (prompt !== undefined) {
      if (!isValidTuiPrompt(prompt)) return { code: "bad_request", message: TUI_PROMPT_RULE };
      const cap = a.capabilities.promptDelivery;
      if (!cap.supported) return { code: "prompt_delivery_unsupported", message: cap.reason ?? `prompt delivery is not supported by ${a.id}` };
    }
    // A deleted conversation is refused before touching the CLI binary or transcript store: it is unrecoverable.
    if (resumeSessionId !== undefined && dismissed.has(resumeSessionId)) return { code: "session_deleted", message: "that conversation was deleted" };
    const tx = a.transcript;
    const transcript = tx.probe;
    const resolved = a.resolveBinary();
    if ("code" in resolved) return resolved;
    const bin = resolved.bin;
    if (a.preflight) {
      const failure = await a.preflight(bin);
      if (failure) return failure;
    }
    if (await adapter.missing()) return { code: "tmux_missing", message: tmuxMissingMessage() };
    if (resume === "last") return { code: "bad_request", message: 'resume: "last" needs a per-project choice; M3 restores it' };
    if (resume !== undefined && resumeSessionId !== undefined) return { code: "bad_request", message: "resume and resumeSessionId exclude each other" };
    try {
      statSync(cwd).isDirectory();
    } catch {
      return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${cwd}` };
    }
    let releaseCli: (() => void) | undefined;
    if (resumeSessionId !== undefined) {
      if (!a.capabilities.continueInTui.supported) {
        return { code: "not_supported", message: a.capabilities.continueInTui.reason ?? `Resume is not available for ${a.id}` };
      }
      if (!a.isSessionId(resumeSessionId)) return { code: "bad_request", message: "resumeSessionId must be a CLI Session ID" };
      if ([...records.values()].some((r) => r.cli === cliName && ownsConversation(r, resumeSessionId))) return { code: "session_owned", message: "another TUI Session owns that conversation" };
      // Another CLI (a terminal `claude -r`, an SDK session, or an unidentifiable Pi process) drives it: two CLIs on one
      // transcript would corrupt it. Adapters with a conservative gate (Pi) use mayHoldAny; others use heldByAny.
      let held = false;
      try {
        held = !!transcript && (await (transcript.mayHoldAny ?? transcript.heldByAny).call(transcript, cwd, resumeSessionId));
      } catch {}
      if (held) return { code: "session_running", message: "that conversation is running in a terminal or another CLI; exit it first" };
      if (tx.available && !tx.exists(cwd, resumeSessionId)) return { code: "no_transcript", message: "no transcript of that conversation in this folder" };
      // GH-20: the same per-conversation serialization keyed by the source CLI conversation. A second Continue in TUI on
      // the same SDK conversation (or any overlapping lifecycle action keyed by it) is `busy`.
      releaseCli = mutex.tryAcquire(cliKey(resumeSessionId));
      if (!releaseCli) return busyFailure(resumeSessionId);
    }
    // A resumed conversation starts with the transcript's own derived title (the same title the external row showed).
    // Only an explicit rename (`tui.rename`) makes a title user-set; a carried AI/first-prompt title is never frozen.
    let initialName = name;
    let titleAdopted = false;
    if (resumeSessionId !== undefined && tx.available) {
      try {
        const info = await tx.info(resumeSessionId, { cwd });
        if (info?.summary) {
          initialName = info.summary;
          titleAdopted = true;
        }
      } catch {}
    }
    const sessionId = randomUUID();
    const cliSessionId = resumeSessionId ?? a.newSessionId();
    // An External conversation adopted from a Missing-cwd Session lives in another directory: its launch is relocated.
    const relocated = resumeSessionId !== undefined && (await resumeTranscriptElsewhere(a, cwd, resumeSessionId));
    let created = false; // new-session ran: a later failure kills it, never leaving an unmanaged tombstone
    // DESIGN section 7: the tmux name carries the whole Session ID (reconcile maps it back unambiguously).
    const tmuxName = tmuxNameOf(sessionId);
    // M2: the per-session token and settings are written BEFORE the CLI starts (`--settings` is read once at start).
    const rec: TuiRecord = {
      sessionId,
      cli: a.id,
      cliSessionId,
      name: initialName,
      cwd,
      createdAt: now(),
      phase: "starting",
      listeners: new Map(),
      hookToken: newHookToken(),
      live: a.hooks.initialState(),
      hooks: "unknown",
      ...(titleAdopted && { titleAdopted: true }),
      ...(a.discover && { discoverSnapshot: a.discover.snapshot(cwd) }),
      ...(prompt !== undefined && { pendingPrompt: prompt }),
    };
    // A reconcile sweep may run while this create awaits tmux: its settings file exists before its record does, so the
    // create holds the TUI key from here until completion (sweepSettings treats a held key as in flight).
    const releaseTui = mutex.tryAcquire(tuiKey(sessionId));
    if (!releaseTui) {
      releaseCli?.();
      return busyFailure(sessionId);
    }
    const injected = injectSettings(rec);
    // C6: a missing/unwritable settings folder never fails the session; the sidebars degrade instead.
    if (!injected?.ok) rec.hooks = "degraded";
    else refreshHookTrust(rec);
    try {
      await adapter.ensureConfig();
      await adapter.newSession(
        tmuxName,
        cwd,
        120,
        36,
        a.launchCommand({
          cwd,
          bin,
          sessionId,
          cliSessionId: cliSessionId,
          resume: resumeSessionId ? true : resume,
          ...(relocated && { relocated: true }),
          ...(injected?.ok && { hooks: injected }),
        }),
      );
      created = true;
      await makeFifo(fifoPath(o.stateDir, sessionId));
      await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, sessionId));
      await adapter.setSessionOptions(tmuxName);
      records.set(sessionId, rec);
      commit(); // the row survives a daemon restart from here on
      await startRuntime(rec);
      broadcastState(rec);
      broadcast({ type: "sessions.changed" });
      startDrift();
      startTranscriptPoll();
      startHousekeeping();
      void discoverOnce(rec);
      tuiLog("session.created", { session: sessionId, state: "running" });
      return { session: row(rec) };
    } catch (err) {
      // A partial create after new-session: no half-wired session is left behind (tmux killed, nothing registered).
      const current = records.get(sessionId);
      if (current) dropRuntime(current);
      if (created)
        try {
          await adapter.killSession(tmuxName);
        } catch {}
      records.delete(sessionId);
      try {
        a.hooks.remove(hooksDir, sessionId);
      } catch {}
      commit();
      return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
    } finally {
      releaseTui();
      releaseCli?.();
    }
  };

  /** Whether a record's conversation exists, using the Resume probe's own rule: the newest file of the cwd at/after the
   *  creation floor (a `/clear` leaves one there) or the stored id's own file. `unknown`: no probe, no projects folder or
   *  a failed read — an unknown conversation is never treated as empty. */
  const conversationPresence = async (rec: TuiRecord): Promise<"present" | "empty" | "unknown"> => {
    const a = adapterOf(rec.cli);
    const transcript = a.transcript.probe;
    if (!transcript) return "unknown";
    try {
      if (await transcript.newestFor(rec.cwd, rec.createdAt - 60_000)) return "present";
    } catch {
      return "unknown";
    }
    if (!a.transcript.available) return "unknown";
    return a.transcript.exists(rec.cwd, rec.cliSessionId) ? "present" : "empty";
  };

  /** An exited record with no conversation is not a Session: it leaves the registry with its settings and FIFO (best
   *  effort); the transcript is never touched. False when the record is still live, was restarted/deleted while the
   *  probe ran, or its conversation is present/unknown. The caller owns the save and broadcast. */
  const dropEmpty = async (rec: TuiRecord): Promise<boolean> => {
    if (closed || rec.phase !== "exited" || rec.runtime) return false;
    // A Workflow run keeps its record/row as exited until the user deletes the Session (ADR-0046).
    if (rec.workflow) return false;
    if ((await conversationPresence(rec)) !== "empty") return false;
    // Re-check after the await: only the same record, still exited and not restarted, may go.
    if (closed || records.get(rec.sessionId) !== rec || rec.phase !== "exited" || rec.runtime) return false;
    records.delete(rec.sessionId);
    dropRecordTranscript(rec);
    emitSessionEvent(rec, "deleted");
    try {
      adapterOf(rec.cli).hooks.remove(hooksDir, rec.sessionId);
    } catch {
      // Best effort: a leftover settings file never keeps an empty row.
    }
    sweepFifo(rec.sessionId);
    tuiLog("session.empty", { session: rec.sessionId });
    return true;
  };

  /** The exit path's cleanup: drop the empty record, save, and hide its row everywhere. */
  const removeIfEmpty = async (rec: TuiRecord): Promise<boolean> => {
    if (!(await dropEmpty(rec))) return false;
    commit();
    broadcast({ type: "sessions.changed", deleted: rec.sessionId });
    return true;
  };

  /** After Delete, hide these CLI conversations until the CLI's own cleanup removes their transcripts. */
  const dismissConversations = (entries: readonly { id: string; cli: CliName; cwd: string }[]) => {
    if (!entries.length) return;
    try {
      dismissed.add(entries);
    } catch (e) {
      console.warn("tui: saving dismissed conversations failed, keeping them in memory:", e);
    }
    startHousekeeping();
  };

  /** True when the adapter's own transcript store is available and proves the conversation has no transcript. */
  const transcriptGone = (a: CliAdapter, cwd: string, id: string): boolean => {
    if (!a.transcript.available) return false;
    try {
      return !a.transcript.exists(cwd, id);
    } catch {
      return false;
    }
  };

  let housekeeping: NodeJS.Timeout | undefined;
  /** The CLI itself owns transcript retention (Claude `cleanupPeriodDays`, each CLI's own store): a periodic read-only
   *  check aligns daemon state with it: drop dismissed entries once the transcript is gone, and drop exited rows whose
   *  transcript the CLI removed (the same empty-row rule as the startup reconcile). Never deletes a transcript. */
  const housekeepingTick = async () => {
    if (closed) return;
    const gone = dismissed.all().filter((e) => {
      const a = adapters.get(e.cli);
      return !!a && transcriptGone(a, e.cwd, e.id);
    });
    if (gone.length) {
      try {
        dismissed.remove(gone.map((e) => e.id));
      } catch (e) {
        console.warn("tui: saving dismissed conversations failed, keeping them in memory:", e);
      }
      for (const e of gone) dropExternalTranscript(adapters.get(e.cli), e.cwd, e.id);
      tuiLog("dismissed.cleaned", { count: gone.length });
    }
    for (const rec of [...records.values()]) {
      if (closed) return;
      if (rec.phase !== "exited" || rec.runtime) continue;
      const a = adapters.get(rec.cli) ?? defaultAdapter;
      if (!transcriptGone(a, rec.cwd, rec.cliSessionId)) continue;
      if (await dropEmpty(rec)) {
        if (closed) return;
        commit();
        broadcast({ type: "sessions.changed", deleted: rec.sessionId });
      }
    }
  };
  const startHousekeeping = () => {
    if (closed || housekeeping) return;
    housekeeping = setInterval(() => void housekeepingTick(), o.housekeepingMs ?? HOUSEKEEPING_MS);
    housekeeping.unref?.();
  };

  /** The one exit path (pane_dead poll, a gone tmux server, a second Attach PTY death, a hook's real SessionEnd): idempotent. */
  const markExited = (rec: TuiRecord, exitCode?: number) => {
    if (rec.phase === "exited") return;
    const announced = rec.phase === "exitPending";
    clearPendingRelocation(rec);
    rec.phase = transitionLifecycle(rec.phase, { type: "finalizeExit" });
    rec.pendingPrompt = undefined;
    clearTimeout(rec.promptRetryTimer);
    rec.promptRetryTimer = undefined;
    rec.exitCode = exitCode;
    if (rec.exitedAt === undefined) rec.exitedAt = now();
    tuiLog("state", { session: rec.sessionId, state: "exited", code: rec.exitCode ?? "unknown" });
    closeCard(rec, "timeout");
    clearTimers(rec);
    const runtime = rec.runtime;
    rec.runtime = undefined;
    clearListeners(rec);
    runtime?.close();
    commit();
    // A SessionEnd already announced the exit; only the poll/hookless path broadcasts it.
    if (!announced) broadcastState(rec);
    emitSessionEvent(rec, "exited");
    // Never blocks the exit path: a session that produced nothing is not a Session and its row goes once the probe answers.
    void removeIfEmpty(rec);
  };

  const pollExit = async (rec: TuiRecord) => {
    const isExited = () => rec.phase === "exited";
    if (closed || isExited() || rec.pollInFlight) return;
    // Per-record single-flight: a slow inspect must not let the 500 ms interval stack overlapping probes.
    const token = {};
    rec.pollInFlight = token;
    try {
      const info = await adapter.inspect(tmuxNameOf(rec.sessionId));
      if (closed || isExited()) return;
      if (info.dead) {
        // pane_dead_status is empty right at the exit (seen once) but a signal-killed pane never reports one ("80 24 1"):
        // wait a couple of polls for a code, then record the exit with an unknown code rather than never exiting.
        const code = /^-?\d+$/.test(info.deadStatus) ? Number(info.deadStatus) : undefined;
        if (code === undefined) {
          rec.deadNoCode = (rec.deadNoCode ?? 0) + 1;
          if (rec.deadNoCode <= 2) return;
        } else rec.deadNoCode = 0;
        tuiLog("pty.exit", { session: rec.sessionId, code: code ?? "unknown" });
        markExited(rec, code);
      } else rec.deadNoCode = 0;
    } catch {
      if (closed || isExited()) return;
      // A gone tmux server answers like a dead pane: mark it exited too.
      markExited(rec);
    } finally {
      if (rec.pollInFlight === token) rec.pollInFlight = undefined;
    }
  };

  /** A fresh xterm write of the pane's current screen (tmux capture-pane + cursor + the app's enabled modes) and the
   *  pane geometry it was captured at; undefined when tmux has no answer (tests without a real pane fall back to the
   *  ring snapshot). The screen is rendered with autowrap off at absolute rows, so it is only lossless in a terminal
   *  grid of exactly `cols` x `rows`: the client resizes its xterm to that geometry before writing it. */
  const screenSnapshot = async (rec: TuiRecord): Promise<{ scrollback: string; cols: number; rows: number } | undefined> => {
    const runtime = rec.runtime;
    if (!runtime) return undefined;
    const name = tmuxNameOf(rec.sessionId);
    // All tmux queries in one round trip: the attach reply is what fills an empty terminal, so its latency is visible.
    const [captured, cursor, size] = await Promise.all([
      adapter.capturePane(name).then(
        (text) => text,
        () => undefined,
      ),
      adapter.paneCursor(name).catch(() => undefined),
      adapter.paneSize(name).catch(() => undefined),
    ]);
    if (!captured) return undefined;
    const screen = captured;
    const modes = new Set(runtime.modes());
    if (cursor?.alternate) modes.add(1049);
    // A runtime that attached to an already-running pane saw no startup mode setup: tmux's mouse flag restores the
    // classic tracking modes (the app's periodic mode frame carries the rest).
    if (cursor?.mouse && ![1000, 1002, 1003, 1006].some((m) => modes.has(m))) for (const m of [1000, 1002, 1003, 1006]) modes.add(m);
    const text = renderScreenSnapshot({
      screen,
      cursorX: cursor?.x ?? 0,
      cursorY: cursor?.y ?? 0,
      cursorVisible: cursor?.visible ?? true,
      modes,
    });
    const fallback = runtime.geometry();
    return {
      scrollback: Buffer.from(text, "utf8").toString("base64"),
      cols: size?.cols ?? fallback.cols,
      rows: size?.rows ?? fallback.rows,
    };
  };

  const attach = async (sessionId: string, owner: object, l: TuiListener): Promise<{ scrollback: string; cols: number; rows: number; flush: () => void } | TuiManagerFailure> => {
    // A page reconnecting after a daemon restart (or a tab restored from the cached list) may attach before the startup
    // reconcile has wired the session's runtime: wait for it, so a live session attaches instead of answering
    // session_not_found (the record's outcome — live, exited, gone — is decided by the reconcile).
    if (started) await started.catch(() => {});
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    // List/state and attach share the same lifecycle phase decision: live attach only in live phases, a final snapshot
    // during the exitPending grace, never a live subscription for a row the list already shows as exited.
    const mode = attachModeOf(rec.phase);
    if (mode === "reject" || !rec.runtime) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const runtime = rec.runtime;
    if (mode === "snapshot") {
      // exitPending (the ≤5 s grace after a real SessionEnd): allow one final screen snapshot, never subscribe to live output.
      let snapshot: Awaited<ReturnType<typeof screenSnapshot>>;
      try {
        snapshot = await screenSnapshot(rec);
      } catch {
        snapshot = undefined;
      }
      const live = record(sessionId);
      if (!live || live.runtime !== runtime || attachModeOf(live.phase) === "reject") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      // Read the ring fallback without keeping a listener (detach synchronously before returning).
      const ring = runtime.attach(() => {});
      ring.detach();
      tuiLog("attach", { session: sessionId, state: stateOf(live), listeners: live.listeners.size });
      return {
        scrollback: snapshot?.scrollback ?? ring.scrollback,
        cols: snapshot?.cols ?? ring.cols,
        rows: snapshot?.rows ?? ring.rows,
        flush: () => {},
      };
    }
    // Live attach: register a pending placeholder and add its holding listener in one synchronous critical section,
    // superseding any earlier claim for this owner+session. Output that arrives while tmux answers the snapshot is held
    // in the bounded held window and released by flush() after the caller sends the snapshot (never torn, never twice).
    const { claim, previous } = attachSubs.begin(owner, sessionId, runtime);
    let holding = true;
    const held = claim.held;
    let suspended = false;
    let resetSent = false;
    let attached: ReturnType<TuiRuntime["attach"]> | undefined;
    let proxy: TuiListener | undefined;
    let committed = false;
    const sendReset = () => {
      if (resetSent) return;
      resetSent = true;
      l.onReset?.();
    };
    /** Pauses this listener permanently (until its next attach replaces it) with zero further frames/held bytes. */
    const suspend = () => {
      if (suspended) return;
      suspended = true;
      attached?.detach();
      attached = undefined;
      held.clear();
    };
    const onOutput = (data: string) => {
      if (suspended) return;
      if (holding) {
        if (!held.addOutput(data)) suspend();
      } else l.onOutput(data);
    };
    const onResize = (cols: number, rows: number) => {
      if (suspended) return;
      if (holding) {
        if (!held.addResize(cols, rows)) suspend();
      } else l.onResize?.(cols, rows);
    };
    const onReset = () => {
      if (holding) {
        // Snapshot still pending: stop holding/streaming; flush() emits the one reset frame after tui.attach.result.
        suspend();
        return;
      }
      if (suspended) return;
      suspend();
      sendReset();
    };
    // Detaches only this claim's runtime listener and removes only this claim's placeholder from the table.
    const cleanupOwn = () => {
      holding = false;
      attached?.detach();
      attached = undefined;
      attachSubs.release(claim);
      const currentRecord = record(sessionId);
      if (currentRecord && proxy && currentRecord.listeners.get(owner) === proxy) {
        currentRecord.listeners.delete(owner);
        tuiLog("detach", { session: sessionId, state: stateOf(currentRecord), listeners: currentRecord.listeners.size });
        if (!currentRecord.listeners.size) broadcastState(currentRecord, false);
      }
    };
    try {
      // The atomic replace begins here: add the new runtime listener, bind its resource, remove the previous claim's
      // runtime listener and its subscription table entry in one synchronous section (no await in between). The new
      // claim's table entry is installed in the commit section below.
      const previousListener = rec.listeners.get(owner);
      let handle: ReturnType<TuiRuntime["attach"]>;
      try {
        handle = runtime.attach(onOutput, l.backlog, onResize, onReset);
        attached = handle;
        attachSubs.bind(claim, { detach: handle.detach });
        proxy = { ...l, onOutput, onResize, detach: handle.detach };
        if (previousListener) {
          if (previousListener.detach && previousListener.detach !== previous?.resource?.detach) previousListener.detach();
          rec.listeners.delete(owner);
        }
        previous?.resource?.detach?.();
      } catch (e) {
        // The new listener could not be installed: clean only this claim's resources and the invalidated previous one.
        previous?.resource?.detach?.();
        if (previousListener && rec.listeners.get(owner) === previousListener) rec.listeners.delete(owner);
        attachSubs.release(claim);
        held.clear();
        throw e;
      }
      let snapshot: Awaited<ReturnType<typeof screenSnapshot>>;
      try {
        snapshot = await screenSnapshot(rec);
      } catch {
        snapshot = undefined;
      }
      // The snapshot await ended: everything below is synchronous (the atomic commit section).
      const live = record(sessionId);
      if (!attachSubs.isCurrent(claim)) {
        // A newer attach began while this snapshot was read: wake stale, self-detach (finally), never write the table.
        // When superseded (a newer claim is current) answer the normal result shape; the client drops stale replies by
        // its own attachSeq guard. When cancelled (detach/close), report the session is no longer attached.
        if (attachSubs.current(owner, sessionId) !== undefined && live && live.runtime === runtime && attachModeOf(live.phase) === "live") {
          return {
            scrollback: snapshot?.scrollback ?? handle.scrollback,
            cols: snapshot?.cols ?? handle.cols,
            rows: snapshot?.rows ?? handle.rows,
            flush: () => {},
          };
        }
        return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      }
      // The runtime may have exited or been restarted while tmux answered: never register onto a gone one.
      if (!live || live.runtime !== runtime) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      // A SessionEnd may have moved the record into exitPending while the snapshot was captured: finish as a snapshot-only
      // attach (no persistent listener) so the row stays consistent with its live stream.
      if (attachModeOf(live.phase) !== "live") {
        if (attachModeOf(live.phase) !== "snapshot") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
        return {
          scrollback: snapshot?.scrollback ?? handle.scrollback,
          cols: snapshot?.cols ?? handle.cols,
          rows: snapshot?.rows ?? handle.rows,
          flush: () => {},
        };
      }
      // Promote the pending claim and broadcast inside the same synchronous commit; exceptions above leave
      // `committed` false so finally cleans only this claim.
      if (attachSubs.commit(claim).kind !== "commit") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      live.listeners.set(owner, proxy!);
      broadcastState(live, true);
      tuiLog("attach", { session: sessionId, state: stateOf(live), listeners: live.listeners.size });
      committed = true;
      return {
        scrollback: snapshot?.scrollback ?? handle.scrollback,
        cols: snapshot?.cols ?? handle.cols,
        rows: snapshot?.rows ?? handle.rows,
        flush: () => {
          if (!attachSubs.isCurrent(claim)) {
            holding = false;
            held.clear();
            return;
          }
          holding = false;
          if (suspended) {
            // Overflowed while the snapshot was captured: the bounded held window was dropped; one reset frame
            // tells the client to re-attach for a fresh snapshot and ordered live stream.
            sendReset();
            return;
          }
          for (const item of held.drain()) {
            if (item.kind === "output") l.onOutput(item.data);
            else l.onResize?.(item.cols, item.rows);
          }
        },
      };
    } finally {
      if (!committed) cleanupOwn();
    }
  };

  const detach = (sessionId: string, owner: object) => {
    const rec = record(sessionId);
    const cancelled = attachSubs.cancel(owner, sessionId);
    cancelled?.resource?.detach?.();
    const l = rec?.listeners.get(owner);
    if (rec && l) {
      if (l.detach && l.detach !== cancelled?.resource?.detach) l.detach();
      rec.listeners.delete(owner);
      tuiLog("detach", { session: sessionId, state: stateOf(rec), listeners: rec.listeners.size });
      if (!rec.listeners.size) broadcastState(rec, false);
    } else if (rec && cancelled) {
      // A pending claim cancelled before commit: its runtime listener is detached; mirror that in the state frame even
      // when the visible fields match the last frame (the cancelled claim still superseded a subscription attempt).
      if (!rec.listeners.size) broadcastState(rec, false, true);
    }
  };

  const detachAll = (owner: object) => {
    for (const [id] of records) detach(id, owner);
    for (const sub of attachSubs.cancelAllForOwner(owner)) sub.resource?.detach?.();
  };

  const terminal = (id: string) => {
    if (!id.startsWith("tui:")) return undefined;
    const rec = record(id.slice(4));
    if (!rec?.runtime) return undefined;
    const runtime = rec.runtime;
    return {
      sessionId: rec.sessionId,
      write: (data: string) => runtime.write(data),
      resize: (cols: number, rows: number) => runtime.resize(cols, rows),
    };
  };

  // ---- Startup reconcile (plan section 2) -------------------------------------------------------------------------------

  /** The apply of one plan: the tmux/fs side effects; the record map is rewritten as plans are applied. */
  /** The exited state of a record: stamp `exitedAt` only on a running→exited transition (a persisted exited row keeps
   *  the real exit time, which is what the 7-day prune measures). `code` undefined keeps the row's last known code. */
  const exitRecord = (rec: TuiRecord, code?: number) => {
    if (outwardStateOf(rec.phase) !== "exited") rec.exitedAt = now();
    clearPendingRelocation(rec);
    rec.phase = transitionLifecycle(rec.phase, { type: "finalizeExit" });
    if (code !== undefined) rec.exitCode = code;
  };

  const applyPlan = async (plans: ReturnType<typeof decide>) => {
    let changed = false;
    for (const p of plans) {
      if (closed) return changed; // close() won: no record may change after its last-good save
      const current = "sessionId" in p ? record(p.sessionId) : undefined;
      // A record with a runtime is live in THIS process (create() before/during the reconcile): a plan based on the
      // pre-reconcile row must neither replace it, rebuild a second runtime, nor mark it exited while its PTY runs (M1
      // review #1). Only the create's own row owns it.
      if (current?.runtime && p.kind !== "live") continue;
      if (p.kind === "prune") {
        const rec = current;
        if (rec?.runtime) continue;
        try {
          await adapter.killSessionQuiet(tmuxNameOf(p.sessionId));
        } catch {}
        rec && dropRuntime(rec);
        for (const a of adapters.values())
          try {
            a.hooks.remove(hooksDir, p.sessionId);
          } catch {}
        sweepFifo(p.sessionId);
        records.delete(p.sessionId);
        changed = true;
      } else if (p.kind === "live") {
        const rec = current;
        // A create during the probe already wired its runtime: it is not an orphan to rebuild (risk 1).
        if (!rec || rec.runtime) continue;
        try {
          await rebuildLive(rec);
          changed = true;
        } catch {
          tuiWarn("reconnect.failed", { session: rec.sessionId });
          rec.runtime = undefined;
          markExited(rec);
          changed = true;
        }
      } else if (p.kind === "dead") {
        // Row 2: the tombstone is recorded (exit code, time) then cleaned. An already-exited row keeps its exitedAt so
        // the 7-day prune still measures from the real exit (M1 review #4).
        const rec = current;
        if (rec) {
          exitRecord(rec, p.exitCode);
          dropRuntime(rec);
        }
        try {
          await adapter.killSessionQuiet(tmuxNameOf(p.sessionId));
          sweepFifo(p.sessionId);
          tuiLog("tombstone.cleaned", { session: p.sessionId, code: p.exitCode ?? "unknown" });
        } catch (e) {
          console.warn(`tui ${p.sessionId}: a dead tombstone stays (kill-session failed):`, e);
        }
        changed = true;
      } else if (p.kind === "gone") {
        // Rows 3/4/10: tmux gone (or the cwd unusable): exited, no kill. A persisted exited row keeps its exitedAt.
        const rec = current;
        if (rec) {
          exitRecord(rec, p.exitCode);
          dropRuntime(rec);
        }
        sweepFifo(p.sessionId);
        changed = true;
      } else if (p.kind === "adopt") {
        // Row 5: a live adeck_* with no row: the name's id when it is adeck_<uuid> (a lost registry keeps the ids).
        // A create during the probe already owns this id and its runtime: not an orphan (guarded above).
        // A live CLI's transcript is the conversation it is really in; else the newest of the folder; else a fresh id.
        const a = defaultAdapter;
        const probe = a.transcript.probe;
        const cliSessionId = (await probe?.newestHeldFor(p.cwd).catch(() => undefined)) ?? (await probe?.newestFor(p.cwd).catch(() => undefined)) ?? a.newSessionId();
        const rec: TuiRecord = {
          sessionId: p.sessionId,
          cli: a.id,
          cliSessionId,
          name: p.cwd.split("/").filter(Boolean).pop() ?? p.cwd,
          cwd: p.cwd,
          createdAt: now(),
          phase: "starting",
          listeners: new Map(),
          hookToken: newHookToken(),
          // An adopted pane was started without `--settings`: its hooks cannot work until it is restarted (R10).
          live: a.hooks.initialState(),
          hooks: "degraded",
        };
        records.set(p.sessionId, rec);
        tuiLog("session.adopted", { session: p.sessionId, state: "running" });
        try {
          await rebuildLive(rec);
        } catch (e) {
          console.warn(`tui ${p.sessionId}: adopting failed, marking it exited:`, e);
          markExited(rec);
        }
        changed = true;
      } else if (p.kind === "refuse") {
        // Row 6: an orphan in a forbidden cwd is ours to clean (it was adeck_*, never shown).
        try {
          await adapter.killSessionQuiet(p.tmuxName);
          tuiLog("session.refused", { tmux: p.tmuxName });
        } catch (e) {
          console.warn(`tui: could not kill the orphan ${p.tmuxName}:`, e);
        }
      }
    }
    return changed;
  };

  /** The pane's own CLI holder is the ground truth of its conversation (`pane_pid` → `~/.claude/sessions/<pid>.json`).
   *  Reconcile uses it to repair a record another session's drift pointed at one conversation: each live pane again holds
   *  the conversation it is really in, so no two rows show one history. A pane whose holder is missing or SDK-owned is
   *  left as is (a CLI that kept no holder, an SDK CLI in the same folder). */
  const syncConversationFromPane = async (rec: TuiRecord) => {
    const a = adapterOf(rec.cli);
    const pid = await adapter.panePid(tmuxNameOf(rec.sessionId));
    if (pid !== undefined) rec.panePid = pid;
    // A managed process launched for an earlier conversation of this record (before an in-process `/new`, `/resume`, or
    // `/fork`) still carries that launch marker: keep it as a previous conversation so its transcript is not listed as an
    // External row and drift/adoption never revive it while this record exists.
    const launched = pid !== undefined ? a.launchedConversationOfPid?.(pid) : undefined;
    if (launched && launched !== rec.cliSessionId) rememberConversation(rec, launched, rec.cliSessionId);
    const holderOfPid = a.transcript.probe?.holderOfPid;
    if (!holderOfPid || pid === undefined) return;
    const holder = holderOfPid(pid);
    if (!holder || holder.sdk) return;
    // The holder may name a transcript finalized by a `continued-in` fork (the CLI's background job): the same
    // conversation now lives under a new Claude Session ID, which the record follows instead of naming the source.
    const next = (await continuedFrom(rec, holder.cliSessionId)) ?? holder.cliSessionId;
    if (next === rec.cliSessionId) return;
    adoptConversation(rec, next, "reconcile.conversation");
  };

  /** Row 1 / row 5: a live pane reconnects: unpipe, re-pipe once (risk 4: the old daemon's `cat` survives), backfill, runtime. */
  const rebuildLive = async (rec: TuiRecord) => {
    await syncConversationFromPane(rec);
    // The snapshot is in memory only, so a record restored after a daemon restart starts without one: without this
    // re-baseline, every earlier rollout in the folder (and every lock file) would look fresh to late discovery and an
    // old conversation could be adopted as the current one. Files that exist at reconnect time are not candidates;
    // only files that appear afterwards are (`/new`, `/clear`).
    refreshDiscoverSnapshot(rec);
    const tmuxName = tmuxNameOf(rec.sessionId);
    tuiLog("reconnect", { session: rec.sessionId, state: "running" });
    rec.phase = transitionLifecycle(rec.phase, { type: "restart" });
    rec.exitCode = undefined;
    rec.exitedAt = undefined;
    // The backfill first: pipe-pane writes the pane's CURRENT screen into the pipe when it starts, and unpipe-pane
    // clears the pipe; capture-pane before both keeps the backfill from doubling the whole screen into the ring.
    let capture = "";
    try {
      capture = await adapter.capturePane(tmuxName);
    } catch {}
    // The old pipe-pane's `cat` is a tmux child that outlived the daemon: removed before the one new pipe (a second
    // writer on the same FIFO would confuse the reader, risk 4).
    await adapter.unpipePane(tmuxName);
    await ensureFifo(fifoPath(o.stateDir, rec.sessionId));
    await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, rec.sessionId));
    // A live pane reconnects with the current session options too: an older daemon left `mouse off`, and a Codex TUI
    // only re-reads tmux's mouse flag on its own periodic probe (its transcript wheel scrolling needs mouse capture on).
    try {
      await adapter.setSessionOptions(tmuxName);
    } catch {}
    await startRuntime(rec, capture);
  };

  let started: Promise<void> | undefined;
  /** An exited record whose conversation a live CLI holds (a terminal `claude -r`, another daemon's SDK session) can
   *  never resume it and must not claim it: its title and transcript would be another live session's, and the TUI row
   *  would hide the live external conversation from the single list (I1/I2). Drop the exited record (its transcript
   *  stays untouched and is listed as the external row; I5: an exited row without its own conversation is no Session). */
  const releaseClaimsHeldElsewhere = async (): Promise<boolean> => {
    let changed = false;
    for (const rec of [...records.values()]) {
      if (rec.phase !== "exited" || rec.runtime) continue;
      const a = adapterOf(rec.cli);
      const transcript = a.transcript.probe;
      if (!transcript) continue;
      let held = false;
      try {
        held = await transcript.heldByAny(rec.cwd, rec.cliSessionId, ownHolderExclude(rec));
      } catch {}
      if (closed) return changed;
      if (!held) continue;
      // The record may have restarted or been deleted while the holder probe awaited.
      if (records.get(rec.sessionId) !== rec || rec.phase !== "exited" || rec.runtime) continue;
      // Its own tmux pane still alive means this is not another CLI driving the conversation (e.g. a stale SessionEnd
      // marked the record exited while the pane kept running): keep the row instead of orphaning the live pane.
      try {
        const pane = await adapter.inspect(tmuxNameOf(rec.sessionId));
        if (!pane.dead) continue;
      } catch {
        // gone / no server: no own live pane
      }
      if (closed) return changed;
      if (records.get(rec.sessionId) !== rec || rec.phase !== "exited" || rec.runtime) continue;
      const from = rec.cliSessionId;
      records.delete(rec.sessionId);
      try {
        a.hooks.remove(hooksDir, rec.sessionId);
      } catch {
        // Best effort: a leftover settings file never keeps a stale claim.
      }
      sweepFifo(rec.sessionId);
      changed = true;
      tuiLog("claim.released", { session: rec.sessionId, from, reason: "held" });
    }
    return changed;
  };
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((r) => (resolveReady = r));
  const start = (): Promise<void> => {
    if (started) return started;
    started = (async () => {
      if (closed) return;
      const persisted = registry.get().sessions;
      const entries = persisted;
      if (await adapter.missing()) {
        if (closed) return;
        console.warn("tui: tmux missing; TUI sessions are not reconciled");
        // The persisted rows stay listed as exited: without tmux nothing is known to run (the registry is untouched).
        for (const m of entries) {
          if (records.get(m.sessionId)?.runtime) continue; // a create before start owns its row
          const rec = restoreRecord(m);
          if (outwardStateOf(rec.phase) === "running") rec.phase = transitionLifecycle(rec.phase, { type: "finalizeExit" });
          records.set(m.sessionId, rec);
        }
        await followContinuations();
        if (closed) return;
        let changed = await backfillPreviousConversations();
        if (closed) return;
        for (const m of entries) {
          if (closed) return;
          if (m.state !== "exited") continue;
          const rec = records.get(m.sessionId);
          if (rec && !rec.runtime && (await dropEmpty(rec))) changed = true;
        }
        if (closed) return;
        if (changed) {
          commit();
          broadcast({ type: "sessions.changed" });
        } else {
          await flushMetadata();
        }
        if (closed) return;
        // Without tmux nothing runs, and the registry stays as the previous daemon left it (M1): tokens are filled on
        // the next reconcile that has tmux (hooks cannot run without a pane anyway).
        reconciled = true;
        startHousekeeping();
        void housekeepingTick();
        return;
      }
      if (closed) return;
      // The rows exist before any browser connects (a page connecting mid-reconcile sees them). A record create()
      // already put in `records` is never replaced: the restored object has no runtime and would double every reader
      // and Attach PTY (M1 review #1). Metadata is merged only into a record without a runtime.
      for (const m of entries) {
        const cur = records.get(m.sessionId);
        if (!cur) {
          records.set(m.sessionId, restoreRecord(m));
          continue;
        }
        if (cur.runtime) continue;
        Object.assign(cur, { cli: m.cli, cliSessionId: m.cliSessionId, name: m.name, cwd: m.cwd, createdAt: m.createdAt, phase: phaseFromPersistedState(m.state), restored: m.state === "running", userTitle: m.userTitle, ...(m.hookToken !== undefined && { hookToken: m.hookToken }), ...(m.workflow !== undefined ? { workflow: m.workflow } : {}), ...(m.state === "running" && { ready: true }) });
        if (m.previousCliSessionIds?.length) {
          const previous = capPreviousIds([...new Set([...(cur.previousCliSessionIds ?? []), ...m.previousCliSessionIds])].filter((id) => id !== cur.cliSessionId));
          if (previous.length) cur.previousCliSessionIds = previous;
        }
        if (m.state === "exited") cur.live = { live: "idle" };
        if (m.exitCode !== undefined) cur.exitCode = m.exitCode;
        if (m.exitedAt !== undefined) cur.exitedAt = m.exitedAt;
      }
      if (closed) return;
      await followContinuations();
      if (closed) return;
      let live = new Map<string, PaneInfo>();
      try {
        const probe = await adapter.reconcileProbe();
        live = probe.panes;
      } catch (e) {
        if (closed) return;
        console.warn("tui: reconcile probe failed, treating every session as gone:", e);
      }
      if (closed) return;
      const plans = decide(entries, live, { now: now(), cwdOk, newId: randomUUID });
      // Nothing to reconcile (no rows, no adeck_* tmux session): no save, no list refresh (a browser's first
      // session.list already answers the empty list; a stray broadcast would make unrelated clients refresh).
      let changed = entries.length || plans.length ? await applyPlan(plans) : false;
      if (await backfillPreviousConversations()) changed = true;
      if (closed) return;
      // The same empty-row rule at startup: an exited record left by an older daemon whose conversation never existed
      // is not a Session either (the exit path could not have cleaned a row persisted before this rule).
      for (const rec of [...records.values()]) {
        if (closed) return;
        if (await dropEmpty(rec)) changed = true;
      }
      if (await releaseClaimsHeldElsewhere()) changed = true;
      if (closed) return;
      if (await repairFrozenAiTitles()) changed = true;
      if (closed) return;
      reconciled = true;
      if (ensureAllTokens()) changed = true;
      if (closed) return;
      if (changed) {
        commit(); // one save per apply round (the registry is the source of truth from here on)
        broadcast({ type: "sessions.changed" });
      } else {
        // Startup migration/claim metadata flushes atomically before start() resolves.
        await flushMetadata();
      }
      startDrift();
      startTranscriptPoll();
      startHousekeeping();
      void housekeepingTick();
      tuiLog("reconcile", {
        sessions: entries.length,
        plans: plans.map((p) => p.kind).join(",") || "none",
        live: live.size,
      });
      // The listening event may have fired before this async reconcile finished (hooksReady deferred); the port is
      // known now, so the settings are written here too. hooksReady re-runs it harmlessly.
      if (o.hookBase?.()) applySettings();
    })().finally(resolveReady);
    return started;
  };

  /** The record of a persisted row: an exited one has no runtime, a running one is rebuilt by its plan. */
  const restoreRecord = (m: { sessionId: string; cli: CliName; cliSessionId: string; previousCliSessionIds?: string[]; name: string; cwd: string; createdAt: number; state: "running" | "exited"; exitCode?: number; exitedAt?: number; hookToken?: string; userTitle?: true; workflow?: WorkflowRunMeta }): TuiRecord => {
    const previous = capPreviousIds((m.previousCliSessionIds ?? []).filter((id) => id !== m.cliSessionId));
    const rec: TuiRecord = {
      sessionId: m.sessionId,
      cli: m.cli,
      cliSessionId: m.cliSessionId,
      ...(previous.length && { previousCliSessionIds: previous }),
      name: m.name,
      cwd: m.cwd,
      createdAt: m.createdAt,
      phase: phaseFromPersistedState(m.state),
      listeners: new Map(),
      live: m.state === "exited" ? { live: "idle" } : adapterOf(m.cli).hooks.initialState(),
      hooks: "unknown",
      ...(m.state === "running" && { restored: true }),
      ...(m.hookToken !== undefined && { hookToken: m.hookToken }),
      ...(m.userTitle === true && { userTitle: true }),
      ...(m.workflow !== undefined && { workflow: m.workflow }),
      ...(m.state === "running" && { ready: true }),
      ...(m.exitCode !== undefined && { exitCode: m.exitCode }),
      ...(m.exitedAt !== undefined && { exitedAt: m.exitedAt }),
    };
    return rec;
  };

  /** Repair rows whose `userTitle` was frozen from a CLI-generated AI title by the old Continue-in-TUI path: a title
   *  equal to an AI title in the session's folder (and not a genuine custom-title) loses `userTitle` and re-derives from
   *  its own conversation. Genuine user renames (not matching an AI title, or matching a custom-title) are untouched. */
  const repairFrozenAiTitles = async (): Promise<boolean> => {
    const candidates = [...records.values()].filter((r) => r.userTitle === true);
    if (!candidates.length) return false;
    const aiByCwd = new Map<string, Set<string>>();
    const customByCwd = new Map<string, Set<string>>();
    const infoBySession = new Map<string, CliTranscriptInfo>();
    for (const a of new Set(candidates.map((r) => adapterOf(r.cli)))) {
      if (!a.transcript.available) continue;
      let rows: CliTranscriptInfo[];
      try {
        rows = await a.transcript.list();
      } catch {
        continue;
      }
      if (closed) return false;
      for (const info of rows) {
        infoBySession.set(`${a.id}\0${info.sessionId}`, info);
        if (!info.cwd) continue;
        const key = `${a.id}\0${info.cwd}`;
        if (info.aiTitle?.trim()) {
          const set = aiByCwd.get(key) ?? new Set<string>();
          set.add(info.aiTitle.trim());
          aiByCwd.set(key, set);
        }
        if (info.customTitle?.trim()) {
          const set = customByCwd.get(key) ?? new Set<string>();
          set.add(info.customTitle.trim());
          customByCwd.set(key, set);
        }
      }
    }
    let changed = false;
    for (const rec of candidates) {
      if (records.get(rec.sessionId) !== rec) continue;
      const key = `${rec.cli}\0${rec.cwd}`;
      const ai = aiByCwd.get(key);
      if (!ai?.has(rec.name) || customByCwd.get(key)?.has(rec.name)) continue;
      delete rec.userTitle;
      const own = infoBySession.get(`${rec.cli}\0${rec.cliSessionId}`);
      rec.name = own?.summary || defaultName(rec.cwd);
      rec.titleAdopted = !!own;
      changed = true;
      tuiLog("title.repaired", { session: rec.sessionId, reason: "ai-title-as-user-title" });
    }
    return changed;
  };

  // ---- /clear drift (plan Q5) ---------------------------------------------------------------------------------------------

  let drift: NodeJS.Timeout | undefined;
  /** One tick: per running record's cwd, the newest transcript; if a live CLI holds it and it is not the stored one, reconcile. */
  const driftTick = async () => {
    if (closed) return;
    const running = [...records.values()].filter((r) => outwardStateOf(r.phase) === "running" && r.runtime && cwdOk(r.cwd) && adapterOf(r.cli).transcript.probe);
    // The newest transcript a live CLI holds (not merely the newest: a `/clear` can leave the two files in the same mtime
    // instant, and a sibling SDK session's newer file is not this pane's conversation). None held: nothing this tick.
    // The floor is the record's own creation (Q5) — a long-running session's transcript is minutes old, not seconds.
    for (const rec of running) {
      // A `continued-in` fork (the CLI's background job) moves the same conversation to a new transcript; follow it even
      // while the old CLI still holds the finalized source, so no External row shows the continuation beside this row.
      const continued = await continuedFrom(rec, rec.cliSessionId);
      if (closed) return;
      if (continued) {
        adoptConversation(rec, continued, "drift.reconciled");
        continue;
      }
      const probe = adapterOf(rec.cli).transcript.probe!;
      let id: string | undefined;
      try {
        id = await probe.newestHeldFor(rec.cwd, rec.createdAt - 60_000);
      } catch {}
      if (closed) return; // close() saved the last-good rows: this in-flight tick must not save again
      if (!id || id === rec.cliSessionId) continue;
      // A conversation another record already owns is never adopted: two rows would show one history (and one title).
      if (otherOwner(id, rec)) continue;
      // A previous conversation of this same record is never pulled back by drift (a stale launch marker may still claim it).
      if (rec.previousCliSessionIds?.includes(id)) continue;
      // Drift follows a `/clear` inside this pane: only once the pane's own conversation is no longer the one its CLI holds.
      // A sibling TUI Session's newer transcript is not this pane's conversation, even while it runs in the same folder.
      let held = false;
      try {
        held = await probe.heldBy(rec.cwd, rec.cliSessionId);
      } catch {}
      if (closed) return;
      if (held) continue;
      adoptConversation(rec, id, "drift.reconciled");
    }
    // An exited TUI row whose conversation another live CLI now drives must stop claiming it: otherwise the live
    // external conversation is hidden from the session list (the one-owner rule, I1/I2).
    if (await releaseClaimsHeldElsewhere()) {
      if (closed) return;
      commit();
      broadcast({ type: "sessions.changed" });
    }
  };
  const startDrift = () => {
    if (closed || drift || ![...adapters.values()].some((a) => a.transcript.probe) || !records.size) return;
    drift = setInterval(() => void driftTick(), o.driftMs ?? DRIFT_MS);
    drift.unref?.();
  };

  // ---- M3: rename and delete ----------------------------------------------------------------------------------------------

  /** A user title: trimmed, non-empty, at most 200 characters (the web title input's cap). It wins over the Transcript. */
  const rename = (sessionId: string, name: string): TuiManagerFailure | undefined => {
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const title = typeof name === "string" ? name.trim() : "";
    if (!title || title.length > 200) return { code: "bad_name", message: "name must be 1 to 200 characters" };
    rec.name = title;
    rec.userTitle = true;
    commit();
    broadcast({ type: "sessions.changed" });
  };

  /** ADR-0046: persists a Session's Workflow run metadata (or clears it); the Session row carries its summary. */
  const setWorkflow = (sessionId: string, workflow: WorkflowRunMeta | undefined): boolean => {
    const rec = record(sessionId);
    if (!rec) return false;
    if (workflow) rec.workflow = workflow;
    else delete rec.workflow;
    commit();
    emitSessionEvent(rec, "workflow");
    broadcast({ type: "sessions.changed" });
    return true;
  };

  /** Every record carrying Workflow run metadata (running and exited), for the monitor and restart rebuild. */
  const workflowRuns = (): { sessionId: string; cwd: string; workflow: WorkflowRunMeta }[] =>
    [...records.values()].filter((r): r is TuiRecord & { workflow: WorkflowRunMeta } => !!r.workflow).map((r) => ({ sessionId: r.sessionId, cwd: r.cwd, workflow: r.workflow }));

  /** Locate an external conversation by its CLI Session ID through the adapters' read-only transcript stores. */
  const findExternalConversation = async (sessionId: string): Promise<{ cli: CliName; cwd: string; file?: string } | undefined> => {
    for (const a of adapters.values()) {
      if (!a.isSessionId(sessionId) || !a.transcript.available) continue;
      let hit: { file: string; cwd?: string } | undefined;
      try {
        hit = await a.transcript.find(sessionId);
      } catch {}
      if (!hit) continue;
      let cwd = hit.cwd;
      if (!cwd) {
        try {
          cwd = (await a.transcript.info(sessionId))?.cwd;
        } catch {}
      }
      if (cwd) return { cli: a.id, cwd, ...(hit.file && { file: hit.file }) };
    }
    return undefined;
  };

  /** Delete an external conversation row: no daemon record/tmux exists, so hide its conversation id until the CLI's own
   *  cleanup removes the transcript; it is never adoptable again. The transcript is untouched (C5). */
  const removeExternal = async (sessionId: string): Promise<TuiManagerFailure | undefined> => {
    const release = mutex.tryAcquire(cliKey(sessionId));
    if (!release) return busyFailure(sessionId);
    try {
      const found = await findExternalConversation(sessionId);
      if (closed) return undefined;
      if (!found) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      dropExternalTranscript(adapters.get(found.cli), found.cwd, sessionId, found.file);
      dismissConversations([{ id: sessionId, cli: found.cli, cwd: found.cwd }]);
      broadcast({ type: "sessions.changed", deleted: sessionId });
      return undefined;
    } finally {
      release();
    }
  };

  /** R15: the tmux session is killed even while running; the record, its settings and its FIFO go. The Claude Code
   *  Transcript is never touched (C5). A failed kill keeps the whole live session (runtime, poll, listeners) so the
   *  operator can try again: nothing is dropped before tmux is gone. The CLI conversation ids are dismissed so their
   *  transcripts never come back as External rows (ADR-0034). */
  const remove = async (sessionId: string): Promise<TuiManagerFailure | undefined> => {
    if (!sessionId) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    // Acquire before the lookup: a concurrent lifecycle action on this TUI record (even during cleanup after the record
    // left the map) is `busy`; an external conversation id uses its `cli:<cliSessionId>` key inside removeExternal.
    const release = mutex.tryAcquire(tuiKey(sessionId));
    if (!release) return busyFailure(sessionId);
    try {
      const rec = record(sessionId);
      if (!rec) return await removeExternal(sessionId);
      try {
        await adapter.killSessionQuiet(tmuxNameOf(sessionId));
      } catch (e) {
        return { code: "delete_failed", message: String((e as { message?: string }).message ?? e) };
      }
      // tmux is gone: no more frames can arrive for this session, and the record leaves the map before any cleanup.
      rec.phase = transitionLifecycle(rec.phase, { type: "remove" });
      dropRuntime(rec);
      records.delete(sessionId);
      dropRecordTranscript(rec);
      emitSessionEvent(rec, "deleted");
      commit();
      const owned = [...new Set([rec.cliSessionId, ...(rec.previousCliSessionIds ?? [])])].filter(Boolean);
      dismissConversations(owned.map((id) => ({ id, cli: rec.cli, cwd: rec.cwd })));
      // Best-effort cleanup of the files: a failure here (a locked FIFO) never fails or half-applies the delete.
      try {
        rmSync(fifoPath(o.stateDir, sessionId), { force: true });
      } catch {
        // A locked FIFO (or a folder left there) never fails the delete: the record is already gone (best-effort cleanup).
      }
      for (const a of adapters.values())
        try {
          a.hooks.remove(hooksDir, sessionId);
        } catch {
          // Same for the settings file (best-effort cleanup; the operator can remove a leftover by hand).
        }
      broadcast({ type: "sessions.changed", deleted: sessionId });
    } finally {
      release();
    }
  };

  /** A1: closes a running session on purpose. The tmux session is killed and the runtime stopped, but the record and row
   *  stay as `exited` (the one exit path broadcasts `tui.state` and commits); the session is restartable and its Claude Code
   *  Transcript is untouched (C5). Distinct from delete, which removes the record. */
  const closeSession = async (sessionId: string): Promise<{ session: SessionListItem } | TuiManagerFailure> => {
    if (!sessionId) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const release = mutex.tryAcquire(tuiKey(sessionId));
    if (!release) return busyFailure(sessionId);
    try {
      const rec = record(sessionId);
      if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (outwardStateOf(rec.phase) !== "running") return { code: "not_running", message: `TUI session ${sessionId} is not running` };
      try {
        await adapter.killSessionQuiet(tmuxNameOf(sessionId));
      } catch (e) {
        // tmux may still hold the session: keep it running (the runtime, poll and listeners are untouched) so the operator
        // can try again rather than seeing an exited row over a live pane.
        return { code: "tmux_failed", message: String((e as { message?: string }).message ?? e) };
      }
      // tmux is gone: close/removal cleanup begins, then the one exit path finalizes the exited row.
      rec.phase = transitionLifecycle(rec.phase, { type: "remove" });
      // The poll may have won the race while the kill awaited: markExited is idempotent and keeps its exit code.
      markExited(rec);
      broadcast({ type: "sessions.changed" });
      return { session: row(rec) };
    } finally {
      release();
    }
  };

  // ---- Restart (plan Q4) --------------------------------------------------------------------------------------------------

  const restart = async (sessionId: string, { fresh = false, cwd: targetCwd }: { fresh?: boolean; cwd?: string } = {}): Promise<{ session: SessionListItem; resumed: boolean } | TuiManagerFailure> => {
    if (closed) return { code: "tmux_failed", message: "the daemon is shutting down" };
    if (!sessionId) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    if (mutex.isHeld(tuiKey(sessionId))) return busyFailure(sessionId);
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    if (outwardStateOf(rec.phase) !== "exited") return { code: "not_exited", message: `TUI session ${sessionId} is running; close it inside the terminal instead` };
    const tmuxName = tmuxNameOf(sessionId);
    const oldDefaultName = defaultName(rec.cwd);
    // A Missing-cwd Session needs an explicit target directory D inside the allowed roots; a normal cwd keeps its own.
    let launchCwd = rec.cwd;
    if (!cwdOk(rec.cwd)) {
      if (typeof targetCwd !== "string" || !targetCwd || !cwdOk(targetCwd))
        return { code: "cwd_not_allowed", message: `not a directory inside the allowlisted roots: ${typeof targetCwd === "string" && targetCwd ? targetCwd : rec.cwd}` };
      launchCwd = targetCwd;
    }
    const moving = launchCwd !== rec.cwd;
    const a = adapterOf(rec.cli);
    const resolved = a.resolveBinary();
    if ("code" in resolved) return resolved;
    const bin = resolved.bin;
    if (a.preflight) {
      const failure = await a.preflight(bin);
      if (failure) return failure;
    }
    const release = mutex.tryAcquire(tuiKey(sessionId));
    if (!release) return busyFailure(sessionId);
    /** One post-await tombstone guard: when an empty-exit cleanup/delete removed the record while awaiting, optionally
     *  release what this restart already created and answer the single `deletedUnder` failure. */
    const restartGoneAfterAwait = async (cleanup: "none" | "killTmux" | "dropAndKill" = "none"): Promise<TuiManagerFailure | undefined> => {
      if (records.get(sessionId) === rec) return undefined;
      if (cleanup !== "none") {
        if (cleanup === "dropAndKill") dropRuntime(rec);
        await adapter.killSessionQuiet(tmuxName).catch(() => {});
      }
      return deletedUnder();
    };
    try {
      if (await adapter.missing()) return (await restartGoneAfterAwait()) ?? { code: "tmux_missing", message: tmuxMissingMessage() };
      const goneAfterMissing = await restartGoneAfterAwait();
      if (goneAfterMissing) return goneAfterMissing;
      // Resuming a Missing-cwd Session moves the conversation to another folder: if an external CLI still holds it, two
      // CLIs on one transcript would corrupt it (the same held rule as Continue in TUI).
      if (moving && !fresh) {
        const tx = a.transcript;
        if (tx.probe) {
          let held = false;
          try {
            held = await (tx.probe.mayHoldAny ? tx.probe.mayHoldAny(rec.cwd, rec.cliSessionId) : tx.probe.heldByAny(rec.cwd, rec.cliSessionId, ownHolderExclude(rec)));
          } catch {}
          const goneAfterHold = await restartGoneAfterAwait();
          if (goneAfterHold) return goneAfterHold;
          if (held) return { code: "session_running", message: "that conversation is running in a terminal or another CLI; exit it first" };
        }
      }
      // The resume target is transcript reality (Q5): the newest transcript within the floor wins (a `/clear` typed just
      // before the exit), else the stored id only when its file exists. A missing transcript never starts a new
      // conversation on its own: only an explicit `fresh` request (API-only) does.
      // At restart no CLI is alive for this pane, but an SDK sibling in the same folder may hold the newest transcript:
      // such a conversation is never the resumed target (M1 review #3).
      const stored = rec.cliSessionId;
      const target = await resumeTargetOf(rec, fresh);
      const goneAfterTarget = await restartGoneAfterAwait();
      if (goneAfterTarget) return goneAfterTarget;
      // Resume only resumes. Without a transcript the row stays exited and the caller says why; silently starting a new
      // conversation was the removed New conversation action, not a Resume.
      if (!fresh && !target.resumed) return { code: "no_transcript", message: `no transcript of this session's conversation in ${rec.cwd}` };
      // Pi prompts natively (Continue / Fork / Cancel) before the conversation starts: defer the cwd move until its
      // SessionStart hook so Cancel leaves the record unchanged.
      const deferred = moving && target.resumed && a.deferRelocatedCwd === true;
      // Before anything touches the same-named tmux session: the old runtime (FIFO reader, Attach PTY, poll) is gone, so a
      // second reader/PTY can never overlap the new session (M1 review #6). Normally the exit path already dropped it.
      dropRuntime(rec);
      // M2: reuse the persisted token (a browser tab and the running CLI stay in sync), re-inject before the CLI starts.
      ensureToken(rec);
      const injected = injectSettings(rec);
      try {
        await adapter.ensureConfig();
        // A leftover tombstone (exited before a reconcile, or a failed kill) holds the name: cleaned first.
        await adapter.killSessionQuiet(tmuxName);
        await adapter.newSession(
          tmuxName,
          launchCwd,
          120,
          36,
          a.launchCommand({
            cwd: launchCwd,
            bin,
            sessionId,
            cliSessionId: target.cliSessionId,
            resume: target.resumed ? target.cliSessionId : undefined,
            ...(moving && { relocated: true }),
            ...(injected?.ok && { hooks: injected }),
          }),
        );
        // The record was removed while the tmux session was being started: kill it, leave no record, runtime, FIFO or settings behind.
        const goneAfterStart = await restartGoneAfterAwait("killTmux");
        if (goneAfterStart) return goneAfterStart;
      } catch (err) {
        return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
      }
      try {
        await ensureFifo(fifoPath(o.stateDir, sessionId));
        await adapter.runPipePane(tmuxName, fifoPath(o.stateDir, sessionId));
        await adapter.setSessionOptions(tmuxName);
        if (moving) {
          if (deferred) rec.pendingRelocation = { cwd: launchCwd, oldDefaultName };
          else {
            clearPendingRelocation(rec);
            moveRecordCwd(rec, launchCwd, oldDefaultName);
          }
        } else clearPendingRelocation(rec);
        if (target.cliSessionId !== stored) rememberConversation(rec, stored, target.cliSessionId);
        rec.cliSessionId = target.cliSessionId;
        if (a.discover) rec.discoverSnapshot = a.discover.snapshot(runtimeCwdOf(rec));
        rec.phase = transitionLifecycle(rec.phase, { type: "restart" });
        rec.exitCode = undefined;
        rec.exitedAt = undefined;
        // M2: a new runtime starts with a clean reducer and hook health. A resume keeps the adopted /clear path and title,
        // but only while it resumes the same conversation: the newest transcript within the floor can be another one (a
        // sibling terminal conversation, not a `/clear`), and the row must not keep that conversation's title. A user
        // title survives either way, as it survives a /clear.
        const switched = target.cliSessionId !== stored;
        clearTimeout(rec.cardTimer);
        clearTimeout(rec.hookExitTimer);
        clearTimeout(rec.hookHealthTimer);
        rec.cardTimer = rec.hookExitTimer = rec.hookHealthTimer = undefined;
        rec.live = a.hooks.initialState();
        rec.panePid = undefined;
        rec.turnStartedAt = undefined;
        rec.restored = false;
        rec.hooks = injected?.ok ? "unknown" : "degraded";
        if (injected?.ok) refreshHookTrust(rec);
        else rec.hookTrust = undefined;
        const goneAfterWiring = await restartGoneAfterAwait("dropAndKill");
        if (goneAfterWiring) return goneAfterWiring;
        const hadAdoptedTitle = !rec.userTitle && (rec.titleAdopted || rec.name !== defaultName(rec.cwd));
        if (switched) {
          rec.titleAdopted = false;
          rec.transcriptPath = undefined;
          rec.transcriptStamp = undefined;
          rec.transcriptExists = undefined;
          rec.titleFingerprint = undefined;
          if (hadAdoptedTitle) rec.name = defaultName(rec.cwd);
        }
        commit();
        await startRuntime(rec);
      } catch (err) {
        try {
          await adapter.killSession(tmuxName);
        } catch {}
        // Still the pre-restart exited row: its exitedAt/exitCode are the real ones (a failed restart does not age it).
        clearPendingRelocation(rec);
        rec.phase = transitionLifecycle(rec.phase, { type: "finalizeExit" });
        commit();
        return { code: (err as { code?: string }).code ?? "tmux_failed", message: String((err as { message?: string }).message ?? err) };
      }
      broadcastState(rec);
      emitSessionEvent(rec, "state");
      broadcast({ type: "sessions.changed" });
      startTranscriptPoll();
      startHousekeeping();
      void discoverOnce(rec);
      return { session: row(rec), resumed: target.resumed };
    } finally {
      release();
    }
  };

  // ---- M2: transcript request and hook-settings handoff ---------------------------------------------------------------

  /** The read-only timeline page of one record (the panel's request/reply; the transcript file is the store, C5). */
  /** The adapter that owns an external conversation id (read-only rows): the first adapter with a reader and a file. */
  const externalTranscriptOf = (sessionId: string, cwd: string) => {
    for (const a of adapters.values()) {
      const reader = a.transcript.reader;
      if (!reader || !a.transcript.available) continue;
      const file = a.transcript.file(cwd, sessionId);
      if (file && existsSync(file)) return { a, reader, file };
    }
    return undefined;
  };
  /** An external TUI row (no record): resolve its transcript by `cwd`; `"no-reader"` when no adapter has a reader at all. */
  const externalRowOf = (sessionId: string, cwd: string | undefined): { hit: ReturnType<typeof externalTranscriptOf> } | { noReader: true } | undefined => {
    if (!cwd) return undefined;
    const hit = externalTranscriptOf(sessionId, cwd);
    if (hit) return { hit };
    return [...adapters.values()].some((a) => a.transcript.reader && a.transcript.available) ? { hit: undefined } : { noReader: true };
  };

  const transcriptOf = async (sessionId: string, opts: { before?: string; anchor?: string; after?: string; limit?: number } = {}, cwd?: string): Promise<TuiTranscriptResult | TuiManagerFailure> => {
    const rec = record(sessionId);
    // The wire's bad_request is answered even when no reader is configured (tests and a hookless build).
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > TUI_TRANSCRIPT_PARTS_MAX)) return { code: "bad_request", message: `limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}` };
    if (opts.before !== undefined && typeof opts.before !== "string") return { code: "bad_request", message: "before must be a part id" };
    if (opts.anchor !== undefined && typeof opts.anchor !== "string") return { code: "bad_request", message: "anchor must be a part id" };
    if (opts.after !== undefined && typeof opts.after !== "string") return { code: "bad_request", message: "after must be a cursor" };
    if ([opts.before, opts.anchor, opts.after].filter((v) => v !== undefined).length > 1) return { code: "bad_request", message: "only one of before, anchor, after" };
    if (!rec) {
      if (dismissed.has(sessionId)) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      // An external TUI row: a terminal CLI runs the conversation, so no record exists. Read its transcript from the
      // row's cwd (the client sends it); nothing is adopted or written.
      if (!cwd) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const ext = externalRowOf(sessionId, cwd);
      if (ext && "noReader" in ext) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const hit = ext?.hit;
      if (!hit) return { parts: [] };
      try {
        return await hit.reader.page({ file: hit.file, id: sessionId, cwd }, opts);
      } catch (e) {
        if ((e as { code?: string }).code === "bad_request") return { code: "bad_request", message: (e as Error).message };
        return { parts: [] };
      }
    }
    const a = adapterOf(rec.cli);
    const reader = a.transcript.reader;
    if (!reader) return { parts: [] };
    const file = resolveTranscriptPath(rec);
    // No rollout file yet (a new thread before its first prompt): still name the conversation so a panel switching from
    // an older thread clears it instead of merging an empty page into the old parts.
    if (!file) return { parts: [], transcriptId: rec.cliSessionId };
    try {
      // The read itself is a fresh transcript event: keep the row's existence cache truthful without a separate stat.
      rec.transcriptExists = { file, exists: existsSync(file) };
      const result = await reader.page({ file, id: rec.cliSessionId, cwd: rec.cwd }, opts);
      // The title is only ever taken from this record's own conversation.
      if (a.transcript.ownsPath(file, rec.cwd, rec.cliSessionId)) adoptTitle(rec, result.title);
      return result;
    } catch (e) {
      if ((e as { code?: string }).code === "bad_request") return { code: "bad_request", message: (e as Error).message };
      return { parts: [] };
    }
  };

  const promptsOf = async (sessionId: string, known?: PromptIndexCursor, cwd?: string): Promise<TuiTranscriptPromptsResult | TuiManagerFailure> => {
    const empty = (): TuiTranscriptPromptsResult => ({ epoch: "", reset: true, prompts: [] });
    if (known !== undefined && (typeof known !== "object" || known === null)) return { code: "bad_request", message: "known must be a cursor" };
    const rec = record(sessionId);
    if (!rec) {
      if (dismissed.has(sessionId)) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (!cwd) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const ext = externalRowOf(sessionId, cwd);
      if (ext && "noReader" in ext) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const hit = ext?.hit;
      if (!hit?.reader.prompts) return empty();
      try {
        return await hit.reader.prompts({ file: hit.file, id: sessionId, cwd }, known);
      } catch (e) {
        if ((e as { code?: string }).code === "bad_request") return { code: "bad_request", message: (e as Error).message };
        return empty();
      }
    }
    const a = adapterOf(rec.cli);
    const reader = a.transcript.reader;
    if (!reader?.prompts) return empty();
    const file = resolveTranscriptPath(rec);
    if (!file) return empty();
    try {
      return await reader.prompts({ file, id: rec.cliSessionId, cwd: rec.cwd }, known);
    } catch (e) {
      if ((e as { code?: string }).code === "bad_request") return { code: "bad_request", message: (e as Error).message };
      return empty();
    }
  };

  /** The newest context window usage of one Session from the adapter reader's cache (no transcript parts, no title
   *  adoption); resolves an external row by `cwd` like `transcriptOf`. Nothing is written (C5). */
  const contextOf = async (sessionId: string, cwd?: string): Promise<TuiContextResult | TuiManagerFailure> => {
    const rec = record(sessionId);
    if (!rec) {
      if (dismissed.has(sessionId)) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (!cwd) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const ext = externalRowOf(sessionId, cwd);
      if (ext && "noReader" in ext) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const hit = ext?.hit;
      if (!hit?.reader.context) return {};
      try {
        const contextUsage = await hit.reader.context({ file: hit.file, id: sessionId, cwd });
        return contextUsage ? { contextUsage } : {};
      } catch {
        return {};
      }
    }
    const reader = adapterOf(rec.cli).transcript.reader;
    if (!reader?.context) return {};
    const file = resolveTranscriptPath(rec);
    if (!file) return {};
    try {
      const contextUsage = await reader.context({ file, id: rec.cliSessionId, cwd: rec.cwd });
      return contextUsage ? { contextUsage } : {};
    } catch {
      return {};
    }
  };

  /** One image of a transcript part that `transcriptOf` left out (`omittedImage` / `omitMedia`): the full payload from the
   *  transcript file. An external TUI row answers for its `cwd` like `transcriptOf`; nothing is written (C5). */
  const transcriptMediaOf = async (sessionId: string, partId: string, index: number, cwd?: string): Promise<{ mime: string; base64: string; locator?: MediaLocator } | TuiManagerFailure> => {
    if (typeof partId !== "string" || !partId || partId.length > 200) return { code: "bad_request", message: "partId must be a non-empty string" };
    if (!Number.isInteger(index) || index < 0 || index > 1_000_000) return { code: "bad_request", message: "index must be a non-negative integer" };
    const miss = { code: "not_found", message: `no image ${partId}#${index} for TUI session ${sessionId}` };
    const rec = record(sessionId);
    if (!rec) {
      if (dismissed.has(sessionId)) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (!cwd) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const ext = externalRowOf(sessionId, cwd);
      if (ext && "noReader" in ext) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      const hit = ext?.hit;
      if (!hit) return miss;
      const found = await hit.reader.media({ file: hit.file, id: sessionId, cwd }, partId, index);
      if (!found) return miss;
      return { ...found, locator: { file: hit.file, cli: hit.a.id, transcriptId: sessionId, cwd, partId, index } };
    }
    const a = adapterOf(rec.cli);
    const reader = a.transcript.reader;
    if (!reader) return miss;
    const file = resolveTranscriptPath(rec);
    if (!file) return miss;
    try {
      const found = await reader.media({ file, id: rec.cliSessionId, cwd: rec.cwd }, partId, index);
      if (!found) return miss;
      return { ...found, locator: { file, cli: rec.cli, transcriptId: rec.cliSessionId, cwd: rec.cwd, partId, index } };
    } catch {
      return miss;
    }
  };

  /** Re-reads one transcript media payload from its stored read-only locator (no record lookup needed: the JSONL path plus
   *  part/media key is the source; a rotated/missing file simply yields undefined). */
  const transcriptMediaAt = async (locator: MediaLocator): Promise<{ mime: string; base64: string } | undefined> => {
    if (!locator || typeof locator !== "object") return undefined;
    const { file, cli, transcriptId, cwd, partId, index } = locator;
    if (typeof file !== "string" || !file || typeof cli !== "string" || typeof transcriptId !== "string" || typeof cwd !== "string" || typeof partId !== "string" || !partId || typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
    const reader = adapters.get(cli as CliName)?.transcript.reader;
    if (!reader) return undefined;
    try {
      return (await reader.media({ file, id: transcriptId, cwd }, partId, index)) ?? undefined;
    } catch {
      return undefined;
    }
  };

  /** After `listen` (and after the startup reconcile restored the records): the real port exists, so every record's
   *  settings are (re)written with the current URL. A live pane that started on another port keeps its old URL until it
   *  is restarted; the health timer then degrades it. Deferred until `start()` applies: the listening event can fire
   *  while the async reconcile is still probing tmux, and sweeping then would delete every live session's settings. */
  const applySettings = () => {
    if (closed) return;
    let changed = false;
    for (const rec of records.values()) {
      if (ensureToken(rec)) changed = true;
      // Every record keeps its settings (a restart reuses token/path); only a running one arms the health window.
      // Restored running CLIs already loaded their hooks: no startup timer while they may simply be idle.
      const injected = injectSettings(rec);
      if (outwardStateOf(rec.phase) !== "running") continue;
      if (!injected?.ok) {
        rec.hooks = "degraded";
        rec.hookTrust = undefined;
        broadcastState(rec);
        continue;
      }
      if (rec.restored) continue;
      if (rec.hooks === "ok") {
        if (rec.hookTrust !== undefined) {
          rec.hookTrust = undefined;
          broadcastState(rec);
        }
        continue;
      }
      refreshHookTrust(rec);
      rec.hooks = "unknown";
      armHealth(rec);
    }
    if (changed) commit();
    sweepSettings();
  };

  const hooksReady = () => {
    if (closed) return;
    if (started) void started.then(applySettings, applySettings);
    else applySettings();
  };

  const close = () => {
    // Graceful stop only (server.close, stopAll): at most stops our pollers, FIFO readers and Attach PTYs; never
    // kill-session (C3). A signal does not run this: every transition calls commit() synchronously, so the file is
    // always last-good; the tmux server is detached and survives (the running Attach PTY child included).
    if (closed) return;
    for (const rec of records.values()) {
      clearTimers(rec);
      clearListeners(rec);
      rec.runtime?.close();
    }
    for (const sub of attachSubs.clear()) sub.resource?.detach?.();
    clearInterval(drift);
    drift = undefined;
    clearInterval(transcriptPoll);
    transcriptPoll = undefined;
    clearInterval(housekeeping);
    housekeeping = undefined;
    for (const a of adapters.values()) a.transcript.reader?.drop();
    // Save while `closed` is still false, then fence every async continuation out (a drift tick or reconcile in
    // flight would otherwise save the now-empty records, M1 review #5). Before the startup reconcile restored the rows
    // `records` is empty while the registry file still holds the last-good rows: saving then would wipe them, and the
    // next start would see every live tmux session as an orphan to kill. Every transition commits on its own.
    if (reconciled) commit();
    else flushMetadataSync(); // graceful shutdown flushes any pending non-critical metadata
    closed = true;
    records.clear();
  };

  /** At process exit a Ctrl-C on the Attach PTYs outlives us: end them, keep every tmux session (C3). The registry is
   *  last-good already (every transition commits); the save here can still land before the exit. */
  const closeProcess = () => {
    if (closed) return; // a graceful close already saved the registry; an empty overwrite here would lose the rows
    for (const rec of records.values()) rec.runtime?.close();
    if (reconciled) commit();
    else flushMetadataSync();
  };

  /** The pasted image file of one record's conversation: the adapter resolves and validates the CLI's private temp
   *  folder; the caller streams it through its media nonce. */
  const imageOf = (sessionId: string, n: number, occurrence?: number): { path: string; root: string } | TuiManagerFailure => {
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000) return { code: "bad_request", message: "n must be a positive integer" };
    if (occurrence !== undefined && (!Number.isInteger(occurrence) || occurrence < 0 || occurrence > 1_000_000)) return { code: "bad_request", message: "occurrence must be a non-negative integer" };
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const uploadDir = o.uploadRoot ? resolve(o.uploadRoot, rec.sessionId) : undefined;
    const found = adapterOf(rec.cli).findImage(rec.cwd, rec.cliSessionId, n, occurrence, { sessionId: rec.sessionId, ...(uploadDir && { uploadDir }) });
    return found ?? { code: "not_found", message: `no image ${n} for TUI session ${sessionId}` };
  };

  /** True when `file` is strictly inside `dir` (not `dir` itself). */
  const insideDir = (file: string, dir: string): boolean => {
    const rel = relative(dir, file);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };

  /** The canonical path of an uploaded file of this Session (`<uploadRoot>/<sessionId>/...`), or undefined when the
   *  path escapes that folder, is a symlink, or the uploads root is not configured (C9 allowlist). */
  const uploadedFileOf = (sessionId: string, path: string): string | undefined => {
    if (!o.uploadRoot) return undefined;
    try {
      const parentReal = realpathSync(o.uploadRoot);
      const sessionDir = join(parentReal, sessionId);
      const st = lstatSync(sessionDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
      const sessionReal = realpathSync(sessionDir);
      if (!insideDir(sessionReal, parentReal)) return undefined;
      const file = lstatSync(path);
      if (file.isSymbolicLink() || !file.isFile()) return undefined;
      const fileReal = realpathSync(path);
      return insideDir(fileReal, sessionReal) ? fileReal : undefined;
    } catch {
      return undefined;
    }
  };

  /** Attaches an uploaded image to a running Session's prompt (`tui.imagePaste`): the path must be one of this
   *  Session's uploads (C9), validated/formatted through the CLI adapter, then written through the Attach PTY (C3). A
   *  failure never writes, so the prompt stays. */
  const attachImage = (sessionId: string, path: string): TuiManagerFailure | undefined => {
    if (typeof path !== "string" || !path || path.length > 4096) return { code: "bad_request", message: "path must be a non-empty string" };
    if (!isAbsolute(path)) return { code: "bad_request", message: "image path must be an absolute path" };
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const a = adapterOf(rec.cli);
    if (!a.attachImage) return { code: "bad_request", message: "this CLI does not attach images through the daemon" };
    if (outwardStateOf(rec.phase) !== "running" || !rec.runtime) return { code: "not_running", message: `TUI session ${sessionId} is not running` };
    if (!uploadedFileOf(sessionId, path)) return { code: "path_not_allowed", message: "image path is not one of this Session's uploads" };
    const uploadDir = o.uploadRoot ? resolve(o.uploadRoot, rec.sessionId) : undefined;
    const prepared = a.attachImage(path, { sessionId: rec.sessionId, cliSessionId: rec.cliSessionId, cwd: rec.cwd, ...(uploadDir && { uploadDir }) });
    if ("code" in prepared) return prepared;
    const err = rec.runtime.write(prepared.input);
    if (!err) return undefined;
    return err === "input_backlog"
      ? { code: err, message: "the CLI has not read the earlier input yet; try again later" }
      : { code: "pty_write_failed", message: "writing to the terminal failed" };
  };

  /** Sends a follow-up Workflow action prompt to an existing Session at a ready idle prompt (ADR-0046). */
  const sendPrompt = (sessionId: string, prompt: string): TuiManagerFailure | undefined => {
    if (!isValidTuiPrompt(prompt)) return { code: "bad_request", message: TUI_PROMPT_RULE };
    const rec = record(sessionId);
    if (!rec) return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    const block = promptBlock(rec, true);
    if (block === "not_running") return { code: "not_running", message: `TUI session ${sessionId} is not running` };
    if (block === "session_not_idle") return { code: "session_not_idle", message: `TUI session ${sessionId} is not idle` };
    const runtime = rec.runtime;
    if (!runtime) return { code: "not_running", message: `TUI session ${sessionId} is not running` };
    const err = runtime.write(`${prompt}\r`);
    if (!err) return undefined;
    return err === "input_backlog"
      ? { code: err, message: "the CLI has not read the earlier input yet; try again later" }
      : { code: "pty_write_failed", message: "writing to the terminal failed" };
  };

  return {
    adapter,
    create,
    attach,
    detach,
    detachAll,
    terminal,
    list: () => [...records.values()].map(row),
    conversationIds: () => {
      const ids = new Set<string>();
      for (const r of records.values()) {
        ids.add(r.cliSessionId);
        for (const id of r.previousCliSessionIds ?? []) ids.add(id);
      }
      return ids;
    },
    dismissedConversationIds: () => dismissed.ids(),
    hook,
    transcript: transcriptOf,
    prompts: promptsOf,
    context: contextOf,
    transcriptMedia: transcriptMediaOf,
    transcriptMediaAt,
    image: imageOf,
    attachImage,
    hooksReady,
    sessionCwd: (sessionId) => record(sessionId)?.cwd,
    start,
    ready,
    restart,
    closeSession,
    rename,
    sendPrompt,
    setWorkflow,
    workflowRuns,
    delete: remove,
    onFifoChunk: (sessionId, chunk) => record(sessionId)?.runtime?.onFifoChunk(chunk),
    close,
    closeProcess,
  };
}
