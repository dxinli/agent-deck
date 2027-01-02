/** `session.list {since}` replies (GH-767): a delta holds only the rows added or changed since the version the page sent, plus every listed id in order. */
type Listed<T> = { sessions: T[]; delta?: true; ids?: string[] };

/** Deep equality for JSON-shaped list values (rows, capabilities, worktrees) without serializing them. */
export function sameListValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameListValue(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const key = ak[i]!;
    if (key !== bk[i] || !sameListValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/**
 * The full session rows of a list reply. A whole reply is its `sessions`. A delta is rebuilt from the rows of the last applied list
 * (`base`) by `ids`: a changed row replaces the one of `base`, a removed id is gone. `undefined`: the delta cannot be applied
 * (no base, or an id with no known row): the caller asks for the whole list. Rows equal to the previous ones keep their references.
 */
export function applyListReply<T extends { id: string }>(base: T[] | undefined, reply: Listed<T>): T[] | undefined {
  if (!reply.delta) {
    if (!base) return reply.sessions;
    const prev = new Map(base.map((s) => [s.id, s] as const));
    let same = base.length === reply.sessions.length;
    const out = reply.sessions.map((s, i) => {
      const old = prev.get(s.id);
      const row = old && sameListValue(old, s) ? old : s;
      if (same && (row !== base[i] || base[i]!.id !== s.id)) same = false;
      return row;
    });
    return same ? base : out;
  }
  if (!base || !reply.ids) return undefined;
  const rows = new Map(base.map((s) => [s.id, s] as const));
  for (const s of reply.sessions) {
    const old = rows.get(s.id);
    rows.set(s.id, old && sameListValue(old, s) ? old : s);
  }
  let same = base.length === reply.ids.length;
  const out: T[] = [];
  for (let i = 0; i < reply.ids.length; i++) {
    const id = reply.ids[i]!;
    const row = rows.get(id);
    if (!row) return undefined;
    if (same && (base[i] !== row || base[i]!.id !== id)) same = false;
    out.push(row);
  }
  return same && out.length === base.length ? base : out;
}
