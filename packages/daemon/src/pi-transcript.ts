// The read-only Pi session reader (ADR-0014; C5): its own parser over Pi's v3
// session JSONL (`<agent-dir>/sessions/--<encoded-cwd>--/<ts>_<id>.jsonl` or a flat configured sessionDir). Pi stores
// entries as an `id`/`parentId` tree; the active branch is the path from the cached `/tree` leaf (a stamped in-memory
// hint, ignored once a new entry changes the file) or the last entry in the file to a root. The reader
// only stats and reads: it never writes, renames, migrates or deletes a session file. Records map onto the shared Part
// model — user/assistant text and thinking, tool calls/results (exiting codes from tool details), assistant errors and
// aborts, compactions, inline base64 prompt images through the shared media seam and context usage from the latest
// assistant usage plus Pi's model window configuration. Title precedence is session_info name, then first human prompt.
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import {
  MEDIA_INLINE_MAX,
  omittedImage,
  parseOmitted,
  stripInjectedBlocks,
  TUI_TRANSCRIPT_IMAGE_INLINE_MAX,
  TUI_TRANSCRIPT_PARTS,
  TUI_TRANSCRIPT_PARTS_MAX,
  type ContextTokenBreakdown,
  type ContextUsage,
  type Part,
  type TuiTranscriptResult,
} from "@agent-deck/protocol";
import type { CliTranscriptMedia, CliTranscriptReader, CliTranscriptRef } from "./cli/adapter.ts";
import { FILE_STOP, fingerprintAt, parseSalvagedBase64, STREAM_MAX_LINE_BYTES, streamJsonl, type StreamStats } from "./tui-hooks/transcript-stream.ts";
import { isObj } from "./pi-util.ts";
import { decodeNewerCursor, encodeNewerCursor, ForwardParts, IndexedSink, PartWindow, TargetParts, windowForward, windowPage, type Sink } from "./transcript-parts.ts";
import { PromptIndex } from "./prompt-index.ts";
import { compactMedia, dataUrlOf, trimPage } from "./transcript-media.ts";

const TITLE_MAX = 80;
/** Cap of the first-prompt excerpt the session list and title fallback carry. */
export const PI_FIRST_PROMPT_MAX = 500;
/** Transcript user text that is not a human prompt (a slash command, an injected block, an interrupt notice). */
const NOT_PROMPT = /^(\/|<|\[Request interrupted)/;
/** Blocks Pi injects into a user message (skills); the Transcript and Turn navigator show only the human prompt. */
const INJECTED_BLOCKS = ["skill", "system-reminder"] as const;

/** The derived title of a user prompt, or undefined when it is not a human prompt. */
export function piTitleFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || NOT_PROMPT.test(trimmed)) return undefined;
  const line = trimmed.split("\n")[0]!.replace(/\s+/g, " ").trim();
  return line.length > TITLE_MAX ? line.slice(0, TITLE_MAX) : line;
}

const badRequest = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const TOOL_NAMES: Record<string, string> = { bash: "Bash", read: "Read", edit: "Edit", write: "Write", grep: "Grep", find: "Glob", ls: "LS", powershell: "PowerShell" };

/** Pi's lowercase built-in tool names mapped to the card names the reader/UI knows; extension tools keep their name. */
export const piToolName = (raw: unknown): string => {
  const name = typeof raw === "string" && raw ? raw : "tool";
  return TOOL_NAMES[name] ?? name;
};

const piToolInput = (rawName: unknown, args: unknown): unknown => {
  if (!isObj(args)) return args ?? {};
  if (rawName === "read" || rawName === "edit" || rawName === "write") {
    const filePath = str(args.file_path) ?? str(args.path);
    if (filePath && args.file_path === undefined) return { ...args, file_path: filePath };
  }
  return args;
};

/** Text of a Pi content value (`string` or blocks), skipping image blocks. */
export function piContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isObj(b) && typeof b.text === "string" ? b.text : ""))
    .join("")
    .trim();
}

type ImageEnv = { full: boolean };

const imageBytes = (base64: string) => Math.floor((base64.length * 3) / 4);

const imageDataUrlOf = (block: unknown, env: ImageEnv): string | undefined => {
  if (!isObj(block) || block.type !== "image") return undefined;
  const mime = str(block.mimeType) ?? str(block.mime_type);
  const data = str(block.data) ?? (isObj(block.source) ? str(block.source.data) : undefined);
  if (!mime || !data) return undefined;
  const salvaged = parseSalvagedBase64(data);
  const bytes = salvaged ? Math.floor((salvaged.length * 3) / 4) : imageBytes(data);
  if (salvaged && env.full) return undefined;
  if (!env.full && (salvaged || `data:${mime};base64,${data}`.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX)) return omittedImage(mime, bytes);
  return `data:${mime};base64,${data}`;
};

const userContent = (content: unknown, env: ImageEnv): { text: string; images: string[] } => {
  const text = piContentText(content);
  const images: string[] = [];
  if (Array.isArray(content)) for (const b of content) {
    const src = imageDataUrlOf(b, env);
    if (src) images.push(src);
  }
  return { text, images };
};

const imageBlockOf = (base64: string, mime: string, env: ImageEnv) => {
  const salvaged = parseSalvagedBase64(base64);
  const bytes = salvaged ? Math.floor((salvaged.length * 3) / 4) : imageBytes(base64);
  return !env.full && (salvaged || base64.length > MEDIA_INLINE_MAX)
    ? { type: "image", source: { type: "omitted", media_type: mime, bytes } }
    : { type: "image", source: { type: "base64", media_type: mime, data: base64 } };
};

/** Tool result content as a string (text only, whitespace preserved) or an array with image blocks (read through media). */
function toolResultOutput(content: unknown, env: ImageEnv): unknown {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  const hasImage = content.some((b) => isObj(b) && b.type === "image");
  if (!hasImage) return content.map((b) => (isObj(b) && typeof b.text === "string" ? b.text : "")).join("");
  const out: unknown[] = [];
  for (const b of content) {
    if (!isObj(b)) continue;
    if (b.type === "image") {
      const mime = str(b.mimeType) ?? str(b.mime_type);
      const data = str(b.data);
      if (mime && data) out.push(imageBlockOf(data, mime, env));
      continue;
    }
    if (typeof b.text === "string" && b.text) out.push({ type: "text", text: b.text });
  }
  return out;
}

/** ContextUsage from one Pi assistant usage object and the model's context window. */
export function piUsageContext(usage: unknown, window: number | undefined): ContextUsage | undefined {
  if (!isObj(usage) || !window || window <= 0) return undefined;
  const input = num(usage.input);
  const output = num(usage.output);
  const cached = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  const reasoning = num(usage.reasoning);
  const total = num(usage.totalTokens) ?? (input ?? 0) + (output ?? 0) + (cached ?? 0) + (cacheWrite ?? 0);
  if (total <= 0) return undefined;
  const used = Math.min(Math.round(total), Math.round(window));
  const breakdown: ContextTokenBreakdown = {
    ...(input !== undefined && { inputTokens: input }),
    ...(output !== undefined && { outputTokens: output }),
    ...(cached !== undefined && { cachedInputTokens: cached }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
  const maxTokens = Math.round(window);
  return {
    totalTokens: used,
    maxTokens,
    percentage: Math.round((used / maxTokens) * 100),
    categories: [
      { name: "Used", tokens: used, kind: "used" },
      { name: "Free", tokens: Math.max(0, maxTokens - used), kind: "free" },
    ],
    ...(Object.keys(breakdown).length > 0 && { breakdown }),
  };
}

type CallState = { tool: string; input?: unknown; done?: boolean };
const COMPLETED_CALLS_MAX = 2048;

/** Converts one session's active-branch entries into parts, in file order, with Pi-specific filtering and dedupe. */
class PiConverter {
  promptTitle: string | undefined;
  customTitle: string | undefined;
  private readonly calls = new Map<string, CallState>();
  private readonly completedOrder: string[] = [];
  private lastUsage: { usage: unknown; provider?: string; model?: string } | undefined;
  private readonly env: ImageEnv;

  constructor(private readonly sink: Sink, fullMedia = false) {
    this.env = { full: fullMedia };
  }

  private emit(part: Part) {
    this.sink.add(this.env.full ? part : compactMedia(part));
  }

  /** Drops the full tool input after a tool_result was converted and keeps only a bounded completed-call dedupe record. */
  private markCompleted(callId: string, state: CallState) {
    const first = this.calls.get(callId)?.done !== true;
    const next: CallState = { ...state, done: true };
    delete next.input;
    this.calls.set(callId, next);
    if (!first) return;
    this.completedOrder.push(callId);
    while (this.completedOrder.length > COMPLETED_CALLS_MAX) {
      const old = this.completedOrder.shift()!;
      if (this.calls.get(old)?.done) this.calls.delete(old);
    }
  }

  addEntry(entry: unknown) {
    if (!isObj(entry)) return;
    const type = str(entry.type);
    const entryId = str(entry.id) ?? "entry";
    if (type === "message") {
      this.message(entry.message, entryId);
      return;
    }
    if (type === "session_info") {
      if (typeof entry.name === "string") {
        const name = entry.name.trim();
        this.customTitle = name || undefined;
      }
      return;
    }
    if (type === "compaction") {
      const summary = str(entry.summary);
      this.emit({ type: "compaction", id: entryId, ...(summary && summary.trim() ? { summary: summary.trim().slice(0, 4000) } : {}) });
      return;
    }
  }

  private message(msg: unknown, entryId: string) {
    if (!isObj(msg)) return;
    const role = str(msg.role);
    if (role === "user") {
      const { text: raw, images } = userContent(msg.content, this.env);
      const text = stripInjectedBlocks(raw, INJECTED_BLOCKS);
      if (!text && !images.length) return;
      this.emit({ type: "user_text", id: entryId, text, images, ...(text && NOT_PROMPT.test(text) ? { command: true as const } : {}) });
      if (this.promptTitle === undefined) {
        const title = piTitleFromText(text);
        if (title !== undefined) this.promptTitle = title;
      }
      return;
    }
    if (role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      content.forEach((block, i) => {
        if (!isObj(block)) return;
        if (block.type === "text") {
          const text = str(block.text);
          if (text) this.emit({ type: "assistant_text", id: `${entryId}:t${i}`, text, streaming: false });
          return;
        }
        if (block.type === "thinking") {
          const text = str(block.thinking) ?? str(block.text);
          if (text) this.emit({ type: "thinking", id: `${entryId}:h${i}`, text, streaming: false });
          return;
        }
        if (block.type === "toolCall") {
          const callId = str(block.id) ?? `${entryId}:c${i}`;
          const tool = piToolName(block.name);
          const input = piToolInput(block.name, block.arguments);
          this.calls.set(callId, { tool, input });
          this.emit({ type: "tool_call", id: callId, toolUseId: callId, tool, input, status: "running" });
        }
      });
      if (isObj(msg.usage)) this.lastUsage = { usage: msg.usage, provider: str(msg.provider), model: str(msg.model) };
      const stop = str(msg.stopReason);
      if (stop === "error") {
        const text = str(msg.errorMessage)?.trim() || "Assistant error";
        this.emit({ type: "notice", id: `${entryId}:error`, level: "warning", text });
      } else if (stop === "aborted") {
        this.emit({ type: "turn_interrupted", id: `${entryId}:interrupted` });
      }
      return;
    }
    if (role === "toolResult") {
      const callId = str(msg.toolCallId) ?? `${entryId}:result`;
      const call = this.calls.get(callId);
      const tool = call?.tool ?? piToolName(msg.toolName);
      const input = call?.input ?? {};
      const details = isObj(msg.details) ? msg.details : undefined;
      const exitCode = num(details?.exit_code);
      const isError = !!msg.isError;
      const status = isError ? "error" : "done";
      this.emit({ type: "tool_call", id: callId, toolUseId: callId, tool, input, status, ...(exitCode !== undefined && { exitCode }) });
      this.emit({ type: "tool_result", id: `${callId}:result`, toolUseId: callId, output: toolResultOutput(msg.content, this.env), isError });
      this.markCompleted(callId, { tool });
      return;
    }
    if (role === "bashExecution") {
      const command = str(msg.command) ?? "";
      const cancelled = !!msg.cancelled;
      const exitCode = num(msg.exitCode);
      const output = `${str(msg.output) ?? ""}${msg.truncated ? "\n[truncated]" : ""}`;
      const status = cancelled ? "stopped" : exitCode !== undefined && exitCode !== 0 ? "error" : "done";
      this.emit({ type: "tool_call", id: entryId, toolUseId: entryId, tool: "Bash", input: { command }, status, ...(exitCode !== undefined && { exitCode }) });
      this.emit({ type: "tool_result", id: `${entryId}:result`, toolUseId: entryId, output, isError: status === "error" });
      return;
    }
    if (role === "custom" && msg.display === true) {
      const { text, images } = userContent(msg.content, this.env);
      if (text || images.length) this.emit({ type: "assistant_text", id: entryId, text: text || "[image]", streaming: false });
    }
  }

  /** Context usage derived from the last assistant usage and the model's context window (sync config or async catalog). */
  async contextFromTranscript(windowOf?: PiModelWindowOf): Promise<ContextUsage | undefined> {
    if (!this.lastUsage) return undefined;
    const window = await windowOf?.(this.lastUsage.provider, this.lastUsage.model);
    return piUsageContext(this.lastUsage.usage, window);
  }
}

function stampOf(st: { ino: number | bigint; size: number; mtimeMs: number }) {
  return `${Number(st.ino ?? 0)}:${st.size}:${st.mtimeMs}`;
}

/** The reader's content stamp of a session file; hook leaf hints carry the stamp they were captured at. */
export const piFileStamp = (file: string): string | undefined => {
  try {
    return stampOf(statSync(file));
  } catch {
    return undefined;
  }
};

/** The header metadata of one Pi session file (`{type:"session", version, id, timestamp, cwd}`), read from line 1. */
export function piSessionHeader(file: string): { id: string; cwd?: string; createdAt?: number } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return undefined;
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    const line = nl >= 0 ? text.slice(0, nl) : text;
    const row = JSON.parse(line) as Record<string, unknown>;
    if (!row || typeof row !== "object" || row.type !== "session") return undefined;
    const id = str(row.id);
    if (!id) return undefined;
    const cwd = str(row.cwd);
    const ts = str(row.timestamp);
    const createdAt = ts ? Date.parse(ts) : undefined;
    return { id, ...(cwd && { cwd }), ...(createdAt !== undefined && Number.isFinite(createdAt) && { createdAt }) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
}

export type PiTranscriptMeta = {
  id: string;
  cwd?: string;
  createdAt?: number;
  customTitle?: string;
  firstPrompt?: string;
  promptTitle?: string;
  title: string;
};

/** Lightweight metadata of one session file: header, active-branch session_info name and first human prompt. */
export async function readPiMeta(file: string): Promise<PiTranscriptMeta | undefined> {
  let header: { id: string; cwd?: string; createdAt?: number } | undefined;
  const meta = new Map<string, { parentId?: string; kind?: string; text?: string; name?: string }>();
  let leaf: string | undefined;
  try {
    await streamJsonl(
      file,
      0,
      ({ row }) => {
        if (!isObj(row)) return;
        if (row.type === "session") {
          const id = str(row.id);
          if (!id) return;
          const cwd = str(row.cwd);
          const ts = str(row.timestamp);
          const createdAt = ts ? Date.parse(ts) : undefined;
          header = { id, ...(cwd && { cwd }), ...(createdAt !== undefined && Number.isFinite(createdAt) && { createdAt }) };
          return;
        }
        const id = str(row.id);
        if (!id) return;
        const parentId = str(row.parentId);
        const entry: { parentId?: string; kind?: string; text?: string; name?: string } = {};
        if (parentId !== undefined) entry.parentId = parentId;
        if (row.type === "message" && isObj(row.message) && row.message.role === "user") {
          const text = piContentText(row.message.content);
          if (text) {
            entry.kind = "user";
            entry.text = text.length > PI_FIRST_PROMPT_MAX ? `${text.slice(0, PI_FIRST_PROMPT_MAX)}…` : text;
          }
        } else if (row.type === "session_info" && typeof row.name === "string") {
          entry.kind = "info";
          entry.name = row.name.trim();
        }
        meta.set(id, entry);
        leaf = id;
      },
      { maxLineBytes: STREAM_MAX_LINE_BYTES },
    );
  } catch {
    // A missing/unreadable file or trailing garbage still yields whatever complete lines were read.
  }
  if (!header) return undefined;
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur = leaf;
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    const m = meta.get(cur);
    if (!m) break;
    chain.push(cur);
    cur = m.parentId;
  }
  chain.reverse();
  let firstPrompt: string | undefined;
  let promptTitle: string | undefined;
  let customTitle: string | undefined;
  for (const id of chain) {
    const m = meta.get(id)!;
    if (m.kind === "user" && firstPrompt === undefined && m.text) {
      const title = piTitleFromText(m.text);
      if (title !== undefined) {
        firstPrompt = m.text;
        promptTitle = title;
      }
    }
    if (m.kind === "info") customTitle = m.name || undefined;
  }
  const folder = header.cwd ? (header.cwd.split(/[\\/]/).filter(Boolean).pop() ?? header.id) : header.id;
  return {
    id: header.id,
    ...(header.cwd && { cwd: header.cwd }),
    ...(header.createdAt !== undefined && { createdAt: header.createdAt }),
    ...(customTitle && { customTitle }),
    ...(firstPrompt && { firstPrompt }),
    ...(promptTitle && { promptTitle }),
    title: customTitle ?? promptTitle ?? folder,
  };
}

/** A Pi `/tree` active-leaf hint captured by the adapter hook: valid only while `stamp` matches the session file. */
export type PiLeafHint = { leafId: string | null; stamp: string };
/** Pi model context-window lookup: precise models.json/models-store.json first, then async built-in catalog fallback. */
export type PiModelWindowOf = (provider: string | undefined, model: string | undefined) => number | undefined | Promise<number | undefined>;

export type PiTranscriptReaderOptions = {
  /** Settled extension-reported context usage (in-memory/sidecar); falls back to transcript usage when absent. */
  contextOf?: (cliSessionId: string) => ContextUsage | undefined;
  /** Pi's model window lookup (models.json/models-store.json, then Pi's --list-models catalog). */
  modelWindowOf?: PiModelWindowOf;
  /** Active-leaf hint from Pi's `session_tree` hook; ignored once the file stamp changes (a new entry is authoritative). */
  leafOf?: (ref: CliTranscriptRef) => PiLeafHint | undefined;
  /** Override the per-entry retained-parts hard byte cap (default 16 MiB). */
  windowHardMaxBytes?: number;
};

/** Sliding window of the incremental linear state: keeps residency independent of the file's total row count. */
const PI_LINEAR_WINDOW = 4096;

/** Evicts the oldest parent links once the linear window is exceeded (older branch checks rebuild from disk). */
function pruneLinearParents(parents: Map<string, string | undefined>): void {
  while (parents.size > PI_LINEAR_WINDOW) parents.delete(parents.keys().next().value!);
}

type LinearEntry = {
  /** Converter of the branch `ids` (its sink is the entry window). */
  converter: PiConverter;
  /** The retained branch ids the converter has consumed (root-to-leaf chain inside the window); an append only reuses it while it grows. */
  ids: Set<string>;
  /** Retained parent links within the window and the last id seen (the next append extends them). */
  parents: Map<string, string | undefined>;
  lastId?: string;
  /** Byte offset just after the last newline-terminated row consumed. */
  offset: number;
  ino: number;
  fingerprint: Buffer;
  canAppend: boolean;
};
type Entry = { stamp: string; leaf?: string | null; branchKey?: string; window: PartWindow; prompts: PromptIndex; sink: IndexedSink; promptTitle?: string; customTitle?: string; contextUsage?: ContextUsage; linear?: LinearEntry };

/** An opaque key naming the branch a leaf hint selects; undefined when the reader follows the file's last entry. */
const branchKeyOf = (leafOverride: string | null | undefined): string | undefined =>
  leafOverride === undefined ? undefined : leafOverride === null ? "root" : `leaf:${leafOverride}`;

/** The chain from `start` (a valid leaf override, else `leaf`) to the root; `null` selects the empty root branch. */
function chainIds(parents: Map<string, string | undefined>, leaf: string | undefined, leafOverride?: string | null): Set<string> {
  const ids = new Set<string>();
  if (leafOverride === null) return ids;
  const start = typeof leafOverride === "string" && parents.has(leafOverride) ? leafOverride : leaf;
  const seen = new Set<string>();
  let cur = start;
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    ids.add(cur);
    cur = parents.get(cur);
  }
  return ids;
}

/** Pass 1+2 from byte 0: collect parent links and the leaf (the last entry with an id), then convert the active-branch
 *  entries in file order (and, with a /tree leaf hint, the last-entry branch for the title: moving the leaf never
 *  renames the session). Two passes, whatever the leaf hint. */
async function convertBranch(file: string, sink: Sink, fullMedia: boolean, leafOverride?: string | null, maxLineBytes: number | undefined = STREAM_MAX_LINE_BYTES): Promise<PiConverter> {
  const lineOpts = maxLineBytes !== undefined ? { maxLineBytes } : {};
  const parents = new Map<string, string | undefined>();
  let lastId: string | undefined;
  try {
    await streamJsonl(
      file,
      0,
      ({ row }) => {
        if (!isObj(row)) return;
        const id = str(row.id);
        if (!id) return;
        parents.set(id, str(row.parentId));
        lastId = id;
      },
      lineOpts,
    );
  } catch {
    // Degrade to whatever complete entries were seen.
  }
  const ids = chainIds(parents, lastId, leafOverride);
  const converter = new PiConverter(sink, fullMedia);
  if (!ids.size) return converter;
  try {
    await streamJsonl(
      file,
      0,
      ({ row }) => {
        if (!isObj(row)) return;
        const id = str(row.id);
        if (!id || !ids.has(id)) return;
        converter.addEntry(row);
        if (sink.done?.()) return FILE_STOP;
      },
      lineOpts,
    );
  } catch {
    // A truncated or partial file degrades to its complete lines.
  }
  return converter;
}

export function createPiTranscriptReader(opts: PiTranscriptReaderOptions = {}): CliTranscriptReader {
  const cache = new Map<string, Entry>();
  const locks = new Map<string, Promise<void>>();
  const CACHE_MAX = 16;
  const newPartWindow = () => new PartWindow(undefined, undefined, undefined, opts.windowHardMaxBytes);

  const touch = (file: string, entry: Entry) => {
    cache.delete(file);
    cache.set(file, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  };

  const emptyEntry = (): Entry => {
    const sink = new IndexedSink(newPartWindow(), new PromptIndex());
    return { stamp: "", window: sink.window, prompts: sink.prompts, sink };
  };

  const buildEntry = async (ref: CliTranscriptRef, stamp: string, leaf: string | null | undefined): Promise<Entry> => {
    const sink = new IndexedSink(newPartWindow(), new PromptIndex());
    const converter = new PiConverter(sink, false);
    const titleConverter = leaf === undefined ? converter : new PiConverter({ add() {} }, false);
    const parents = new Map<string, string | undefined>();
    let lastId: string | undefined;
    let fh: FileHandle | undefined;
    let st: import("node:fs").Stats;
    try {
      fh = await open(ref.file, "r");
      st = await fh.stat();
    } catch {
      await fh?.close().catch(() => {});
      return emptyEntry();
    }
    try {
      // Pass 1: parent links and the leaf; the branch chains follow from them without reading the file again.
      let stats: StreamStats | undefined;
      try {
        stats = await streamJsonl(
          ref.file,
          0,
          ({ row }) => {
            if (!isObj(row)) return;
            const id = str(row.id);
            if (!id) return;
            parents.set(id, str(row.parentId));
            lastId = id;
          },
          { fh, stat: st, maxLineBytes: STREAM_MAX_LINE_BYTES },
        );
      } catch {}
      const ids = chainIds(parents, lastId, leaf);
      // A /tree leaf hint moves the visible branch only: the session title stays derived from the file's last-entry
      // branch (the same branch readPiMeta uses), so moving the leaf never renames the session.
      const titleIds = leaf === undefined ? ids : chainIds(parents, lastId, undefined);
      let converted = true;
      if (ids.size || titleIds.size) {
        // Pass 2: convert the active branch (and with a leaf hint the last-entry branch for the title) in one read.
        try {
          await streamJsonl(
            ref.file,
            0,
            ({ row, start }) => {
              if (!isObj(row)) return;
              const id = str(row.id);
              if (!id) return;
              if (ids.has(id)) {
                sink.at?.(start);
                converter.addEntry(row);
              }
              if (titleConverter !== converter && titleIds.has(id)) titleConverter.addEntry(row);
            },
            { fh, stat: st, maxLineBytes: STREAM_MAX_LINE_BYTES },
          );
        } catch {
          converted = false;
        }
      }
      // A settled extension value (memory/sidecar) wins; only read the transcript fallback when it is absent.
      const settled = opts.contextOf?.(ref.id);
      const contextUsage = settled ?? (await converter.contextFromTranscript(opts.modelWindowOf));
      const branchKey = branchKeyOf(leaf);
      let linear: LinearEntry | undefined;
      if (leaf === undefined && stats && converted) {
        const trailing = stats.trailingRow;
        const offset = trailing ? stats.end : stats.committed;
        try {
          const fingerprint = offset > 0 ? await fingerprintAt(fh, offset) : Buffer.alloc(0);
          // Only the retained window lives on the cached entry; the full branch ids served the conversion above.
          pruneLinearParents(parents);
          linear = { converter, ids: chainIds(parents, lastId, undefined), parents, ...(lastId !== undefined && { lastId }), offset, ino: stats.ino, fingerprint, canAppend: !trailing };
        } catch {}
      }
      return {
        stamp,
        ...(leaf !== undefined && { leaf }),
        ...(branchKey !== undefined && { branchKey }),
        window: sink.window,
        prompts: sink.prompts,
        sink,
        ...(titleConverter.promptTitle !== undefined && { promptTitle: titleConverter.promptTitle }),
        ...(titleConverter.customTitle !== undefined && { customTitle: titleConverter.customTitle }),
        ...(contextUsage !== undefined && { contextUsage }),
        ...(linear && { linear }),
      };
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  /** Applies only rows appended after the cached offset, while the last-entry branch still contains the cached branch
   *  (an ordinary append growing it). False on a rewrite, a branch switch or an unappendable file: the caller rebuilds. */
  const appendToEntry = async (entry: Entry, ref: CliTranscriptRef): Promise<boolean> => {
    const state = entry.linear;
    if (!state?.canAppend) return false;
    let fh: FileHandle | undefined;
    try {
      fh = await open(ref.file, "r");
      const st = await fh.stat();
      const ino = Number(st.ino ?? 0);
      if (state.ino !== 0 && ino !== 0 && ino !== state.ino) return false;
      if (st.size < state.offset) return false;
      if (state.offset > 0) {
        const fp = await fingerprintAt(fh, state.offset);
        if (!fp.equals(state.fingerprint)) return false;
      }
      if (st.size === state.offset) {
        entry.stamp = stampOf(st);
        return true;
      }
      // Pass 1: the appended rows' links (the cached parents stay untouched until this pass succeeded).
      const added: [string, string | undefined][] = [];
      const seenNew = new Set<string>();
      let lastId = state.lastId;
      let stats: StreamStats;
      try {
        stats = await streamJsonl(
          ref.file,
          state.offset,
          ({ row }) => {
            if (!isObj(row)) return;
            const id = str(row.id);
            if (!id) return;
            if (state.parents.has(id) || seenNew.has(id)) throw new Error("duplicate entry id");
            seenNew.add(id);
            added.push([id, str(row.parentId)]);
            lastId = id;
          },
          { fh, stat: st, maxLineBytes: STREAM_MAX_LINE_BYTES },
        );
      } catch {
        return false;
      }
      // Verify branch growth against the cached branch window without mutating the entry on a rebuild path.
      const merged = new Map(state.parents);
      for (const [id, parent] of added) merged.set(id, parent);
      const ids = chainIds(merged, lastId, undefined);
      // Only an append that keeps the whole cached branch window reuses its converter/window (a branch switch rebuilds).
      let grows = ids.size >= state.ids.size;
      if (grows) {
        for (const id of state.ids) {
          if (!ids.has(id)) {
            grows = false;
            break;
          }
        }
      }
      if (!grows) return false;
      for (const [id, parent] of added) state.parents.set(id, parent);
      pruneLinearParents(state.parents);
      // Pass 2: convert the just-appended rows on the branch (cached ids were converted before).
      try {
        await streamJsonl(
          ref.file,
          state.offset,
          ({ row, start }) => {
            if (!isObj(row)) return;
            const id = str(row.id);
            if (!id || !ids.has(id)) return;
            entry.sink.at?.(start);
            state.converter.addEntry(row);
          },
          { fh, stat: st, maxLineBytes: STREAM_MAX_LINE_BYTES },
        );
      } catch {
        state.canAppend = false;
        return false;
      }
      state.ids = chainIds(state.parents, lastId, undefined);
      state.lastId = lastId;
      if (state.converter.promptTitle !== undefined) entry.promptTitle = state.converter.promptTitle;
      else delete entry.promptTitle;
      if (state.converter.customTitle !== undefined) entry.customTitle = state.converter.customTitle;
      else delete entry.customTitle;
      const settled = opts.contextOf?.(ref.id);
      const contextUsage = settled ?? (await state.converter.contextFromTranscript(opts.modelWindowOf));
      if (contextUsage !== undefined) entry.contextUsage = contextUsage;
      else delete entry.contextUsage;
      entry.stamp = stampOf(st);
      if (stats.trailingRow) {
        state.offset = stats.end;
        state.canAppend = false;
      } else {
        state.offset = stats.committed;
        state.fingerprint = stats.committed > 0 ? await fingerprintAt(fh, stats.committed) : Buffer.alloc(0);
      }
      return true;
    } catch {
      return false;
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  /** The hint's leaf only while its stamp still matches the current file; a changed file makes new entries authoritative. */
  const leafFor = (ref: CliTranscriptRef, stamp?: string): string | null | undefined => {
    const hint = opts.leafOf?.(ref);
    if (!hint) return undefined;
    let current = stamp;
    if (current === undefined) {
      try {
        current = stampOf(statSync(ref.file));
      } catch {
        return undefined;
      }
    }
    return hint.stamp === current ? hint.leafId : undefined;
  };

  const loadNow = async (ref: CliTranscriptRef): Promise<Entry> => {
    let st: import("node:fs").Stats;
    try {
      st = statSync(ref.file);
    } catch {
      cache.delete(ref.file);
      return emptyEntry();
    }
    const stamp = stampOf(st);
    const leaf = leafFor(ref, stamp);
    const hit = cache.get(ref.file);
    if (hit && hit.leaf === leaf && (hit.stamp === stamp || (await appendToEntry(hit, ref)))) {
      touch(ref.file, hit);
      return hit;
    }
    const entry = await buildEntry(ref, stamp, leaf);
    if (entry.stamp) touch(ref.file, entry);
    return entry;
  };

  const load = (ref: CliTranscriptRef): Promise<Entry> => {
    const prev = locks.get(ref.file) ?? Promise.resolve();
    const run = prev.then(() => loadNow(ref));
    const settled = run.then(
      () => {},
      () => {},
    );
    locks.set(ref.file, settled);
    return run.finally(() => {
      if (locks.get(ref.file) === settled) locks.delete(ref.file);
    });
  };

  const titleOf = (entry: Entry): string | undefined => entry.customTitle ?? entry.promptTitle;
  const contextOfEntry = (ref: CliTranscriptRef, entry: Entry): ContextUsage | undefined => opts.contextOf?.(ref.id) ?? entry.contextUsage;

  const targetPage = async (ref: CliTranscriptRef, before: string | undefined, limit: number): Promise<{ parts: Part[]; older?: string } | undefined> => {
    const target = new TargetParts(before, limit);
    await convertBranch(ref.file, target, false, leafFor(ref));
    return target.result();
  };

  type ForwardOpts = { wait?: { id: string; include: boolean }; limit: number; skip?: number };
  type ForwardResult = { parts: Part[]; newer: boolean; firstId?: string; sawBefore: boolean };

  const rangeForward = async (ref: CliTranscriptRef, offset: number, ids: Set<string>, o: ForwardOpts): Promise<ForwardResult | undefined> => {
    const collector = new ForwardParts(o);
    const converter = new PiConverter(collector, false);
    try {
      await streamJsonl(
        ref.file,
        offset,
        ({ row }) => {
          if (!isObj(row)) return;
          const id = str(row.id);
          if (!id || !ids.has(id)) return;
          converter.addEntry(row);
          if (collector.done()) return FILE_STOP;
        },
        { maxLineBytes: STREAM_MAX_LINE_BYTES },
      );
    } catch {
      return undefined;
    }
    const r = collector.result();
    return r ? { ...r, firstId: collector.firstId, sawBefore: false } : undefined;
  };

  const fileForwardPage = async (ref: CliTranscriptRef, o: ForwardOpts): Promise<ForwardResult | undefined> => {
    const collector = new ForwardParts(o);
    try {
      await convertBranch(ref.file, collector, false, leafFor(ref));
    } catch {
      return undefined;
    }
    const r = collector.result();
    return r ? { ...r, sawBefore: collector.sawBeforeTarget } : undefined;
  };

  const page = async (ref: CliTranscriptRef, o: { before?: string; anchor?: string; after?: string; limit?: number } = {}): Promise<TuiTranscriptResult> => {
    const limit = o.limit ?? TUI_TRANSCRIPT_PARTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > TUI_TRANSCRIPT_PARTS_MAX) throw badRequest(`limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}`);
    if (o.before !== undefined && typeof o.before !== "string") throw badRequest("before must be a part id");
    if (o.anchor !== undefined && typeof o.anchor !== "string") throw badRequest("anchor must be a part id");
    if (o.after !== undefined && typeof o.after !== "string") throw badRequest("after must be a cursor");
    if ([o.before, o.anchor, o.after].filter((v) => v !== undefined).length > 1) throw badRequest("only one of before, anchor, after");
    const entry = await load(ref);
    const title = titleOf(entry);
    const contextUsage = contextOfEntry(ref, entry);
    const withTitle = (r: { parts: Part[]; older?: string; newer?: string }): TuiTranscriptResult => ({
      ...r,
      transcriptId: ref.id,
      ...(entry.branchKey !== undefined && { branchKey: entry.branchKey }),
      ...(title !== undefined ? { title } : {}),
      ...(contextUsage !== undefined && { contextUsage }),
    });
    if (o.anchor !== undefined) {
      const cached = windowForward(entry.window, { anchor: o.anchor }, limit);
      if (cached) {
        const parts = trimPage(cached.parts);
        const newer = cached.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
        return withTitle({ parts, ...(cached.older !== undefined && { older: cached.older }), ...(newer !== undefined && { newer }) });
      }
      const anchor = entry.prompts.get(o.anchor);
      if (anchor?.offset !== undefined && entry.linear) {
        const res = await rangeForward(ref, anchor.offset, entry.linear.ids, { wait: { id: o.anchor, include: true }, limit });
        if (res && res.firstId === o.anchor) {
          const parts = trimPage(res.parts);
          const newer = res.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id, anchor: o.anchor, offset: anchor.offset, skip: res.parts.length }) : undefined;
          return withTitle({ parts, ...(anchor.offset > 0 && { older: o.anchor }), ...(newer !== undefined && { newer }) });
        }
      }
      const full = await fileForwardPage(ref, { wait: { id: o.anchor, include: true }, limit });
      if (!full) throw badRequest(`unknown anchor: ${o.anchor}`);
      const parts = trimPage(full.parts);
      const newer = full.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
      return withTitle({ parts, ...(full.sawBefore && { older: o.anchor }), ...(newer !== undefined && { newer }) });
    }
    if (o.after !== undefined) {
      const cur = decodeNewerCursor(o.after);
      if (!cur) throw badRequest("bad transcript cursor");
      const cached = windowForward(entry.window, { after: cur.id }, limit);
      if (cached) {
        const parts = trimPage(cached.parts);
        const newer = cached.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
        return withTitle({ parts, ...(newer !== undefined && { newer }) });
      }
      if (entry.linear && cur.anchor !== undefined && cur.offset !== undefined && cur.skip !== undefined) {
        const anchor = entry.prompts.get(cur.anchor);
        if (anchor?.offset === cur.offset) {
          const res = await rangeForward(ref, cur.offset, entry.linear.ids, { wait: { id: cur.anchor, include: true }, limit, skip: cur.skip });
          if (res && res.firstId === cur.anchor) {
            const parts = trimPage(res.parts);
            const newer = res.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id, anchor: cur.anchor, offset: cur.offset, skip: cur.skip + res.parts.length }) : undefined;
            return withTitle({ parts, ...(newer !== undefined && { newer }) });
          }
        }
      }
      const full = await fileForwardPage(ref, { wait: { id: cur.id, include: false }, limit });
      if (!full) throw badRequest(`unknown part id: ${cur.id}`);
      const parts = trimPage(full.parts);
      const newer = full.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
      return withTitle({ parts, ...(newer !== undefined && { newer }) });
    }
    if (!entry.stamp && o.before !== undefined) throw badRequest(`unknown part id: ${o.before}`);
    const cached = windowPage(entry.window, o.before, limit);
    if (cached) return withTitle({ ...cached, parts: trimPage(cached.parts) });
    const full = await targetPage(ref, o.before, limit);
    if (!full) throw badRequest(`unknown part id: ${o.before}`);
    return withTitle({ ...full, parts: trimPage(full.parts) });
  };

  const findFullPart = async (ref: CliTranscriptRef, partId: string): Promise<Part | undefined> => {
    let found: Part | undefined;
    const sink: Sink = {
      add(part) {
        if (part.id === partId) found = part;
      },
    };
    await convertBranch(ref.file, sink, true, leafFor(ref), Number.POSITIVE_INFINITY);
    return found;
  };

  const media = async (ref: CliTranscriptRef, partId: string, index: number): Promise<CliTranscriptMedia | undefined> => {
    if (typeof partId !== "string" || !partId || typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
    const entry = await load(ref);
    let part = entry.window.get(partId);
    const omitted =
      part?.type === "user_text"
        ? part.images[index] !== undefined && parseOmitted(part.images[index]!) !== undefined
        : part?.type === "tool_result" && Array.isArray(part.output)
          ? (part.output[index] as { source?: { type?: unknown } } | undefined)?.source?.type === "omitted"
          : false;
    if (!part || omitted) {
      const full = await findFullPart(ref, partId);
      if (full) part = full;
    }
    if (!part) return undefined;
    if (part.type === "user_text") {
      const src = part.images[index];
      const data = src ? dataUrlOf(src) : undefined;
      return data ? { mime: data.mediaType, base64: data.base64 } : undefined;
    }
    if (part.type === "tool_result" && Array.isArray(part.output)) {
      const block = part.output[index] as { type?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } } | undefined;
      if (block?.type !== "image" || block.source?.type !== "base64") return undefined;
      if (typeof block.source.media_type !== "string" || typeof block.source.data !== "string") return undefined;
      return { mime: block.source.media_type, base64: block.source.data };
    }
    return undefined;
  };

  return {
    page,
    prompts: async (ref, known) => {
      const entry = await load(ref);
      return entry.prompts.delta(known, { transcriptId: ref.id, ...(entry.branchKey !== undefined && { branchKey: entry.branchKey }) });
    },
    context: async (ref) => contextOfEntry(ref, await load(ref)),
    media,
    title: async (ref) => titleOf(await load(ref)),
    drop: (file) => {
      if (file === undefined) cache.clear();
      else cache.delete(file);
    },
  };
}

/** Parses one human-readable token count from Pi's `--list-models` table (`200K`, `1M`, `1.0M`; 1000-based) or a raw integer. */
export function parsePiTokenCount(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([KkMm]?)$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = m[2]?.toLowerCase();
  const value = Math.round(n * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1));
  return value > 0 ? value : undefined;
}

/** Parses the `provider model context max-out thinking images` table printed by `pi --offline --list-models`. */
export function parsePiListModels(output: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 3) continue;
    const [provider, model, context] = cols;
    if (!provider || !model) continue;
    if (provider.toLowerCase() === "provider" && model.toLowerCase() === "model") continue;
    const window = parsePiTokenCount(context!);
    if (window === undefined) continue;
    out.set(`${provider}/${model}`, window);
  }
  return out;
}

/** Reads a Pi model context window map from `models.json` and `models-store.json` (provider/id -> contextWindow). */
export function readPiModelWindows(files: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (!isObj(raw)) continue;
    const providers = isObj(raw.providers) ? raw.providers : raw;
    for (const [provider, pv] of Object.entries(providers)) {
      if (!isObj(pv) || !Array.isArray(pv.models)) continue;
      for (const m of pv.models) {
        if (!isObj(m)) continue;
        const id = str(m.id);
        const window = num(m.contextWindow);
        if (!id || !window || window <= 0) continue;
        const p = str(m.provider) ?? provider;
        out.set(`${p}/${id}`, window);
        if (!out.has(`${provider}/${id}`)) out.set(`${provider}/${id}`, window);
      }
    }
  }
  return out;
}
