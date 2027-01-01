// Daemon-owned sidecar of settled Pi context usage (GH-94; C5): keyed by CLI Session ID so an idle Pi Session keeps
// its last settled context meter after a daemon restart. It lives in the daemon's config/state dir, never in Pi's
// agent/session dir; the load tolerates a missing or corrupt file, and writes are atomic and bounded.
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ContextUsage } from "@agent-deck/protocol";
import { piContextUsage } from "./cli/pi-hooks.ts";
import { isObj } from "./pi-util.ts";

const MAX_ENTRIES = 200;
const MAX_ID_LEN = 200;
/** Debounce window of the daemon-owned sidecar write (the hook hot path only updates memory). */
const WRITE_DEBOUNCE_MS = 500;

type StoredEntry = { usage: ContextUsage; updatedAt: number };

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Rebuilds a trusted ContextUsage from the stored fields (recomputing percentage/categories; rejects zero/invalid). */
const normalizeUsage = (raw: unknown): ContextUsage | undefined => {
  if (!isObj(raw)) return undefined;
  const tokens = num(raw.totalTokens);
  const window = num(raw.maxTokens);
  if (tokens === undefined || window === undefined) return undefined;
  return piContextUsage({ tokens, contextWindow: window, ...(isObj(raw.breakdown) && { breakdown: raw.breakdown }) });
};

export type PiContextStore = {
  /** The last settled usage of a CLI Session ID, or undefined. */
  get(sessionId: string): ContextUsage | undefined;
  /** Records a settled usage in memory and schedules a debounced atomic write; failures are swallowed (memory stays updated). */
  set(sessionId: string, usage: ContextUsage): void;
  /** Forces any pending debounced snapshot to disk and resolves when it is persisted (graceful shutdown). */
  flush(): Promise<void>;
};

export function createPiContextStore(file: string | undefined, o: { now?: () => number; maxEntries?: number } = {}): PiContextStore {
  const now = o.now ?? Date.now;
  const maxEntries = Math.max(1, o.maxEntries ?? MAX_ENTRIES);
  const entries = new Map<string, StoredEntry>();

  const prune = () => {
    if (entries.size <= maxEntries) return;
    const oldestFirst = [...entries].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [id] of oldestFirst.slice(0, entries.size - maxEntries)) entries.delete(id);
  };

  const load = () => {
    if (!file) return;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return;
    }
    // Only the written shape ({ version: 1, sessions: { id: { usage, updatedAt } } }) is trusted; anything else is ignored.
    if (!isObj(raw) || !isObj(raw.sessions)) return;
    for (const [id, value] of Object.entries(raw.sessions)) {
      if (!id || id.length > MAX_ID_LEN || !isObj(value)) continue;
      const usage = normalizeUsage(value.usage);
      if (!usage) continue;
      entries.set(id, { usage, updatedAt: num(value.updatedAt) ?? 0 });
    }
    prune();
  };

  let timer: NodeJS.Timeout | undefined;
  let dirty = false;
  let tail: Promise<void> = Promise.resolve();

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const writeSnapshot = async () => {
    if (!file) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      prune();
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const doc = { version: 1, sessions: Object.fromEntries([...entries].map(([id, e]) => [id, { usage: e.usage, updatedAt: e.updatedAt }])) };
      await writeFile(tmp, JSON.stringify(doc), { mode: 0o600 });
      try {
        await chmod(tmp, 0o600);
      } catch {}
      await rename(tmp, file);
    } catch {
      try {
        await rm(tmp, { force: true });
      } catch {}
    }
  };

  /** Serialized writes: an older snapshot never renames after a newer one. */
  const enqueueWrite = (): Promise<void> => {
    dirty = false;
    const run = tail.then(writeSnapshot);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const schedule = () => {
    if (!file) return;
    dirty = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void enqueueWrite();
    }, WRITE_DEBOUNCE_MS);
    timer.unref?.();
  };

  load();

  return {
    get: (sessionId) => entries.get(sessionId)?.usage,
    set: (sessionId, usage) => {
      if (typeof sessionId !== "string" || !sessionId || sessionId.length > MAX_ID_LEN) return;
      const normalized = normalizeUsage(usage);
      if (!normalized) return;
      entries.delete(sessionId);
      entries.set(sessionId, { usage: normalized, updatedAt: now() });
      prune();
      schedule();
    },
    flush: async () => {
      for (;;) {
        clearTimer();
        if (dirty) await enqueueWrite();
        else await tail;
        if (!dirty) break;
      }
    },
  };
}
