// Daemon-owned sidecar of settled Pi context usage (GH-94; C5): keyed by CLI Session ID so an idle Pi Session keeps
// its last settled context meter after a daemon restart. It lives in the daemon's config/state dir, never in Pi's
// agent/session dir; the load tolerates a missing or corrupt file, and writes are atomic and bounded.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ContextUsage } from "@claude-ui/protocol";
import { piContextUsage } from "./cli/pi-hooks.ts";

const MAX_ENTRIES = 200;
const MAX_ID_LEN = 200;

type StoredEntry = { usage: ContextUsage; updatedAt: number };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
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
  /** Records a settled usage in memory and atomically persists it; failures are swallowed (memory stays updated). */
  set(sessionId: string, usage: ContextUsage): void;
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
    if (!isObj(raw)) return;
    const container = isObj(raw.sessions) ? raw.sessions : isObj(raw.entries) ? raw.entries : raw;
    for (const [id, value] of Object.entries(container)) {
      if (!id || id.length > MAX_ID_LEN) continue;
      const nested = isObj(value) && "usage" in value;
      const usage = normalizeUsage(nested ? (value as Record<string, unknown>).usage : value);
      if (!usage) continue;
      const updatedAt = nested ? (num((value as Record<string, unknown>).updatedAt) ?? 0) : 0;
      entries.set(id, { usage, updatedAt });
    }
    prune();
  };

  const save = () => {
    if (!file) return;
    prune();
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const doc = { version: 1, sessions: Object.fromEntries([...entries].map(([id, e]) => [id, { usage: e.usage, updatedAt: e.updatedAt }])) };
      writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {}
      renameSync(tmp, file);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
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
      save();
    },
  };
}