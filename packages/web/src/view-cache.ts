// List cache (GH-771, plan section 2.C): the last session list is kept in IndexedDB so a page reload shows it before the socket opens.
// Failure rule (same as browser-logs.ts): no indexedDB, open error, quota error, blocked open > 3 s -> the cache turns unavailable,
// every call resolves empty, nothing is thrown, and nothing is ever written to the console (it would feed the browser logs).
export const DB_NAME = "agent-deck-cache";
// Bumped for ADR-0046: the cache holds only the Hub's own session list now (per-node Side lists are never cached).
export const SCHEMA = 4;
export const MAX_AGE_MS = 14 * 24 * 3600 * 1000;
export const MAX_SESSIONS = 60;
export const HYDRATE_MS = 300;
export const BLOCKED_MS = 3000;
export const LIST_QUIET_MS = 1000;

const META = "meta";
const LIST = "list";

export type CacheMeta = { schema: number; daemonId: string; tokenHash: string };
/** `version`: the list's `version` as the daemon named it (a string, GH-767). */
export type CachedList = { json: string; version: string | number };
export type Hydrated = { meta?: CacheMeta; list?: CachedList };

// ---- Pure helpers ----

/** Equality check only (the stored token is compared with the one the cache was written under); two FNV-1a 32 bit passes, base36. */
export function tokenHash(token: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c ^ i, 0x85ebca6b) >>> 0;
  }
  return a.toString(36) + b.toString(36);
}

export type Timer = (fn: () => void, ms: number) => () => void;
const realTimer: Timer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export type SaveScheduler = {
  /** A list was applied: save 1 s after the last one. */
  markList(): void;
  /** pagehide / visibilitychange hidden: save everything dirty now. */
  flushAll(): void;
  dispose(): void;
};

/** Debounce for the list; `saveList` runs once. Timers and clock are injectable. */
export function createSaveScheduler(o: { saveList: () => void; setTimer?: Timer; now?: () => number; listMs?: number }): SaveScheduler {
  const setTimer = o.setTimer ?? realTimer;
  const now = o.now ?? Date.now;
  const listMs = o.listMs ?? LIST_QUIET_MS;
  let listDue: number | undefined;
  let cancel: (() => void) | undefined;
  let disposed = false;
  const run = (all: boolean) => {
    cancel?.();
    cancel = undefined;
    const doList = listDue !== undefined && (all || listDue <= now());
    if (!doList) return;
    listDue = undefined;
    o.saveList();
  };
  const arm = () => {
    cancel?.();
    cancel = undefined;
    if (disposed || listDue === undefined) return;
    cancel = setTimer(() => {
      cancel = undefined;
      run(false);
    }, Math.max(0, listDue - now()));
  };
  return {
    markList() {
      if (disposed) return;
      listDue = now() + listMs;
      arm();
    },
    flushAll() {
      if (!disposed) run(true);
    },
    dispose() {
      disposed = true;
      cancel?.();
      listDue = undefined;
    },
  };
}

// ---- IndexedDB wrapper ----

export type ViewCacheOptions = { factory?: IDBFactory; now?: () => number; setTimer?: Timer; blockedMs?: number };

export type ViewCache = {
  /** One read of meta and list; empty on any failure, on timeout, on token or schema mismatch (cache cleared). */
  hydrate(o: { tokenHash: string; timeoutMs?: number; onLate?: (h: Hydrated) => void }): Promise<Hydrated>;
  /** The stored meta alone (undefined: none stored, or the cache is unavailable). */
  readMeta(): Promise<CacheMeta | undefined>;
  /** Put the list (one record, replaced in place). */
  saveList(json: string, version: string | number): Promise<void>;
  writeMeta(m: { daemonId: string; tokenHash: string }): Promise<void>;
  clear(): Promise<void>;
  /** Unpair: deletes the database; the cache is unavailable afterwards. */
  destroy(): Promise<void>;
  readonly available: boolean;
};

const reqP = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const txDone = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("aborted"));
  });

/** The page's IndexedDB factory; undefined where there is none or where reading it throws (storage blocked: the `indexedDB` getter throws). */
export function idbFactory(): IDBFactory | undefined {
  try {
    return typeof indexedDB === "undefined" ? undefined : indexedDB;
  } catch {
    return undefined;
  }
}

export function createViewCache(opt: ViewCacheOptions = {}): ViewCache {
  const now = opt.now ?? Date.now;
  const setTimer = opt.setTimer ?? realTimer;
  const blockedMs = opt.blockedMs ?? BLOCKED_MS;
  let unavailable = false;
  let dbp: Promise<IDBDatabase> | undefined;

  const open = (): Promise<IDBDatabase> => {
    dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const f = opt.factory ?? idbFactory();
        if (!f) throw new Error("indexedDB unavailable");
        const req = f.open(DB_NAME, 1);
        let cancelBlocked: (() => void) | undefined;
        req.onupgradeneeded = () => {
          for (const name of [META, LIST]) req.result.createObjectStore(name);
        };
        req.onsuccess = () => {
          cancelBlocked?.();
          // Another page (or this one, on unpair) deletes the database: let go, so the delete is not blocked by this connection.
          req.result.onversionchange = () => {
            req.result.close();
            unavailable = true;
          };
          resolve(req.result);
        };
        req.onerror = () => {
          cancelBlocked?.();
          reject(req.error);
        };
        req.onblocked = () => {
          cancelBlocked = setTimer(() => reject(new Error("blocked")), blockedMs);
        };
      } catch (e) {
        reject(e);
      }
    });
    return dbp;
  };

  /** Runs `fn` against an open database; any failure turns the cache unavailable and resolves `fallback`. */
  const guard = async <T>(fallback: T, fn: (db: IDBDatabase) => Promise<T>): Promise<T> => {
    if (unavailable) return fallback;
    try {
      return await fn(await open());
    } catch {
      unavailable = true;
      return fallback;
    }
  };

  const clearAll = (db: IDBDatabase) => {
    const tx = db.transaction([META, LIST], "readwrite");
    for (const n of [META, LIST]) tx.objectStore(n).clear();
    return txDone(tx);
  };

  /**
   * The puts of a save, committed in the task the save starts: no read, no callback in between. A flush on pagehide (a reload) gets its
   * writes to the database before the page goes; a transaction still waiting for a request callback at that moment is aborted by the unload.
   */
  const putNow = (db: IDBDatabase, stores: string[], fill: (tx: IDBTransaction) => void): Promise<void> => {
    const tx = db.transaction(stores, "readwrite");
    const done = txDone(tx);
    fill(tx);
    tx.commit?.();
    return done;
  };

  return {
    get available() {
      return !unavailable;
    },
    async hydrate({ tokenHash: hash, timeoutMs = HYDRATE_MS, onLate }) {
      const empty: Hydrated = {};
      let late = false;
      const work = guard<Hydrated>(empty, async (db) => {
        const tx = db.transaction([META, LIST], "readonly");
        const [meta, list] = await Promise.all([
          reqP(tx.objectStore(META).get("meta")) as Promise<CacheMeta | undefined>,
          reqP(tx.objectStore(LIST).get("list")) as Promise<CachedList | undefined>,
        ]);
        if (!meta) return empty;
        if (meta.schema !== SCHEMA || meta.tokenHash !== hash) {
          await clearAll(db);
          return empty;
        }
        return { meta, ...(list && { list }) };
      });
      let cancel: (() => void) | undefined;
      const timeout = new Promise<Hydrated>((resolve) => {
        cancel = setTimer(() => {
          late = true;
          resolve(empty);
        }, timeoutMs);
      });
      void work.then((h) => late && h.meta && onLate?.(h));
      const result = await Promise.race([work, timeout]);
      cancel?.();
      return result;
    },
    readMeta: () => guard<CacheMeta | undefined>(undefined, async (db) => (await reqP(db.transaction(META, "readonly").objectStore(META).get("meta"))) as CacheMeta | undefined),
    saveList: (json, version) =>
      guard<void>(undefined, async (db) => {
        await putNow(db, [LIST], (tx) => tx.objectStore(LIST).put({ json, version } satisfies CachedList, "list"));
      }),
    writeMeta: (m) =>
      guard<void>(undefined, async (db) => {
        await putNow(db, [META], (tx) => tx.objectStore(META).put({ schema: SCHEMA, ...m } satisfies CacheMeta, "meta"));
      }),
    clear: () => guard<void>(undefined, clearAll),
    async destroy() {
      const prior = dbp;
      unavailable = true;
      try {
        (await prior?.catch(() => undefined))?.close();
        const f = opt.factory ?? idbFactory();
        if (!f) return;
        await new Promise<void>((resolve) => {
          const r = f.deleteDatabase(DB_NAME);
          r.onsuccess = () => resolve();
          r.onerror = () => resolve();
          r.onblocked = () => setTimer(resolve, blockedMs);
        });
      } catch {
        // silent
      }
    },
  };
}
