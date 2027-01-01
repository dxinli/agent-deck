// Terminal session attach/replay controller (ADR-0051 §5, ADR-0054 W1).
//
// Pure TypeScript, no DOM or Svelte rune imports: the xterm view and the TUI session pane are thin adapters that
// translate their reactive props into events and execute the descriptive effects (attach request, terminal reset,
// snapshot write, detach). The controller owns the monotonic attach/replay sequence numbers, so late
// `tui.attach.result` replies and stale snapshot-written callbacks are dropped without any component-local counters.
//
// Phases:
//   idle          not attaching: disabled (an exited TUI Session / external row) or no adapter yet
//   disconnected  enabled and active, but the socket is not "connected"
//   attaching     an attach request is in flight for the current attach sequence
//   replaying     the attach result was accepted; the terminal reset + snapshot write is in flight
//   live          the snapshot write finished and live output is flowing
//   backingOff    the attach failed; waiting for a retry trigger (reconnect, epoch, attached edge, manual retry/reset)
//   disposed      the adapter/xterm was torn down; all further events are ignored

// Lightweight standard User Timing instrumentation (ADR-0050 §8): stable prefixed names, no serialization or
// per-call string building, guarded when the Performance API is unavailable and never throwing into the caller.
const TIMING_ATTACH_REQUEST = "agent-deck:terminal:attach-request";
const TIMING_ATTACH_RESULT = "agent-deck:terminal:attach-result";
const TIMING_REPLAY_START = "agent-deck:terminal:replay-start";
const TIMING_REPLAY_COMPLETE = "agent-deck:terminal:replay-complete";
const TIMING_ATTACH = "agent-deck:terminal:attach";
const TIMING_REPLAY = "agent-deck:terminal:replay";

const markTiming = (name: string): void => {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {}
};

const measureTiming = (name: string, startMark: string, endMark: string): void => {
  if (typeof performance === "undefined" || typeof performance.mark !== "function" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {}
};

export type TerminalConnectionStatus = "connected" | "reconnecting" | "offline" | "unauthorized";

export type TerminalSessionPhase = "idle" | "disconnected" | "attaching" | "replaying" | "live" | "backingOff" | "disposed";

/** The snapshot payload is opaque to the controller: adapters decode the wire base64/string before handing it over. */
export type TerminalSnapshot = {
  data: string | Uint8Array | undefined;
  cols?: number;
  rows?: number;
};

export type TerminalSessionInputs = {
  status: TerminalConnectionStatus;
  connectionEpoch: number | undefined;
  enabled: boolean;
  /** The TUI Session's broadcast state (`running`/`needs_input`/`idle`/`exited`); undefined for shell terminals. */
  sessionState: string | undefined;
  /** The TUI Session's `tuiState.attached` overlay flag; undefined for shell terminals. */
  attached: boolean | undefined;
  /** An explicit parent retry tick (shell terminal panel Retry / Side re-ready); undefined where not used. */
  reattachTick: number | undefined;
};

export type TerminalSessionState = TerminalSessionInputs & {
  phase: TerminalSessionPhase;
  initialized: boolean;
  /** Whether the daemon reported `attached: true` before (for the attached true → false fallback edge). */
  sawAttached: boolean;
  /** Whether the session was seen exited (for the exited → non-exited restart event). */
  wasExited: boolean;
  attachSeq: number;
  replaySeq: number;
};

export type TerminalSessionEvent =
  | { type: "sync"; inputs: Partial<TerminalSessionInputs> }
  | { type: "status"; status: TerminalConnectionStatus }
  | { type: "connectionEpoch"; epoch: number | undefined }
  | { type: "enabled"; enabled: boolean }
  | { type: "sessionState"; state: string | undefined }
  | { type: "attached"; attached: boolean | undefined }
  | { type: "reattachTick"; tick: number | undefined }
  | { type: "attachResult"; seq: number; snapshot: TerminalSnapshot }
  | { type: "attachFailed"; seq: number }
  | { type: "snapshotWritten"; replaySeq: number }
  | { type: "retry" }
  | { type: "reset" }
  | { type: "dispose" };

export type TerminalSessionEffect =
  | { type: "attach"; seq: number }
  | { type: "resetTerminal"; replaySeq: number }
  | { type: "writeSnapshot"; replaySeq: number; snapshot: TerminalSnapshot }
  | { type: "replayComplete"; replaySeq: number }
  | { type: "detach" };

export type TerminalTransitionResult = {
  state: TerminalSessionState;
  effects: TerminalSessionEffect[];
};

export type TerminalSessionController = {
  readonly state: TerminalSessionState;
  /** Applies one event and returns the effects the adapter must execute. */
  send(event: TerminalSessionEvent): TerminalSessionEffect[];
};

type Triggers = {
  desiredRise: boolean;
  epochChanged: boolean;
  tickChanged: boolean;
  attachedEdge: boolean;
  retry: boolean;
};

export const initialTerminalSessionState = (): TerminalSessionState => ({
  phase: "idle",
  initialized: false,
  status: "reconnecting",
  connectionEpoch: undefined,
  enabled: true,
  sessionState: undefined,
  attached: undefined,
  reattachTick: undefined,
  sawAttached: false,
  wasExited: false,
  attachSeq: 0,
  replaySeq: 0,
});

/** Whether the session is enabled and connected: the only state in which an attach/replay may be in flight. */
const isDesired = (state: TerminalSessionState): boolean =>
  state.enabled && state.sessionState !== "exited" && state.status === "connected";

const phaseWhenIdle = (state: TerminalSessionState): TerminalSessionPhase =>
  state.enabled && state.sessionState !== "exited" ? "disconnected" : "idle";

const has = (patch: object, key: string): boolean => Object.prototype.hasOwnProperty.call(patch, key);

/** Copies the input fields present on `patch` into the state; presence is significant for nullable fields. */
const applyInputPatch = (prev: TerminalSessionState, patch: Partial<TerminalSessionInputs>): TerminalSessionState => {
  const next = { ...prev };
  if ("status" in patch && patch.status !== undefined) next.status = patch.status;
  if (has(patch, "connectionEpoch")) next.connectionEpoch = patch.connectionEpoch;
  if (has(patch, "enabled") && patch.enabled !== undefined) next.enabled = patch.enabled;
  if (has(patch, "sessionState")) next.sessionState = patch.sessionState;
  if (has(patch, "attached")) next.attached = patch.attached;
  if (has(patch, "reattachTick")) next.reattachTick = patch.reattachTick;
  return next;
};

/** Applies a field change and derives the explicit triggers from the previous state. */
const applyInputs = (prev: TerminalSessionState, patch: Partial<TerminalSessionInputs>): { state: TerminalSessionState; triggers: Triggers } => {
  const next = applyInputPatch(prev, patch);
  const triggers: Triggers = { desiredRise: false, epochChanged: false, tickChanged: false, attachedEdge: false, retry: false };
  if (prev.initialized) {
    if (has(patch, "connectionEpoch") && next.connectionEpoch !== prev.connectionEpoch) triggers.epochChanged = true;
    if (has(patch, "reattachTick") && next.reattachTick !== prev.reattachTick) triggers.tickChanged = true;
  }
  next.initialized = true;
  if (next.sessionState === "exited") {
    next.wasExited = true;
    // An exited session never arms the attached fallback edge (a stale attached frame during exit must not loop).
    next.sawAttached = false;
  } else {
    if (prev.wasExited && next.sessionState !== undefined) next.wasExited = false;
    if (next.attached === true) next.sawAttached = true;
  }
  const desiredNow = isDesired(next);
  if (desiredNow && !isDesired(prev)) triggers.desiredRise = true;
  // The attached true → false fallback edge: only while the session still wants an attach; it triggers once, then disarms.
  if (next.sessionState !== "exited" && next.attached === false && prev.sawAttached && desiredNow) {
    triggers.attachedEdge = true;
    next.sawAttached = false;
  }
  return { state: next, triggers };
};

/** Settles the phase and emits at most one attach effect for the transition. */
const settle = (prev: TerminalSessionState, next: TerminalSessionState, triggers: Triggers): TerminalTransitionResult => {
  if (prev.phase === "disposed") return { state: prev, effects: [] };
  const effects: TerminalSessionEffect[] = [];
  if (!isDesired(next)) {
    next.phase = phaseWhenIdle(next);
    return { state: next, effects };
  }
  const wantAttach =
    triggers.desiredRise ||
    triggers.epochChanged ||
    triggers.tickChanged ||
    triggers.attachedEdge ||
    triggers.retry ||
    next.phase === "idle" ||
    next.phase === "disconnected";
  if (wantAttach) {
    next.attachSeq = prev.attachSeq + 1;
    next.phase = "attaching";
    effects.push({ type: "attach", seq: next.attachSeq });
    markTiming(TIMING_ATTACH_REQUEST);
  }
  return { state: next, effects };
};

const fromInputs = (state: TerminalSessionState, patch: Partial<TerminalSessionInputs>, retry = false): TerminalTransitionResult => {
  const applied = applyInputs(state, patch);
  if (retry) applied.triggers.retry = true;
  return settle(state, applied.state, applied.triggers);
};

/**
 * Pure transition: one state + one event → next state + descriptive effects. No DOM, no timers, no network.
 * The controller wrapper (`createTerminalSessionController`) keeps the current state and delegates here.
 */
export function transition(state: TerminalSessionState, event: TerminalSessionEvent): TerminalTransitionResult {
  if (state.phase === "disposed" && event.type !== "dispose") return { state, effects: [] };
  switch (event.type) {
    case "sync":
      return fromInputs(state, event.inputs);
    case "status":
      return fromInputs(state, { status: event.status });
    case "connectionEpoch":
      return fromInputs(state, { connectionEpoch: event.epoch });
    case "enabled":
      return fromInputs(state, { enabled: event.enabled });
    case "sessionState":
      return fromInputs(state, { sessionState: event.state });
    case "attached":
      return fromInputs(state, { attached: event.attached });
    case "reattachTick":
      return fromInputs(state, { reattachTick: event.tick });
    case "retry":
    case "reset":
      return fromInputs(state, {}, true);
    case "attachResult": {
      if (state.phase !== "attaching" || event.seq !== state.attachSeq) return { state, effects: [] };
      const replaySeq = state.replaySeq + 1;
      const next: TerminalSessionState = { ...state, phase: "replaying", replaySeq };
      markTiming(TIMING_ATTACH_RESULT);
      measureTiming(TIMING_ATTACH, TIMING_ATTACH_REQUEST, TIMING_ATTACH_RESULT);
      markTiming(TIMING_REPLAY_START);
      return {
        state: next,
        effects: [
          { type: "resetTerminal", replaySeq },
          { type: "writeSnapshot", replaySeq, snapshot: event.snapshot },
        ],
      };
    }
    case "attachFailed": {
      if (state.phase !== "attaching" || event.seq !== state.attachSeq) return { state, effects: [] };
      const next: TerminalSessionState = { ...state };
      next.phase = isDesired(state) ? "backingOff" : phaseWhenIdle(state);
      return { state: next, effects: [] };
    }
    case "snapshotWritten": {
      if (state.phase !== "replaying" || event.replaySeq !== state.replaySeq) return { state, effects: [] };
      const next: TerminalSessionState = { ...state, phase: "live" };
      markTiming(TIMING_REPLAY_COMPLETE);
      measureTiming(TIMING_REPLAY, TIMING_REPLAY_START, TIMING_REPLAY_COMPLETE);
      return { state: next, effects: [{ type: "replayComplete", replaySeq: event.replaySeq }] };
    }
    case "dispose": {
      if (state.phase === "disposed") return { state, effects: [] };
      // Bump both sequences so any in-flight reply/callback is stale by identity as well as by phase.
      const next: TerminalSessionState = {
        ...state,
        phase: "disposed",
        attachSeq: state.attachSeq + 1,
        replaySeq: state.replaySeq + 1,
        sawAttached: false,
      };
      return { state: next, effects: [{ type: "detach" }] };
    }
  }
}

export const createTerminalSessionController = (initial?: Partial<TerminalSessionState>): TerminalSessionController => {
  let state: TerminalSessionState = { ...initialTerminalSessionState(), ...initial };
  return {
    get state() {
      return state;
    },
    send(event) {
      const result = transition(state, event);
      state = result.state;
      return result.effects;
    },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Shared terminal watchdog/focus ticker (ADR-0052 §23). One 500 ms interval + one set of window focus /
// visibilitychange / pageshow listeners for every terminal view, dispatching only to visible subscribers.
// Pure factory with injectable scheduler/listeners so Node tests need no DOM; the browser singleton is lazy.

export type TerminalTickerSubscriber = {
  /** True while this terminal is visible (and the document is visible); hidden terminals are skipped. */
  visible: () => boolean;
  /** 500 ms watchdog tick while the window has focus. */
  onTick: () => void;
  /** Window focus / document visibility / pageshow wake-up. */
  onWake: () => void;
};

export type TerminalTickerOptions = {
  intervalMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  clear?: (handle: unknown) => void;
  hasFocus?: () => boolean;
  /** Installs the global wake sources; returns an unsubscribe. */
  subscribeWake?: (wake: () => void) => () => void;
};

export type TerminalTicker = {
  subscribe(subscriber: TerminalTickerSubscriber): () => void;
};

export const TERMINAL_WATCHDOG_INTERVAL_MS = 500;

const defaultSubscribeWake = (wake: () => void): (() => void) => {
  const win = typeof globalThis.window === "undefined" ? undefined : globalThis.window;
  const doc = typeof globalThis.document === "undefined" ? undefined : globalThis.document;
  if (!win || !doc) return () => {};
  const onFocus = () => wake();
  const onVisibilityChange = () => {
    if (doc.visibilityState === "visible") wake();
  };
  const onPageShow = () => wake();
  win.addEventListener("focus", onFocus);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("pageshow", onPageShow);
  return () => {
    win.removeEventListener("focus", onFocus);
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win.removeEventListener("pageshow", onPageShow);
  };
};

export function createTerminalTicker(options: TerminalTickerOptions = {}): TerminalTicker {
  const intervalMs = options.intervalMs ?? TERMINAL_WATCHDOG_INTERVAL_MS;
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clear = options.clear ?? ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
  const hasFocus = options.hasFocus ?? (() => globalThis.document?.hasFocus?.() === true);
  const subscribeWake = options.subscribeWake ?? defaultSubscribeWake;
  const subscribers = new Set<TerminalTickerSubscriber>();
  let timer: unknown;
  let offWake: (() => void) | undefined;

  const notify = (kind: "tick" | "wake") => {
    for (const subscriber of [...subscribers]) {
      if (!subscriber.visible()) continue;
      if (kind === "tick") subscriber.onTick();
      else subscriber.onWake();
    }
  };
  const onTick = () => {
    if (hasFocus()) notify("tick");
  };
  const onWake = () => notify("wake");
  const start = () => {
    if (timer === undefined) timer = schedule(onTick, intervalMs);
    if (!offWake) offWake = subscribeWake(onWake);
  };
  const stop = () => {
    if (timer !== undefined) {
      clear(timer);
      timer = undefined;
    }
    offWake?.();
    offWake = undefined;
  };

  return {
    subscribe(subscriber) {
      subscribers.add(subscriber);
      start();
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        subscribers.delete(subscriber);
        if (subscribers.size === 0) stop();
      };
    },
  };
}

let sharedTicker: TerminalTicker | undefined;

/** The process/browser-wide shared terminal ticker (created lazily). */
export function sharedTerminalTicker(): TerminalTicker {
  return (sharedTicker ??= createTerminalTicker());
}
