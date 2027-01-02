// One WebSocket per tab, reconnected with backoff. Requests resolve on the reply with the same reqId; events go to onEvent.
// onOpen runs after every (re)connect, so the caller resubscribes there with its last seq and logEpoch.
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ClientMessage, type ServerMessage, type SessionsSearchResult } from "@agent-deck/protocol";
import { storedToken } from "./pairing.ts";
import { stallLog } from "./stall-log.ts";
import { browserWakeEvents, type WakeEvents } from "./wake.ts";

export type Request = ClientMessage extends infer M ? (M extends ClientMessage ? Omit<M, "reqId"> : never) : never;

type FsChanged = Extract<ServerMessage, { type: "fs.changed" }>;
type SearchResultMessage = Extract<ServerMessage, { type: "sessions.search.result" }>;
/** The server messages that stream before the reply of their request, tagged with its `reqId`. */
type StreamMessage = Extract<ServerMessage, { type: "sessions.search.result" | "project.clone.progress" }>;
export type CloneProgressMessage = Extract<ServerMessage, { type: "project.clone.progress" }>;
export type TerminalMessage = Extract<ServerMessage, { type: "terminal.output" | "terminal.exit" | "terminal.geometry" }>;
/** The TUI Session broadcasts (ticket #4 wire surface): not `Event`s (SDK parts), so they need their own route. */
export type TuiMessage = Extract<ServerMessage, { type: "tui.state" | "permission" | "permission.resolved" | "transcript.changed" }>;
/** Workflow run summaries of a Project changed (created/completed/exited/deleted). */
export type WorkflowRunsMessage = Extract<ServerMessage, { type: "workflow.runs" }>;
/** HOME Terminal output and exits (ADR 0015): the per-Side `home` Shell Terminal group has its own route. */
export type MachineTerminalMessage = Extract<ServerMessage, { type: "machine.terminal.output" | "machine.terminal.exit" | "machine.terminal.geometry" }>;

/** "unauthorized": the daemon rejected this browser's token (or it has none); no redial until it is paired. */
/** A daemon `error` reply; `code` as the daemon sent it (e.g. unknown_session). */
export type RequestError = Error & { code?: string; size?: number };

export type ConnectionStatus = "connected" | "reconnecting" | "offline" | "unauthorized";

export type RequestOptions = {
  /** Reject with "timed out" after this long (waiting for a connection included). Explicit values win over key read defaults. */
  timeoutMs?: number;
  /** Called right after the request is written to the socket. */
  onSent?: () => void;
  /** Shares one in-flight Promise between callers with the same key; cleared once the request settles. */
  dedupeKey?: string;
  /** Local cancellation only (no protocol cancel frame): rejects with AbortError and ignores a late reply. */
  signal?: AbortSignal;
  /** Audited idempotent writes only: wait for the next open connection and replay after a reconnect. */
  queueOffline?: boolean;
};

/** Key interactive reads get a bounded default timeout so panels never spin forever (ADR-0053 §31). */
const DEFAULT_READ_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_TYPES: ReadonlySet<string> = new Set([
  "session.list",
  "session.ids",
  "side.list",
  "settings.get",
  "databases.list",
  "databases.connection",
  "media.read",
  "preview.read",
  "fs.list",
  "fs.read",
  "fs.readChunk",
  "fs.walk",
  "fs.media",
  "fs.htmlPreview",
  "fs.watch",
  "fs.search",
  "fs.grep",
  "history.list",
  "history.read",
  "spec.list",
  "spec.read",
  "tickets.list",
  "tickets.read",
  "artifact.list",
  "work.list",
  "git.status",
  "git.refs",
  "git.repos",
  "git.log",
  "git.commit",
  "git.fileAt",
  "git.blame",
  "git.diff",
  "git.rollbackPreview",
  "git.commitMenu",
  "git.operation",
  "git.stashList",
  "git.branch",
  "git.tagSigning",
  "git.tag",
  "git.tagRemote",
  "worktree.status",
  "worktree.cached",
  "worktree.branches",
  "machine.info",
  "machine.list",
  "machine.read",
  "machine.walk",
  "machine.readChunk",
  "machine.search",
  "machine.grep",
  "machine.terminal.list",
  "machine.terminal.attach",
  "terminal.list",
  "terminal.attach",
  "tui.attach",
  "tui.transcript",
  "tui.transcriptPrompts",
  "tui.context",
  "tui.image",
  "tui.transcriptMedia",
  "mcp.list",
  "skills.list",
  "plugins.list",
  "marketplace.list",
  "addons.list",
]);
const defaultTimeoutFor = (type: string): number | undefined => (READ_TIMEOUT_TYPES.has(type) ? DEFAULT_READ_TIMEOUT_MS : undefined);
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
/** Bounded memory of locally cancelled/timed-out reqIds whose late replies must be ignored silently. */
const MAX_IGNORED_REPLIES = 512;

/** Failed attempts in a row after which the header shows offline; retries continue at the capped delay. */
const OFFLINE_AFTER = 5;

/** A socket open after the page was hidden at least this long is probed with a ping on wake: the OS may have dropped the connection without telling the page. */
const PROBE_AFTER_MS = 10_000;
const PROBE_TIMEOUT_MS = 1_000;
/** One drain task applies received messages for at most this long, then yields so the page can paint, take input and read its socket. */
const DRAIN_BUDGET_MS = 8;
/** How long after the socket opened to wait for `daemon_hello` before onOpen runs without it. */
const HELLO_WAIT_MS = 1_000;
/** File-change notifications burst when a tool touches many files; one coalesced dispatch per window is enough. */
const FS_CHANGED_WINDOW_MS = 100;
export type DaemonHello = Extract<ServerMessage, { type: "daemon_hello" }> extends infer H ? Omit<H & object, "type"> : never;

export const backoffMs = (attempt: number) => Math.min(10_000, 500 * 2 ** attempt);

export function connect(opts: {
  url?: string;
  /** Pairing token; defaults to the one this browser stored (pairing.ts). */
  token?: string;
  /** Another tab (or this one) renamed, archived or deleted a session. */
  onSessionsChanged?: (m: Extract<ServerMessage, { type: "sessions.changed" }>) => void;
  /** A config write (e.g. an MCP server added) in a project: an open config dialog of it refreshes. */
  onConfigChanged?: (m: Extract<ServerMessage, { type: "config.changed" }>) => void;
  /** Another client changed the app settings. */
  onSettingsChanged?: (m: Extract<ServerMessage, { type: "settings_changed" }>) => void;
  /** A newer agent-deck and the update under way (update.tsx). */
  onUpdate?: (m: Extract<ServerMessage, { type: "update_available" | "update_state" }>) => void;
  /** The daemon runs older code than is on disk (stale-toast.tsx). */
  onStale?: (note: string) => void;
  /** The daemon's machine slept during a run (GH-518). */
  onSlept?: (m: Extract<ServerMessage, { type: "daemon_slept" }>) => void;
  /** The TUI Session broadcasts (ticket #4): state, permission cards and their outcomes, transcript changes. */
  onTui?: (m: TuiMessage) => void;
  /** Workflow run summaries of a Project changed (ADR-0046). */
  onWorkflowRuns?: (m: WorkflowRunsMessage) => void;
  /** HOME Terminal output and exits (ADR 0015): the per-Side `home` Shell Terminal group. */
  onMachineTerminal?: (m: MachineTerminalMessage) => void;
  /** A connection is ready: the daemon's `daemon_hello`, or `undefined` when none came within HELLO_WAIT_MS (older daemon). Once per connection. */
  onOpen?: (hello: DaemonHello | undefined) => void;
  onStatus?: (s: ConnectionStatus) => void;
  /** Test seam: replaces the browser's visibilitychange / pageshow / online (wake.ts). Returns the unsubscribe. */
  wakeEvents?: WakeEvents;
  /** Test seams of the wake probe. */
  probeAfterMs?: number;
  probeTimeoutMs?: number;
  /** Test seams of the batched apply: the clock of the 8 ms drain budget, and the stall log the counters go to. */
  now?: () => number;
  stall?: Pick<typeof stallLog, "message" | "lag30">;
  /** Test seam: the `fs.changed` frame coalescing window (default 100 ms). */
  fsChangedWindowMs?: number;
}) {
  const url = opts.url ?? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
  const fsListeners = new Set<(m: FsChanged) => void>();
  /** Listeners registered without a terminal (global: exit/any-terminal callers). */
  const terminalListeners = new Set<(m: TerminalMessage) => void>();
  /** Listeners indexed by their terminal (registered with `onTerminal(l, terminalId)`); empty sets are deleted. */
  const terminalListenersByTerminal = new Map<string, Set<(m: TerminalMessage) => void>>();
  const tuiListeners = new Set<(m: TuiMessage) => void>();
  const workflowRunsListeners = new Set<(m: WorkflowRunsMessage) => void>();
  const machineTerminalListeners = new Set<(m: MachineTerminalMessage) => void>();
  // The connect option subscribes like client.onTui() does; without this a tui.state frame reaches nobody.
  if (opts.onTui) tuiListeners.add(opts.onTui);
  if (opts.onWorkflowRuns) workflowRunsListeners.add(opts.onWorkflowRuns);
  if (opts.onMachineTerminal) machineTerminalListeners.add(opts.onMachineTerminal);
  const streams = new Map<string, (m: StreamMessage) => void>();
  const pending = new Map<string, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();
  const dedupe = new Map<string, Promise<unknown>>();
  const ignoredReplies = new Set<string>();
  const rememberIgnored = (reqId: string) => {
    ignoredReplies.add(reqId);
    if (ignoredReplies.size > MAX_IGNORED_REPLIES) {
      const oldest = ignoredReplies.values().next().value;
      if (oldest !== undefined) ignoredReplies.delete(oldest);
    }
  };
  let ws: WebSocket | undefined;
  let isOpen = false;
  let closed = false;
  let unauthorized = false;
  let hiddenAt: number | undefined;
  let probing = false;
  /** The current socket reported error or close; its readyState can lag behind (a browser fires error first). */
  let sockDown = false;
  /** A wake came while a dial was in flight: if that dial fails, redial at once instead of sitting out the backoff. */
  let wokeWhileDialing = false;
  let failures = 0;
  /** Why the last socket went down: logged in the console now, sent to the daemon log once the next socket opens. */
  let lastDrop: string | undefined;
  const stall = opts.stall ?? stallLog;
  const clock = opts.now ?? (() => performance.now());
  /** Received since this socket opened: the page's side of a drop, sent with the reconnect note. */
  let since = { msgs: 0, bytes: 0, parseMs: 0 };
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const noteDrop = (why: string) => {
    const lag = stall.lag30();
    lastDrop = `${new Date().toISOString()} ${why}; page: lag max ${seconds(lag.max)} total ${seconds(lag.total)} (30s), msgs ${since.msgs} (${(since.bytes / 2 ** 20).toFixed(1)}MB) parse ${Math.round(since.parseMs)}ms since open`;
    console.warn("agent-deck: socket down:", lastDrop);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** `fs.changed` frames waiting for the end of the current 100 ms window, deduped by source Side + path. */
  const pendingFsChanged = new Map<string, FsChanged>();
  let fsChangedTimer: ReturnType<typeof setTimeout> | undefined;
  const flushFsChanged = () => {
    fsChangedTimer = undefined;
    if (pendingFsChanged.size === 0) return;
    const batch = [...pendingFsChanged.values()];
    pendingFsChanged.clear();
    for (const m of batch) for (const l of fsListeners) guard("fs.changed handler", () => l(m));
  };
  const queueFsChanged = (m: FsChanged) => {
    if (fsListeners.size === 0) return;
    pendingFsChanged.set(`${m.side ?? ""}\u0000${m.path}`, m);
    if (fsChangedTimer === undefined) fsChangedTimer = setTimeout(flushFsChanged, opts.fsChangedWindowMs ?? FS_CHANGED_WINDOW_MS);
  };
  /** Fires onOpen for the current socket (once); undefined when the socket is down. */
  let announce: ((hello?: DaemonHello) => void) | undefined;
  let helloTimer: ReturnType<typeof setTimeout> | undefined;
  let markOpen!: () => void;
  let ready = new Promise<void>((r) => (markOpen = r));

  const token = "token" in opts ? opts.token : storedToken();
  const protocols = token ? [WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token] : [WS_PROTOCOL];

  // A rejected upgrade closes before open like a down daemon (the browser hides the HTTP status), so ask the daemon over HTTP.
  // Unreachable daemon = not an auth failure.
  const rejectsToken = () =>
    fetch(new URL("/auth", url.replace(/^ws/, "http")), { headers: token ? { authorization: `Bearer ${token}` } : {} }).then(
      (r) => r.status === 401,
      () => false,
    );

  /** The socket stops being current (down, or abandoned by a probe): reject what waits on it and make requests wait for the next one. */
  function markDown() {
    clearTimeout(helloTimer);
    announce = undefined;
    if (isOpen) ready = new Promise<void>((r) => (markOpen = r));
    isOpen = false;
    ignoredReplies.clear();
    for (const p of pending.values()) p.reject(new Error("disconnected"));
    pending.clear();
  }

  /** Messages received and not yet applied. Each socket message is its own task, so applying them there renders the page once per event of a replay. */
  let queue: { sock: WebSocket; data: string }[] = [];
  let head = 0;
  let drainScheduled = false;
  // A MessageChannel task: setTimeout is clamped to 4 ms and later, requestAnimationFrame stops while the page is hidden.
  const channel = typeof MessageChannel === "undefined" ? undefined : new MessageChannel();
  const postDrain = () => (channel ? channel.port2.postMessage(0) : void setTimeout(drain, 0));
  if (channel) {
    channel.port1.onmessage = () => drain();
    (channel.port1 as unknown as { unref?: () => void }).unref?.();
  }
  function scheduleDrain() {
    if (drainScheduled) return;
    drainScheduled = true;
    postDrain();
  }
  const guard = (what: string, f: () => void) => {
    try {
      f();
    } catch (err) {
      console.error(`agent-deck: ${what} failed:`, err);
    }
  };

  /** Applies one message that is not an event. True when it settled a request (its continuation must run before later messages). */
  function dispatch(m: ServerMessage): boolean {
    if (m.type === "daemon_hello") return announce?.({ daemonId: m.daemonId, logEpoch: m.logEpoch }), false;
    if (m.type === "fs.changed") return queueFsChanged(m), false;
    if (m.type === "terminal.output" || m.type === "terminal.exit" || m.type === "terminal.geometry") {
      for (const l of [...terminalListeners]) l(m);
      const indexed = terminalListenersByTerminal.get(m.terminalId);
      if (indexed) for (const l of [...indexed]) l(m);
      return false;
    }
    if (m.type === "tui.state" || m.type === "permission" || m.type === "permission.resolved" || m.type === "transcript.changed") return tuiListeners.forEach((l) => l(m)), false;
    if (m.type === "workflow.runs") return workflowRunsListeners.forEach((l) => l(m)), false;
    if (m.type === "machine.terminal.output" || m.type === "machine.terminal.exit" || m.type === "machine.terminal.geometry") return machineTerminalListeners.forEach((l) => l(m)), false;
    if (m.type === "sessions.changed") return opts.onSessionsChanged?.(m), false;
    if (m.type === "config.changed") return opts.onConfigChanged?.(m), false;
    if (m.type === "settings_changed") return opts.onSettingsChanged?.(m), false;
    if (m.type === "update_available" || m.type === "update_state") return opts.onUpdate?.(m), false;
    if (m.type === "daemon_stale") return opts.onStale?.(m.note), false;
    if (m.type === "daemon_slept") return opts.onSlept?.(m), false;
    if (m.type === "sessions.search.result" || m.type === "project.clone.progress") return streams.get(m.reqId)?.(m), false;
    // tui.attach.result is the reply of tui.attach in its own message shape (ticket #4 wire surface).
    if (m.type === "tui.attach.result") {
      const p = pending.get(m.reqId);
      if (!p) {
        if (ignoredReplies.delete(m.reqId)) return false;
        return sockDown || console.error("daemon error", m), false;
      }
      pending.delete(m.reqId);
      p.resolve({ sessionId: m.sessionId, terminalId: m.terminalId, scrollback: m.scrollback, cols: m.cols, rows: m.rows });
      return true;
    }
    // Only a reply or an error settles a request; an event this build does not know is ignored.
    if (m.type !== "reply" && m.type !== "error") return false;
    const p = m.reqId ? pending.get(m.reqId) : undefined;
    // A reply that arrives after its socket went down or after a local timeout/abort is ignored.
    if (!p) {
      if (m.reqId && ignoredReplies.delete(m.reqId)) return false;
      return sockDown || console.error("daemon error", m), false;
    }
    pending.delete(m.reqId!);
    m.type === "reply" ? p.resolve(m.result) : p.reject(Object.assign(new Error(m.message), { code: m.code, size: m.size }));
    return true;
  }

  /** One task: parse and apply in arrival order until the queue is empty, the budget is spent or a request settled; then the next task goes on. */
  function drain() {
    drainScheduled = false;
    const start = clock();
    while (head < queue.length) {
      const { sock, data } = queue[head++]!;
      // A socket that closed or was replaced: its resync is void, the next one resubscribes from the last applied seq.
      if (sock !== ws || sockDown) continue;
      const t0 = clock();
      let parsed: ServerMessage;
      try {
        parsed = JSON.parse(data);
      } catch (err) {
        console.error("agent-deck: bad message from the daemon:", err);
        continue;
      }
      const m = parsed;
      const t1 = clock();
      since.msgs++;
      // Characters, not bytes: counting bytes would double the work per message; the MB figures are approximate.
      const bytes = data.length;
      since.bytes += bytes;
      since.parseMs += t1 - t0;
      stall.message(bytes, t1 - t0);
      let settled = false;
      guard("message handler", () => (settled = dispatch(m)));
      if (settled || clock() - start >= DRAIN_BUDGET_MS) break;
    }
    if (head < queue.length) return scheduleDrain();
    queue = [];
    head = 0;
  }

  function dial() {
    if (closed || unauthorized) return;
    // One socket at a time: a timer, a wake and a close handler may all ask.
    if (ws && !sockDown && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
    clearTimeout(timer);
    timer = undefined;
    const sock = new WebSocket(url, protocols);
    ws = sock;
    sockDown = false;
    // A socket that is no longer the current one (replaced after a wake) must not touch the state.
    const current = () => sock === ws;
    let openedAt = 0;
    sock.addEventListener("open", () => {
      if (!current()) return;
      isOpen = true;
      failures = 0;
      wokeWhileDialing = false;
      openedAt = Date.now();
      since = { msgs: 0, bytes: 0, parseMs: 0 };
      markOpen();
      if (lastDrop) {
        const note = typeof document === "undefined" ? lastDrop : `${lastDrop}; ${navigator.onLine ? "online" : "offline"}, ${document.visibilityState}`;
        lastDrop = undefined;
        request({ type: "ping", note }).catch(() => {});
      }
      opts.onStatus?.("connected");
      let announced = false;
      announce = (hello) => {
        if (announced || closed || !current()) return;
        announced = true;
        clearTimeout(helloTimer);
        opts.onOpen?.(hello);
      };
      helloTimer = setTimeout(() => announce?.(undefined), HELLO_WAIT_MS);
    });
    sock.addEventListener("message", (ev) => {
      if (!current()) return;
      queue.push({ sock, data: ev.data });
      scheduleDrain();
    });
    // Node's WebSocket fires only error on a rejected upgrade, a browser error then close: handle the first, once.
    let down = false;
    const onDown = async (ev: { type: string; code?: number }) => {
      if (down || !current()) return;
      down = true;
      sockDown = true;
      // The socket is dead now: flip the UI synchronously before any async token probe can delay it.
      if (!closed) opts.onStatus?.("reconnecting");
      const wasOpen = isOpen;
      if (wasOpen && !closed) noteDrop(`${ev.type}${ev.code ? ` code ${ev.code}` : ""} after ${Math.round((Date.now() - openedAt) / 1000)}s open`);
      markDown();
      if (closed) return;
      if (!wasOpen && (await rejectsToken())) {
        if (!current()) return;
        unauthorized = true;
        return opts.onStatus?.("unauthorized");
      }
      // A wake may have dialed again while the probe above was in flight.
      if (closed || !current()) return;
      if (wokeWhileDialing) {
        wokeWhileDialing = false;
        failures = 0;
        return dial();
      }
      if (failures >= OFFLINE_AFTER) opts.onStatus?.("offline");
      timer = setTimeout(dial, backoffMs(failures++));
    };
    sock.addEventListener("error", onDown);
    sock.addEventListener("close", onDown);
  }
  dial();

  /** The phone woke, the tab came back or the network returned (wake.ts): do not sit out the backoff, and check an open socket that may be dead. */
  function wake(force = false) {
    if (closed || unauthorized) return;
    const hidFor = hiddenAt === undefined ? 0 : Date.now() - hiddenAt;
    hiddenAt = undefined;
    const sock = ws;
    if (!sock || sockDown || sock.readyState === WebSocket.CLOSED || sock.readyState === WebSocket.CLOSING) {
      // A socket that died while the page was frozen (BFCache) may never have reported its close: the status stayed
      // "connected", so a new socket's open would set the same value and no view would re-attach. Announce the gap.
      opts.onStatus?.("reconnecting");
      failures = 0;
      wokeWhileDialing = false;
      return dial();
    }
    if (sock.readyState === WebSocket.CONNECTING) wokeWhileDialing = true;
    if (sock.readyState !== WebSocket.OPEN || probing || !(force || hidFor >= (opts.probeAfterMs ?? PROBE_AFTER_MS))) return;
    probing = true;
    request({ type: "ping" }, { timeoutMs: opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS })
      .catch((e: Error) => {
        // Only silence is a zombie; "disconnected" is the normal down path already running.
        if (closed || sock !== ws || e.message !== "timed out") return;
        noteDrop(`no ping reply in ${opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS}ms after hidden ${Math.round(hidFor / 1000)}s`);
        ws = undefined;
        sock.close();
        markDown();
        opts.onStatus?.("reconnecting");
        failures = 0;
        dial();
      })
      .finally(() => (probing = false));
  }
  const stopWakeEvents = (opts.wakeEvents ?? browserWakeEvents)((force) => wake(force), () => (hiddenAt = Date.now()));

  /** A stream request on the current open socket: disconnected rejects at once, without waiting for a reconnect. */
  async function send<T>(msg: Request, reqId: string): Promise<T> {
    if (closed || !isOpen || ws?.readyState !== WebSocket.OPEN) throw new Error("disconnected");
    ws.send(JSON.stringify({ ...msg, reqId }));
    return new Promise<T>((resolve, reject) => pending.set(reqId, { resolve: resolve as (r: unknown) => void, reject }));
  }

  let lastReqId = 0;
  /** Sends on the open socket (rejecting immediately with "disconnected" when it is not open); only explicit `queueOffline` waits for the next open socket and replays there. */
  function request<T>(msg: Request, options: RequestOptions = {}): Promise<T> {
    const { timeoutMs: explicitTimeoutMs, onSent, dedupeKey, signal, queueOffline } = options;
    if (dedupeKey !== undefined) {
      const existing = dedupe.get(dedupeKey);
      if (existing) return existing as Promise<T>;
    }
    const p = startRequest<T>(msg, explicitTimeoutMs, onSent, signal, queueOffline);
    if (dedupeKey !== undefined) {
      dedupe.set(dedupeKey, p);
      const clear = () => {
        if (dedupe.get(dedupeKey) === p) dedupe.delete(dedupeKey);
      };
      p.then(clear, clear);
    }
    return p;
  }

  function startRequest<T>(msg: Request, explicitTimeoutMs: number | undefined, onSent: (() => void) | undefined, signal: AbortSignal | undefined, queueOffline: boolean | undefined): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    const timeoutMs = explicitTimeoutMs !== undefined ? explicitTimeoutMs : defaultTimeoutFor(msg.type);
    // A counter, not crypto.randomUUID(): that needs a secure context, and --lan serves plain http://<LAN IP>.
    const reqId = String(++lastReqId);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };
      const succeed = (r: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(r as T);
      };
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      };
      if (signal) {
        onAbort = () => {
          const wasPending = pending.delete(reqId);
          if (wasPending) rememberIgnored(reqId);
          fail(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      let expired = false;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          expired = true;
          const wasPending = pending.delete(reqId);
          if (wasPending) rememberIgnored(reqId);
          fail(new Error("timed out"));
        }, timeoutMs);
      }
      const trySend = () => {
        if (settled) return;
        if (expired) return fail(new Error("timed out"));
        if (closed) return fail(new Error("disconnected"));
        if (!isOpen || ws?.readyState !== WebSocket.OPEN) {
          if (!queueOffline) return fail(new Error("disconnected"));
          void ready.then(trySend);
          return;
        }
        pending.set(reqId, { resolve: succeed, reject: (e) => fail(e) });
        try {
          ws.send(JSON.stringify({ ...msg, reqId }));
          onSent?.();
        } catch (e) {
          pending.delete(reqId);
          return fail(e instanceof Error ? e : new Error(String(e)));
        }
      };
      trySend();
    });
  }

  function stream<T, M extends StreamMessage = StreamMessage>(msg: Request, onMessage: (m: M) => void) {
    const reqId = String(++lastReqId);
    streams.set(reqId, onMessage as (m: StreamMessage) => void);
    return send<T>(msg, reqId).finally(() => streams.delete(reqId));
  }

  return {
    request,
    /** Checks the socket now: a silent one is dropped and redialed, a live one is left alone. */
    probe() {
      wake(true);
    },
    /** A request whose stream messages (those with its reqId: sessions.search.result, project.clone.progress) go to `onMessage` until the reply. No timeout: a clone runs as long as it needs. */
    stream,
    /** `stream` of a `sessions.search`. */
    search(msg: Extract<Request, { type: "sessions.search" }>, onResult: (m: SearchResultMessage) => void) {
      return stream<SessionsSearchResult, SearchResultMessage>(msg, onResult);
    },
    /** Listens for `fs.changed` of the files this connection watches (`fs.watch`); returns the unsubscribe. */
    onFsChanged(l: (m: FsChanged) => void) {
      fsListeners.add(l);
      return () => void fsListeners.delete(l);
    },
    /** Listens for output and exits of the terminals this connection attached; returns the unsubscribe. With `terminalId`
     *  the listener only receives that terminal's frames (kept in a per-terminal index; the last unsubscribe deletes the key). */
    onTerminal(l: (m: TerminalMessage) => void, terminalId?: string) {
      if (terminalId === undefined) {
        terminalListeners.add(l);
        return () => void terminalListeners.delete(l);
      }
      let set = terminalListenersByTerminal.get(terminalId);
      if (!set) terminalListenersByTerminal.set(terminalId, (set = new Set()));
      set.add(l);
      return () => {
        const current = terminalListenersByTerminal.get(terminalId);
        if (!current) return;
        current.delete(l);
        if (current.size === 0) terminalListenersByTerminal.delete(terminalId);
      };
    },
    /** Listens for the TUI Session broadcasts (tui.state, permission, permission.resolved, transcript.changed); returns the unsubscribe. */
    onTui(l: (m: TuiMessage) => void) {
      tuiListeners.add(l);
      return () => void tuiListeners.delete(l);
    },
    /** Listens for this Project's Workflow run broadcasts (`workflow.runs`); returns the unsubscribe. */
    onWorkflowRuns(l: (m: WorkflowRunsMessage) => void) {
      workflowRunsListeners.add(l);
      return () => void workflowRunsListeners.delete(l);
    },
    /** Listens for HOME Terminal output and exits (machine.terminal.*); returns the unsubscribe. */
    onMachineTerminal(l: (m: MachineTerminalMessage) => void) {
      machineTerminalListeners.add(l);
      return () => void machineTerminalListeners.delete(l);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(fsChangedTimer);
      fsChangedTimer = undefined;
      pendingFsChanged.clear();
      ignoredReplies.clear();
      dedupe.clear();
      for (const p of pending.values()) p.reject(new Error("disconnected"));
      pending.clear();
      // Wake requests waiting on `ready` so they reject instead of hanging after close.
      markOpen();
      stopWakeEvents();
      channel?.port1.close();
      ws?.close();
    },
  };
}
