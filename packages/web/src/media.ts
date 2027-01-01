// Base64 payloads a transcript page left out (GH-274): loaded through the MediaContext loader when shown (tui.transcriptMedia), cached per part.
import { parseOmitted } from "@agent-deck/protocol";
import { t } from "./i18n.ts";

/** A loader's answer: the media URL, optionally with the real media byte size (used for the cache's byte budget). */
export type MediaLoaderResult = string | { url: string; bytes?: number };
/** Loads the URL of payload `index` of a part (tui.transcriptMedia). */
export type MediaLoader = (partId: string, index: number) => Promise<MediaLoaderResult>;

/** The cache holds at most this many entries (least recently used go first). */
export const MEDIA_CACHE_MAX_ENTRIES = 512;
/** The default estimated byte budget of the cached payloads (least recently used go first). */
export const MEDIA_CACHE_MAX_BYTES = 32 * 1024 * 1024;

type Entry = { p: Promise<string>; bytes: number };

export type MediaCache = {
  /** The payload through the cache: loaded once per part and index while it stays cached; `bytes` is the estimated media size. */
  loadMedia(loader: MediaLoader, partId: string, index: number, bytes?: number): Promise<string>;
  /**
   * The prompt's images as data URLs for the prompt box: left-out ones come through the cache. Rejects naming the first image
   * that could not be loaded (the caller does not go on without it).
   */
  restoreImages(images: string[], partId: string, loader: MediaLoader | undefined): Promise<string[]>;
  clear(): void;
  readonly entries: number;
  readonly bytes: number;
};

const sizeOf = (url: string, explicit: number | undefined): number => {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) return explicit;
  // Fallback estimate when a caller reports no size: the stored URL string itself (old data-URL callers still bound);
  // real media callers pass the response's media size so the byte cap tracks actual payload bytes, not URL length.
  return url.length;
};

/** A bounded LRU media-URL cache: entry count and estimated bytes are both hard caps; least recently used entries go first. */
export function createMediaCache(limits: { maxEntries?: number; maxBytes?: number } = {}): MediaCache {
  const maxEntries = Math.max(1, limits.maxEntries ?? MEDIA_CACHE_MAX_ENTRIES);
  const maxBytes = Math.max(0, limits.maxBytes ?? MEDIA_CACHE_MAX_BYTES);
  const cache = new Map<string, Entry>();
  let total = 0;

  const touch = (key: string, entry: Entry) => {
    cache.delete(key);
    cache.set(key, entry);
  };
  const evict = () => {
    while (cache.size > maxEntries || total > maxBytes) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const entry = cache.get(oldest)!;
      cache.delete(oldest);
      total -= entry.bytes;
    }
  };

  const loadMedia: MediaCache["loadMedia"] = (loader, partId, index, bytes) => {
    const key = `${partId}#${index}`;
    const hit = cache.get(key);
    if (hit) {
      touch(key, hit);
      return hit.p;
    }
    const entry: Entry = { p: undefined as unknown as Promise<string>, bytes: 0 };
    const pending = loader(partId, index);
    entry.p = pending.then(
      (result) => {
        const url = typeof result === "string" ? result : result.url;
        const reported = typeof result === "string" ? undefined : result.bytes;
        if (cache.get(key) === entry) {
          const size = sizeOf(url, bytes ?? reported);
          total += size - entry.bytes;
          entry.bytes = size;
          evict();
        }
        return url;
      },
      (err) => {
        // A failed load is removed so the next mount retries.
        if (cache.get(key) === entry) {
          total -= entry.bytes;
          cache.delete(key);
        }
        throw err;
      },
    );
    cache.set(key, entry);
    evict();
    return entry.p;
  };

  const restoreImages: MediaCache["restoreImages"] = async (images, partId, loader) => {
    return Promise.all(
      images.map((src, i) => {
        if (!parseOmitted(src)) return src;
        return (loader ? loadMedia(loader, partId, i) : Promise.reject(new Error("no loader"))).catch(() => {
          throw new Error(t("files.media.restoreFailed", { n: i + 1 }));
        });
      }),
    );
  };

  const cacheApi: MediaCache = {
    loadMedia,
    restoreImages,
    clear() {
      cache.clear();
      total = 0;
    },
    get entries() {
      return cache.size;
    },
    get bytes() {
      return total;
    },
  };
  return cacheApi;
}

const defaultCache = createMediaCache();

/** Loads a payload through the module-wide bounded LRU cache. */
export const loadMedia: MediaCache["loadMedia"] = (loader, partId, index, bytes) => defaultCache.loadMedia(loader, partId, index, bytes);

/** The prompt's images as data URLs for the prompt box (through the module-wide cache). */
export const restoreImages: MediaCache["restoreImages"] = (images, partId, loader) => defaultCache.restoreImages(images, partId, loader);

/** Clears the module-wide media cache (logout / token invalidation). */
export const clearMediaCache = (): void => defaultCache.clear();

/** Current entry/byte counts of the module-wide media cache. */
export const mediaCacheStats = (): { entries: number; bytes: number } => ({ entries: defaultCache.entries, bytes: defaultCache.bytes });

export type MediaState = { src?: string; failed: boolean; retry: () => void };
