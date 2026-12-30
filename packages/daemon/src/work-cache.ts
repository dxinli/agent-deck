// Short-lived in-memory cache of the Work pane aggregate list (`work.list`).
// Keyed by Project cwd and status filter; the entry also keys the resolved tracker/repo at refresh time.
// Bounded (LRU) and invalidated on ticket writes, `.scratch` writes and observed file changes.
import { lstatSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { workListKeyCwd } from "@agent-deck/protocol";

export const WORK_CACHE_TTL_MS = 30_000;
export const WORK_CACHE_MAX = 64;

/** Bounded Map insert: re-inserts `key` and drops the oldest entries above `max`. */
export function setLru<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type Entry = {
  value: unknown;
  at: number;
  /** Fingerprint of the local `.scratch` tree and tracker doc when the value was computed. */
  sig: string;
  cwd: string;
  filter: string;
};

export class WorkCache {
  private entries = new Map<string, Entry>();
  constructor(
    private readonly ttlMs = WORK_CACHE_TTL_MS,
    private readonly max = WORK_CACHE_MAX,
  ) {}

  get<T>(key: string, now: number, sig?: string): T | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (now - e.at >= this.ttlMs || (sig !== undefined && e.sig !== sig)) {
      this.entries.delete(key);
      return undefined;
    }
    // Touch for LRU.
    this.entries.delete(key);
    this.entries.set(key, e);
    return e.value as T;
  }

  set<T>(key: string, value: T, now: number, meta: { sig?: string; cwd?: string; filter?: string } = {}) {
    setLru(this.entries, key, { value, at: now, sig: meta.sig ?? "", cwd: meta.cwd ?? "", filter: meta.filter ?? "" }, this.max);
  }

  /** Drops every entry of one Project (all filters). */
  invalidateCwd(cwd: string) {
    for (const [k, e] of this.entries) if (e.cwd === cwd || workListKeyCwd(k) === cwd) this.entries.delete(k);
  }

  /** Drops entries whose Project contains `path` when the path can affect a work list. */
  invalidatePath(path: string) {
    if (!isWorkRelevantPath(path)) return;
    for (const [k, e] of this.entries) {
      if (!e.cwd) continue;
      if (path === e.cwd || path.startsWith(e.cwd + sep) || e.cwd.startsWith(path + sep)) this.entries.delete(k);
    }
  }

  clear() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }
}

/** The daemon-wide Work list cache (area-work computes into it; area-files invalidates it). */
export const workCache = new WorkCache();

export const invalidateWorkCacheCwd = (cwd: string) => workCache.invalidateCwd(cwd);
export const invalidateWorkCachePath = (path: string) => workCache.invalidatePath(path);

/** Paths whose change can alter a work list: anything below `.scratch`, or the tracker config. */
export function isWorkRelevantPath(path: string): boolean {
  return /(?:^|[\\/])\.scratch(?:[\\/]|$)/.test(path) || /(?:^|[\\/])docs[\\/]agents[\\/]issue-tracker\.md$/i.test(path);
}

/**
 * Cheap fingerprint of the local work inputs of `cwd`: every regular file below `.scratch` (path, mtime, size)
 * and the issue-tracker doc. Also catches `.scratch` edits made outside the daemon's own write handlers.
 */
export function workSignature(cwd: string): string {
  const parts: string[] = [];
  const cap = 4000;
  const visit = (path: string, depth: number) => {
    if (parts.length >= cap || depth > 8) return;
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      parts.push(`${relative(cwd, path)}|${st.mtimeMs}|${st.size}`);
      return;
    }
    if (!st.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(path).sort();
    } catch {
      return;
    }
    for (const name of names) visit(join(path, name), depth + 1);
  };
  visit(join(cwd, ".scratch"), 0);
  const tracker = join(cwd, "docs", "agents", "issue-tracker.md");
  try {
    const st = lstatSync(tracker);
    if (!st.isSymbolicLink() && st.isFile()) parts.push(`docs/agents/issue-tracker.md|${st.mtimeMs}|${st.size}`);
  } catch {
    // No tracker doc: nothing to fingerprint.
  }
  return parts.join("\n");
}

/** Fingerprint of only the tracker config: detects a tracker change without invalidating on `.scratch` edits. */
export function trackerSignature(cwd: string): string {
  const tracker = join(cwd, "docs", "agents", "issue-tracker.md");
  try {
    const st = lstatSync(tracker);
    if (!st.isSymbolicLink() && st.isFile()) return `${st.mtimeMs}|${st.size}`;
  } catch {
    // No tracker doc.
  }
  return "";
}
