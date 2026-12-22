// The read-only Pi session reader (ADR-0014, docs/terminal-first/pi-cli-spike.md; C5): its own parser over Pi's v3
// session JSONL (`<agent-dir>/sessions/--<encoded-cwd>--/<ts>_<id>.jsonl` or a flat configured sessionDir). Pi stores
// entries as an `id`/`parentId` tree; the active branch is the path from the cached `/tree` leaf (a stamped in-memory
// hint, ignored once a new entry changes the file) or the last entry in the file to a root. The reader
// only stats and reads: it never writes, renames, migrates or deletes a session file. Records map onto the shared Part
// model — user/assistant text and thinking, tool calls/results (exiting codes from tool details), assistant errors and
// aborts, compactions, inline base64 prompt images through the shared media seam and context usage from the latest
// assistant usage plus Pi's model window configuration. Title precedence is session_info name, then first human prompt.
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import {
  MEDIA_INLINE_MAX,
  omitMedia,
  omittedImage,
  parseOmitted,
  TUI_TRANSCRIPT_IMAGE_BUDGET,
  TUI_TRANSCRIPT_IMAGE_INLINE_MAX,
  TUI_TRANSCRIPT_PARTS,
  TUI_TRANSCRIPT_PARTS_MAX,
  type ContextTokenBreakdown,
  type ContextUsage,
  type Part,
  type TuiTranscriptResult,
} from "@claude-ui/protocol";
import type { CliTranscriptMedia, CliTranscriptReader, CliTranscriptRef } from "./cli/adapter.ts";
import { streamJsonl } from "./tui-hooks/transcript-stream.ts";
import { isObj } from "./pi-util.ts";

const TITLE_MAX = 80;
/** Cap of the first-prompt excerpt the session list and title fallback carry. */
export const PI_FIRST_PROMPT_MAX = 500;
/** Transcript user text that is not a human prompt (a slash command, an injected block, an interrupt notice). */
const NOT_PROMPT = /^(\/|<|\[Request interrupted)/;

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
  const bytes = imageBytes(data);
  if (!env.full && `data:${mime};base64,${data}`.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX) return omittedImage(mime, bytes);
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

const imageBlockOf = (base64: string, mime: string, env: ImageEnv) =>
  !env.full && base64.length > MEDIA_INLINE_MAX
    ? { type: "image", source: { type: "omitted", media_type: mime, bytes: imageBytes(base64) } }
    : { type: "image", source: { type: "base64", media_type: mime, data: base64 } };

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

const dataUrlOf = (src: string) => {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(src);
  return m ? { mediaType: m[1]!, base64: m[2]!, bytes: imageBytes(m[2]!) } : undefined;
};

function mapUserImages(part: Part, map: (src: string, data: { mediaType: string; base64: string; bytes: number } | undefined) => string): Part {
  if (part.type === "tool_result") return omitMedia(part);
  if (part.type !== "user_text" || !part.images.length) return part;
  let changed = false;
  const images = part.images.map((src) => {
    const next = map(src, dataUrlOf(src));
    if (next !== src) changed = true;
    return next;
  });
  return changed ? { ...part, images } : part;
}

function compactMedia(part: Part): Part {
  return mapUserImages(part, (src, data) => (src.length <= TUI_TRANSCRIPT_IMAGE_INLINE_MAX || !data ? src : omittedImage(data.mediaType, data.bytes)));
}

function trimPage(parts: Part[]): Part[] {
  let budget = TUI_TRANSCRIPT_IMAGE_BUDGET;
  return parts.map((part) =>
    mapUserImages(part, (src, data) => {
      if (!data) return src;
      if (src.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX || src.length > budget) return omittedImage(data.mediaType, data.bytes);
      budget -= src.length;
      return src;
    }),
  );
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

/** Parts deduped by id, keeping the first position but the last value (a later record updates a tool call). */
class PartWindow {
  parts: Part[] = [];
  private index = new Map<string, number>();
  private seen = new Set<string>();
  private bytes = 0;
  dropped = 0;
  private readonly maxParts: number;
  private readonly maxBytes: number;
  private readonly minParts: number;

  constructor(maxParts = 2000, maxBytes = 2 * 1024 * 1024, minParts = TUI_TRANSCRIPT_PARTS_MAX) {
    this.maxParts = maxParts;
    this.maxBytes = maxBytes;
    this.minParts = minParts;
  }

  add(part: Part) {
    const i = this.index.get(part.id);
    if (i !== undefined) {
      const old = this.parts[i]!;
      this.bytes += partBytes(part) - partBytes(old);
      this.parts[i] = part;
      this.trim();
      return;
    }
    if (this.seen.has(part.id)) return;
    this.seen.add(part.id);
    this.index.set(part.id, this.parts.length);
    this.parts.push(part);
    this.bytes += partBytes(part);
    this.trim();
  }

  private trim() {
    while (this.parts.length > this.maxParts || (this.bytes > this.maxBytes && this.parts.length > this.minParts)) {
      if (this.parts.length <= this.minParts) break;
      let drop = Math.max(0, this.parts.length - this.maxParts);
      if (this.bytes > this.maxBytes) drop = Math.max(drop, Math.ceil(this.parts.length * 0.25));
      drop = Math.min(drop, this.parts.length - this.minParts);
      if (drop <= 0) break;
      const removed = this.parts.splice(0, drop);
      for (const r of removed) this.bytes -= partBytes(r);
      this.dropped += removed.length;
      this.index = new Map();
      for (let i = 0; i < this.parts.length; i++) this.index.set(this.parts[i]!.id, i);
    }
  }

  indexOf(id: string): number {
    return this.index.get(id) ?? -1;
  }

  get(id: string): Part | undefined {
    const i = this.index.get(id);
    return i === undefined ? undefined : this.parts[i];
  }
}

function valueBytes(v: unknown, depth = 0): number {
  if (typeof v === "string") return v.length;
  if (typeof v === "number" || typeof v === "boolean") return 8;
  if (!v || typeof v !== "object" || depth > 4) return 0;
  if (Array.isArray(v)) return v.reduce<number>((n, x) => n + valueBytes(x, depth + 1), 0);
  return Object.values(v as Record<string, unknown>).reduce<number>((n, x) => n + valueBytes(x, depth + 1), 0);
}

function partBytes(part: Part): number {
  switch (part.type) {
    case "user_text":
      return part.text.length + part.images.reduce((n, s) => n + s.length, 0) + 64;
    case "assistant_text":
      return part.text.length + 64;
    case "tool_result":
      return 128 + valueBytes(part.output);
    case "tool_call":
      return 192 + valueBytes(part.input);
    default:
      return 256;
  }
}

type Sink = { add(part: Part): void };
type CallState = { tool: string; input: unknown };

/** Converts one session's active-branch entries into parts, in file order, with Pi-specific filtering and dedupe. */
class PiConverter {
  promptTitle: string | undefined;
  customTitle: string | undefined;
  private readonly calls = new Map<string, CallState>();
  private lastUsage: { usage: unknown; provider?: string; model?: string } | undefined;
  private readonly env: ImageEnv;

  constructor(private readonly sink: Sink, fullMedia = false) {
    this.env = { full: fullMedia };
  }

  private emit(part: Part) {
    this.sink.add(this.env.full ? part : compactMedia(part));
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
      const { text, images } = userContent(msg.content, this.env);
      if (!text && !images.length) return;
      this.emit({ type: "user_text", id: entryId, text, images });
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
      this.calls.set(callId, { tool, input });
      this.emit({ type: "tool_call", id: callId, toolUseId: callId, tool, input, status, ...(exitCode !== undefined && { exitCode }) });
      this.emit({ type: "tool_result", id: `${callId}:result`, toolUseId: callId, output: toolResultOutput(msg.content, this.env), isError });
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

class TargetParts implements Sink {
  private seen = new Set<string>();
  private ring: Part[] = [];
  private ringIndex = new Map<string, number>();
  private count = 0;
  private found = false;
  private at = 0;
  constructor(
    private readonly before: string | undefined,
    private readonly limit: number,
  ) {}
  add(part: Part) {
    if (!this.found) {
      if (this.seen.has(part.id)) {
        const i = this.ringIndex.get(part.id);
        if (i !== undefined) this.ring[i] = part;
        return;
      }
      this.seen.add(part.id);
      if (part.id === this.before) {
        this.found = true;
        this.at = this.count;
        return;
      }
      this.count++;
      this.ringIndex.set(part.id, this.ring.length);
      this.ring.push(part);
      if (this.ring.length > this.limit) {
        this.ring.shift();
        this.ringIndex = new Map();
        for (let i = 0; i < this.ring.length; i++) this.ringIndex.set(this.ring[i]!.id, i);
      }
      return;
    }
    const i = this.ringIndex.get(part.id);
    if (i !== undefined) this.ring[i] = part;
  }
  result(): { parts: Part[]; older?: string } | undefined {
    if (this.before !== undefined) {
      if (!this.found) return undefined;
      const parts = this.ring;
      const start = this.at - parts.length;
      return { parts, ...(start > 0 && parts.length ? { older: parts[0]!.id } : {}) };
    }
    const parts = this.ring;
    const start = this.count - parts.length;
    return { parts, ...(start > 0 && parts.length ? { older: parts[0]!.id } : {}) };
  }
}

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
    await streamJsonl(file, 0, ({ row }) => {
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
    });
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
};

type Entry = { stamp: string; leaf?: string | null; branchKey?: string; window: PartWindow; promptTitle?: string; customTitle?: string; contextUsage?: ContextUsage };
type BranchResult = { ids: Set<string>; leaf?: string };

/** An opaque key naming the branch a leaf hint selects; undefined when the reader follows the file's last entry. */
const branchKeyOf = (leafOverride: string | null | undefined): string | undefined =>
  leafOverride === undefined ? undefined : leafOverride === null ? "root" : `leaf:${leafOverride}`;

/** Pass 1: collect parent links and the leaf (the last entry with an id); a valid leaf override selects its chain. */
async function branchOf(file: string, leafOverride?: string | null): Promise<BranchResult> {
  const parents = new Map<string, string | undefined>();
  let leaf: string | undefined;
  try {
    await streamJsonl(file, 0, ({ row }) => {
      if (!isObj(row)) return;
      const id = str(row.id);
      if (!id) return;
      parents.set(id, str(row.parentId));
      leaf = id;
    });
  } catch {
    // Degrade to whatever complete entries were seen.
  }
  const ids = new Set<string>();
  if (leafOverride === null) return { ids, ...(leaf !== undefined && { leaf }) };
  const start = typeof leafOverride === "string" && parents.has(leafOverride) ? leafOverride : leaf;
  const seen = new Set<string>();
  let cur = start;
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    ids.add(cur);
    cur = parents.get(cur);
  }
  return { ids, ...(leaf !== undefined && { leaf }) };
}

/** Pass 2: convert only the active-branch entries, in file order. */
async function convertBranch(file: string, sink: Sink, fullMedia: boolean, leafOverride?: string | null): Promise<PiConverter> {
  const { ids } = await branchOf(file, leafOverride);
  const converter = new PiConverter(sink, fullMedia);
  if (!ids.size) return converter;
  try {
    await streamJsonl(file, 0, ({ row }) => {
      if (!isObj(row)) return;
      const id = str(row.id);
      if (!id || !ids.has(id)) return;
      converter.addEntry(row);
    });
  } catch {
    // A truncated or partial file degrades to its complete lines.
  }
  return converter;
}

export function createPiTranscriptReader(opts: PiTranscriptReaderOptions = {}): CliTranscriptReader {
  const cache = new Map<string, Entry>();
  const locks = new Map<string, Promise<void>>();
  const CACHE_MAX = 16;

  const touch = (file: string, entry: Entry) => {
    cache.delete(file);
    cache.set(file, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  };

  const buildEntry = async (ref: CliTranscriptRef, stamp: string, leaf: string | null | undefined): Promise<Entry> => {
    const window = new PartWindow();
    const converter = await convertBranch(ref.file, window, false, leaf);
    // A /tree leaf hint moves the visible branch only: the session title stays derived from the file's last-entry
    // branch (the same branch readPiMeta uses), so moving the leaf never renames the session.
    const titleConverter =
      leaf === undefined
        ? converter
        : await convertBranch(ref.file, { add() {} }, false, undefined);
    // A settled extension value (memory/sidecar) wins; only read the transcript fallback when it is absent.
    const settled = opts.contextOf?.(ref.id);
    const contextUsage = settled ?? (await converter.contextFromTranscript(opts.modelWindowOf));
    const branchKey = branchKeyOf(leaf);
    return {
      stamp,
      ...(leaf !== undefined && { leaf }),
      ...(branchKey !== undefined && { branchKey }),
      window,
      ...(titleConverter.promptTitle !== undefined && { promptTitle: titleConverter.promptTitle }),
      ...(titleConverter.customTitle !== undefined && { customTitle: titleConverter.customTitle }),
      ...(contextUsage !== undefined && { contextUsage }),
    };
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
      return { stamp: "", window: new PartWindow() };
    }
    const stamp = stampOf(st);
    const leaf = leafFor(ref, stamp);
    const hit = cache.get(ref.file);
    if (hit && hit.stamp === stamp && hit.leaf === leaf) {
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

  const page = async (ref: CliTranscriptRef, o: { before?: string; limit?: number } = {}): Promise<TuiTranscriptResult> => {
    const limit = o.limit ?? TUI_TRANSCRIPT_PARTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > TUI_TRANSCRIPT_PARTS_MAX) throw badRequest(`limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}`);
    if (o.before !== undefined && typeof o.before !== "string") throw badRequest("before must be a part id");
    const entry = await load(ref);
    const title = titleOf(entry);
    const contextUsage = contextOfEntry(ref, entry);
    const withTitle = (r: { parts: Part[]; older?: string }): TuiTranscriptResult => ({
      ...r,
      transcriptId: ref.id,
      ...(entry.branchKey !== undefined && { branchKey: entry.branchKey }),
      ...(title !== undefined ? { title } : {}),
      ...(contextUsage !== undefined && { contextUsage }),
    });
    if (!entry.stamp && o.before !== undefined) throw badRequest(`unknown part id: ${o.before}`);
    const w = entry.window;
    if (o.before === undefined) {
      const end = w.parts.length;
      const start = Math.max(0, end - limit);
      const sliced = w.parts.slice(start, end);
      if (!sliced.length) return withTitle({ parts: [] });
      const older = start > 0 || w.dropped > 0 ? sliced[0]!.id : undefined;
      return withTitle({ ...(older !== undefined && { older }), parts: trimPage(sliced) });
    }
    const at = w.indexOf(o.before);
    if (at >= 0 && (at >= limit || w.dropped === 0)) {
      const start = Math.max(0, at - limit);
      const sliced = w.parts.slice(start, at);
      if (!sliced.length) return withTitle({ parts: [] });
      const older = start > 0 || w.dropped > 0 ? sliced[0]!.id : undefined;
      return withTitle({ ...(older !== undefined && { older }), parts: trimPage(sliced) });
    }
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
    await convertBranch(ref.file, sink, true, leafFor(ref));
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
