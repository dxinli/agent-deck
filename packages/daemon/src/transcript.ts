// Incremental read of a session's JSONL transcript: each read parses only the lines the CLI appended since the last one.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One parsed JSONL transcript row (raw; the reader normalizes the message chain). */
export type TranscriptEntry = { type?: string; uuid?: string; parentUuid?: string | null; [key: string]: any };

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
      // JSON.parse skips surrounding whitespace: no trim copy per line.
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
 * Whether a running Claude Code process reports a turn of this session: each interactive CLI writes
 * `<claudeDir>/sessions/<pid>.json` with its `sessionId` and `status` (`busy`, `waiting` for a permission prompt, `idle`).
 * A file of an exited process stays behind, so the PID must be alive. A CLI without `status` (before 2.1.2xx) counts as not running.
 * `anyStatus`: whether any live CLI process runs the session, idle too (SDK-spawned CLIs write the file as well, entrypoint `sdk-ts`).
 * Probed (GH-239, CLI 2.1.285): an SDK-spawned CLI writes `busy` from its init through a turn, a silent 6 s Bash call and a
 * background task included, `idle` at the result, and removes the file when its query closes.
 * ponytail: a reused PID of a stale file reads as alive; compare `procStart` if that shows up.
 */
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
