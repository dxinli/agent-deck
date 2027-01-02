// Attach subscription ledger (ADR-0051 §4 (S1), ADR-0052 §4, ADR-0054 D3): pure bookkeeping for one owner's
// subscription to one TUI Session.
//
// `begin` issues a strictly increasing attachSeq per `(owner, sessionId)` and immediately supersedes the previous
// claim (whatever its state), so a stale attach waking after its snapshot await can see it is no longer current and
// self-detach its own runtime resource without ever writing the current subscription table. `commit` promotes the
// current pending claim to live; `release` only clears the calling claim (never a newer replacement); `cancel` /
// `cancelAllForSession` / `cancelAllForOwner` / `clear` return the detached subscriptions so the manager can detach
// every runtime listener (tui.detach, WS close cleanup, session close).
//
// Each claim also carries a bounded held-byte window for output/resize frames buffered while the screen snapshot is
// read (default 4 MiB, ADR-0052 §4). The window latches `overflowed` without growing past its budget; the manager
// consumes that flag to suspend the listener and send the reset frame. Nothing in this module performs I/O, calls a
// callback or schedules a timer: it only computes state and returns the entries the caller must detach.
import { Buffer } from "node:buffer";

/** Default byte budget for output/resize frames held while an attach snapshot is read (ADR-0052 §4). */
export const HELD_MAX_BYTES = 4 * 1024 * 1024;
/** Byte accounting of one resize frame held in the same ordered window. */
export const HELD_RESIZE_BYTES = 16;

export type HeldFrame =
  | { kind: "output"; data: string; bytes: number }
  | { kind: "resize"; cols: number; rows: number };

export type HeldWindow = {
  readonly maxBytes: number;
  /** Bytes of accepted frames currently held. */
  readonly bytes: number;
  /** Latches true once a frame would exceed `maxBytes`; cleared by `clear()` (the stale/error cleanup path). */
  readonly overflowed: boolean;
  /** Number of accepted frames currently held. */
  readonly length: number;
  /** Adds one base64 output frame; `bytes` defaults to its UTF-8 byte length. False when refused (full/overflowed). */
  addOutput(data: string, bytes?: number): boolean;
  /** Adds one resize frame, counted at `HELD_RESIZE_BYTES`. False when refused (full/overflowed). */
  addResize(cols: number, rows: number): boolean;
  /** Returns the accepted frames in arrival order and resets `bytes`/`length` (keeps the overflow latch). */
  drain(): HeldFrame[];
  /** Drops all held frames and resets `bytes` and the overflow latch. */
  clear(): void;
};

/** The bounded ordered window of output/resize frames held during one attach's snapshot await. */
export function createHeldWindow(maxBytes: number = HELD_MAX_BYTES): HeldWindow {
  let frames: HeldFrame[] = [];
  let bytes = 0;
  let overflowed = false;
  const reserve = (size: number): boolean => {
    if (overflowed) return false;
    if (bytes + size > maxBytes) {
      overflowed = true;
      return false;
    }
    bytes += size;
    return true;
  };
  return {
    get maxBytes() {
      return maxBytes;
    },
    get bytes() {
      return bytes;
    },
    get overflowed() {
      return overflowed;
    },
    get length() {
      return frames.length;
    },
    addOutput(data, size) {
      const n = size ?? Buffer.byteLength(data, "utf8");
      if (n < 0 || !Number.isFinite(n)) return false;
      if (!reserve(n)) return false;
      frames.push({ kind: "output", data, bytes: n });
      return true;
    },
    addResize(cols, rows) {
      if (!reserve(HELD_RESIZE_BYTES)) return false;
      frames.push({ kind: "resize", cols, rows });
      return true;
    },
    drain() {
      const out = frames;
      frames = [];
      bytes = 0;
      return out;
    },
    clear() {
      frames = [];
      bytes = 0;
      overflowed = false;
    },
  };
}

export type AttachState = "pending" | "live" | "stale";

/** The caller-owned runtime listener handle bound to an attach claim. */
export type AttachResource = { detach?: () => void };

export type AttachSubscription<R extends AttachResource = AttachResource> = {
  readonly owner: object;
  readonly sessionId: string;
  readonly seq: number;
  readonly runtime: object;
  state: AttachState;
  resource?: R;
  readonly held: HeldWindow;
};

export type BeginAttach<R extends AttachResource = AttachResource> = {
  /** The new pending claim for this key. */
  claim: AttachSubscription<R>;
  /** The superseded claim (pending or live) the caller must detach in the same synchronous critical section. */
  previous?: AttachSubscription<R>;
};

export type CommitDecision<R extends AttachResource = AttachResource> =
  | { kind: "commit"; subscription: AttachSubscription<R> }
  | { kind: "stale" };

export type AttachSubscriptionsOptions = {
  /** Held frame budget per pending claim (default `HELD_MAX_BYTES`). */
  heldMaxBytes?: number;
};

export type AttachSubscriptions<R extends AttachResource = AttachResource> = {
  /** Starts a new pending claim for `(owner, sessionId)`, superseding the previous claim for that key. */
  begin(owner: object, sessionId: string, runtime: object): BeginAttach<R>;
  /** Binds the runtime listener handle created for the claim (same synchronous section as `begin`). */
  bind(claim: AttachSubscription<R>, resource: R): void;
  /** True while the claim is still the current (pending or live) subscription for its key. */
  isCurrent(claim: AttachSubscription<R>): boolean;
  /** The current claim for `(owner, sessionId)`, if any. */
  current(owner: object, sessionId: string): AttachSubscription<R> | undefined;
  /** Promotes the current pending claim to live; a stale/already-committed claim answers `stale` without side effects. */
  commit(claim: AttachSubscription<R>): CommitDecision<R>;
  /** Marks this claim stale and removes it only when it is still the current claim; returns true when removed. */
  release(claim: AttachSubscription<R>): boolean;
  /** Cancels the current subscription for `(owner, sessionId)` and returns it (stale, held frames cleared). */
  cancel(owner: object, sessionId: string): AttachSubscription<R> | undefined;
  /** Cancels every owner's subscription to `sessionId` (session close/drop cleanup) and returns them. */
  cancelAllForSession(sessionId: string): AttachSubscription<R>[];
  /** Cancels every subscription of `owner` (WS close/detachAll cleanup) and returns them. */
  cancelAllForOwner(owner: object): AttachSubscription<R>[];
  /** Cancels every subscription (manager close) and returns them. */
  clear(): AttachSubscription<R>[];
  /** Number of current (pending or live) subscriptions across all keys. */
  size(): number;
};

type Slot<R extends AttachResource> = { nextSeq: number; current?: AttachSubscription<R> };

/** The pure attach subscription table: `(owner, sessionId)` → monotonic seq / claim / bounded held window. */
export function createAttachSubscriptions<R extends AttachResource = AttachResource>(options: AttachSubscriptionsOptions = {}): AttachSubscriptions<R> {
  const heldMaxBytes = options.heldMaxBytes ?? HELD_MAX_BYTES;
  const byOwner = new Map<object, Map<string, Slot<R>>>();

  const supersede = (entry: AttachSubscription<R>) => {
    entry.state = "stale";
    entry.held.clear();
  };
  const isCurrent = (claim: AttachSubscription<R>): boolean => {
    const slot = byOwner.get(claim.owner)?.get(claim.sessionId);
    return slot?.current === claim && claim.state !== "stale";
  };

  return {
    begin(owner, sessionId, runtime) {
      let ownerSlots = byOwner.get(owner);
      if (!ownerSlots) byOwner.set(owner, (ownerSlots = new Map()));
      let slot = ownerSlots.get(sessionId);
      if (!slot) ownerSlots.set(sessionId, (slot = { nextSeq: 0 }));
      const previous = slot.current;
      if (previous) supersede(previous);
      const seq = ++slot.nextSeq;
      const claim: AttachSubscription<R> = {
        owner,
        sessionId,
        seq,
        runtime,
        state: "pending",
        held: createHeldWindow(heldMaxBytes),
      };
      slot.current = claim;
      return previous ? { claim, previous } : { claim };
    },
    bind(claim, resource) {
      claim.resource = resource;
    },
    isCurrent,
    current(owner, sessionId) {
      return byOwner.get(owner)?.get(sessionId)?.current;
    },
    commit(claim) {
      if (claim.state !== "pending" || !isCurrent(claim)) return { kind: "stale" };
      claim.state = "live";
      return { kind: "commit", subscription: claim };
    },
    release(claim) {
      const wasCurrent = isCurrent(claim);
      supersede(claim);
      if (!wasCurrent) return false;
      const slot = byOwner.get(claim.owner)?.get(claim.sessionId);
      if (slot?.current === claim) slot.current = undefined;
      return true;
    },
    cancel(owner, sessionId) {
      const slot = byOwner.get(owner)?.get(sessionId);
      const entry = slot?.current;
      if (!entry) return undefined;
      slot!.current = undefined;
      supersede(entry);
      return entry;
    },
    cancelAllForSession(sessionId) {
      const out: AttachSubscription<R>[] = [];
      for (const [owner, ownerSlots] of [...byOwner]) {
        const slot = ownerSlots.get(sessionId);
        if (!slot) continue;
        const entry = slot.current;
        ownerSlots.delete(sessionId);
        if (entry) {
          supersede(entry);
          out.push(entry);
        }
        if (!ownerSlots.size) byOwner.delete(owner);
      }
      return out;
    },
    cancelAllForOwner(owner) {
      const ownerSlots = byOwner.get(owner);
      if (!ownerSlots) return [];
      const out: AttachSubscription<R>[] = [];
      for (const slot of ownerSlots.values()) {
        const entry = slot.current;
        if (!entry) continue;
        supersede(entry);
        out.push(entry);
      }
      byOwner.delete(owner);
      return out;
    },
    clear() {
      const out: AttachSubscription<R>[] = [];
      for (const ownerSlots of byOwner.values())
        for (const slot of ownerSlots.values()) {
          const entry = slot.current;
          if (!entry) continue;
          supersede(entry);
          out.push(entry);
        }
      byOwner.clear();
      return out;
    },
    size() {
      let n = 0;
      for (const ownerSlots of byOwner.values()) for (const slot of ownerSlots.values()) if (slot.current) n++;
      return n;
    },
  };
}
