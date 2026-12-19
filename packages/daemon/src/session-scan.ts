// Transcript scan support without an agent SDK: a change stamp of the projects folder, a short stamp cache, the last
// message time of a transcript file and incremental patching of the session list.
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptInfo } from "./transcript-reader.ts";

export type TranscriptStamp = ReadonlyMap<string, string> | undefined;

/** `size:mtime` of every transcript under `projectsDir` by `<project dir>/<file>`, read without blocking the event loop; undefined when unreadable. */
export async function transcriptStamp(projectsDir: string): Promise<TranscriptStamp> {
  try {
    const parts = new Map<string, string>();
    for (const dir of (await readdir(projectsDir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!dir.isDirectory()) continue;
      const path = join(projectsDir, dir.name);
      const names = (await readdir(path).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl")).sort();
      const stats = await Promise.all(names.map((f) => stat(join(path, f)).catch(() => undefined)));
      names.forEach((f, i) => stats[i] && parts.set(`${dir.name}/${f}`, `${stats[i].size}:${stats[i].mtimeMs}`));
    }
    return parts;
  } catch {
    return undefined;
  }
}

/** How long a change stamp may be reused (ms). Short: the stamp decides whether the whole session list scan is fresh. */
export const TRANSCRIPT_STAMP_TTL_MS = 1_000;

/**
 * The change stamp of a transcript folder, reused within `ttlMs` and shared by concurrent calls. `invalidate()` drops the
 * reuse: the daemon calls it for every change it makes itself (a Session loaded or deleted, a project or worktree added or
 * removed), so those show at once; a change made elsewhere (a terminal CLI writing a transcript) shows on the first list
 * after the window. `now` and `walk` are test seams.
 */
export function createTranscriptStampCache(opts: { ttlMs?: number; now?: () => number; walk?: (projectsDir: string) => Promise<TranscriptStamp> } = {}) {
  const ttlMs = opts.ttlMs ?? TRANSCRIPT_STAMP_TTL_MS;
  const now = opts.now ?? Date.now;
  const walk = opts.walk ?? transcriptStamp;
  let cached: { dir: string; at: number; stamp: TranscriptStamp } | undefined;
  /** The walk running now: concurrent calls within one window share it, and `gen` drops it when invalidate() ran meanwhile. */
  let flight: { dir: string; gen: number; stamp: Promise<TranscriptStamp> } | undefined;
  let gen = 0;
  return {
    stamp(dir: string): Promise<TranscriptStamp> {
      if (cached?.dir === dir && now() - cached.at < ttlMs) return Promise.resolve(cached.stamp);
      if (flight?.dir === dir && flight.gen === gen) return flight.stamp;
      const started = gen;
      const stamp = walk(dir).then((value) => {
        // A walk invalidated meanwhile is not kept: it started before the change and may name a transcript that is gone now.
        if (started === gen) cached = { dir, at: now(), stamp: value };
        return value;
      });
      const done = () => {
        if (flight?.stamp === stamp) flight = undefined;
      };
      stamp.then(done, done);
      flight = { dir, gen: started, stamp };
      return stamp;
    },
    invalidate() {
      gen++;
      cached = undefined;
      flight = undefined;
    },
  };
}

/** Bytes read first from a transcript's end; most last messages are in it. */
export const FIRST_TAIL_BYTES = 32 * 1024;

/**
 * Time of the last user or assistant entry in the last `tailBytes` of `file`, read async: the last FIRST_TAIL_BYTES first,
 * the full tail only when no entry is in them. `{ version }` is the file's mtime and size; undefined when it cannot be read.
 */
export async function lastEntryTime(file: string, tailBytes: number): Promise<{ version: string; at: number | undefined } | undefined> {
  let fh;
  try {
    fh = await open(file, "r");
    const { size, mtimeMs } = await fh.stat();
    const version = `${mtimeMs}:${size}`;
    for (const want of [FIRST_TAIL_BYTES, tailBytes]) {
      const buf = Buffer.alloc(Math.min(size, want));
      await fh.read(buf, 0, buf.length, size - buf.length);
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]!.includes('"timestamp"')) continue;
        try {
          const e = JSON.parse(lines[i]!) as { type?: string; timestamp?: string };
          const t = (e.type === "user" || e.type === "assistant") && Date.parse(e.timestamp ?? "");
          if (t) return { version, at: t };
        } catch {
          // The first line of the tail is cut.
        }
      }
      if (buf.length >= size) break;
    }
    return { version, at: undefined };
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

/** `fn` over `items`, at most `limit` at a time. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export type Scanned = TranscriptInfo[];

/** Tail bytes the metadata probe reads inside a transcript (`listSessions`, `getSessionInfo`). */
const SDK_TAIL_BYTES = 64 * 1024;
/** More added or changed transcripts than this: one full scan costs less than reading them one by one. */
export const PATCH_LIMIT = 200;

/** The full scan's order: newest first, then session id descending. */
function byScanOrder(a: TranscriptInfo, b: TranscriptInfo): number {
  return b.lastModified - a.lastModified || (b.sessionId < a.sessionId ? -1 : b.sessionId > a.sessionId ? 1 : 0);
}

/** Whether the last SDK_TAIL_BYTES of `file` contain `needle`; undefined when unreadable. */
async function tailIncludes(file: string, needle: string): Promise<boolean | undefined> {
  let fh;
  try {
    fh = await open(file, "r");
    const { size } = await fh.stat();
    const buf = Buffer.alloc(Math.min(size, SDK_TAIL_BYTES));
    await fh.read(buf, 0, buf.length, size - buf.length);
    return buf.includes(needle);
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

/**
 * `last.result` brought up to `stamp` without a full scan: added and changed transcripts are read alone (getSessionInfo),
 * removed ones dropped. undefined when only a full scan gives the same list: a session id in two project folders, a
 * `continued-in` entry, a read that failed, or more than PATCH_LIMIT files to read.
 */
export async function patchScan(
  last: { stamp: ReadonlyMap<string, string>; result: Scanned },
  stamp: ReadonlyMap<string, string>,
  projectsDir: string,
  getSessionInfo: (id: string) => Promise<TranscriptInfo | undefined>,
): Promise<Scanned | undefined> {
  const idOf = (file: string) => file.slice(file.lastIndexOf("/") + 1, -".jsonl".length);
  const count = new Map<string, number>();
  for (const f of stamp.keys()) count.set(idOf(f), (count.get(idOf(f)) ?? 0) + 1);
  const touched = [...stamp].filter(([f, v]) => last.stamp.get(f) !== v).map(([f]) => f);
  const removed = [...last.stamp.keys()].filter((f) => !stamp.has(f));
  if (!touched.length && !removed.length) return last.result;
  if (touched.length > PATCH_LIMIT) return undefined;
  if (touched.some((f) => count.get(idOf(f)) !== 1) || removed.some((f) => count.has(idOf(f)))) return undefined;
  const reads = await mapLimit(touched, 8, async (f) => {
    const id = idOf(f);
    const [info, continued] = await Promise.all([
      getSessionInfo(id).then((i) => ({ i }), () => undefined),
      tailIncludes(join(projectsDir, f), '"type":"continued-in"'),
    ]);
    return { id, info: info?.i, failed: !info, continued };
  });
  if (reads.some((r) => r.failed || r.continued !== false || (r.info && r.info.sessionId !== r.id))) return undefined;
  const drop = new Set([...touched, ...removed].map(idOf));
  return [
    ...last.result.filter((t) => !drop.has(t.sessionId)),
    ...reads.flatMap((r) => (r.info ? [r.info] : [])),
  ].sort(byScanOrder);
}