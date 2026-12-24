// Incremental read of a session's JSONL transcript: each read parses only the lines the CLI appended since the last one.
import { readdirSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptMessage } from "@agent-deck/protocol";

/** One parsed JSONL transcript row (raw; the reader normalizes the message chain). */
export type TranscriptEntry = { type?: string; uuid?: string; parentUuid?: string | null; [key: string]: any };

/**
 * The restore order of a session's history: each subagent run's messages (they name the Agent call that started it with
 * `parent_tool_use_id`) right after the message of that call's result (else of the call), so a run sits inside its turn as it does live
 * and a page of whole turns holds it with its children. A run whose call is not found goes before the main chain, with the oldest page.
 * `pruneOrphans` (restore): such a run was started before a compaction (the chain restores from its summary), so its subagent part never
 * exists and its parts render nowhere; it and the runs nested in it keep only their Edit/Write calls and results (the changes tab reads
 * them), else a just compacted session's first page would carry every earlier run. The restore still counts every read message as known
 * (`Session.restore` `read`), so a sync does not log the pruned ones. A sync leaves unanchored runs whole: there such a run is a continuing
 * run whose call the session already knows (also an orphan still writing after the restore; its messages render nowhere). A run with no
 * `parent_tool_use_id` at all (not seen from the SDK) counts as an orphan.
 */
type AnyMessage = { type?: any; uuid?: any; message?: any; parent_tool_use_id?: any };
export function interleaveRuns<T extends AnyMessage>(main: T[], runs: T[][], opts: { pruneOrphans?: boolean } = {}): T[] {
  const blocks = (m: T) => ((m.message as { content?: unknown } | undefined)?.content ?? []) as { type?: string; id?: string; name?: string; tool_use_id?: string }[];
  const anchor = new Map<string, string>();
  for (const m of [...main, ...runs.flat()]) {
    const content = blocks(m);
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type === "tool_use" && b.id && !anchor.has(b.id)) anchor.set(b.id, m.uuid);
      // A result is the better anchor: the children follow it, as the adapter saw them before.
      else if (b.type === "tool_result" && b.tool_use_id) anchor.set(b.tool_use_id, m.uuid);
    }
  }
  const placedAt = new Map<string, T[][]>();
  let lost: T[][] = [];
  for (const run of runs) {
    const call = run.find((m) => m.parent_tool_use_id)?.parent_tool_use_id;
    const at = call ? anchor.get(call) : undefined;
    if (at) placedAt.set(at, [...(placedAt.get(at) ?? []), run]);
    else lost.push(run);
  }
  if (opts.pruneOrphans) {
    // Runs nested in an orphan run are orphans too.
    for (let i = 0; i < lost.length; i++)
      for (const m of lost[i]!) {
        const here = placedAt.get(m.uuid);
        if (here) (placedAt.delete(m.uuid), lost.push(...here));
      }
    lost = lost.map(editsOf).filter((run) => run.length);
  }
  const out: T[] = [];
  const emit = (list: T[]) => {
    for (const m of list) {
      out.push(m);
      const here = placedAt.get(m.uuid);
      if (here) (placedAt.delete(m.uuid), here.forEach(emit));
    }
  };
  lost.forEach(emit);
  emit(main);
  // Runs anchored in a message no emitted run holds.
  [...placedAt.values()].flat().forEach(emit);
  return out;
}

const EDIT_TOOLS = new Set(["Edit", "Write"]);

/** The Edit/Write calls of a run and their results, each message cut to those blocks. */
function editsOf<T extends AnyMessage>(run: T[]): T[] {
  const calls = new Set<string>();
  return run.flatMap((m) => {
    const message = m.message as { content?: unknown } | undefined;
    if (!Array.isArray(message?.content)) return [];
    const content = message.content as { type?: string; id?: string; name?: string; tool_use_id?: string }[];
    const kept = content.filter((b) => (b.type === "tool_use" && b.id && EDIT_TOOLS.has(b.name ?? "") ? !!calls.add(b.id) : b.type === "tool_result" && calls.has(b.tool_use_id ?? "")));
    if (!kept.length) return [];
    return [kept.length === content.length ? m : { ...m, message: { ...message, content: kept } }];
  });
}

/** Time slice of a JSONL parse before it yields to the event loop (GH-274: a 5 MB transcript parsed in one go blocked 30-120 ms). */
export const PARSE_SLICE_MS = 8;

/** Newest parsed entries a live mirror keeps (about four long turns plus a margin): one constant, tuned with the retained-bytes sample. */
export const TRANSCRIPT_WINDOW_ENTRIES = 2000;

/** Parsed lines of `buf` up to `end` (exclusive), unparsable and blank lines skipped; yields (setImmediate) after each `sliceMs` of work. */
export async function parseJsonl(buf: Buffer, end = buf.length, sliceMs = PARSE_SLICE_MS): Promise<unknown[]> {
  return (await parseJsonlAt(buf, end, sliceMs)).map((e) => e.entry);
}

/** One parsed line and the offset of its first byte in the file. */
export type ParsedLine = { entry: unknown; start: number };

/** Lines between clock reads inside the parse loop (performance.now() is not free). */
const CLOCK_EVERY = 16;

/** `parseJsonl` with each line's start offset, added to `base` (the file offset `buf` was read from). */
async function parseJsonlAt(buf: Buffer, end: number, sliceMs: number, base = 0): Promise<ParsedLine[]> {
  const out: ParsedLine[] = [];
  let start = 0;
  let t = performance.now();
  let lines = 0;
  while (start < end) {
    let nl = buf.indexOf(10, start);
    if (nl < 0 || nl > end) nl = end;
    const at = start;
    start = nl + 1;
    // A blank line has nothing to parse; whitespace-only lines fail JSON.parse as well (no trim copy per line).
    if (nl > at) {
      const text = buf.toString("utf8", at, nl);
      try {
        out.push({ entry: JSON.parse(text), start: base + at });
      } catch {
        // Not JSON, or a line cut by a concurrent write.
      }
    }
    if (++lines >= CLOCK_EVERY) {
      lines = 0;
      if (performance.now() - t > sliceMs) {
        await new Promise<void>((r) => setImmediate(r));
        t = performance.now();
      }
    }
  }
  return out;
}

/**
 * Parsed lines of one JSONL file, read on from the last read's offset. A cut last line (a write in progress) waits for the
 * next read; a shorter or replaced file is read again from the start. Unparsable lines are skipped, as the SDK does.
 * Parsed in time slices (parseJsonl); overlapping reads run one after another.
 * `maxEntries` (a live mirror) keeps only the newest parsed entries after `trim()`: watching a long session then costs a
 * bounded window, not its whole history (a 43 MB transcript was ~100 MB of heap). The window remembers the file offset it
 * starts at, so a sync can tell whether its chain begins after the last message the session knows.
 */
export type JsonlTailOptions = {
  /** Retained parsed entries (default: every entry, for a one-shot read the caller drops). */
  maxEntries?: number;
};

export class JsonlTail {
  entries: TranscriptEntry[] = [];
  /** The file offset each entry of `entries` starts at, parallel to it. */
  private starts: number[] = [];
  private offset = 0;
  private ino?: number;
  private chain: Promise<void> = Promise.resolve();
  private readonly maxEntries?: number;

  constructor(o: JsonlTailOptions = {}) {
    this.maxEntries = o.maxEntries;
  }

  /** The file offset the retained window begins at (0: from the start of the file). */
  get windowStart() {
    return this.starts[0] ?? this.offset;
  }

  /** The retained window: its start offset, entry count and the file bytes it covers. */
  window() {
    return { start: this.windowStart, entries: this.entries.length, bytes: this.retainedBytes() };
  }

  /** File bytes the retained window covers. */
  retainedBytes() {
    return this.entries.length ? this.offset - this.windowStart : 0;
  }

  /** Start offset of a retained entry, by its `uuid`; undefined when it was never read or has been trimmed. */
  offsetOf(uuid: string) {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i] as { uuid?: unknown } | null;
      if (e && typeof e === "object" && e.uuid === uuid) return this.starts[i];
    }
    return undefined;
  }

  read(file: string): Promise<void> {
    const run = this.chain.then(() => this.readNow(file));
    this.chain = run.catch(() => {});
    return run;
  }

  /** Forgets the retained entries and reads the file from its start again on the next `read()` (a fallback full read). */
  reset(): Promise<void> {
    const run = this.chain.then(() => this.clear());
    this.chain = run.catch(() => {});
    return run;
  }

  private clear() {
    this.entries.length = 0;
    this.starts.length = 0;
    this.offset = 0;
  }

  /** Drops the entries beyond the budget, oldest first: the window is the newest ones. */
  trim() {
    if (this.maxEntries === undefined) return;
    const drop = this.entries.length - this.maxEntries;
    if (drop > 0) {
      this.entries.splice(0, drop);
      this.starts.splice(0, drop);
    }
  }

  private async readNow(file: string) {
    const fh = await open(file, "r");
    let buf: Buffer;
    let end: number;
    try {
      const { size, ino } = await fh.stat();
      if (size < this.offset || ino !== this.ino) {
        Object.assign(this, { ino });
        this.clear();
      }
      if (size === this.offset) return;
      buf = Buffer.alloc(size - this.offset);
      const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
      end = buf.lastIndexOf(10, bytesRead - 1);
      if (end < 0) return;
    } finally {
      await fh.close();
    }
    const parsed = await parseJsonlAt(buf, end + 1, PARSE_SLICE_MS, this.offset);
    for (const e of parsed) {
      this.entries.push(e.entry as TranscriptEntry);
      this.starts.push(e.start);
    }
    this.offset += end + 1;
  }

}

/** What the stale-turn check reads of a transcript: its size and its last main-chain user or assistant record. */
export type TranscriptEnd = { size: number; last?: TranscriptMessage };

/**
 * The end of a JSONL transcript without parsing all of it (GH-239): the file size and the last record of type user or assistant
 * that is not a subagent's (`isSidechain`), from the last `tailBytes`. None found there (a huge last record): no `last`.
 */
export async function transcriptEnd(file: string, tailBytes = 256 * 1024): Promise<TranscriptEnd> {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const from = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - from);
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    const lines = buf.toString("utf8", 0, bytesRead).split("\n");
    for (let i = lines.length - 1; i >= (from ? 1 : 0); i--) {
      try {
        const r = JSON.parse(lines[i]!) as { type?: string; isSidechain?: boolean; uuid?: string; message?: unknown };
        if ((r.type === "user" || r.type === "assistant") && !r.isSidechain) return { size, last: { ...r, parent_tool_use_id: null } as unknown as TranscriptMessage };
      } catch {
        // A cut last line (a write in progress), or not JSON.
      }
    }
    return { size };
  } finally {
    await fh.close();
  }
}

/**
 * Whether a running Claude Code process reports a turn of this session: each interactive CLI writes
 * `<claudeDir>/sessions/<pid>.json` with its `sessionId` and `status` (`busy`, `waiting` for a permission prompt, `idle`).
 * A file of an exited process stays behind, so the PID must be alive. A CLI without `status` (before 2.1.2xx) counts as not running.
 * `anyStatus`: whether any live CLI process runs the session, idle too (SDK-spawned CLIs write the file as well, entrypoint `sdk-ts`).
 * Probed (GH-239, CLI 2.1.285): an SDK-spawned CLI writes `busy` from its init through a turn, a silent 6 s Bash call and a
 * background task included, `idle` at the result, and removes the file when its query closes.
 * ponytail: a reused PID of a stale file reads as alive; compare `procStart` if that shows up.
 */
export function cliTurnRunning(claudeDir: string, sessionId: string, anyStatus = false) {
  return cliHolders(claudeDir, sessionId).some((h) => anyStatus || h.status === "busy" || h.status === "waiting");
}

/** The live Claude Code processes with session `sessionId` open (see `cliTurnRunning`): `sdk` when an SDK started it (entrypoint `sdk-ts`), else a terminal CLI. */
export function cliHolders(claudeDir: string, sessionId: string): { pid: number; sdk: boolean; status?: string }[] {
  const dir = join(claudeDir, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    try {
      const { pid, sessionId: id, status, entrypoint } = JSON.parse(readFileSync(join(dir, n), "utf8"));
      return id === sessionId && alive(pid) ? [{ pid, sdk: typeof entrypoint === "string" && entrypoint.startsWith("sdk"), ...(typeof status === "string" && { status }) }] : [];
    } catch {
      return [];
    }
  });
}

/** Every conversation a live Claude Code process holds (SDK or terminal), with its `sdk` flag and holder status. One
 *  directory read. A terminal holder wins over an SDK one for the same conversation: that is the one that owns a PTY. */
export function liveHolders(claudeDir: string): Map<string, { sdk: boolean; status?: string }> {
  const dir = join(claudeDir, "sessions");
  const out = new Map<string, { sdk: boolean; status?: string }>();
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const { pid, sessionId, status, entrypoint } = JSON.parse(readFileSync(join(dir, n), "utf8"));
      if (typeof sessionId !== "string" || !alive(pid)) continue;
      const sdk = typeof entrypoint === "string" && entrypoint.startsWith("sdk");
      const prev = out.get(sessionId);
      if (prev && (!prev.sdk || sdk)) continue;
      out.set(sessionId, { sdk, ...(typeof status === "string" && { status }) });
    } catch {
      // A half-written holder: skip it.
    }
  }
  return out;
}

/** Every conversation a live terminal TUI (entrypoint not SDK) holds: Claude Session ID -> its holder status. One directory
 *  read, for session.list (a conversation a terminal is running now is a TUI conversation, whichever row owned it). */
export function tuiHolders(claudeDir: string): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const [id, h] of liveHolders(claudeDir)) if (!h.sdk) out.set(id, h.status);
  return out;
}

function alive(pid: unknown) {
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (e) {
    // EPERM: it runs under another user.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A fork run's transcript (`subagents/agent-<id>.jsonl`) starts with a copy of the parent's Agent call (same tool_use id) and a synthetic
 * user entry holding a tool_result for that id ("Fork started") plus the fork boilerplate (SDK 0.3.285). Both are dropped: they would make
 * a second subagent part with the parent's id and re-anchor the call at the run's own result. Detected by content, so a run without the
 * prefix (another SDK version, a normal subagent) comes back as it is.
 */
export function withoutForkPrefix<T extends AnyMessage>(run: T[]): T[] {
  const first = run[0];
  const call = first?.parent_tool_use_id;
  if (!call || first!.type !== "assistant") return run;
  const blocks = (m: T) => ((m.message as { content?: unknown } | undefined)?.content ?? []) as { type?: string; id?: string; tool_use_id?: string }[];
  if (!Array.isArray(blocks(first!)) || !blocks(first!).some((b) => b.type === "tool_use" && b.id === call)) return run;
  const at = run.findIndex((m, i) => i > 0 && m.type === "user" && Array.isArray(blocks(m)) && blocks(m).some((b) => b.type === "tool_result" && b.tool_use_id === call));
  return at < 0 ? run : run.slice(at + 1);
}
