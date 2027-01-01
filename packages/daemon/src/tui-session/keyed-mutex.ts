// Per-key serial mutex coordinator (ADR-0051 §3, ADR-0054 D2): replaces the manager's three parallel Sets
// (`creating` / `deleting` / `inFlight`) whose keys mixed raw CLI conversation ids with TUI session ids.
//
// Keys are always namespaced:
// - `tui:<sessionId>`  one TUI Session record's lifecycle (create / restart / close / remove)
// - `cli:<cliSessionId>`  one CLI conversation adopted by an explicit resume/delete-external operation
//
// Operations on the same key never overlap; operations on different keys run in parallel (no global lock).
// `run` queues on a per-key Promise chain; `tryAcquire` answers the existing non-blocking lifecycle `busy` contract.
// The manager's lifecycle actions use `tryAcquire` on purpose: a concurrent action on the same key must return `busy`
// immediately (covered by the manager lifecycle tests) instead of waiting; `run` is for callers that need serialization.
// Entries are deleted when idle, so the coordinator holds no per-session state after an operation settles.
export type KeyedMutexKey = `tui:${string}` | `cli:${string}`;

export type KeyedMutex = {
  /** Queues `fn` after every earlier operation on `key`; different keys run concurrently. */
  run<T>(key: KeyedMutexKey, fn: () => Promise<T> | T): Promise<T>;
  /** Acquires `key` without waiting; undefined when another operation holds or queues it. */
  tryAcquire(key: KeyedMutexKey): (() => void) | undefined;
  /** True while an operation is holding, running or queued on `key`. */
  isHeld(key: KeyedMutexKey): boolean;
  /** Number of keys currently tracked (0 when idle): leak check seam. */
  readonly size: number;
}

const KEY_RE = /^(?:tui|cli):.+$/;

export const isKeyedMutexKey = (key: unknown): key is KeyedMutexKey => typeof key === "string" && KEY_RE.test(key);

function assertKey(key: unknown): asserts key is KeyedMutexKey {
  if (!isKeyedMutexKey(key)) throw new Error(`keyed mutex key must be namespaced with tui: or cli: (${String(key)})`);
}

/** The key of one TUI Session record instance. */
export const tuiKey = (sessionId: string): KeyedMutexKey => {
  if (typeof sessionId !== "string" || !sessionId) throw new Error("tui key needs a session id");
  return `tui:${sessionId}`;
}

/** The key of one CLI conversation (resume/adopt or deleting an external row). */
export const cliKey = (cliSessionId: string): KeyedMutexKey => {
  if (typeof cliSessionId !== "string" || !cliSessionId) throw new Error("cli key needs a cli session id");
  return `cli:${cliSessionId}`;
}

type Entry = { tail: Promise<void>; pending: number };

export function createKeyedMutex(): KeyedMutex {
  const entries = new Map<KeyedMutexKey, Entry>();
  const entryFor = (key: KeyedMutexKey): Entry => {
    let entry = entries.get(key);
    if (!entry) {
      entry = { tail: Promise.resolve(), pending: 0 };
      entries.set(key, entry);
    }
    entry.pending++;
    return entry;
  };
  const settle = (key: KeyedMutexKey, entry: Entry) => {
    entry.pending--;
    if (entry.pending === 0 && entries.get(key) === entry) entries.delete(key);
  };
  return {
    get size() {
      return entries.size;
    },
    isHeld(key) {
      assertKey(key);
      return entries.has(key);
    },
    run<T>(key: KeyedMutexKey, fn: () => Promise<T> | T): Promise<T> {
      assertKey(key);
      const entry = entryFor(key);
      const result = entry.tail.then(() => fn());
      // Release the entry before the caller observes the result (so a settled key is immediately idle), while keeping the
      // chain alive after a rejected operation for the next queued run.
      const settled = result.then(
        (value) => {
          settle(key, entry);
          return value;
        },
        (err) => {
          settle(key, entry);
          throw err;
        },
      );
      entry.tail = settled.then(
        () => undefined,
        () => undefined,
      );
      return settled;
    },
    tryAcquire(key: KeyedMutexKey): (() => void) | undefined {
      assertKey(key);
      if (entries.has(key)) return undefined;
      let unlock!: () => void;
      const lock = new Promise<void>((resolve) => (unlock = resolve));
      const entry: Entry = { tail: lock, pending: 1 };
      entries.set(key, entry);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        unlock();
        settle(key, entry);
      };
    },
  };
}
