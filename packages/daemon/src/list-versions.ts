/**
 * `session.list` versions (GH-767): a reconnecting page asks for the list again and gets about the same 200 KB. The daemon keeps the
 * last few list results it sent, each under a version; a request that names one (`since`) gets only the session rows that were added
 * or changed since, plus every id in list order. Everything else in the result (projects, worktrees, sides, ...) stays whole: it is small.
 * A `since` the daemon does not hold (restart, evicted) gets the full result. Per daemon, not per connection: a reconnect is a new connection.
 */

type Row = { id: string };
type Listed = { sessions: Row[] };
/** What the page gets: the result with a `version`; a delta carries `delta`, `ids` (all listed ids, in order) and only the changed `sessions`. */
export type Versioned<T extends Listed> = T & { version: string; delta?: true; ids?: string[] };

interface Held {
  version: string;
  /** Row id -> the row object (shallow-compared; no per-row JSON serialization on every list). */
  rows: Map<string, Row>;
  order: string[];
  /** JSON of the result without its sessions (small: projects, worktrees, ...). */
  rest: string;
}

/** Versions held: 8 lists of ~200 KB. */
export const LIST_VERSIONS_KEPT = 8;

/** Deep-ish equality of two session rows: their JSON representation is what a client sees. */
function sameRow(a: Row, b: Row): boolean {
  if (a === b) return true;
  const ak = Object.keys(a) as (keyof Row)[];
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    const av = a[k];
    const bv = b[k];
    if (av === bv) continue;
    if (av && bv && typeof av === "object" && typeof bv === "object" && JSON.stringify(av) === JSON.stringify(bv)) continue;
    return false;
  }
  return true;
}

/** Deep equality of serialized metadata values (arrays, plain objects and primitives) without stringifying them. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const k = ak[i]!;
    if (k !== bk[i] || !sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

export function createListVersions(epoch: string, kept = LIST_VERSIONS_KEPT) {
  const held: Held[] = [];
  /** Per-field serialized fragments of `others`, reused while the field value is unchanged (event/content invalidated, never TTL). */
  const fragments = new Map<string, { value: unknown; json: string }>();
  let n = 0;
  const serializeOthers = (others: Record<string, unknown>): string => {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(others)) {
      if (value === undefined) continue;
      const cached = fragments.get(key);
      let json: string;
      if (cached && sameValue(cached.value, value)) json = cached.json;
      else {
        json = JSON.stringify(value);
        fragments.set(key, { value, json });
      }
      parts.push(`${JSON.stringify(key)}:${json}`);
    }
    return `{${parts.join(",")}}`;
  };
  return {
    /** The reply for `result`: a delta against version `since` when it is held, else the full result. Records `result` as a version unless it equals the newest. */
    encode<T extends Listed>(result: T, since?: unknown): Versioned<T> {
      const { sessions, ...others } = result;
      const rows = new Map<string, Row>();
      const order: string[] = [];
      for (const s of sessions) {
        if (rows.has(s.id)) continue;
        rows.set(s.id, s);
        order.push(s.id);
      }
      const rest = serializeOthers(others as Record<string, unknown>);
      const newest = held.at(-1);
      let current: Held;
      if (newest && newest.rest === rest && sameRows(newest, rows, order)) current = newest;
      else {
        current = { version: `${epoch}:${++n}`, rows, order, rest };
        held.push(current);
        if (held.length > kept) held.shift();
      }
      const base = typeof since === "string" ? held.find((h) => h.version === since) : undefined;
      if (!base) return { ...result, version: current.version };
      const changed = sessions.filter((s) => {
        const before = base.rows.get(s.id);
        return before === undefined || !sameRow(before, s);
      });
      return { ...others, sessions: changed, ids: order, delta: true, version: current.version } as unknown as Versioned<T>;
    },
  };
}

function sameRows(h: Held, rows: Map<string, Row>, order: string[]): boolean {
  if (h.order.length !== order.length) return false;
  for (let i = 0; i < order.length; i++) {
    const id = order[i]!;
    if (h.order[i] !== id) return false;
    const before = h.rows.get(id);
    const after = rows.get(id);
    if (before !== after && (!before || !after || !sameRow(before, after))) return false;
  }
  return true;
}
