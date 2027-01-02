// Changes panel side-read scheduling (ADR-0053 §2, ADR-0054 W7): schedules `git.fileAt` / `fs.read` / `fs.media` for the
// before/after sides of the git-diff rows on screen, discards stale replies and dedupes reads per generation. It only
// talks to the injected request interface and never subscribes to WS events.
import type { FsMediaResult, FsReadResult } from "@agent-deck/protocol";
import { fileStats, type Stats } from "./changes.ts";
import type { ImagePane, Kind } from "./changes-panel-model.ts";
import type { RequestError } from "./client.ts";
import { mediaKind, readFailure } from "./files.ts";
import { gitEol } from "./git-changes.ts";
import { finishTiming, markTiming } from "./user-timing.ts";

const TIMING_SCHEDULE = "agent-deck:changes-read:schedule";
const TIMING_SCHEDULE_START = "agent-deck:changes-read:schedule-start";
const TIMING_SCHEDULE_END = "agent-deck:changes-read:schedule-end";
const TIMING_READ = "agent-deck:changes-read:read";
const TIMING_READ_START = "agent-deck:changes-read:read-start";
const TIMING_READ_END = "agent-deck:changes-read:read-end";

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
  sides: Record<string, ReadSide>;
};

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
  /** Called whenever the sides snapshot changes. */
  onChange?: (snapshot: ChangesReadSnapshot) => void;
};

export type ChangesReadScheduler = {
  readonly snapshot: ChangesReadSnapshot;
  syncSides(input: SidesSyncInput): void;
  resetRepo(): void;
  reset(): void;
  dispose(): void;
};

type RequestErrorLike = { code?: string; message?: string };
export function createChangesReadScheduler(options: ChangesReadSchedulerOptions): ChangesReadScheduler {
  let sides: Record<string, ReadSide> = {};
  const asked = new Set<string>();
  let repoEpoch = 0;
  let disposed = false;

  const getSnapshot = (): ChangesReadSnapshot => ({ sides });
  const notify = () => {
    if (disposed) return;
    options.onChange?.(getSnapshot());
  };

  return {
    get snapshot() {
      return getSnapshot();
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
      repoEpoch += 1;
      asked.clear();
      sides = {};
      notify();
    },
    dispose() {
      disposed = true;
    },
  };
}
