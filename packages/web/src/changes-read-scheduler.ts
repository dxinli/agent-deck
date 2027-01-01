// Changes panel read cache and request scheduling (ADR-0053 §2, ADR-0054 W7): schedules `fs.read` for session changed files
// and `git.fileAt` / `fs.read` / `fs.media` for the before/after sides of git rows, discards stale replies, and buffers
// disk results until an external frame tick. It only talks to the injected request interface and never subscribes to WS events.
import type { FsMediaResult, FsReadResult } from "@agent-deck/protocol";
import { fileStats, type Stats } from "./changes.ts";
import type { Disk, ImagePane, Kind } from "./changes-panel-model.ts";
import type { RequestError } from "./client.ts";
import { mediaKind, readFailure } from "./files.ts";
import { gitEol } from "./git-changes.ts";
import { LatestRequest } from "./latest-request.ts";

// Lightweight standard User Timing instrumentation (ADR-0050 §8): stable prefixed names, no serialization or
// per-call string building, guarded when the Performance API is unavailable and never throwing into the caller.
const TIMING_SCHEDULE = "agent-deck:changes-read:schedule";
const TIMING_SCHEDULE_START = "agent-deck:changes-read:schedule-start";
const TIMING_SCHEDULE_END = "agent-deck:changes-read:schedule-end";
const TIMING_READ = "agent-deck:changes-read:read";
const TIMING_READ_START = "agent-deck:changes-read:read-start";
const TIMING_READ_END = "agent-deck:changes-read:read-end";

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

export type ChangesReadRequestMessage =
  | { type: "fs.read"; path: string }
  | { type: "fs.media"; path: string; cwd?: string; hash?: string; exact?: true }
  | { type: "git.fileAt"; cwd: string; exact?: true; hash: string; path: string };

export type ChangesReadRequest = (msg: ChangesReadRequestMessage) => Promise<unknown>;

export type ReadSide = {
  base?: string;
  before?: string;
  after?: string;
  error?: string;
  notice?: boolean;
  stats?: Stats;
  large?: boolean;
  image?: { before?: ImagePane; after?: ImagePane };
};

export type ChangesReadSnapshot = {
  disk: Record<string, Disk>;
  sides: Record<string, ReadSide>;
};

export type SessionFileStamp = { path: string; version: string };

export type SideReadRow = {
  path: string;
  rel: string;
  kind: Kind;
  oldPath?: string;
  stats?: Stats;
};

export type SidesSyncInput = {
  cwd: string;
  exact: boolean;
  base: string | undefined;
  gen: number;
  wanted: readonly string[];
  rows: readonly SideReadRow[];
};

export type ChangesReadSchedulerOptions = {
  /** Injected request function (the panel passes its Side-bound client request). */
  request: ChangesReadRequest;
  /** Timer/scheduler seam for the coalesced disk update tick; defaults to a 0ms setTimeout. */
  schedule?: (flush: () => void) => void;
  /** Called whenever the disk or sides snapshot changes. */
  onChange?: (snapshot: ChangesReadSnapshot) => void;
};

export type ChangesReadScheduler = {
  readonly snapshot: ChangesReadSnapshot;
  syncSession(files: readonly SessionFileStamp[], opts?: { reloadAll?: number }): void;
  markStale(path: string): void;
  syncSides(input: SidesSyncInput): void;
  resetRepo(): void;
  reset(): void;
  tick(): void;
  dispose(): void;
};

type RequestErrorLike = { code?: string; message?: string };
export function createChangesReadScheduler(options: ChangesReadSchedulerOptions): ChangesReadScheduler {
  const schedule = options.schedule ?? ((flush: () => void) => void setTimeout(flush, 0));
  const latest = new LatestRequest();
  let disk: Record<string, Disk> = {};
  let sides: Record<string, ReadSide> = {};
  const readAt = new Map<string, string>();
  const stale = new Set<string>();
  let lastReloadAll = 0;
  let buffer: Record<string, Disk> = {};
  let flushing = false;
  const asked = new Set<string>();
  let repoEpoch = 0;
  let disposed = false;

  const getSnapshot = (): ChangesReadSnapshot => ({ disk, sides });
  const notify = () => {
    if (disposed) return;
    options.onChange?.(getSnapshot());
  };

  const tick = () => {
    flushing = false;
    if (disposed) {
      buffer = {};
      return;
    }
    const keys = Object.keys(buffer);
    if (!keys.length) return;
    const next = { ...disk, ...buffer };
    buffer = {};
    disk = next;
    notify();
  };

  const land = (path: string, d: Disk) => {
    if (disposed) return;
    buffer[path] = d;
    if (flushing) return;
    flushing = true;
    schedule(tick);
  };

  const readFile = (path: string) => {
    const handle = latest.begin(path);
    markTiming(TIMING_READ_START);
    void Promise.resolve(options.request({ type: "fs.read", path })).then(
      (raw) => {
        if (disposed || !handle.isCurrent()) return;
        finishTiming(TIMING_READ, TIMING_READ_START, TIMING_READ_END);
        land(path, { content: (raw as FsReadResult).content });
      },
      (e: RequestErrorLike) => {
        if (disposed || !handle.isCurrent()) return;
        finishTiming(TIMING_READ, TIMING_READ_START, TIMING_READ_END);
        if (e.code === "not_found") return land(path, { content: "", deleted: true });
        const f = readFailure(e as RequestError);
        land(path, { error: f.text, notice: f.notice });
      },
    );
  };

  return {
    get snapshot() {
      return getSnapshot();
    },
    syncSession(files, opts) {
      if (disposed) return;
      markTiming(TIMING_SCHEDULE_START);
      const reloadAll = opts?.reloadAll ?? 0;
      const all = reloadAll !== lastReloadAll;
      lastReloadAll = reloadAll;
      const listed = new Set(files.map((f) => f.path));
      for (const p of [...readAt.keys()]) if (!listed.has(p)) readAt.delete(p);
      for (const f of files) {
        if (!all && readAt.get(f.path) === f.version && !stale.has(f.path)) continue;
        readAt.set(f.path, f.version);
        stale.delete(f.path);
        readFile(f.path);
      }
      finishTiming(TIMING_SCHEDULE, TIMING_SCHEDULE_START, TIMING_SCHEDULE_END);
    },
    markStale(path) {
      stale.add(path);
    },
    syncSides(input) {
      if (disposed) return;
      markTiming(TIMING_SCHEDULE_START);
      const { cwd, exact, base, gen, wanted, rows } = input;
      const want = new Set(wanted);
      const ex = exact ? { exact: true as const } : {};
      const epoch = repoEpoch;
      const current = () => !disposed && epoch === repoEpoch;
      const setSide = (path: string, side: ReadSide) => {
        if (!current()) return;
        sides = { ...sides, [path]: side };
        notify();
      };
      for (const r of rows) {
        if (!want.has(r.path)) continue;
        const id = `${gen}\n${base}\n${r.path}`;
        if (asked.has(id)) continue;
        asked.add(id);
        if (mediaKind(r.path) === "image") {
          const pane = (p: Promise<unknown>) =>
            p.then(
              (media): ImagePane => ({ media: media as FsMediaResult }),
              (e: RequestErrorLike): ImagePane => ({ error: readFailure(e as RequestError).text, notice: readFailure(e as RequestError).notice }),
            );
          markTiming(TIMING_READ_START);
          void Promise.all([
            r.kind === "A" || !base
              ? undefined
              : pane(options.request({ type: "fs.media", cwd, ...ex, hash: base, path: r.oldPath ?? r.rel })),
            r.kind === "D" ? undefined : pane(options.request({ type: "fs.media", path: r.path })),
          ]).then(([before, after]) => {
            if (current()) finishTiming(TIMING_READ, TIMING_READ_START, TIMING_READ_END);
            setSide(r.path, { base, image: { before, after } });
          });
          continue;
        }
        const fileAt = (hash: string, path: string) => (options.request({ type: "git.fileAt", cwd, ...ex, hash, path }) as Promise<FsReadResult>).then((x) => x.content);
        markTiming(TIMING_READ_START);
        void Promise.all([
          r.kind === "A" || !base ? Promise.resolve("") : fileAt(base, r.oldPath ?? r.rel),
          r.kind === "D" ? Promise.resolve("") : (options.request({ type: "fs.read", path: r.path }) as Promise<FsReadResult>).then((x) => x.content),
        ]).then(
          ([before, rawAfter]) => {
            if (current()) finishTiming(TIMING_READ, TIMING_READ_START, TIMING_READ_END);
            // A change that is only the line endings (git counted lines, LF against CRLF) stays visible.
            const norm = gitEol(before, rawAfter);
            const after = norm === before && rawAfter !== before && r.stats && r.stats.added + r.stats.removed > 0 ? rawAfter : norm;
            // No numstat of the daemon (binary, untracked past the limit): the stats come from the sides, bounded; none means a large diff.
            const stats = r.stats ? undefined : fileStats(before, after, r.path);
            setSide(r.path, { base, before, after, stats, ...(!r.stats && !stats && { large: true }) });
          },
          (e: RequestErrorLike) => {
            if (current()) finishTiming(TIMING_READ, TIMING_READ_START, TIMING_READ_END);
            const f = readFailure(e as RequestError);
            setSide(r.path, { base, error: f.text, notice: f.notice });
          },
        );
      }
      finishTiming(TIMING_SCHEDULE, TIMING_SCHEDULE_START, TIMING_SCHEDULE_END);
    },
    resetRepo() {
      repoEpoch += 1;
      asked.clear();
      sides = {};
      notify();
    },
    reset() {
      latest.reset();
      readAt.clear();
      stale.clear();
      buffer = {};
    },
    tick,
    dispose() {
      disposed = true;
      buffer = {};
      latest.reset();
    },
  };
}
