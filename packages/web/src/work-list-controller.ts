// Work panel SWR fetch coordinator (ADR-0053 §2, ADR-0054 W8): owns the per-connection `work.list` cache,
// loaded/revalidated keys, in-flight single-flight with trailing revalidation, and stale-response dropping.
// It only talks to the injected request interface; `workWatchPaths` produces the watch path set for the fs-watch registry.
import {
  workListKey,
  workListKeyCwd,
  type ScratchArtifact,
  type WorkFilter,
  type WorkListResult,
  type WorkflowRunSummary,
} from "@agent-deck/protocol";
import { dirName, joinPath } from "./paths.ts";

// Lightweight standard User Timing instrumentation (ADR-0050 §8): stable prefixed names, no serialization or
// per-call string building, guarded when the Performance API is unavailable and never throwing into the caller.
const TIMING_ENSURE = "agent-deck:work-list:ensure";
const TIMING_ENSURE_START = "agent-deck:work-list:ensure-start";
const TIMING_ENSURE_END = "agent-deck:work-list:ensure-end";
const TIMING_REFRESH = "agent-deck:work-list:refresh";
const TIMING_REFRESH_START = "agent-deck:work-list:refresh-start";
const TIMING_REFRESH_END = "agent-deck:work-list:refresh-end";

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

export type WorkListRequestMessage = { type: "work.list"; cwd: string; filter: WorkFilter; fresh?: true };
export type WorkListRequest = (msg: WorkListRequestMessage) => Promise<WorkListResult>;

export type WorkListSnapshot = {
  loadedKey?: string;
  revalidatedKey?: string;
  cwd?: string;
  filter?: WorkFilter;
  visible: boolean;
  result?: WorkListResult;
  artifacts?: ScratchArtifact[];
  runs: WorkflowRunSummary[];
  loading: boolean;
  error?: unknown;
};

export type WorkListSyncInput = { cwd: string; filter: WorkFilter; visible: boolean };
export type WorkListSyncResult = { keyChanged: boolean; cwdChanged: boolean; requested: boolean };
export type WorkListReloadInput = { cwd: string; filter: WorkFilter; fresh?: boolean };

export type WorkListControllerOptions = {
  /** Injected request interface (the component passes its Side-bound client request). */
  request: WorkListRequest;
  /** Identity the client-side cache is keyed by (the connection object); omitted = a private cache. */
  cacheOwner?: object;
  onChange?: (snapshot: WorkListSnapshot) => void;
};

// --- per-connection SWR cache: last successful list per connection, cwd/filter key (LRU, 16 entries) ---
const listCaches = new WeakMap<object, Map<string, WorkListResult>>();
const cacheOf = (owner: object) => {
  let map = listCaches.get(owner);
  if (!map) listCaches.set(owner, (map = new Map()));
  return map;
};
export function workListCacheGet(owner: object, key: string): WorkListResult | undefined {
  const map = cacheOf(owner);
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
  }
  return hit;
}
export function workListCacheSet(owner: object, key: string, value: WorkListResult): void {
  const map = cacheOf(owner);
  map.delete(key);
  map.set(key, value);
  while (map.size > 16) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
export function workListCacheDropCwd(owner: object, cwd: string): void {
  const map = cacheOf(owner);
  for (const key of [...map.keys()]) if (workListKeyCwd(key) === cwd) map.delete(key);
}

/** Local `.scratch` paths/dirs to watch so agent edits, new Tickets and Grilling artifacts arrive through `fs.changed`. */
export function workWatchPaths(cwdAt: string, r: WorkListResult, runList: readonly WorkflowRunSummary[] = r.runs ?? []): string[] {
  const paths = new Set<string>();
  const add = (p?: string) => {
    if (p && paths.size < 64) paths.add(p);
  };
  // The Project cwd is the existing ancestor of `.scratch`: watching it lets a fresh project report `.scratch` creation.
  add(cwdAt);
  const scratchDir = joinPath(cwdAt, ".scratch");
  add(scratchDir);
  for (const s of r.specs) if (s.source === "scratch") (add(s.path), add(dirName(s.path)));
  for (const t of r.tickets) if (t.source === "scratch" && t.path) (add(t.path), add(dirName(t.path)));
  for (const a of r.artifacts) (add(a.path), add(dirName(a.path)));
  for (const run of runList) {
    if (run.action !== "grill-with-docs" || !run.slug) continue;
    const dir = joinPath(scratchDir, run.slug);
    add(dir);
    add(joinPath(dir, "grilling.html"));
  }
  return [...paths];
}

const initialSnapshot = (): WorkListSnapshot => ({ visible: false, runs: [], loading: false });

export class WorkListController {
  private st: WorkListSnapshot = initialSnapshot();
  private seq = 0;
  private inFlight: { key: string; seq: number; pendingRevalidate: boolean } | undefined;
  private disposed = false;
  private readonly owner: object;

  constructor(private readonly options: WorkListControllerOptions) {
    this.owner = options.cacheOwner ?? {};
  }

  get snapshot(): WorkListSnapshot {
    return this.st;
  }

  private emit(patch: Partial<WorkListSnapshot>): void {
    if (this.disposed) return;
    this.st = { ...this.st, ...patch };
    this.options.onChange?.(this.st);
  }

  /** Applies the view (cwd/filter/visibility): switches keys from cache when needed and triggers one revalidation. */
  sync({ cwd, filter, visible }: WorkListSyncInput): WorkListSyncResult {
    if (this.disposed) return { keyChanged: false, cwdChanged: false, requested: false };
    markTiming(TIMING_ENSURE_START);
    if (!cwd || !visible) {
      if (this.st.visible !== visible || (cwd && this.st.cwd !== cwd) || (cwd && this.st.filter !== filter)) {
        this.emit({ visible, ...(cwd ? { cwd, filter } : {}) });
      }
      finishTiming(TIMING_ENSURE, TIMING_ENSURE_START, TIMING_ENSURE_END);
      return { keyChanged: false, cwdChanged: false, requested: false };
    }
    const key = workListKey(cwd, filter);
    let keyChanged = false;
    let cwdChanged = false;
    if (this.st.loadedKey !== key) {
      keyChanged = true;
      const prevCwd = this.st.loadedKey ? workListKeyCwd(this.st.loadedKey) : undefined;
      cwdChanged = !!prevCwd && prevCwd !== cwd;
      this.seq += 1;
      this.inFlight = undefined;
      const cached = workListCacheGet(this.owner, key);
      this.emit({
        loadedKey: key,
        revalidatedKey: undefined,
        cwd,
        filter,
        visible,
        ...(cached
          ? { result: cached, artifacts: cached.artifacts, runs: cached.runs ?? [], loading: false, error: undefined }
          : { result: undefined, artifacts: undefined, runs: [], loading: true, error: undefined }),
      });
    } else if (this.st.cwd !== cwd || this.st.filter !== filter || this.st.visible !== visible) {
      this.emit({ cwd, filter, visible });
    }
    let requested = false;
    if (this.st.visible && this.st.revalidatedKey !== key) requested = this.start(key, cwd, filter, false);
    finishTiming(TIMING_ENSURE, TIMING_ENSURE_START, TIMING_ENSURE_END);
    return { keyChanged, cwdChanged, requested };
  }

  /** Manual/revalidation reload for the current key (explicit refresh passes `fresh: true`). */
  reload({ cwd, filter, fresh = false }: WorkListReloadInput): boolean {
    if (this.disposed) return false;
    const key = workListKey(cwd, filter);
    if (this.st.loadedKey !== key) return false;
    markTiming(TIMING_REFRESH_START);
    try {
      return this.start(key, cwd, filter, fresh);
    } finally {
      finishTiming(TIMING_REFRESH, TIMING_REFRESH_START, TIMING_REFRESH_END);
    }
  }

  /** Drops cached lists for a Project cwd and marks the current key for revalidation on next sync. */
  invalidateCwd(cwd: string): void {
    if (this.disposed) return;
    workListCacheDropCwd(this.owner, cwd);
    if (this.st.loadedKey && workListKeyCwd(this.st.loadedKey) === cwd && this.st.revalidatedKey !== undefined) this.emit({ revalidatedKey: undefined });
  }

  /** Replaces the Artifacts view list, merging it into the result/cache when a list is shown. */
  setArtifacts(artifacts: ScratchArtifact[]): void {
    if (this.disposed) return;
    let result = this.st.result;
    const key = this.st.loadedKey;
    if (result) {
      result = { ...result, artifacts };
      if (key && workListCacheGet(this.owner, key)) workListCacheSet(this.owner, key, result);
    }
    this.emit({ artifacts, result, error: undefined });
  }

  /** Replaces the Workflow runs (broadcast or action reply), merging them into the result/cache. */
  setRuns(runs: WorkflowRunSummary[]): void {
    if (this.disposed) return;
    let result = this.st.result;
    const key = this.st.loadedKey;
    if (result) {
      result = { ...result, runs };
      if (key && workListCacheGet(this.owner, key)) workListCacheSet(this.owner, key, result);
    }
    this.emit({ runs, result });
  }

  setError(error: unknown): void {
    this.emit({ error });
  }

  /** The watch path set the component should hand to the fs-watch registry (never sent by this module). */
  watchPaths(): string[] {
    if (!this.st.visible || !this.st.cwd || !this.st.result) return [];
    return workWatchPaths(this.st.cwd, this.st.result, this.st.runs);
  }

  dispose(): void {
    this.disposed = true;
    this.inFlight = undefined;
    this.seq += 1;
  }

  private start(key: string, cwd: string, filter: WorkFilter, fresh: boolean): boolean {
    if (this.disposed) return false;
    if (!fresh && this.inFlight && this.inFlight.key === key) {
      this.inFlight.pendingRevalidate = true;
      return false;
    }
    const seq = ++this.seq;
    const flight = { key, seq, pendingRevalidate: false };
    this.inFlight = flight;
    const cached = workListCacheGet(this.owner, key);
    if (!cached && (!this.st.result || this.st.loadedKey !== key)) {
      if (!this.st.loading) this.emit({ loading: true });
    }
    if (this.st.error !== undefined) this.emit({ error: undefined });
    const msg: WorkListRequestMessage = { type: "work.list", cwd, filter, ...(fresh ? { fresh: true } : {}) };
    let pending: Promise<WorkListResult>;
    try {
      pending = Promise.resolve(this.options.request(msg));
    } catch (e) {
      pending = Promise.reject(e);
    }
    void pending.then(
      (r) => {
        if (this.disposed || seq !== this.seq || key !== this.st.loadedKey) return;
        workListCacheSet(this.owner, key, r);
        const queued = this.inFlight === flight ? this.inFlight.pendingRevalidate : false;
        this.inFlight = undefined;
        this.emit({ result: r, artifacts: r.artifacts, runs: r.runs ?? [], loading: false, error: undefined, revalidatedKey: key });
        if (queued && this.st.visible) this.start(key, this.st.cwd ?? cwd, this.st.filter ?? filter, false);
      },
      (e) => {
        if (this.disposed || seq !== this.seq || key !== this.st.loadedKey) return;
        const queued = this.inFlight === flight ? this.inFlight.pendingRevalidate : false;
        this.inFlight = undefined;
        this.emit({ loading: false, error: e });
        if (queued && this.st.visible) this.start(key, this.st.cwd ?? cwd, this.st.filter ?? filter, false);
      },
    );
    return true;
  }
}

export const createWorkListController = (options: WorkListControllerOptions) => new WorkListController(options);
