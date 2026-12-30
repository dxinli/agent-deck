// The Work pane's client-side list cache: the last successful aggregate result per connection, Project and filter,
// so reopening shows data at once and revalidates in the background.
import { workListKeyCwd, type WorkListResult } from "@agent-deck/protocol";
import type { Client } from "@/files/files-panel.types.ts";

const listCaches = new WeakMap<object, Map<string, WorkListResult>>();

const cacheOf = (c: Client) => {
  let m = listCaches.get(c as unknown as object);
  if (!m) {
    m = new Map();
    listCaches.set(c as unknown as object, m);
  }
  return m;
};

export function cacheGet(c: Client, key: string): WorkListResult | undefined {
  const m = cacheOf(c);
  const v = m.get(key);
  if (v) {
    m.delete(key);
    m.set(key, v);
  }
  return v;
}

export function cacheSet(c: Client, key: string, v: WorkListResult) {
  const m = cacheOf(c);
  m.delete(key);
  m.set(key, v);
  while (m.size > 16) {
    const oldest = m.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
}

export function cacheDropCwd(c: Client, cwd: string) {
  const m = cacheOf(c);
  for (const k of [...m.keys()]) if (workListKeyCwd(k) === cwd) m.delete(k);
}
