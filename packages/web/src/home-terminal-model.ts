// Pure, UI-agnostic model for a Side's shared HOME Terminal group (ADR 0015).
// A reducer returns daemon effects explicitly; connecting/disconnecting one browser never closes a shell unless asked.
import type { MachineInfoResult, SideInfo, TerminalInfo } from "@agent-deck/protocol";

export type HomeTerminalPhase = "idle" | "loading" | "attached" | "error" | "exited";
export type HomeTerminalUnavailableReason = "no_home" | "home_outside_roots" | "windows_unsupported" | "read_only";
export type HomeTerminalAvailability =
  | { usable: true; home: string }
  | { usable: false; reason: HomeTerminalUnavailableReason };
/** A configured Side's lifecycle; `removed` means removed from config and is the only state that clears the page. */
export type HomeTerminalSidePresence = "removed" | SideInfo["state"];
export type HomeTerminalPending = "list" | "create" | "attach";

export type HomeTerminalViewerState = {
  active: boolean;
  phase: HomeTerminalPhase;
  activeTerminalId?: string;
  error?: string;
  pending?: HomeTerminalPending;
};

/** One Side's shared `home` group plus per-browser viewer state. `attachments` is terminalId -> viewer ids. */
export type HomeTerminalGroupState = {
  side: string;
  sideState: HomeTerminalSidePresence;
  availability: HomeTerminalAvailability;
  terminals: TerminalInfo[];
  attachments: Record<string, string[]>;
  viewers: Record<string, HomeTerminalViewerState>;
  listed: boolean;
  /** True once this group has had a shell, so an empty list after exit does not spin up another one automatically. */
  hadTerminal: boolean;
  creating: boolean;
  closing: string[];
  lastExit?: { terminalId: string; exitCode?: number };
  /** Set only when the Side was removed from config; the host page/tab is then cleaned up. */
  removed: boolean;
};

export type HomeTerminalEvent =
  | { type: "machine-info"; info: MachineInfoResult }
  | { type: "side-state"; state: HomeTerminalSidePresence }
  | { type: "viewer-opened"; viewer: string; active: boolean }
  | { type: "list-requested"; viewer: string }
  | { type: "listed"; terminals: TerminalInfo[] }
  | { type: "create-requested"; viewer: string }
  | { type: "created"; viewer?: string; terminal: TerminalInfo }
  | { type: "attach-requested"; viewer: string; terminalId: string }
  | { type: "attached"; viewer: string; terminalId: string }
  | { type: "detach-requested"; viewer: string; terminalId?: string }
  | { type: "detached"; viewer: string; terminalId: string }
  | { type: "viewer-closed"; viewer: string }
  | { type: "close-requested"; terminalId: string }
  | { type: "shell-closed"; terminalId: string }
  | { type: "exited"; terminalId: string; exitCode?: number }
  | { type: "failed"; viewer?: string; error: string; terminalId?: string }
  | { type: "daemon-restarted" }
  | { type: "side-removed" };

export type HomeTerminalEffect =
  | { type: "list"; viewerId?: string }
  | { type: "create"; viewerId: string }
  | { type: "attach"; viewerId: string; terminalId: string }
  | { type: "detach"; viewerId: string; terminalId: string }
  | { type: "close"; terminalId: string };

export type HomeTerminalReduction = { state: HomeTerminalGroupState; effects: HomeTerminalEffect[] };
export type HomeTerminalEmptyState = "removed" | "unavailable" | "side-unavailable" | "loading" | "error" | "empty" | "terminal";
export type HomeTerminalRetryPlan = {
  allowed: boolean;
  action?: "refresh" | "list" | "create" | "attach";
  reason?: string;
};

const RETRYABLE_ERRORS = new Set([
  "spawn_failed",
  "unknown_terminal",
  "connection_lost",
  "disconnected",
  "timeout",
  "busy",
  "fs_error",
  "side_unavailable",
  "not_ready",
]);

/** Map `MachineInfoResult` to the HOME Terminal availability/reason the UI shows. */
export function homeTerminalAvailability(info: MachineInfoResult): HomeTerminalAvailability {
  if (info.terminalUsable) {
    const home = info.home ? normalizeHomePath(info.home) : undefined;
    if (home) return { usable: true, home };
    return { usable: false, reason: "no_home" };
  }
  if (info.reason) return { usable: false, reason: info.reason };
  if (info.platform === "win32") return { usable: false, reason: "windows_unsupported" };
  if (!info.home) return { usable: false, reason: "no_home" };
  if (!info.wholeMachine && !info.roots.some((root) => homeInside(root, info.home!))) {
    return { usable: false, reason: "home_outside_roots" };
  }
  return { usable: false, reason: "read_only" };
}

/** The unavailable reason, or undefined when the HOME Terminal is usable. */
export function homeTerminalUnavailableReason(info: MachineInfoResult): HomeTerminalUnavailableReason | undefined {
  const availability = homeTerminalAvailability(info);
  return availability.usable ? undefined : availability.reason;
}

const normalizeHomePath = (raw: string): string | undefined => {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.includes("\0")) return undefined;
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.length ? `/${parts.join("/")}` : "/";
};

const homeInside = (rawRoot: string, rawPath: string): boolean => {
  const root = normalizeHomePath(rawRoot);
  const path = normalizeHomePath(rawPath);
  if (!root || !path) return false;
  if (root === "/") return path.startsWith("/");
  return path === root || path.startsWith(`${root}/`);
};

/** `removed` only when the Side disappeared from config; temporary lifecycle states are retained. */
export function sidePresence(side: Pick<SideInfo, "state"> | undefined): HomeTerminalSidePresence {
  return side ? side.state : "removed";
}

/** Transient/retryable Home Terminal errors. Unsupported/no-HOME/bad-request failures are not retried blindly. */
export function isRetryableHomeTerminalError(code: string): boolean {
  return RETRYABLE_ERRORS.has(code.toLowerCase());
}

/** Start a clean group for one Side. A removed Side starts already disposed. */
export function createHomeTerminalState(
  side: string,
  info: MachineInfoResult,
  sideState: HomeTerminalSidePresence = "ready",
): HomeTerminalGroupState {
  const removed = sideState === "removed";
  return {
    side,
    sideState,
    availability: homeTerminalAvailability(info),
    terminals: [],
    attachments: {},
    viewers: {},
    listed: false,
    hadTerminal: false,
    creating: false,
    closing: [],
    removed,
  };
}

const cloneState = (state: HomeTerminalGroupState): HomeTerminalGroupState => ({
  ...state,
  terminals: state.terminals.map((terminal) => ({ ...terminal })),
  attachments: Object.fromEntries(Object.entries(state.attachments).map(([id, viewers]) => [id, [...viewers]])),
  viewers: Object.fromEntries(Object.entries(state.viewers).map(([id, viewer]) => [id, { ...viewer }])),
  closing: [...state.closing],
  ...(state.lastExit ? { lastExit: { ...state.lastExit } } : {}),
});

const viewerOf = (state: HomeTerminalGroupState, viewerId: string): HomeTerminalViewerState =>
  state.viewers[viewerId] ?? { active: true, phase: "idle" };

const setViewer = (state: HomeTerminalGroupState, viewerId: string, patch: Partial<HomeTerminalViewerState>): void => {
  state.viewers[viewerId] = { ...viewerOf(state, viewerId), ...patch };
};

const removeAttachment = (state: HomeTerminalGroupState, viewerId: string, terminalId: string): boolean => {
  const ids = state.attachments[terminalId];
  if (!ids?.includes(viewerId)) return false;
  const rest = ids.filter((id) => id !== viewerId);
  if (rest.length) state.attachments[terminalId] = rest;
  else delete state.attachments[terminalId];
  return true;
};

const attachedTerminalIds = (state: HomeTerminalGroupState, viewerId: string): string[] =>
  Object.entries(state.attachments)
    .filter(([, viewers]) => viewers.includes(viewerId))
    .map(([terminalId]) => terminalId);

const addAttachment = (state: HomeTerminalGroupState, viewerId: string, terminalId: string): void => {
  const ids = state.attachments[terminalId] ?? [];
  if (!ids.includes(viewerId)) state.attachments[terminalId] = [...ids, viewerId];
};

const detachFromEveryTerminal = (state: HomeTerminalGroupState, viewerId: string, effects: HomeTerminalEffect[]): string[] => {
  const ids = attachedTerminalIds(state, viewerId);
  for (const id of ids) {
    removeAttachment(state, viewerId, id);
    effects.push({ type: "detach", viewerId, terminalId: id });
  }
  return ids;
};

const placeAttach = (
  state: HomeTerminalGroupState,
  viewerId: string,
  terminalId: string,
  effects: HomeTerminalEffect[],
): void => {
  const viewer = viewerOf(state, viewerId);
  if (state.attachments[terminalId]?.includes(viewerId)) {
    setViewer(state, viewerId, { activeTerminalId: terminalId, phase: "attached", pending: undefined, error: undefined });
    return;
  }
  if (viewer.pending === "attach" && viewer.activeTerminalId === terminalId) return;
  for (const old of attachedTerminalIds(state, viewerId)) {
    if (old === terminalId) continue;
    removeAttachment(state, viewerId, old);
    effects.push({ type: "detach", viewerId, terminalId: old });
  }
  addAttachment(state, viewerId, terminalId);
  setViewer(state, viewerId, { activeTerminalId: terminalId, phase: "loading", pending: "attach", error: undefined });
  effects.push({ type: "attach", viewerId, terminalId });
};

const hasPendingList = (state: HomeTerminalGroupState): boolean =>
  Object.values(state.viewers).some((viewer) => viewer.pending === "list");

const terminalFor = (state: HomeTerminalGroupState, terminalId: string): TerminalInfo | undefined =>
  state.terminals.find((terminal) => terminal.id === terminalId);

const disposeState = (state: HomeTerminalGroupState): HomeTerminalGroupState => {
  const next = cloneState(state);
  next.sideState = "removed";
  next.terminals = [];
  next.attachments = {};
  next.viewers = {};
  next.listed = false;
  next.hadTerminal = false;
  next.creating = false;
  next.closing = [];
  delete next.lastExit;
  next.removed = true;
  return next;
};

const removeTerminal = (
  original: HomeTerminalGroupState,
  terminalId: string,
  effects: HomeTerminalEffect[],
  exitCode?: number,
): HomeTerminalGroupState => {
  if (!terminalFor(original, terminalId)) return original;
  const state = cloneState(original);
  state.terminals = state.terminals.filter((terminal) => terminal.id !== terminalId);
  delete state.attachments[terminalId];
  state.closing = state.closing.filter((id) => id !== terminalId);
  state.creating = false;
  if (exitCode !== undefined) state.lastExit = { terminalId, exitCode };
  else delete state.lastExit;

  const affected = Object.entries(state.viewers)
    .filter(([, viewer]) => viewer.activeTerminalId === terminalId)
    .map(([id]) => id);

  for (const viewerId of affected) {
    const viewer = viewerOf(state, viewerId);
    if (state.terminals.length === 0) {
      setViewer(state, viewerId, { activeTerminalId: undefined, phase: "exited", pending: undefined, error: undefined });
    } else if (viewer.active) {
      const nextTerminal = state.terminals[0]!;
      placeAttach(state, viewerId, nextTerminal.id, effects);
    } else {
      setViewer(state, viewerId, { activeTerminalId: undefined, phase: "idle", pending: undefined, error: undefined });
    }
  }

  // If the last shell exited or was closed, every active browser sees the retained empty state.
  if (state.terminals.length === 0) {
    for (const [viewerId, viewer] of Object.entries(state.viewers)) {
      if (viewer.active) setViewer(state, viewerId, { activeTerminalId: undefined, phase: "exited", pending: undefined, error: undefined });
    }
  }
  return state;
};

/**
 * Reduce one HOME-terminal event. The returned effects are the only daemon actions the UI should send;
 * `viewer-closed` and `detach-requested` never produce `close`; only `close-requested` does.
 */
export function reduceHomeTerminal(state: HomeTerminalGroupState, event: HomeTerminalEvent): HomeTerminalReduction {
  const effects: HomeTerminalEffect[] = [];
  if (state.removed && event.type !== "side-removed") return { state, effects };

  switch (event.type) {
    case "side-removed":
      return { state: disposeState(state), effects };
    case "side-state":
      if (event.state === "removed") return { state: disposeState(state), effects };
      return { state: { ...state, sideState: event.state }, effects };
    case "machine-info": {
      const next = cloneState(state);
      next.availability = homeTerminalAvailability(event.info);
      return { state: next, effects };
    }
    case "daemon-restarted": {
      const next = cloneState(state);
      next.terminals = [];
      next.attachments = {};
      next.closing = [];
      next.listed = false;
      next.creating = false;
      delete next.lastExit;
      for (const [viewerId, viewer] of Object.entries(next.viewers)) {
        setViewer(next, viewerId, {
          activeTerminalId: undefined,
          pending: undefined,
          error: undefined,
          phase: next.hadTerminal && viewer.active ? "exited" : "idle",
        });
      }
      return { state: next, effects };
    }
    case "viewer-opened": {
      const next = cloneState(state);
      const current = viewerOf(next, event.viewer);
      setViewer(next, event.viewer, { active: event.active });
      if (!event.active) return { state: next, effects };

      if (!next.availability.usable) {
        setViewer(next, event.viewer, { phase: "error", error: next.availability.reason, pending: undefined, activeTerminalId: undefined });
        return { state: next, effects };
      }
      if (next.sideState !== "ready") {
        // Keep the page and its last terminal state; retrying never starts the Side implicitly.
        setViewer(next, event.viewer, { phase: current.phase === "attached" ? "attached" : "idle", pending: undefined });
        return { state: next, effects };
      }

      if (next.listed) {
        if (next.terminals.length > 0) {
          const preferred = current.activeTerminalId && terminalFor(next, current.activeTerminalId) ? current.activeTerminalId : next.terminals[0]!.id;
          placeAttach(next, event.viewer, preferred, effects);
          return { state: next, effects };
        }
        if (next.creating) {
          setViewer(next, event.viewer, { phase: "loading", pending: "create", activeTerminalId: undefined });
          return { state: next, effects };
        }
        if (!next.hadTerminal) {
          next.creating = true;
          setViewer(next, event.viewer, { phase: "loading", pending: "create", activeTerminalId: undefined, error: undefined });
          effects.push({ type: "create", viewerId: event.viewer });
          return { state: next, effects };
        }
        setViewer(next, event.viewer, { phase: "exited", activeTerminalId: undefined, pending: undefined, error: undefined });
        return { state: next, effects };
      }

      if (!hasPendingList(next)) {
        effects.push({ type: "list" });
      }
      setViewer(next, event.viewer, { phase: "loading", pending: "list", activeTerminalId: undefined, error: undefined });
      return { state: next, effects };
    }
    case "list-requested": {
      const next = cloneState(state);
      const viewer = viewerOf(next, event.viewer);
      setViewer(next, event.viewer, { pending: "list", phase: "loading", error: undefined });
      if (!next.availability.usable) {
        setViewer(next, event.viewer, { phase: "error", error: next.availability.reason, pending: undefined });
        return { state: next, effects };
      }
      if (next.sideState !== "ready") {
        setViewer(next, event.viewer, { phase: "idle", pending: undefined });
        return { state: next, effects };
      }
      if (!hasPendingList(state)) effects.push({ type: "list", viewerId: event.viewer });
      return { state: next, effects };
    }
    case "listed": {
      const next = cloneState(state);
      const deduped: TerminalInfo[] = [];
      const seen = new Set<string>();
      for (const terminal of event.terminals) {
        if (seen.has(terminal.id)) continue;
        seen.add(terminal.id);
        deduped.push({ ...terminal });
      }
      next.terminals = deduped;
      next.listed = true;
      if (deduped.length) next.hadTerminal = true;

      for (const id of Object.keys(next.attachments)) {
        if (!seen.has(id)) delete next.attachments[id];
        else next.attachments[id] = next.attachments[id]!.filter((viewerId) => viewerId in next.viewers);
      }

      for (const [viewerId, viewer] of Object.entries(next.viewers)) {
        if (viewer.pending === "list") setViewer(next, viewerId, { pending: undefined, phase: "idle" });
        if (viewer.activeTerminalId && !seen.has(viewer.activeTerminalId)) {
          setViewer(next, viewerId, { activeTerminalId: undefined, phase: "idle" });
        }
      }

      if (next.terminals.length === 0) {
        if (!next.hadTerminal && !next.creating) {
          const starter = Object.entries(next.viewers).find(([, viewer]) => viewer.active && viewer.phase !== "error")?.[0];
          if (starter) {
            next.creating = true;
            setViewer(next, starter, { phase: "loading", pending: "create", activeTerminalId: undefined, error: undefined });
            effects.push({ type: "create", viewerId: starter });
          }
        } else if (next.hadTerminal) {
          for (const [viewerId, viewer] of Object.entries(next.viewers)) {
            if (viewer.active) setViewer(next, viewerId, { phase: "exited", activeTerminalId: undefined, pending: undefined, error: undefined });
          }
        }
        return { state: next, effects };
      }

      for (const [viewerId, viewer] of Object.entries(next.viewers)) {
        if (!viewer.active) continue;
        const preferred = viewer.activeTerminalId && seen.has(viewer.activeTerminalId) ? viewer.activeTerminalId : next.terminals[0]!.id;
        const attached = next.attachments[preferred]?.includes(viewerId);
        if (attached) {
          setViewer(next, viewerId, { activeTerminalId: preferred, phase: "attached", pending: undefined, error: undefined });
        } else {
          placeAttach(next, viewerId, preferred, effects);
        }
      }
      return { state: next, effects };
    }
    case "create-requested": {
      const next = cloneState(state);
      if (!canCreateHomeTerminal(next, event.viewer)) {
        if (!next.availability.usable) {
          setViewer(next, event.viewer, { phase: "error", error: next.availability.reason, pending: undefined });
        }
        return { state: next, effects };
      }
      next.creating = true;
      setViewer(next, event.viewer, { active: true, phase: "loading", pending: "create", error: undefined });
      effects.push({ type: "create", viewerId: event.viewer });
      return { state: next, effects };
    }
    case "created": {
      const next = cloneState(state);
      next.creating = false;
      next.hadTerminal = true;
      delete next.lastExit;
      if (!terminalFor(next, event.terminal.id)) next.terminals.push({ ...event.terminal });
      else next.terminals = next.terminals.map((terminal) => (terminal.id === event.terminal.id ? { ...event.terminal } : terminal));
      if (event.viewer) {
        setViewer(next, event.viewer, { active: true });
        placeAttach(next, event.viewer, event.terminal.id, effects);
      }
      for (const [viewerId, viewer] of Object.entries(next.viewers)) {
        if (viewerId === event.viewer || !viewer.active || viewer.phase === "error") continue;
        if (!attachedTerminalIds(next, viewerId).length) {
          placeAttach(next, viewerId, event.terminal.id, effects);
        }
      }
      return { state: next, effects };
    }
    case "attach-requested": {
      const next = cloneState(state);
      if (!next.availability.usable) {
        setViewer(next, event.viewer, { phase: "error", error: next.availability.reason, pending: undefined });
        return { state: next, effects };
      }
      if (next.sideState !== "ready") return { state: next, effects };
      if (!terminalFor(next, event.terminalId)) {
        setViewer(next, event.viewer, { phase: "error", error: "unknown_terminal", pending: undefined, activeTerminalId: undefined });
        return { state: next, effects };
      }
      placeAttach(next, event.viewer, event.terminalId, effects);
      return { state: next, effects };
    }
    case "attached": {
      const next = cloneState(state);
      if (!terminalFor(next, event.terminalId)) {
        removeAttachment(next, event.viewer, event.terminalId);
        setViewer(next, event.viewer, { phase: "error", error: "unknown_terminal", pending: undefined, activeTerminalId: undefined });
        return { state: next, effects };
      }
      for (const old of attachedTerminalIds(next, event.viewer)) {
        if (old === event.terminalId) continue;
        removeAttachment(next, event.viewer, old);
        effects.push({ type: "detach", viewerId: event.viewer, terminalId: old });
      }
      addAttachment(next, event.viewer, event.terminalId);
      setViewer(next, event.viewer, { activeTerminalId: event.terminalId, phase: "attached", pending: undefined, error: undefined });
      return { state: next, effects };
    }
    case "detach-requested": {
      const next = cloneState(state);
      const targets = event.terminalId ? [event.terminalId] : attachedTerminalIds(next, event.viewer);
      for (const terminalId of targets) {
        if (!removeAttachment(next, event.viewer, terminalId)) continue;
        effects.push({ type: "detach", viewerId: event.viewer, terminalId });
      }
      const viewer = viewerOf(next, event.viewer);
      if (!event.terminalId || viewer.activeTerminalId === event.terminalId) {
        setViewer(next, event.viewer, { activeTerminalId: undefined, phase: "idle", pending: undefined, error: undefined });
      }
      return { state: next, effects };
    }
    case "detached": {
      const next = cloneState(state);
      removeAttachment(next, event.viewer, event.terminalId);
      const viewer = viewerOf(next, event.viewer);
      if (viewer.activeTerminalId === event.terminalId) {
        setViewer(next, event.viewer, { activeTerminalId: undefined, phase: "idle", pending: undefined });
      }
      return { state: next, effects };
    }
    case "viewer-closed": {
      const next = cloneState(state);
      detachFromEveryTerminal(next, event.viewer, effects);
      delete next.viewers[event.viewer];
      return { state: next, effects };
    }
    case "close-requested": {
      const next = cloneState(state);
      if (!terminalFor(next, event.terminalId) || next.closing.includes(event.terminalId)) return { state: next, effects };
      next.closing.push(event.terminalId);
      effects.push({ type: "close", terminalId: event.terminalId });
      return { state: next, effects };
    }
    case "shell-closed":
      return { state: removeTerminal(state, event.terminalId, effects), effects };
    case "exited":
      return { state: removeTerminal(state, event.terminalId, effects, event.exitCode), effects };
    case "failed": {
      const next = cloneState(state);
      next.creating = false;
      if (event.viewer) {
        const viewer = viewerOf(next, event.viewer);
        if (event.terminalId && event.error === "unknown_terminal") removeAttachment(next, event.viewer, event.terminalId);
        setViewer(next, event.viewer, {
          phase: "error",
          error: event.error,
          pending: undefined,
          ...(event.error === "unknown_terminal" ? { activeTerminalId: undefined } : {}),
        });
        void viewer;
      }
      return { state: next, effects };
    }
  }
}

/** The shared `home` group's current shells (oldest first). */
export function homeGroupTerminals(state: HomeTerminalGroupState): readonly TerminalInfo[] {
  return state.terminals;
}

/** Find one shell only inside this Side's shared `home` group. */
export function findHomeTerminal(state: HomeTerminalGroupState, terminalId: string): TerminalInfo | undefined {
  return terminalFor(state, terminalId);
}

/** Viewer ids sharing an attachment to one shell. */
export function homeTerminalAttachments(state: HomeTerminalGroupState, terminalId: string): readonly string[] {
  return state.attachments[terminalId] ?? [];
}

/** The viewer's selected shell, if it is still present in the shared group. */
export function activeHomeTerminal(state: HomeTerminalGroupState, viewerId: string): TerminalInfo | undefined {
  const id = state.viewers[viewerId]?.activeTerminalId;
  return id ? terminalFor(state, id) : undefined;
}

/** Empty-state branch for the page: unavailable/removed, loading, error, retained empty state, or shells. */
export function homeTerminalEmptyState(state: HomeTerminalGroupState, viewerId?: string): HomeTerminalEmptyState {
  if (state.removed) return "removed";
  if (!state.availability.usable) return "unavailable";
  if (state.sideState === "removed") return "removed";
  if (state.sideState !== "ready") return "side-unavailable";
  const viewer = viewerId ? state.viewers[viewerId] : undefined;
  if (viewer?.phase === "error") return "error";
  if (viewer?.pending || (state.creating && state.terminals.length === 0)) return "loading";
  if (state.terminals.length === 0) return "empty";
  return "terminal";
}

/** Retry is explicit and never starts a Side. Only transient errors or a temporarily unavailable Side qualify. */
export function homeTerminalRetryPlan(state: HomeTerminalGroupState, viewerId: string): HomeTerminalRetryPlan {
  if (state.removed || state.sideState === "removed") return { allowed: false, reason: "side-removed" };
  if (!state.availability.usable) return { allowed: false, reason: state.availability.reason };
  const viewer = state.viewers[viewerId];
  if (state.creating || viewer?.pending) return { allowed: false, reason: "busy" };
  if (state.sideState !== "ready") return { allowed: true, action: "refresh", reason: "side-unavailable" };
  if (!viewer || viewer.phase !== "error") return { allowed: false, reason: "not-error" };
  if (!isRetryableHomeTerminalError(viewer.error ?? "")) return { allowed: false, reason: "not-retryable" };
  if (viewer.activeTerminalId && terminalFor(state, viewer.activeTerminalId)) return { allowed: true, action: "attach" };
  if ((viewer.error ?? "").toLowerCase() === "spawn_failed" && state.terminals.length === 0) return { allowed: true, action: "create" };
  return { allowed: true, action: "list" };
}

/** A New terminal action is available whenever the Side/HOME is usable and no create is already in flight. */
export function canCreateHomeTerminal(state: HomeTerminalGroupState, viewerId?: string): boolean {
  if (state.removed || state.sideState !== "ready" || !state.availability.usable || state.creating) return false;
  return !viewerId || state.viewers[viewerId]?.pending !== "create";
}

/** Standalone HOME Terminal tab title; always includes its Side. */
export function homeTerminalTabTitle(side: string): string {
  return `Terminal · ${side}`;
}
