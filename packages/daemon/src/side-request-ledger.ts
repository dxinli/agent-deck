// Pure Side request timeout/ledger logic (ADR-0054 D6, ADR-0053 §6): maps a request id to its target Side, deadline and
// timeout class, computes deadline batches, per-Side disconnect cleanup sets and the next timer delay. It never writes a
// socket or schedules a timer itself; `sides.ts` owns the single router timer and performs the wire work.

export const READ_TIMEOUT_MS = 12_000;
export const WRITE_TIMEOUT_MS = 60_000;
export const CONTROL_TIMEOUT_MS = 15_000;

export type SideRequestKind = "read" | "write" | "control" | "fire-and-forget" | "long";

export type SideRequestPolicy = {
  kind: SideRequestKind;
  /** Absent for fire-and-forget controls and long-running requests that keep their existing mechanism. */
  timeoutMs?: number;
};

const READ_TYPES = new Set([
  "session.list",
  "session.ids",
  "settings.get",
  "databases.list",
  "databases.connection",
  "media.read",
  "fs.list",
  "fs.read",
  "fs.readChunk",
  "fs.search",
  "fs.grep",
  "fs.walk",
  "fs.watch",
  "fs.media",
  "fs.htmlPreview",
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
  "machine.info",
  "machine.list",
  "machine.read",
  "machine.walk",
  "machine.readChunk",
  "machine.search",
  "machine.grep",
  "machine.terminal.list",
  "terminal.list",
  "tui.transcript",
  "tui.transcriptPrompts",
  "tui.context",
  "tui.image",
  "tui.transcriptMedia",
  "sessions.search",
  "mcp.list",
  "skills.list",
  "plugins.list",
  "marketplace.list",
]);

const WRITE_TYPES = new Set([
  "fs.write",
  "fs.writeChunk",
  "fs.create",
  "fs.rename",
  "fs.delete",
  "fs.duplicate",
  "fs.copy",
  "fs.replace",
  "fs.replaceUndo",
  "fs.upload",
  "history.create",
  "history.rename",
  "history.delete",
  "history.restore",
  "git.commit",
  "git.fetch",
  "git.push",
  "git.commitFiles",
  "git.rollback",
  "git.rollbackHunk",
  "git.merge",
  "git.rebase",
  "git.continue",
  "git.abort",
  "git.branchCreate",
  "git.tagCreate",
  "git.tagDelete",
  "git.checkout",
  "git.undoCommit",
  "git.revert",
  "git.cherryPick",
  "git.reword",
  "git.reset",
  "git.stashPush",
  "git.stashApply",
  "git.stashPop",
  "git.stashDrop",
  "git.pull",
  "worktree.create",
  "worktree.remove",
  "worktree.branches",
  "project.open",
  "project.create",
  "project.remove",
  "mcp.toggle",
  "mcp.reconnect",
  "mcp.authenticate",
  "mcp.oauthCallback",
  "mcp.clearAuth",
  "mcp.add",
  "mcp.remove",
  "skills.setState",
  "plugins.uninstall",
  "plugins.setEnabled",
  "plugins.reload",
  "marketplace.remove",
  "tickets.update",
  "tui.rename",
  "tui.delete",
  "tui.imagePaste",
  "machine.write",
  "machine.create",
  "machine.rename",
  "machine.copy",
  "machine.writeChunk",
  "machine.delete",
  "machine.duplicate",
  "machine.replace",
  "machine.replaceUndo",
  "databases.forget",
  "settings.set",
  "settings.project",
]);

const CONTROL_TYPES = new Set([
  "terminal.attach",
  "terminal.create",
  "terminal.close",
  "machine.terminal.attach",
  "machine.terminal.create",
  "machine.terminal.close",
  "tui.attach",
  "tui.close",
  "git.tagCancel",
  "git.rewordCancel",
  "git.commitMessageCancel",
  "worktree.cancel",
  "mcp.cancelAuth",
  "fs.openExternal",
]);

/** Input/detach controls whose caller never waits for a receipt: they stay out of the timeout ledger. */
const FIRE_AND_FORGET_TYPES = new Set([
  "terminal.input",
  "terminal.resize",
  "terminal.detach",
  "machine.terminal.input",
  "machine.terminal.resize",
  "machine.terminal.detach",
  "tui.detach",
  "push.focus",
]);

/** Start/install/update and cross-Side big copies keep their existing long timeout/progress mechanism (no short default). */
const LONG_TYPES = new Set([
  "side.start",
  "side.updateRemote",
  "side.check",
  "side.discover",
  "update.install",
  "update.restart",
  "addons.install",
  "addons.update",
  "plugins.install",
  "plugins.update",
  "marketplace.add",
  "marketplace.update",
  "project.clone",
  "project.cloneCancel",
  "tui.create",
  "tui.restart",
  "git.commitMessage",
  "machine.copy",
]);

export function sideRequestPolicy(type: string): SideRequestPolicy {
  if (FIRE_AND_FORGET_TYPES.has(type)) return { kind: "fire-and-forget" };
  if (LONG_TYPES.has(type)) return { kind: "long" };
  if (READ_TYPES.has(type)) return { kind: "read", timeoutMs: READ_TIMEOUT_MS };
  if (CONTROL_TYPES.has(type)) return { kind: "control", timeoutMs: CONTROL_TIMEOUT_MS };
  // Ordinary writes and unknown forwardable types use the write timeout.
  return { kind: "write", timeoutMs: WRITE_TIMEOUT_MS };
}

export function defaultTimeoutMs(type: string): number | undefined {
  return sideRequestPolicy(type).timeoutMs;
}

export type SideRequestEntry = {
  side: string;
  deadline: number;
  kind: SideRequestKind;
};

export type SideRequestDue = {
  reqId: string;
  side: string;
  deadline: number;
  kind: SideRequestKind;
};

/** A pure in-flight deadline ledger: add/remove, due batches, per-Side cleanup sets and the next timer delay. */
export function createSideRequestLedger() {
  const entries = new Map<string, SideRequestEntry>();
  const dueAt = (now: number): SideRequestDue[] => {
    const due: SideRequestDue[] = [];
    for (const [reqId, entry] of entries) if (entry.deadline <= now) due.push({ reqId, ...entry });
    // Stable deadline order for deterministic batches; Map preserves insertion order for equal deadlines.
    return due.sort((a, b) => a.deadline - b.deadline);
  };
  const sideAt = (side: string): SideRequestDue[] => {
    const out: SideRequestDue[] = [];
    for (const [reqId, entry] of entries) if (entry.side === side) out.push({ reqId, ...entry });
    return out;
  };
  return {
    get size() {
      return entries.size;
    },
    add(reqId: string, entry: SideRequestEntry): void {
      entries.set(reqId, { ...entry });
    },
    get(reqId: string): SideRequestEntry | undefined {
      return entries.get(reqId);
    },
    has(reqId: string): boolean {
      return entries.has(reqId);
    },
    remove(reqId: string): boolean {
      return entries.delete(reqId);
    },
    /** Entries whose deadline has passed, without removing them. */
    due(now: number): SideRequestDue[] {
      return dueAt(now);
    },
    /** Removes and returns the entries whose deadline has passed. */
    takeDue(now: number): SideRequestDue[] {
      const due = dueAt(now);
      for (const entry of due) entries.delete(entry.reqId);
      return due;
    },
    forSide(side: string): SideRequestDue[] {
      return sideAt(side);
    },
    /** Removes and returns every entry of one Side (pipe disconnect / router close cleanup). */
    takeSide(side: string): SideRequestDue[] {
      const out = sideAt(side);
      for (const entry of out) entries.delete(entry.reqId);
      return out;
    },
    /** Milliseconds until the earliest deadline, clamped to 0 when already due; undefined when empty. */
    nextDelay(now: number): number | undefined {
      let min: number | undefined;
      for (const entry of entries.values()) if (min === undefined || entry.deadline < min) min = entry.deadline;
      return min === undefined ? undefined : Math.max(0, min - now);
    },
    clear(): void {
      entries.clear();
    },
  };
}
