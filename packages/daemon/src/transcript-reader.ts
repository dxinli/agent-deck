// Read-only Claude Transcript reader (ADR-0011, SESSION-KINDS §7): scans ~/.claude/projects for session metadata
// (head/tail only), builds main and subagent message chains by parentUuid, and lists subagent runs. It never writes,
// renames or deletes a transcript.
import { existsSync, readFileSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { TranscriptMessage } from "@claude-ui/protocol";
import { parseJsonl } from "./transcript.ts";

/** A Claude session id is a UUID: it becomes a transcript file name, so only this shape does. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The project folder name of `cwd`: every non-alphanumeric character is `-`; a name over 200 characters is cut to 200 and
 * gets `-<abs(31-hash of cwd) in base 36>` (the CLI's own rule; it stores the transcript there).
 */
export function projectFolder(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let h = 0;
  for (let i = 0; i < cwd.length; i++) h = ((h << 5) - h + cwd.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

export const transcriptFile = (projectsDir: string, cwd: string, sessionId: string) => join(projectsDir, projectFolder(cwd), `${sessionId}.jsonl`);

/** Default Claude config folder: `$CLAUDE_CONFIG_DIR` or `~/.claude`. */
export const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
/** Default projects folder: `<config>/projects`. */
export const defaultProjectsDir = () => join(claudeConfigDir(), "projects");

/** One transcript's metadata, as the session list needs it. */
export type TranscriptInfo = {
  sessionId: string;
  summary: string;
  lastModified: number;
  fileSize?: number;
  customTitle?: string;
  firstPrompt?: string;
  gitBranch?: string;
  cwd?: string;
  tag?: string;
  createdAt?: number;
  /** Path of the file this metadata came from (the reader's own addition). */
  filePath?: string;
};

/** Bytes read from each end of a transcript for its metadata (same window the CLI SDK used). */
export const END_BYTES = 64 * 1024;
const FIRST_PROMPT_MAX = 200;

type Row = Record<string, any>;

const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses complete JSON lines of a text window; cut first/last lines are skipped. */
function parseWindow(text: string): Row[] {
  const out: Row[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t);
      if (isRow(o)) out.push(o);
    } catch {
      // A partial line at the window edge, or a line that is no JSON.
    }
  }
  return out;
}

type Ends = { size: number; mtimeMs: number; head: string; tail: string };

async function readEnds(file: string): Promise<Ends | undefined> {
  let fh;
  try {
    fh = await open(file, "r");
    const st = await fh.stat();
    const size = st.size;
    const len = Math.min(size, END_BYTES);
    // One buffer: a file no larger than the window is read once and its head is also its tail (no second parse).
    const buf = Buffer.allocUnsafe(len);
    let n = 0;
    if (len) n = (await fh.read(buf, 0, len, 0)).bytesRead;
    const head = buf.toString("utf8", 0, n);
    let tail = head;
    if (size > len) {
      const m = (await fh.read(buf, 0, len, size - len)).bytesRead;
      tail = buf.toString("utf8", 0, m);
    }
    return { size, mtimeMs: st.mtimeMs, head, tail };
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** `fn` over `items`, at most `limit` at a time (bounded buffers while scanning many transcripts). */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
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

/** Same-time metadata cache keyed by file version within one scan pass. */
const metaCache = new Map<string, { version: string; info: TranscriptInfo | null; continuedIn?: string }>();

/** Drops the reader's metadata cache (tests, or after a full rescan). */
export const clearTranscriptReaderCache = () => metaCache.clear();

/** First line of the file marks a sidechain file. */
function sidechainFirstLine(head: string): boolean {
  const i = head.indexOf("\n");
  const first = i >= 0 ? head.slice(0, i) : head;
  return first.includes('"isSidechain":true') || first.includes('"isSidechain": true');
}

function normalizeText(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first human prompt text of a transcript's head rows; undefined when none. */
export function firstPromptOf(rows: readonly Row[]): string | undefined {
  for (const r of rows) {
    if (r.type !== "user" || r.isMeta === true || r.isCompactSummary === true) continue;
    const content = r.message?.content;
    let texts: string[] = [];
    if (typeof content === "string") texts = [content];
    else if (Array.isArray(content)) {
      if (content.some((b) => isRow(b) && b.type === "tool_result")) continue;
      texts = content.filter((b) => isRow(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text as string);
    }
    for (const raw of texts) {
      let text = normalizeText(raw);
      if (!text) continue;
      // A slash command record is not a human prompt.
      if (/<command-name>|<command-message>/.test(text)) continue;
      const bash = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(text);
      if (bash) return `! ${bash[1]!.trim()}`.slice(0, FIRST_PROMPT_MAX);
      // Local command output or injected system text.
      if (/^<(local-command-|bash-|system-|user-prompt-submit|task-notification)/.test(text)) continue;
      if (/^\[Request interrupted/.test(text)) continue;
      if (text.startsWith("/") && /^\/(clear|reset|new|model)(\s|$)/.test(text)) continue;
      if (text.length > 200) text = Array.from(text).slice(0, 200).join("") + "…";
      return text;
    }
  }
  return undefined;
}

function duration(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}

/** Metadata from a file's head/tail windows. `cwdFallback`: folder path when the rows name none. */
export function metadataFromEnds(sessionId: string, file: string, ends: Ends, cwdFallback?: string): { info: TranscriptInfo | null; continuedIn?: string } {
  if (sidechainFirstLine(ends.head)) return { info: null };
  const head = parseWindow(ends.head);
  const tail = ends.tail === ends.head ? head : parseWindow(ends.tail);
  const last = (rows: readonly Row[], pred: (r: Row) => boolean): Row | undefined => {
    for (let i = rows.length - 1; i >= 0; i--) if (pred(rows[i]!)) return rows[i];
    return undefined;
  };
  const first = (rows: readonly Row[], pred: (r: Row) => boolean): Row | undefined => rows.find(pred);
  const str = (r: Row | undefined, key: string) => (r && typeof r[key] === "string" && r[key] ? (r[key] as string) : undefined);

  const continuedIn = last(tail, (r) => r.type === "continued-in" && typeof r.continuedInSessionId === "string")?.continuedInSessionId as string | undefined;

  const customTitle =
    str(last(tail, (r) => typeof r.customTitle === "string"), "customTitle") ||
    str(last(head, (r) => typeof r.customTitle === "string"), "customTitle") ||
    str(last(tail, (r) => typeof r.aiTitle === "string"), "aiTitle") ||
    str(last(head, (r) => typeof r.aiTitle === "string"), "aiTitle") ||
    undefined;
  const firstPrompt = firstPromptOf(head);
  const lastPrompt = str(last(tail, (r) => typeof r.lastPrompt === "string"), "lastPrompt");
  const summaryHint = str(last(tail, (r) => typeof r.summary === "string"), "summary");
  const summary = customTitle || lastPrompt || summaryHint || firstPrompt;
  if (!summary) return { info: null, continuedIn };
  const gitBranch = str(last(tail, (r) => typeof r.gitBranch === "string"), "gitBranch") || str(first(head, (r) => typeof r.gitBranch === "string"), "gitBranch");
  const relocated = last(tail, (r) => r.type === "relocated" && typeof r.relocatedCwd === "string");
  const cwd = str(relocated, "relocatedCwd") || str(first(head, (r) => typeof r.cwd === "string"), "cwd") || cwdFallback;
  const tagRow = last(tail, (r) => r.type === "tag");
  const tag = tagRow && typeof tagRow.tag === "string" && tagRow.tag ? tagRow.tag : undefined;
  const createdAt = duration(first(head, (r) => typeof r.timestamp === "string")?.timestamp);
  const info: TranscriptInfo = {
    sessionId,
    summary,
    lastModified: ends.mtimeMs,
    fileSize: ends.size,
    ...(customTitle && { customTitle }),
    ...(firstPrompt && { firstPrompt }),
    ...(gitBranch && { gitBranch }),
    ...(cwd && { cwd }),
    ...(tag && { tag }),
    ...(createdAt !== undefined && { createdAt }),
    filePath: file,
  };
  return { info, ...(continuedIn && { continuedIn }) };
}

const versionOf = (st: { mtimeMs: number; size: number }) => `${st.mtimeMs}:${st.size}`;

async function infoOfFile(file: string, sessionId: string, cwdFallback?: string): Promise<{ info: TranscriptInfo | null; continuedIn?: string; version?: string }> {
  let st;
  try {
    st = await stat(file);
  } catch {
    return { info: null };
  }
  const version = versionOf(st);
  const hit = metaCache.get(file);
  if (hit?.version === version) return { info: hit.info, continuedIn: hit.continuedIn, version };
  const ends = await readEnds(file);
  if (!ends) return { info: null };
  const got = metadataFromEnds(sessionId, file, ends, cwdFallback);
  metaCache.set(file, { version, info: got.info, ...(got.continuedIn && { continuedIn: got.continuedIn }) });
  return { ...got, version };
}

/** The Claude Session ID `sessionId`'s transcript continues into (`continued-in` row), if any; undefined when none or unreadable. */
export async function continuedInOf(projectsDir: string, cwd: string, sessionId: string): Promise<string | undefined> {
  if (!UUID.test(sessionId)) return undefined;
  const got = await infoOfFile(transcriptFile(projectsDir, cwd, sessionId), sessionId, cwd);
  return got.continuedIn;
}

/** Every `<uuid>.jsonl` transcript file under the projects folder, in stable path order. */
async function transcriptFiles(projectsDir: string): Promise<{ id: string; file: string }[]> {
  let dirs;
  try {
    dirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { id: string; file: string }[] = [];
  for (const dir of dirs.filter((d) => d.isDirectory()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    let names: string[];
    try {
      names = (await readdir(join(projectsDir, dir.name))).filter((n) => n.endsWith(".jsonl")).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const id = name.slice(0, -".jsonl".length);
      if (UUID.test(id)) out.push({ id, file: join(projectsDir, dir.name, name) });
    }
  }
  return out;
}

/** Locates the transcript file of `sessionId`: in `cwd`'s folder when given and present, else any folder (newest wins). */
export async function findTranscriptFile(projectsDir: string, sessionId: string, cwd?: string): Promise<{ file: string; cwd?: string } | undefined> {
  if (!UUID.test(sessionId)) return undefined;
  if (cwd) {
    const f = transcriptFile(projectsDir, cwd, sessionId);
    if (existsSync(f)) return { file: f, cwd };
  }
  let best: { file: string; mtimeMs: number } | undefined;
  for (const t of await transcriptFiles(projectsDir)) {
    if (t.id !== sessionId) continue;
    try {
      const st = await stat(t.file);
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: t.file, mtimeMs: st.mtimeMs };
    } catch {}
  }
  return best && { file: best.file };
}

/**
 * The session list's transcript metadata (`listSessions` equivalent): head/tail metadata of every transcript, hiding
 * sidechain-only, empty and continued-in entries, one row per session ID (the newer file wins), newest first.
 */
export async function listTranscripts(projectsDir: string, opts: { limit?: number; offset?: number } = {}): Promise<TranscriptInfo[]> {
  const files = await transcriptFiles(projectsDir);
  const allIds = new Set(files.map((f) => f.id));
  const stats = await Promise.all(
    files.map(async (f) => {
      try {
        const st = await stat(f.file);
        return { ...f, mtimeMs: st.mtimeMs };
      } catch {
        return undefined;
      }
    }),
  );
  const live = stats.filter((x): x is { id: string; file: string; mtimeMs: number } => !!x);
  // One id can sit in two project folders (worktrees, a moved folder): the newer file wins.
  const newest = new Map<string, { id: string; file: string; mtimeMs: number }>();
  for (const f of live) {
    const prev = newest.get(f.id);
    if (!prev || f.mtimeMs > prev.mtimeMs) newest.set(f.id, f);
  }
  const infos = (
    await mapLimit([...newest.values()], 32, async (f) => {
      const got = await infoOfFile(f.file, f.id);
      if (!got.info) return undefined;
      if (got.continuedIn && allIds.has(got.continuedIn)) return undefined;
      return { ...got.info, lastModified: f.mtimeMs };
    })
  ).filter((x): x is TranscriptInfo => !!x);
  infos.sort((a, b) => b.lastModified - a.lastModified || (b.sessionId < a.sessionId ? -1 : b.sessionId > a.sessionId ? 1 : 0));
  const offset = opts.offset ?? 0;
  if (opts.limit !== undefined && opts.limit > 0) return infos.slice(offset, offset + opts.limit);
  return offset > 0 ? infos.slice(offset) : infos;
}

/** One transcript's metadata by session ID (`getSessionInfo` equivalent); undefined when missing, hidden or unreadable. */
export async function getTranscriptInfo(projectsDir: string, sessionId: string, opts: { cwd?: string; file?: string } = {}): Promise<TranscriptInfo | undefined> {
  if (!UUID.test(sessionId)) return undefined;
  let file = opts.file;
  let cwdFallback = opts.cwd;
  if (!file) {
    const found = await findTranscriptFile(projectsDir, sessionId, opts.cwd);
    if (!found) return undefined;
    file = found.file;
    cwdFallback ??= found.cwd;
  }
  if (!existsSync(file)) return undefined;
  const got = await infoOfFile(file, sessionId, cwdFallback);
  if (!got.info) return undefined;
  if (got.continuedIn) {
    const next = await findTranscriptFile(projectsDir, got.continuedIn);
    if (next) return undefined;
  }
  return got.info;
}

/** `getSessionInfo` by id with the default projects folder (compatibility name for the daemon's transcript calls). */
export const getSessionInfo = (id: string, opts: { dir?: string } = {}) => getTranscriptInfo(opts.dir ? join(opts.dir, "projects") : defaultProjectsDir(), id);

/** Parses a transcript JSONL file into raw rows. */
export async function readTranscriptEntries(file: string): Promise<Row[]> {
  try {
    return (await parseJsonl(await readFile(file))) as Row[];
  } catch {
    return [];
  }
}

/** Chain of rows from the last non-sidechain user/assistant row back through parentUuid (skipping non-message rows). */
export function chainOf(entries: readonly unknown[], opts: { keepMeta?: boolean; leaf?: Row } = {}): Row[] {
  const rows = entries.filter(isRow);
  const byUuid = new Map<string, Row>();
  for (const r of rows) if (typeof r.uuid === "string") byUuid.set(r.uuid, r);
  let leaf = opts.leaf;
  if (!leaf) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if ((r.type === "user" || r.type === "assistant") && typeof r.uuid === "string" && (opts.keepMeta || !r.isSidechain)) {
        leaf = r;
        break;
      }
    }
  }
  if (!leaf) return [];
  const chain: Row[] = [];
  const seen = new Set<string>();
  let cur: Row | undefined = leaf;
  while (cur) {
    const uuid = cur.uuid;
    if (typeof uuid !== "string" || seen.has(uuid)) break;
    seen.add(uuid);
    chain.push(cur);
    cur = typeof cur.parentUuid === "string" ? byUuid.get(cur.parentUuid) : undefined;
  }
  chain.reverse();
  const keepMeta = opts.keepMeta ?? false;
  return chain.filter((r) => {
    if (r.type !== "user" && r.type !== "assistant") return false;
    if (!keepMeta) {
      if (r.isMeta === true && r.isCompactSummary !== true && r.isVisibleInTranscriptOnly !== true) return false;
      if (r.isSidechain === true || r.teamName) return false;
    }
    return true;
  });
}

/** The wire/adapter shape of one chain row (normalized, with only the fields the adapter reads). */
export function toTranscriptMessage(r: Row, parent: { toolUseId?: string | null; agentId?: string | null } = {}): TranscriptMessage {
  return {
    type: r.type,
    uuid: String(r.uuid ?? ""),
    session_id: r.sessionId ?? r.session_id,
    message: r.message,
    parent_tool_use_id: parent.toolUseId ?? (typeof r.parent_tool_use_id === "string" ? r.parent_tool_use_id : null),
    parent_agent_id: parent.agentId ?? (typeof r.parent_agent_id === "string" ? r.parent_agent_id : null),
    ...(r.interruptedByShutdown === true && { interruptedByShutdown: true }),
    ...(r.toolDenialUnanswered !== undefined && { toolDenialUnanswered: r.toolDenialUnanswered }),
    ...(r.isCompactSummary === true && { isCompactSummary: true }),
    ...((r.isMeta === true || r.isCompactSummary === true || r.isVisibleInTranscriptOnly === true) && { is_meta: true }),
    ...(r.isQueuedCommand === true && { isQueuedCommand: true }),
    ...(r.isCompletedLocalCommand === true && { isCompletedLocalCommand: true }),
    ...(r.timestamp !== undefined && { timestamp: r.timestamp }),
    ...(r.origin !== undefined && { origin: r.origin }),
  };
}

/** The main chain of a transcript: rows of `entries` (or the file) in conversation order. */
export function readMainChain(entries: readonly unknown[]): TranscriptMessage[] {
  return chainOf(entries).map((r) => toTranscriptMessage(r));
}

/** Parses a transcript file and returns its main chain. */
export async function readMainChainOfFile(file: string): Promise<TranscriptMessage[]> {
  return readMainChain(await readTranscriptEntries(file));
}

/** A subagent run file found under `<transcript>/subagents/**. */
export type SubagentFile = { agentId: string; file: string };

async function walkSubagentFiles(dir: string, out: SubagentFile[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.isDirectory()) await walkSubagentFiles(join(dir, e.name), out);
    else if (e.isFile() && e.name.startsWith("agent-") && e.name.endsWith(".jsonl")) {
      out.push({ agentId: e.name.slice("agent-".length, -".jsonl".length), file: join(dir, e.name) });
    }
  }
}

/** The subagent run files of a transcript (`<file without .jsonl>/subagents`). */
export async function listSubagentFiles(transcriptPath: string): Promise<SubagentFile[]> {
  const out: SubagentFile[] = [];
  await walkSubagentFiles(transcriptPath.replace(/\.jsonl$/, "") + "/subagents", out);
  return out;
}

/** The subagent run ids of a transcript, sorted by id. */
export async function listSubagentIds(transcriptPath: string): Promise<string[]> {
  return [...new Set((await listSubagentFiles(transcriptPath)).map((f) => f.agentId))].sort();
}

/** Sidecar metadata (`<agent>.meta.json`) or the run file's `agent_metadata` row: the Agent call id and parent agent id. */
function subagentMeta(metaFile: string, rows: readonly Row[]): { toolUseId?: string; parentAgentId?: string } {
  try {
    const j = JSON.parse(readFileSync(metaFile, "utf8")) as Row;
    if (isRow(j)) return { ...(typeof j.toolUseId === "string" && { toolUseId: j.toolUseId }), ...(typeof j.parentAgentId === "string" && { parentAgentId: j.parentAgentId }) };
  } catch {
    // No sidecar: the run file's own metadata row (sessionStore format) names it.
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.type === "agent_metadata") {
      return { ...(typeof r.toolUseId === "string" && { toolUseId: r.toolUseId }), ...(typeof r.parentAgentId === "string" && { parentAgentId: r.parentAgentId }) };
    }
  }
  return {};
}

/** The last parentUuid chain of a subagent run file (`getSubagentMessages` equivalent), with runs kept meta. */
export function readSubagentChain(entries: readonly unknown[], meta: { toolUseId?: string; parentAgentId?: string } = {}): TranscriptMessage[] {
  const rows = entries.filter(isRow).filter((r) => r.type !== "agent_metadata");
  const chain = chainOf(rows, { keepMeta: true });
  return chain.map((r) => toTranscriptMessage(r, { toolUseId: meta.toolUseId ?? null, agentId: meta.parentAgentId ?? null }));
}

/** Reads one subagent run's chain from its file. */
export async function readSubagentMessages(transcriptPath: string, agentId: string, entries?: readonly unknown[]): Promise<TranscriptMessage[]> {
  const files = await listSubagentFiles(transcriptPath);
  const hit = files.find((f) => f.agentId === agentId);
  if (!hit) return [];
  const rows = entries ?? (await readTranscriptEntries(hit.file));
  const meta = subagentMeta(hit.file.replace(/\.jsonl$/, ".meta.json"), rows.filter(isRow));
  return readSubagentChain(rows, meta);
}
