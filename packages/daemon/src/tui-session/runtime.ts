// The TUI Session runtime (DESIGN sections 3/6/8, ADR-0002/0007): one Attach PTY per session (C3: the single input and
// size path), pipe-pane's FIFO read into a byte ring (C7), listeners fanned out base64 terminal.output frames for the
// `tui:` id. The Attach PTY's own output is drained and discarded: semantics never come from it (C2). Every spawn/write/
// scheduler is injected so tests run without tmux or a real PTY (C11).
import { spawn, type IPty } from "node-pty";
import { writeSync } from "node:fs";
import { flush as flushMaster, shellEnv } from "../terminals.ts";
import { open, queuedBytes, type PtyMaster, stop as stopQueue } from "../terminals.ts";
import { createFifoSource, type FifoSource } from "./fifo.ts";
import { MAX_RAW_FRAME_BYTES, splitFrames, TuiRingBuffer } from "./ring-buffer.ts";
import { DecModeTracker } from "./screen-snapshot.ts";
import { tuiLog, tuiWarn } from "../tui-log.ts";

/** Initial Attach PTY size (tui.create carries no size; the first browser resize corrects it, C4). */
export const TUI_INITIAL_COLS = 120;
export const TUI_INITIAL_ROWS = 36;
/** Queue beyond this the shell has not read: refused with input_backlog (DESIGN section 8). */
const MAX_PENDING_INPUT_BYTES = 1024 * 1024;
/** A listener with more unsent output than this is paused with one reset frame until it re-attaches (ADR-0052 §4). */
export const LISTENER_BACKLOG_BYTES = 4 * 1024 * 1024;
/** Minimum interval between reset frames for the same listener identity (reset storm guard). */
export const RESET_MIN_INTERVAL_MS = 1000;
/** Resize requests within this trailing window are coalesced: only the latest applied size reaches the Attach PTY. */
export const RESIZE_TRAILING_MS = 50;

export type TuiRuntimeOptions = {
  sessionId: string;
  tmuxName: string;
  /** The Attach PTY's full argv (the adapter's socket/config base + attach-session). */
  attachArgv: string[];
  cwd: string;
  fifoPath: string;
  ring?: TuiRingBuffer;
  spawnPty?: (file: string, args: string[], opts: Record<string, unknown>) => IPty;
  /** An Attach PTY to drive instead of spawning one (tests). */
  pty?: unknown;
  writeMaster?: (fd: number, chunk: Buffer) => number;
  makeSource?: (path: string) => FifoSource;
  schedule?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clear?: (timer: NodeJS.Timeout) => void;
  /** tmux still holds the session after the Attach PTY died (its respawn policy, Q2). */
  hasSession?: (name: string) => Promise<boolean>;
  /** Re-establishes the pipe-pane writer after the FIFO reader ended (the manager re-runs pipe-pane, A6). */
  repairFifo?: () => Promise<void>;
  onState?: (state: "running" | "exited", detail?: string) => void;
  /** Per-listener bufferedAmount threshold (default `LISTENER_BACKLOG_BYTES`). */
  listenerBacklogBytes?: number;
  /** Minimum interval between reset frames for one listener (default `RESET_MIN_INTERVAL_MS`). */
  resetMinIntervalMs?: number;
  /** Clock seam for the reset throttle (default Date.now). */
  now?: () => number;
};

/** One subscriber of the session's Live Output (its connection is the drop/replay unit). */
type Listener = {
  onOutput: (data: string) => void;
  backlog?: () => number;
  onResize?: (cols: number, rows: number) => void;
  /** A paused slow listener's one reset frame (the client re-attaches to recover the screen). */
  onReset?: () => void;
  /** Latched when the listener crossed its backlog threshold: zero further frames until replacement. */
  suspended: boolean;
  lastResetAt: number;
};

/** The runtime of one TUI Session: Attach PTY, FIFO reader, ring, listeners. */
export type TuiRuntime = {
  /** Spawns the Attach PTY and starts the FIFO reader. */
  start(): void;
  /** Capture-pane backfill (create time): lands before the first attach's snapshot (Q6.7). */
  seedRing(chunk: Buffer): void;
  /** Atomically subscribes `onOutput`/`onResize` and snapshots the ring (no await between register and snapshot, Q1).
   *  `cols`/`rows` are the pane geometry the snapshot and every following output frame are laid out for. `onReset`
   *  receives the one reset signal when `backlog` exceeds the runtime's threshold. */
  attach(
    onOutput: (data: string) => void,
    backlog?: () => number,
    onResize?: (cols: number, rows: number) => void,
    onReset?: () => void,
  ): { scrollback: string; cols: number; rows: number; detach: () => void };
  /** Writes queued input to the Attach PTY; the error code when refused or dropped. */
  write(data: string): "unknown_terminal" | "input_backlog" | "write_failed" | undefined;
  /** Resizes the Attach PTY (the tmux window follows it) and tells every subscriber the new geometry. */
  resize(cols: number, rows: number): void;
  /** The last size the Attach PTY was set to (what tmux lays the pane out at). */
  geometry(): { cols: number; rows: number };
  /** Test seam: one FIFO chunk, as the poller hands it over. */
  onFifoChunk(chunk: Buffer): void;
  /** The DEC private modes currently enabled by the pane's app (for a fresh attach screen snapshot). */
  modes(): number[];
  close(): void;
};

export function createTuiRuntime(o: TuiRuntimeOptions): TuiRuntime {
  const ring = o.ring ?? new TuiRingBuffer();
  const modeTracker = new DecModeTracker();
  const listenerBacklogBytes = o.listenerBacklogBytes ?? LISTENER_BACKLOG_BYTES;
  const resetMinIntervalMs = o.resetMinIntervalMs ?? RESET_MIN_INTERVAL_MS;
  const clock = o.now ?? Date.now;
  const spawnPty = o.spawnPty ?? (o.pty ? () => o.pty as IPty : spawn);
  const writeMaster = o.writeMaster ?? ((fd, chunk) => writeSync(fd, chunk));
  const makeSource = o.makeSource ?? ((path) => createFifoSource({ path }));
  const schedule = o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = o.clear ?? ((timer) => clearTimeout(timer));
  const master: PtyMaster = { fd: -1, socket: { destroyed: true }, pending: [] };
  /** The shell terminal's queue/flush (one implementation, C2); this Attach PTY injects its master writer and timer seam. */
  const flush = () => flushMaster(master, writeMaster, schedule);
  let pty: IPty | undefined;
  let source: FifoSource | undefined;
  /** The runtime lifecycle phase (ADR-0051 §3): open while tmux owns the session, exited only after a confirmed
   *  tmux/Driver exit, closed once close() tore the Attach PTY and FIFO down. */
  type RuntimePhase = "open" | "exited" | "closed";
  /** One output channel's phase: its single automatic retry is tracked explicitly; an exhausted/failed retry with a
   *  live tmux pane enters `degraded` (the channel is rebuilt on the next client re-attach) instead of falsely exiting. */
  type ChannelPhase = "live" | "recovering" | "live-retried" | "degraded";
  const state: { phase: RuntimePhase; pty: ChannelPhase; fifo: ChannelPhase } = { phase: "open", pty: "live", fifo: "live" };
  const listeners = new Set<Listener>();
  // The pane size the live stream is laid out for: a respawn reuses it so tmux does not snap back to the initial size.
  let cols = TUI_INITIAL_COLS;
  let rows = TUI_INITIAL_ROWS;
  let resizeTimer: NodeJS.Timeout | undefined;
  let pendingResize: { cols: number; rows: number } | undefined;

  /** The base64 of `frame`, computed lazily once a listener is willing to take it (a lone slow client costs no encoding). */
  const sendFrame = (frame: Buffer) => {
    let data: string | undefined;
    for (const l of listeners) {
      if (l.suspended) continue;
      if ((l.backlog?.() ?? 0) > listenerBacklogBytes) {
        l.suspended = true;
        const at = clock();
        if (at - l.lastResetAt >= resetMinIntervalMs) {
          l.lastResetAt = at;
          l.onReset?.();
        }
        continue;
      }
      data ??= frame.toString("base64");
      l.onOutput(data);
    }
  };
  /** Emits `chunk` as one frame, or split at safe boundaries when a burst exceeds the raw frame cap (Q5). No copy: the
   *  frame is encoded before the FIFO reader reuses its buffer. */
  const emit = (chunk: Buffer) => {
    if (!chunk.length) return;
    if (chunk.length <= MAX_RAW_FRAME_BYTES) return sendFrame(chunk);
    // A burst larger than one frame: splitFrames cuts at safe boundaries (never inside an escape sequence or a code
    // point), so every frame stays within the wire's raw cap.
    for (const frame of splitFrames(chunk, MAX_RAW_FRAME_BYTES)) sendFrame(frame);
  };
  /** The single output path: ring (copies), mode tracking, then fan-out. */
  const onChunk = (chunk: Buffer) => {
    ring.append(chunk);
    modeTracker.feed(chunk);
    emit(chunk);
  };

  const seedRing = onChunk;

  /** Applies the latest size of the trailing window and tells every subscriber once. */
  const applyPendingResize = (notify = true) => {
    resizeTimer = undefined;
    const next = pendingResize;
    pendingResize = undefined;
    if (!next || state.phase !== "open" || !open(master) || !pty) return;
    pty.resize(next.cols, next.rows);
    if (next.cols === cols && next.rows === rows) return;
    cols = next.cols;
    rows = next.rows;
    if (notify) for (const l of listeners) if (!l.suspended) l.onResize?.(cols, rows);
  };

  /** Confirms tmux pane/Driver liveness: only an explicit false is a confirmed exit; a probe failure is unconfirmed and
   *  degrades instead of falsely marking a live session exited (ADR-0051 §3). */
  const probeAlive = async (): Promise<boolean> => {
    if (!o.hasSession) return true;
    try {
      return await o.hasSession(o.tmuxName);
    } catch {
      return true;
    }
  };

  const enterExited = (reason: string) => {
    if (state.phase !== "open") return;
    state.phase = "exited";
    tuiWarn("runtime.exited", { session: o.sessionId, reason });
    o.onState?.("exited");
  };

  /** The retry budget is spent for one channel: query tmux/Driver liveness first. Alive enters the degraded
   *  output-channel phase (no onState("exited"), listeners stay attached; a re-attach re-runs the repair/rebuild); only
   *  a confirmed exit enters `exited`. Never kills tmux. */
  const degradeOrExit = async (channel: "pty" | "fifo", reason: string) => {
    if (state.phase !== "open") return;
    const alive = await probeAlive();
    if (state.phase !== "open") return;
    if (!alive) return enterExited(`${channel}_${reason}`);
    if (channel === "pty") state.pty = "degraded";
    else state.fifo = "degraded";
    tuiWarn(`${channel}.degraded`, { session: o.sessionId, reason });
  };

  const startAttachPty = () => {
    pty = spawnPty(o.attachArgv[0]!, o.attachArgv.slice(1), {
      name: "xterm-256color",
      cols,
      rows,
      cwd: o.cwd,
      env: { ...shellEnv(), TERM: "xterm-256color", COLORTERM: "truecolor" },
    });
    const { fd, _socket: socket } = pty as unknown as { fd: number; _socket: { destroyed: boolean } };
    master.fd = fd;
    master.socket = socket;
    pty.resize(cols, rows);
    // a respawn after the session was closed already: kill it at once, the runtime is gone.
    // A tmux client must keep consuming its own redraw stream: drained, never forwarded (C2).
    pty.onData(() => {});
    pty.onExit((event) => {
      // node-pty reports `{ exitCode }`; the tests' fake seam hands the code itself.
      const code = typeof event === "number" ? (event as number) : (event as { exitCode?: number }).exitCode;
      onAttachExit(code);
    });
  };

  /** Probes liveness and rebuilds the Attach PTY (first respawn or degraded-channel rebuild on re-attach). */
  const restorePty = async (event: "pty.respawn" | "pty.rebuild") => {
    const alive = await probeAlive();
    if (state.phase !== "open") return;
    if (!alive) return enterExited(event);
    try {
      tuiLog(event, { session: o.sessionId });
      startAttachPty();
      state.pty = "live-retried";
    } catch {
      state.pty = "degraded";
      tuiWarn("pty.degraded", { session: o.sessionId, reason: "spawn_failed" });
    }
  };

  /** The Attach PTY's unexpected end: one respawn while tmux holds the session; once that budget is spent tmux/Driver
   *  liveness decides degraded vs a confirmed exit (Q2, A6, ADR-0051 §3). */
  function onAttachExit(code: number | undefined) {
    // close() killed the Attach PTY itself: its exit is not a failure to respawn (the tmux session keeps running).
    if (state.phase !== "open") return;
    tuiWarn("pty.exit", { session: o.sessionId, code: code ?? "unknown" });
    if (state.pty === "recovering") return; // a respawn/rebuild is already in flight (duplicate exit callback)
    if (state.pty === "live") {
      state.pty = "recovering";
      void restorePty("pty.respawn");
      return;
    }
    // live-retried (one-shot respawn spent) or degraded: liveness decides, never an immediate false exited.
    state.pty = "recovering";
    void degradeOrExit("pty", "respawn_exhausted");
  }

  /** One FIFO reader; `start` opens `<fifoPath>` and streams it into the ring. */
  const startFifo = () => {
    source = makeSource(o.fifoPath);
    source.start(onChunk, (why) => onFifoEnd(why));
  };

  /** Re-establish the pipe-pane writer and re-open the reader; a failed repair is an exhausted retry: liveness decides. */
  async function repairAndRestartFifo() {
    try {
      await o.repairFifo?.();
    } catch {
      if (state.phase !== "open") return;
      tuiWarn("fifo.reconnect_failed", { session: o.sessionId });
      await degradeOrExit("fifo", "repair_failed");
      return;
    }
    if (state.phase !== "open") return;
    state.fifo = "live-retried";
    startFifo();
  }

  /** FIFO loss (A6): re-establish the writer once and re-open the reader; a second loss (or failed repair) queries
   *  liveness instead of immediately declaring the session exited (ADR-0051 §3). */
  function onFifoEnd(why: string) {
    if (state.phase !== "open") return;
    source?.stop();
    source = undefined;
    if (state.fifo === "recovering") return; // a repair/liveness probe is already in flight
    if (state.fifo === "live") {
      state.fifo = "recovering";
      tuiWarn("fifo.reconnect", { session: o.sessionId, reason: why });
      void repairAndRestartFifo();
      return;
    }
    // live-retried (one-shot repair spent) or degraded: liveness decides, never an immediate false exited.
    state.fifo = "recovering";
    tuiWarn("fifo.lost", { session: o.sessionId, reason: why, fatal: false });
    void degradeOrExit("fifo", "lost");
  }

  /** Rebuilds a degraded output channel on the next client re-attach: the listener stays registered and gets the ring
   *  snapshot, while the Attach PTY respawn / FIFO repair re-run in the background (ADR-0051 §3). */
  const rebuildDegraded = () => {
    if (state.phase !== "open") return;
    if (state.pty === "degraded") {
      state.pty = "recovering";
      void restorePty("pty.rebuild");
    }
    if (state.fifo === "degraded") {
      state.fifo = "recovering";
      tuiLog("fifo.rebuild", { session: o.sessionId });
      void repairAndRestartFifo();
    }
  };

  return {
    start() {
      startAttachPty();
      startFifo();
    },
    seedRing,
    attach(onOutput, backlog, onResize, onReset) {
      const l: Listener = { onOutput, backlog, onResize, onReset, suspended: false, lastResetAt: -Infinity };
      listeners.add(l);
      rebuildDegraded();
      return { scrollback: ring.snapshot().toString("base64"), cols, rows, detach: () => void listeners.delete(l) };
    },
    write(data) {
      rebuildDegraded();
      if (!open(master)) return "unknown_terminal";
      const chunk = Buffer.from(data);
      const queued = queuedBytes(master);
      if (queued + chunk.length > MAX_PENDING_INPUT_BYTES) return "input_backlog";
      master.pendingBytes = queued + chunk.length;
      master.pending.push(chunk);
      if (master.pending.length === 1 && !flush()) return "write_failed";
    },
    resize(nextCols, nextRows) {
      rebuildDegraded();
      if (state.phase !== "open" || !open(master) || !pty) return;
      pendingResize = { cols: nextCols, rows: nextRows };
      if (resizeTimer !== undefined) return;
      resizeTimer = schedule(() => applyPendingResize(), RESIZE_TRAILING_MS);
    },
    geometry() {
      return { cols, rows };
    },
    onFifoChunk(chunk) {
      onChunk(chunk);
    },
    modes() {
      return modeTracker.enabled();
    },
    close() {
      if (resizeTimer !== undefined) {
        clear(resizeTimer);
        resizeTimer = undefined;
      }
      // Flush the trailing window's latest size to the Attach PTY before tearing it down (the last size must not be
      // dropped on close); no listener fan-out once the runtime is being disposed.
      applyPendingResize(false);
      state.phase = "closed";
      pendingResize = undefined;
      source?.stop();
      source = undefined;
      stopQueue(master);
      try {
        pty?.kill();
      } catch {}
      listeners.clear();
    },
  };
}
