// Transcript reality for the TUI Session (plan Q5, C5 read-only): the newest transcript of a cwd, the live CLI that
// holds one, and the resume target a restart picks. `/clear` starts a new Claude Session ID in a new file of the same
// folder; the old file stays. The metadata is reconciled to the newest file (held by a live CLI) and at restart the
// newest file is resumed — never the stale metadata, never an id without a file (`--resume <unknown>`).
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { continuedInOf, projectFolder, transcriptFile, UUID } from "../transcript-reader.ts";
import { cliHolders } from "../transcript.ts";

/** One transcript file's ordering keys: its id, mtime, size and creation time (the CLI rewrites one file per session). */
type Candidate = { id: string; mtimeMs: number; size: number; bornMs: number };

/** The ordering of two transcripts, newest first. A `/clear` finalises the old conversation's file and creates the new one
 *  in the same instant (equal mtime, observed in M1's manual run), so the tie goes to the file CREATED later, then a larger
 *  size, then a larger name. */
const newer = (a: Candidate, b: Candidate) => b.mtimeMs - a.mtimeMs || b.bornMs - a.bornMs || b.size - a.size || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The stat of `folder/name`, or undefined when it cannot be read (deleted mid-scan). */
const statPair = async (folder: string, name: string): Promise<Candidate | undefined> => {
  try {
    const s = await stat(join(folder, name));
    return { id: name.slice(0, -".jsonl".length), mtimeMs: s.mtimeMs, size: s.size, bornMs: s.birthtimeMs };
  } catch {
    return undefined;
  }
};

/** The transcripts of `cwd` under `projectsDir` at/after `floorMs`, newest first (read-only: readdir + stat, C5). */
async function candidatesFor(projectsDir: string, cwd: string, floorMs?: number): Promise<Candidate[]> {
  const folder = join(projectsDir, projectFolder(cwd));
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const all = await Promise.all(names.filter((n) => n.endsWith(".jsonl") && UUID.test(n.slice(0, -".jsonl".length))).map((n) => statPair(folder, n)));
  return all.filter((c): c is Candidate => c !== undefined && (floorMs === undefined || c.mtimeMs >= floorMs)).sort(newer);
}

/**
 * The newest transcript of `cwd` under `projectsDir` (see `newer` for the order), only a `<uuid>.jsonl` file. `floorMs`
 * excludes an older transcript (a sibling conversation from before the session). A missing folder or none at/after the
 * floor is undefined.
 */
export async function newestFor(projectsDir: string, cwd: string, { floorMs }: { floorMs?: number } = {}): Promise<string | undefined> {
  return (await candidatesFor(projectsDir, cwd, floorMs))[0]?.id;
}

/** The newest transcript of `cwd` a live CLI holds: the conversation the pane is really in (the /clear drift; holder files
 *  are the CLI's `sessions/<pid>.json`). Among several held, the `newer` order picks one; none → undefined. */
export async function newestHeldFor(projectsDir: string, claudeDir: string, cwd: string, floorMs?: number): Promise<string | undefined> {
  for (const c of await candidatesFor(projectsDir, cwd, floorMs)) if (hasTuiHolder(claudeDir, c.id)) return c.id;
  return undefined;
}

/** Whether a live TUI CLI (not an SDK-spawned one) holds `id`: an SDK session in the same folder must never be mistaken
 *  for this pane's conversation (its holder file says `entrypoint: "sdk-ts"`). */
export const hasTuiHolder = (claudeDir: string, id: string): boolean => cliHolders(claudeDir, id).some((h) => !h.sdk);
/** Whether any live CLI (TUI or SDK) holds `id`; at restart a held transcript belongs to another process, not this pane. */
export const hasAnyHolder = (claudeDir: string, id: string): boolean => cliHolders(claudeDir, id).length > 0;

/** A restart's resume target: the newest transcript the Session itself created within the floor (a `/clear`), else the
 *  stored id only if its file exists, else a fresh id. No holders: a restart follows `/exit`, so no CLI holds anything
 *  (plan Q4: a cliHolders-free selection). */
export type ResumeTarget = { claudeSessionId: string; resumed: boolean; reason: "fresh" | "newest" | "stored" | "no-file" };

export async function resumeTarget(o: {
  projectsDir: string;
  cwd: string;
  stored?: string;
  fresh: boolean;
  /** The session's creation time: the transcript floor is this minus 60 s (plan Q5). */
  createdAt: number;
  /** Whether another live CLI holds that conversation; such a transcript is not this pane's (a sibling SDK session). */
  held?: (claudeSessionId: string) => Promise<boolean>;
  /** Whether another TUI Session of this daemon already runs that conversation. Its transcript is never this pane's, held
   *  or not: a CLI that keeps no holder file would otherwise hand one session's history to another (the title too). */
  claimed?: (claudeSessionId: string) => boolean;
  newId?: () => string;
}): Promise<ResumeTarget> {
  const newId = o.newId ?? randomUUID;
  if (o.fresh) return { claudeSessionId: newId(), resumed: false, reason: "fresh" };
  // A transcript CREATED before this Session cannot be its `/clear` (that always writes a new file after the record
  // exists): another terminal conversation in the same folder, written later, is not ours and never wins the newest rule
  // (the row would silently resume someone else's history, and keep its title). A filesystem without a birth time
  // (`0`) cannot tell, so it keeps the old rule.
  const candidates = (await candidatesFor(o.projectsDir, o.cwd, o.createdAt - 60_000)).filter((c) => c.bornMs === 0 || c.bornMs >= o.createdAt);
  let newest: string | undefined;
  for (const c of candidates) {
    // A transcript another live CLI holds (e.g. an SDK session that just wrote in this folder) is not ours: skip it. So is
    // one a sibling TUI Session already runs.
    if (o.claimed?.(c.id)) continue;
    if (o.held && (await o.held(c.id))) continue;
    newest = c.id;
    break;
  }
  if (newest) return { claudeSessionId: newest, resumed: true, reason: "newest" };
  if (o.stored && existsSync(transcriptFile(o.projectsDir, o.cwd, o.stored))) return { claudeSessionId: o.stored, resumed: true, reason: "stored" };
  return { claudeSessionId: newId(), resumed: false, reason: o.stored ? "no-file" : "fresh" };
}

/** The manager's seam over transcript reality (a fake in tests): the newest transcript, the newest a live CLI holds, and
 *  whether a live CLI holds one. */
export type TranscriptProbe = {
  newestFor(cwd: string, floorMs?: number): Promise<string | undefined>;
  newestHeldFor(cwd: string, floorMs?: number): Promise<string | undefined>;
  /** A live TUI CLI holds it (drift). */
  heldBy(cwd: string, claudeSessionId: string): Promise<boolean>;
  /** Any live CLI (TUI or SDK) holds it (restart: not this pane's target). */
  heldByAny(cwd: string, claudeSessionId: string): Promise<boolean>;
  /** The conversation the CLI process `pid` holds (`~/.claude/sessions/<pid>.json`): the pane's own conversation, which
   *  repairs a record another session's drift pointed elsewhere at the next reconcile. `status` is the CLI's own turn
   *  status. Optional (tests, a hookless build). */
  holderOfPid?(pid: number): { claudeSessionId: string; sdk: boolean; status?: string } | undefined;
  /**
   * The CLI's own turn status (`~/.claude/sessions/<pid>.json` `status`): `busy` mid-turn, `waiting` at a permission
   * dialog, `idle` at its prompt. A turn that ends without a hook (Esc: the CLI sends no Stop) shows up here, so a tab
   * stops spinning. `pid` (the pane's own CLI) is the precise read; without it the live holders of the conversation are
   * used. Undefined when no holder reports one (no holder, a CLI older than the field).
   */
  holderStatus?(claudeSessionId: string, pid?: number): "busy" | "waiting" | "idle" | undefined;
  /**
   * The Claude Session ID this conversation continues into (`continued-in` rows, followed to the last existing transcript).
   * The CLI writes one when a background job forks the conversation into a new session ID: the same conversation, now in
   * that file. Undefined when it never continued or the target file is missing.
   */
  continuedIn?(cwd: string, claudeSessionId: string): Promise<string | undefined>;
};

/** The default probe: `~/.claude/projects` for the transcripts, `~/.claude/sessions/<pid>.json` for the live CLI holders. */
export function createTranscriptProbe({ projectsDir, claudeDir }: { projectsDir: string; claudeDir: string }): TranscriptProbe {
  /** One process's holder, or undefined (no file, not JSON, no Claude Session ID). */
  const holderAt = (pid: number): { claudeSessionId: string; sdk: boolean; status?: string } | undefined => {
    try {
      const h = JSON.parse(readFileSync(join(claudeDir, "sessions", `${pid}.json`), "utf8")) as { sessionId?: unknown; entrypoint?: unknown; status?: unknown };
      if (typeof h.sessionId !== "string" || !UUID.test(h.sessionId)) return undefined;
      return { claudeSessionId: h.sessionId, sdk: typeof h.entrypoint === "string" && h.entrypoint.startsWith("sdk"), ...(typeof h.status === "string" && { status: h.status }) };
    } catch {
      return undefined;
    }
  };
  return {
    newestFor: (cwd, floorMs) => newestFor(projectsDir, cwd, { floorMs }),
    newestHeldFor: (cwd, floorMs) => newestHeldFor(projectsDir, claudeDir, cwd, floorMs),
    // `cwd` is unused: a holder file names only the Claude Session ID; the folder is the session's own.
    heldBy: async (_cwd, id) => hasTuiHolder(claudeDir, id),
    heldByAny: async (_cwd, id) => hasAnyHolder(claudeDir, id),
    holderOfPid: holderAt,
    // The CLI's own status: a busy holder wins, a dialog is not idle, and a holder without the field (an older CLI) is no
    // signal at all rather than idle.
    holderStatus: (id, pid) => {
      const statuses = pid === undefined ? cliHolders(claudeDir, id).map((h) => h.status) : [holderAt(pid)?.status];
      if (!statuses.length || statuses.some((s) => s === undefined)) return undefined;
      if (statuses.includes("busy")) return "busy";
      if (statuses.includes("waiting")) return "waiting";
      return "idle";
    },
    continuedIn: async (cwd, id) => {
      let at = id;
      const seen = new Set([id]);
      for (;;) {
        const next = await continuedInOf(projectsDir, cwd, at);
        if (!next || seen.has(next) || !existsSync(transcriptFile(projectsDir, cwd, next))) break;
        seen.add(next);
        at = next;
      }
      return at === id ? undefined : at;
    },
  };
}
