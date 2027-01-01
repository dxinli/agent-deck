// Single-source `fs.watch` subscription arbiter (ADR-0053 §2): callers subscribe keyed path sets with their owning Side;
// the registry keeps the union per Side, prunes to a hard per-target cap by priority, and only sends `fs.watch`
// when the pruned set actually changed. The last unsubscribe clears that Side's watch with `paths: []`.

// Lightweight standard User Timing instrumentation (ADR-0050 §8): stable prefixed names, no serialization or
// per-call string building, guarded when the Performance API is unavailable and never throwing into the caller.
const TIMING_SYNC = "agent-deck:fs-watch:sync";
const TIMING_SYNC_START = "agent-deck:fs-watch:sync-start";
const TIMING_SYNC_END = "agent-deck:fs-watch:sync-end";
const TIMING_SEND = "agent-deck:fs-watch:send";
const TIMING_SEND_START = "agent-deck:fs-watch:send-start";
const TIMING_SEND_END = "agent-deck:fs-watch:send-end";

const markTiming = (name: string): void => {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {}
};

const finishTiming = (name: string, startMark: string, endMark: string): void => {
  markTiming(endMark);
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {}
};

export const MAX_WATCH_PATHS = 200;
/** Unattributed fallback paths go without `side` through the Hub's fanOut and must not hang the UI. */
export const FALLBACK_WATCH_TIMEOUT_MS = 5_000;

/** Priority tiers for the per-Side path cap: open editor files > focused/visible files > active `.scratch` files. */
export const WATCH_PRIORITY = { scratch: 1, visible: 2, editor: 3 } as const;

export type FsWatchRequest = {
  /** Explicit single-target Side (`LOCAL_SIDE` for the Hub's own machine); absent only for unattributed fallback paths. */
  side?: string;
  paths: string[];
  /** Only set for unattributed fallback requests (no `side`). */
  timeoutMs?: number;
};

export type FsWatchSubscription = {
  /** Owning Side (ADR 0048): `LOCAL_SIDE` for the Hub's own machine; undefined/"" when attribution is unknown. */
  side?: string;
  paths: readonly string[];
  /** Higher priorities survive the per-target cap; default 0. */
  priority?: number;
  /** Called after a watch request newly added some of this subscription's paths to the sent set succeeded. */
  onArmed?: (added: readonly string[]) => void;
};

export type FsWatchRegistryOptions = {
  sendWatch: (request: FsWatchRequest) => Promise<unknown> | void;
  /** Hard cap of watched paths per target Side (default 200). */
  maxPathsPerSide?: number;
};

export type WatchPathEntry = { paths: readonly string[]; priority?: number };

/** Pure priority prune: dedupe paths (keeping the highest priority) and keep at most `max` of them, highest priority first. */
export function selectWatchPaths(entries: readonly WatchPathEntry[], max = MAX_WATCH_PATHS): string[] {
  const byPath = new Map<string, { priority: number; order: number }>();
  let order = 0;
  for (const entry of entries) {
    const priority = entry.priority ?? 0;
    for (const path of entry.paths) {
      const seen = byPath.get(path);
      if (seen) {
        if (priority > seen.priority) seen.priority = priority;
      } else byPath.set(path, { priority, order: order++ });
    }
  }
  return [...byPath.entries()]
    .sort((a, b) => b[1].priority - a[1].priority || a[1].order - b[1].order)
    .slice(0, Math.max(0, max))
    .map(([path]) => path);
}

const UNKNOWN_SIDE = "\u0000unknown";

type StoredSubscription = {
  side: string | undefined;
  bucket: string;
  paths: readonly string[];
  priority: number;
  onArmed?: (added: readonly string[]) => void;
};

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((p) => b.includes(p));

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";

export class FsWatchRegistry {
  private subscriptions = new Map<string, StoredSubscription>();
  /** Last successfully sent path set per target bucket; absent = nothing sent (or cleared). */
  private lastSent = new Map<string, Set<string>>();
  private maxPaths: number;

  constructor(private readonly options: FsWatchRegistryOptions) {
    this.maxPaths = options.maxPathsPerSide ?? MAX_WATCH_PATHS;
  }

  /** Subscribes or updates `key`'s path set; only differing pruned unions send a new `fs.watch`. */
  subscribe(key: string, subscription: FsWatchSubscription): void {
    const side = subscription.side === "" ? undefined : subscription.side;
    const bucket = side === undefined ? UNKNOWN_SIDE : side;
    const priority = subscription.priority ?? 0;
    const next: StoredSubscription = { side, bucket, paths: [...subscription.paths], priority, onArmed: subscription.onArmed };
    const prev = this.subscriptions.get(key);
    if (prev && prev.bucket === bucket && prev.priority === priority && sameSet(prev.paths, next.paths)) {
      this.subscriptions.set(key, next);
      return;
    }
    this.subscriptions.set(key, next);
    if (prev && prev.bucket !== next.bucket) this.flushBucket(prev.bucket);
    this.flushBucket(next.bucket);
  }

  /** Removes a subscription; its Side's union updates, and `paths: []` is sent when that Side has no paths left. */
  unsubscribe(key: string): void {
    const prev = this.subscriptions.get(key);
    if (!prev) return;
    this.subscriptions.delete(key);
    this.flushBucket(prev.bucket);
  }

  /** Forgets what was sent (connection dropped); the next subscribe/sync sends the current unions again. */
  reset(): void {
    this.lastSent.clear();
  }

  /** Recomputes and sends differences for every active or previously watched bucket (e.g. after reconnect). */
  sync(): void {
    markTiming(TIMING_SYNC_START);
    const buckets = new Set([...this.lastSent.keys(), ...[...this.subscriptions.values()].map((s) => s.bucket)]);
    for (const bucket of buckets) this.flushBucket(bucket);
    finishTiming(TIMING_SYNC, TIMING_SYNC_START, TIMING_SYNC_END);
  }

  /** Number of live subscriptions (for diagnostics/tests). */
  get size(): number {
    return this.subscriptions.size;
  }

  private flushBucket(bucket: string): void {
    const entries: WatchPathEntry[] = [];
    for (const sub of this.subscriptions.values()) {
      if (sub.bucket === bucket) entries.push({ paths: sub.paths, priority: sub.priority });
    }
    const paths = selectWatchPaths(entries, this.maxPaths);
    const prev = this.lastSent.get(bucket);
    if (paths.length === 0) {
      if (!prev || prev.size === 0) {
        this.lastSent.delete(bucket);
        return;
      }
      this.lastSent.delete(bucket);
      this.dispatch(bucket, [], prev, new Set());
      return;
    }
    if (prev && prev.size === paths.length && paths.every((p) => prev.has(p))) return;
    const nextSet = new Set(paths);
    this.lastSent.set(bucket, nextSet);
    const added = paths.filter((p) => !prev?.has(p));
    this.dispatch(bucket, paths, prev, nextSet, added);
  }

  private dispatch(bucket: string, paths: string[], previous: Set<string> | undefined, sentSet: Set<string>, added: string[] = []): void {
    const side = bucket === UNKNOWN_SIDE ? undefined : bucket;
    const request: FsWatchRequest = {
      ...(side !== undefined ? { side } : {}),
      paths,
      ...(side === undefined ? { timeoutMs: FALLBACK_WATCH_TIMEOUT_MS } : {}),
    };
    const restore = () => {
      // Only revert if no newer send replaced this bucket's sent set meanwhile.
      if (paths.length === 0) {
        if (!this.lastSent.has(bucket) && previous?.size) this.lastSent.set(bucket, previous);
        return;
      }
      if (this.lastSent.get(bucket) === sentSet) {
        if (previous) this.lastSent.set(bucket, previous);
        else this.lastSent.delete(bucket);
      }
    };
    const armed = () => {
      if (paths.length === 0) return;
      if (this.lastSent.get(bucket) !== sentSet) return;
      for (const sub of this.subscriptions.values()) {
        if (sub.bucket !== bucket || !sub.onArmed) continue;
        const own = added.filter((p) => sub.paths.includes(p));
        if (own.length) sub.onArmed(own);
      }
    };
    let result: Promise<unknown> | void;
    markTiming(TIMING_SEND_START);
    try {
      result = this.options.sendWatch(request);
      finishTiming(TIMING_SEND, TIMING_SEND_START, TIMING_SEND_END);
    } catch {
      finishTiming(TIMING_SEND, TIMING_SEND_START, TIMING_SEND_END);
      restore();
      return;
    }
    if (isThenable(result)) {
      Promise.resolve(result).then(armed, restore);
    } else {
      armed();
    }
  }
}

export const createFsWatchRegistry = (options: FsWatchRegistryOptions) => new FsWatchRegistry(options);

/** Minimal request surface the registry needs; `connect()`'s client satisfies it. */
export type WatchClient = {
  request(msg: { type: "fs.watch"; paths: string[]; side?: string }, opts?: { timeoutMs?: number }): Promise<unknown>;
};

const registries = new WeakMap<object, FsWatchRegistry>();

/** The shared registry for one connection: editor sync and Work panel subscribe into the same union. */
export function fsWatchRegistryFor(client: WatchClient): FsWatchRegistry {
  let registry = registries.get(client as unknown as object);
  if (!registry) {
    registry = createFsWatchRegistry({
      sendWatch: ({ side, paths, timeoutMs }) => {
        const msg = { type: "fs.watch" as const, paths, ...(side !== undefined ? { side } : {}) };
        return timeoutMs === undefined ? client.request(msg) : client.request(msg, { timeoutMs });
      },
    });
    registries.set(client as unknown as object, registry);
  }
  return registry;
}
