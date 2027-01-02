// A small JSON file in the config dir that daemons of one user (other ports) share: projects.json, sessions.json.
// The TUI session registry opts into coalesced async saves (`schedule` / `flush` / `flushSync`, ADR-0053 §5): metadata
// changes within a ≤100ms window are written once by a serialized async queue; structural changes use the synchronous
// `change` path and always win over an older in-flight async snapshot.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type JsonFileAsyncIO = {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  writeFile(path: string, data: string, options: { mode: number }): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  rm(path: string, options: { force: true }): Promise<unknown>;
};

export type JsonFileOptions = {
  /** Coalescing window for `schedule` saves (default 100ms). */
  flushMs?: number;
  /** Test seam: async file I/O for deferred saves (default: node:fs/promises). */
  io?: JsonFileAsyncIO;
  /** Test seam: called after an atomic save is renamed into place. */
  onSave?: (mode: "sync" | "async") => void;
};

const DEFAULT_IO: JsonFileAsyncIO = {
  mkdir: (path, options) => mkdir(path, options),
  writeFile: (path, data, options) => writeFile(path, data, options),
  rename: (from, to) => rename(from, to),
  rm: (path, options) => rm(path, options),
};

/**
 * Re-reads the file before every read and change when it changed (inode, size, mtime: a save renames a new file in), so each change applies to the latest content and never overwrites
 * another daemon's change. `parse` turns the parsed JSON (undefined: missing file; `corrupt`: the file could not be parsed and there is no data in memory yet) into the data; a hand-edited
 * file of another shape should come out empty. Without `file` the data lives in memory only (tests).
 * ponytail: no lock; two daemons writing in the same millisecond can still lose one change. Add a lock file if that shows up.
 */
export function createJsonFile<T>(file: string | undefined, parse: (raw: unknown, corrupt?: boolean) => T, label: string, options: JsonFileOptions = {}) {
  let data = parse(undefined);
  // A change whose save failed lives in memory only; until a save succeeds the file must not replace it.
  // ponytail: while unsaved, this daemon stops merging; its next successful save writes all its data. Replay pending ops if that matters.
  let unsaved = false;
  let readFailed = false;
  let loaded = false; // data came from the file once (or the file was corrupt at start)
  // The file version `data` was read from or saved as: settings.get() runs on every tick and list, a stat is cheaper than a read and parse.
  let version: string | undefined;
  // Monotonic revision of in-memory data and the revision last atomically written. Async saves are serialized on `chain`.
  let revision = 0;
  let savedRevision = 0;
  let chain: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let asyncSeq = 0;
  const flushMs = options.flushMs ?? 100;
  const io = options.io ?? DEFAULT_IO;
  const versionOf = (f: string) => {
    const st = statSync(f);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  };
  const load = () => {
    if (!file || unsaved) return;
    try {
      const v = versionOf(file);
      if (v === version) return;
      version = undefined;
      data = parse(JSON.parse(readFileSync(file, "utf8")));
      version = v;
      readFailed = false;
      loaded = true;
    } catch (e) {
      const corrupt = e instanceof SyntaxError;
      // Missing: empty. Corrupt: the data in memory stays (an empty list would bring back removed projects); at start there is none, so `parse` decides.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        data = parse(undefined);
        loaded = true;
      } else if (corrupt && !loaded) {
        data = parse(undefined, true);
        loaded = true;
      }
      // Corrupt or unreadable (EACCES, EISDIR, ...; then the data in memory stays): log once until a read succeeds.
      // A SyntaxError quotes the file's start (V8): log no file content (secrets.json, the JQL in settings.json) (GH-451).
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !readFailed) {
        readFailed = true;
        if (corrupt) console.error(`ignoring unreadable ${label} (${file}): not valid JSON`);
        else console.error(`reading ${label} failed, keeping it in memory:`, e);
      }
    }
  };
  const clearTimer = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
  };
  /** Temp file (per process: two daemons must not share one) + rename: a crash during the write leaves the old file, never a truncated one. */
  const saveSync = () => {
    if (!file) {
      savedRevision = revision;
      unsaved = false;
      loaded = true;
      return;
    }
    clearTimer();
    const tmp = `${file}.${process.pid}.tmp`;
    const rev = revision;
    unsaved = true;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      renameSync(tmp, file);
      savedRevision = Math.max(savedRevision, rev);
      try {
        version = versionOf(file);
      } catch {
        version = undefined; // read again next time
      }
      options.onSave?.("sync");
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {}
      throw e;
    }
    if (savedRevision >= revision) {
      unsaved = false;
      loaded = true;
    }
  };
  /** One async atomic write of the latest snapshot; serialized after any earlier write. A stale snapshot never overwrites a newer sync save. */
  const runAsyncWrite = async () => {
    if (!file) {
      savedRevision = revision;
      unsaved = false;
      loaded = true;
      return;
    }
    if (savedRevision >= revision) return;
    const rev = revision;
    const snapshot = JSON.stringify(data);
    const tmp = `${file}.${process.pid}.a${++asyncSeq}.tmp`;
    unsaved = true;
    try {
      await io.mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await io.writeFile(tmp, snapshot, { mode: 0o600 });
      // A newer synchronous structural save may have landed while this write was in flight: discard the old snapshot.
      if (savedRevision >= rev) {
        rmSync(tmp, { force: true });
        return;
      }
      await io.rename(tmp, file);
      if (savedRevision > rev) {
        // A newer synchronous save landed while the async rename was in flight and this old snapshot renamed over it:
        // restore the latest in-memory snapshot before the job settles, so no reader observes the stale file.
        saveSync();
        return;
      }
      savedRevision = Math.max(savedRevision, rev);
      try {
        version = versionOf(file);
      } catch {
        version = undefined;
      }
      options.onSave?.("async");
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        await io.rm(tmp, { force: true }).catch(() => {});
      }
      throw e;
    }
    if (savedRevision >= revision) {
      unsaved = false;
      loaded = true;
    }
  };
  const enqueueAsyncWrite = (): Promise<void> => {
    const job = chain.then(runAsyncWrite);
    // Keep the serialized queue alive after a failed save; the caller still observes this job's rejection.
    chain = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  };
  const scheduleWrite = () => {
    if (!file || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void enqueueAsyncWrite().catch((e) => console.error(`saving ${label} failed, keeping it in memory:`, e));
    }, flushMs);
    timer.unref?.();
  };
  return {
    /** The latest data; never throws. */
    get: () => (load(), data),
    /** Applies `fn` to the latest data and saves synchronously (structural operations). Throws when the save fails; the change stays in memory. */
    change(fn: (d: T) => void) {
      load();
      fn(data);
      revision++;
      saveSync();
    },
    /** Applies `fn` to the latest data and schedules one coalesced async atomic save after the window (non-critical metadata). */
    schedule(fn: (d: T) => void) {
      load();
      fn(data);
      revision++;
      unsaved = true;
      scheduleWrite();
    },
    /** Flushes pending coalesced changes now; resolves after the latest snapshot is on disk (or after an earlier queued write). */
    flush(): Promise<void> {
      clearTimer();
      return enqueueAsyncWrite();
    },
    /** Synchronously persists pending changes now (graceful shutdown / process exit); cancels a pending timer. */
    flushSync() {
      if (!file) {
        savedRevision = revision;
        unsaved = false;
        loaded = true;
        return;
      }
      clearTimer();
      if (savedRevision >= revision && !unsaved) return;
      saveSync();
    },
  };
}
