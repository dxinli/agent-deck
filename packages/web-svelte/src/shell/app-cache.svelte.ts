// Cache slice: the session list of the last page life, in IndexedDB, shown before the socket opens. SDK event views are gone (ADR-0011).
import { flushSync } from "svelte";
import type { DaemonHello } from "@web/client.ts";
import { LOCAL_SIDE, type ListResult } from "@agent-deck/protocol";
import { storedToken } from "@web/pairing.ts";
import { createSaveScheduler, createViewCache, idbFactory, tokenHash, type CacheMeta, type Hydrated } from "@web/view-cache.ts";
import type { App, CacheSlice } from "./app-types.ts";
import { watch } from "./runes.svelte.ts";

export function createCache(app: App): CacheSlice {
  const cache = idbFactory() ? createViewCache() : undefined;
  let cachedMeta: CacheMeta | undefined;
  let cacheGate: Promise<unknown> = Promise.resolve();
  let newerThanCache = false;
  let saver: ReturnType<typeof createSaveScheduler> | undefined;

  function applyHydrated(h: Hydrated) {
    if (!h.list) return;
    // The cached list is this Hub's own view (ADR-0048): an offline Side's cached list is never shown.
    if (app.conn.sidebarSide !== LOCAL_SIDE) return;
    try {
      const reply = JSON.parse(h.list.json) as ListResult;
      if (Array.isArray(reply.sessions) && Array.isArray(reply.projects)) {
        app.conn.applyList(reply, reply.sessions);
        app.conn.setListCursor(reply.sessions, String(h.list.version) || undefined, reply);
      }
    } catch {
      // A malformed record: no cached list.
    }
  }

  async function hydrate(): Promise<Hydrated | undefined> {
    const onLate = (late: Hydrated) => {
      if (newerThanCache) return;
      cachedMeta ??= late.meta;
      flushSync(() => applyHydrated(late));
    };
    const h = await cache!.hydrate({ tokenHash: tokenHash(storedToken() ?? ""), onLate });
    cachedMeta = h.meta;
    return h.meta && h.list ? h : undefined;
  }

  function readMetaCapped(): Promise<CacheMeta | undefined> {
    return Promise.race([cacheGate.then(() => cache!.readMeta()), new Promise<undefined>((r) => setTimeout(r, 1000))]).catch(() => undefined);
  }

  function onHello(hello: DaemonHello, _gen: number, resume: () => void): boolean {
    if (!cache) return false;
    newerThanCache = true;
    const meta = { daemonId: hello.daemonId, tokenHash: tokenHash(storedToken() ?? "") };
    const stored = cachedMeta ? Promise.resolve(cachedMeta) : readMetaCapped();
    void stored.then((m) => {
      cachedMeta = { schema: 2, ...meta };
      if (m && m.daemonId !== hello.daemonId) {
        cacheGate = cache.clear().then(() => cache.writeMeta(meta));
        app.conn.infos = {};
        app.conn.titles = {};
        app.conn.setListCursor(undefined, undefined, app.conn.listFull);
      } else void cacheGate.then(() => cache.writeMeta(meta));
      resume();
    });
    return true;
  }

  $effect(() => {
    if (!cache) return;
    const s = createSaveScheduler({
      saveList: () => {
        const full = app.conn.listFull;
        if (full && app.conn.sidebarSide === LOCAL_SIDE) void cacheGate.then(() => cache.saveList(JSON.stringify(full), full.version ?? ""));
      },
    });
    saver = s;
    const flush = () => s.flushAll();
    const onHidden = () => document.visibilityState === "hidden" && s.flushAll();
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
      s.dispose();
      saver = undefined;
    };
  });
  watch(
    () => app.conn.listFull,
    () => saver?.markList(),
  );

  return {
    enabled: !!cache,
    hydrate: async () => (cache ? hydrate() : undefined),
    applyHydrated,
    newer: () => void (newerThanCache = true),
    onHello,
    markList: () => saver?.markList(),
    destroy: () => (saver?.dispose(), void cache?.destroy()),
  };
}
