// The read-only Codex rollout reader (GH-53, spike §4; C5): its own parser over the Codex JSONL rollout layout
// (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl[.zst]`, plain or bounded zstd-compressed). It only stats
// and reads: it never writes, renames, migrates, decompresses in place or deletes a rollout (C5). Records map onto the
// shared Part model — clean user/assistant messages, tool
// calls/results (structured CommandExecution preferred, function_call_output fallback), task errors, turn aborts,
// compaction, subagent runs (CollabAgentToolCall + the child rollout's parts under the run's parentId), and
// `local_image`/`input_image` prompt images plus `view_image` Read-tool images through the shared media seam (GH-72).
// The file is paged by part id through a bounded cache; title precedence is session_index, then the first human prompt.
import { statSync } from "node:fs";
import { open } from "node:fs/promises";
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
import { codexImageBases, parseCodexImageDataUrl, readCodexImageData, validateCodexImage } from "./codex-images.ts";
import { isCompressedRollout, readRolloutPrefix, streamRolloutJsonl } from "./codex-jsonl.ts";
import { FILE_STOP, fingerprintAt, STREAM_MAX_LINE_BYTES, streamJsonl, type StreamStats } from "./tui-hooks/transcript-stream.ts";
import { decodeNewerCursor, encodeNewerCursor, ForwardParts, IndexedSink, PartWindow, TargetParts, windowForward, windowPage, type Sink } from "./transcript-parts.ts";
import { PromptIndex } from "./prompt-index.ts";
import { compactMedia, dataUrlOf, trimPage } from "./transcript-media.ts";

/** Title cap shared with the Claude timeline (TUI_TITLE_MAX). */
const TITLE_MAX = 80;
/** Cap of the first-prompt excerpt the session list and title fallback carry (Codex firstUserMessage). */
const FIRST_PROMPT_MAX = 500;
/** Transcript user text that is not a human prompt (a slash command, an injected block, an interrupt notice). */
const NOT_PROMPT = /^(\/|<|\[Request interrupted)/;
/** Blocks a CLI injects into a user message (skills/reminders); the Transcript and Turn navigator show only the human prompt. */
const INJECTED_BLOCKS = ["skill", "system-reminder"] as const;

/** The derived title of a user prompt, or undefined when it is not a human prompt. */
export function codexTitleFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || NOT_PROMPT.test(trimmed)) return undefined;
  const line = trimmed.split("\n")[0]!.replace(/\s+/g, " ").trim();
  return line.length > TITLE_MAX ? line.slice(0, TITLE_MAX) : line;
}

const badRequest = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The `<image name=[Image #N] path="...">` / `</image>` wrappers Codex puts around an inline prompt image. */
const IMAGE_WRAPPER_TEXT = /^\s*<\/?image(?:\s[^>]*)?>\s*$/;

/** Text of a Codex message/item content array (`{type:"text"|"Text"|"input_text"|"output_text", text}`), or a plain
 *  string. Image blocks contribute no text and Codex's `<image ...>` / `</image>` wrapper blocks are dropped. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (isObj(c) && typeof c.text === "string" && !IMAGE_WRAPPER_TEXT.test(c.text) ? c.text : ""))
    .join("")
    .trim();
}

/** How prompt/tool images are represented while converting: compact markers for cached pages, full data for media(). */
type ImageEnv = { bases: string[]; full: boolean };

const imageFromData = (data: { mime: string; base64: string; bytes: number; omitted?: boolean }, env: ImageEnv): string => {
  if (data.omitted) return env.full ? "" : omittedImage(data.mime, data.bytes);
  const url = `data:${data.mime};base64,${data.base64}`;
  if (!env.full && url.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX) return omittedImage(data.mime, data.bytes);
  return url;
};

const imageDataUrlOf = (src: unknown, env: ImageEnv): string | undefined => {
  const data = parseCodexImageDataUrl(src);
  return data ? imageFromData(data, env) : undefined;
};

const imageFromPath = (raw: unknown, env: ImageEnv): string | undefined => {
  const found = validateCodexImage(raw, env.bases);
  if (!found) return undefined;
  if (!env.full) return omittedImage(found.mime, found.size);
  const data = readCodexImageData(found);
  return data ? imageFromData(data, env) : undefined;
};

/** The prompt images of a Codex user message/item content array (`local_image` paths, `input_image` data URLs). */
function contentImages(content: unknown, env: ImageEnv): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === "input_image") {
      const src = imageDataUrlOf(block.image_url, env);
      if (src) out.push(src);
    } else if (block.type === "local_image") {
      const src = imageFromPath(block.path, env);
      if (src) out.push(src);
    }
  }
  return out;
}

const contentParts = (content: unknown, env: ImageEnv): { text: string; images: string[] } => ({
  text: stripInjectedBlocks(contentText(content), INJECTED_BLOCKS),
  images: contentImages(content, env),
});

const imageBlockOf = (data: { mime: string; base64: string; bytes: number; omitted?: boolean }, env: ImageEnv) =>
  !env.full && (data.omitted || data.base64.length > MEDIA_INLINE_MAX)
    ? { type: "image", source: { type: "omitted", media_type: data.mime, bytes: data.bytes } }
    : { type: "image", source: { type: "base64", media_type: data.mime, data: data.base64 } };

/** Normalizes Codex tool content-block arrays (e.g. `view_image`'s `input_image` list) into protocol image blocks, so no
 *  multi-megabyte data URL is JSON-stringified into tool_result.output and Read cards load it through media(). */
function toolOutput(output: unknown, env: ImageEnv): unknown {
  if (!Array.isArray(output)) return output;
  const blocks: unknown[] = [];
  for (const b of output) {
    if (!isObj(b)) {
      blocks.push(b);
      continue;
    }
    if (b.type === "input_image") {
      const data = parseCodexImageDataUrl(b.image_url);
      if (data) blocks.push(imageBlockOf(data, env));
      continue;
    }
    if (b.type === "local_image") {
      const found = validateCodexImage(b.path, env.bases);
      if (!found) continue;
      if (!env.full && Math.ceil((found.size * 4) / 3) > MEDIA_INLINE_MAX) {
        blocks.push({ type: "image", source: { type: "omitted", media_type: found.mime, bytes: found.size } });
        continue;
      }
      const data = readCodexImageData(found);
      if (data) blocks.push(imageBlockOf(data, env));
      continue;
    }
    if ((b.type === "input_text" || b.type === "output_text" || b.type === "text") && typeof b.text === "string") {
      blocks.push({ type: "text", text: b.text });
      continue;
    }
    blocks.push(b);
  }
  return blocks;
}

/** Normalizes one Codex usage object (`token_count` last/total usage or `token_usage_record.usage`) into ContextUsage.
 *  Cached input and reasoning output are subsets of input/output; they are reported as the breakdown, not added to totals. */
export function codexContextUsage(usage: unknown, window: number | undefined): ContextUsage | undefined {
  if (!isObj(usage) || !window || window <= 0) return undefined;
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const total = num(usage.total_tokens) ?? (input ?? 0) + (output ?? 0);
  if (total <= 0) return undefined;
  const used = Math.min(total, window);
  const cached = num(usage.cached_input_tokens);
  const reasoning = num(usage.reasoning_output_tokens);
  const breakdown: ContextTokenBreakdown = {
    ...(input !== undefined && { inputTokens: input }),
    ...(output !== undefined && { outputTokens: output }),
    ...(cached !== undefined && { cachedInputTokens: cached }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
  return {
    totalTokens: used,
    maxTokens: window,
    percentage: Math.round((used / window) * 100),
    categories: [
      { name: "Used", tokens: used, kind: "used" },
      { name: "Free", tokens: Math.max(0, window - used), kind: "free" },
    ],
    ...(Object.keys(breakdown).length > 0 && { breakdown }),
  };
}

/** Harness/context user messages that are not human prompts (`<environment_context>`, `<skills_instructions>`, `<turn_aborted>`, ...). */
export const isHarnessText = (text: string) => text.startsWith("<");

const parseArgs = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { raw };
  }
};

/** A command string from a Codex `command` array (e.g. `["/bin/bash","-lc","echo hi"]`). */
const commandOf = (command: unknown): string | undefined => {
  if (typeof command === "string") return command;
  if (!Array.isArray(command)) return undefined;
  const strings = command.filter((x): x is string => typeof x === "string");
  return strings.length ? strings[strings.length - 1] : undefined;
};

const timestampMs = (v: unknown): number | undefined => {
  const s = str(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
};

const toolStatusOf = (status: unknown): "pending" | "running" | "done" | "error" | "stopped" => {
  switch (status) {
    case "completed":
    case "done":
      return "done";
    case "failed":
    case "error":
      return "error";
    case "in_progress":
    case "running":
      return "running";
    case "cancelled":
    case "canceled":
    case "interrupted":
    case "aborted":
      return "stopped";
    default:
      return "pending";
  }
};

const ENDED = new Set(["done", "error", "denied", "stopped"]);

type ChildRef = { id: string; parentId: string };

type CallState = { tool: string; input?: unknown; status: string; structured: boolean; exitCode?: number; done?: boolean };
/** Bounds for the incremental dedupe/pairing state converters keep across appends (a long transcript must not retain every
 *  historical tool input or id forever; the recorded fixtures stay far below these windows). */
const DEDUPE_IDS_MAX = 4096;
const COMPLETED_CALLS_MAX = 2048;

function addBounded(set: Set<string>, id: string, max: number): void {
  set.add(id);
  while (set.size > max) set.delete(set.values().next().value!);
}

/** Converts one rollout's rows into parts, in file order, with Codex-specific filtering and dedupe. */
class CodexConverter {
  readonly children: ChildRef[] = [];
  promptTitle: string | undefined;
  private pendingUser: { text: string; images: string[]; id: string; ordinal: number } | undefined;
  private lastUser: { text: string; ordinal: number } | undefined;
  private readonly assistantIds = new Set<string>();
  private readonly calls = new Map<string, CallState>();
  private readonly completedOrder: string[] = [];
  private readonly subagentCalls = new Set<string>();
  private compactedEmitted = false;
  private contextWindow: number | undefined;
  private readonly env: ImageEnv;

  constructor(
    private readonly sink: Sink,
    private readonly parentId?: string,
    imageBases: string[] = codexImageBases(),
    fullMedia = false,
  ) {
    this.env = { bases: imageBases, full: fullMedia };
  }

  private emit(part: Part) {
    const next = this.env.full ? part : compactMedia(part);
    this.sink.add(this.parentId ? { ...next, parentId: this.parentId } : next);
  }

  /** Marks a paired conversion complete: drops the full `input` reference and keeps only a bounded dedupe record. */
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

  /** The newest context-window usage a `token_count` / `token_usage_record` reported (never from a child rollout). */
  contextUsage: ContextUsage | undefined;

  private readUsage(usage: unknown, window?: number) {
    if (this.parentId) return;
    const next = codexContextUsage(usage, window ?? this.contextWindow);
    if (next) this.contextUsage = next;
  }

  private emitUser(text: string, id: string, images: string[] = []) {
    this.emit({ type: "user_text", id, text, images, ...(text && NOT_PROMPT.test(text) ? { command: true as const } : {}) });
    if (!this.parentId && this.promptTitle === undefined) {
      const title = codexTitleFromText(text);
      if (title !== undefined) this.promptTitle = title;
    }
  }

  private flushPending() {
    const p = this.pendingUser;
    if (!p) return;
    this.pendingUser = undefined;
    this.emitUser(p.text, p.id, p.images);
    this.lastUser = { text: p.text, ordinal: p.ordinal };
  }

  finish() {
    this.flushPending();
  }

  add(row: unknown) {
    if (!isObj(row)) return;
    const payload = isObj(row.payload) ? row.payload : undefined;
    if (!payload) return;
    const type = row.type;
    const ordinal = num(row.ordinal) ?? 0;

    // The user prompt appears twice in a real rollout: a response_item user message and an item_completed UserMessage
    // with different ids. Buffer the response_item text until the clean item_completed arrives, then emit one part.
    if (type === "response_item" && payload.type === "message" && payload.role === "user") {
      const { text, images } = contentParts(payload.content, this.env);
      if ((!text && !images.length) || (text && isHarnessText(text))) return;
      this.flushPending();
      if (this.lastUser && this.lastUser.text === text && ordinal - this.lastUser.ordinal <= 2) return;
      this.pendingUser = { text, images, id: str(payload.id) ?? `user:${ordinal}`, ordinal };
      return;
    }
    if (type === "event_msg" && payload.type === "item_completed" && isObj(payload.item) && payload.item.type === "UserMessage") {
      const item = payload.item;
      const { text, images } = contentParts(item.content, this.env);
      if (!text && !images.length) return;
      if ((!text && !images.length) || (text && isHarnessText(text))) return;
      const id = str(item.id) ?? this.pendingUser?.id ?? `user:${ordinal}`;
      if (this.pendingUser && this.pendingUser.text === text) {
        const pending = this.pendingUser.images;
        this.pendingUser = undefined;
        this.emitUser(text, id, images.length ? images : pending);
        this.lastUser = { text, ordinal };
        return;
      }
      if (this.lastUser && this.lastUser.text === text && ordinal - this.lastUser.ordinal <= 2) return;
      this.flushPending();
      this.emitUser(text, id, images);
      this.lastUser = { text, ordinal };
      return;
    }

    // Any other row ends the user-pair window and flushes a pending response_item prompt.
    this.flushPending();
    this.lastUser = undefined;

    if (type === "response_item") {
      if (payload.type === "message") {
        const role = payload.role;
        if (role === "assistant") {
          const text = contentText(payload.content);
          if (!text) return;
          const id = str(payload.id) ?? `assistant:${ordinal}`;
          if (this.assistantIds.has(id)) return;
          addBounded(this.assistantIds, id, DEDUPE_IDS_MAX);
          this.emit({ type: "assistant_text", id, text, streaming: false });
        }
        // developer/system/harness messages are never shown.
        return;
      }
      if (payload.type === "function_call") {
        this.onFunctionCall(payload, ordinal);
        return;
      }
      if (payload.type === "function_call_output") {
        this.onFunctionCallOutput(payload);
      }
      return;
    }

    if (type === "event_msg") {
      if (payload.type === "task_started") {
        const window = num(payload.model_context_window);
        if (window && window > 0) this.contextWindow = window;
        return;
      }
      if (payload.type === "token_count") {
        const info = isObj(payload.info) ? payload.info : undefined;
        const window = num(info?.model_context_window);
        if (window && window > 0) this.contextWindow = window;
        this.readUsage(isObj(info?.last_token_usage) ? info.last_token_usage : info?.total_token_usage, window);
        return;
      }
      if (payload.type === "item_completed" && isObj(payload.item)) {
        const item = payload.item;
        switch (item.type) {
          case "AgentMessage": {
            const text = contentText(item.content);
            if (!text) return;
            const id = str(item.id) ?? `assistant:${ordinal}`;
            if (this.assistantIds.has(id)) return;
            addBounded(this.assistantIds, id, DEDUPE_IDS_MAX);
            this.emit({ type: "assistant_text", id, text, streaming: false });
            return;
          }
          case "CommandExecution":
            this.onCommandExecution(payload, item);
            return;
          case "ImageView": {
            const callId = str(item.id) ?? str(payload.call_id);
            if (!callId || this.calls.has(callId)) return;
            const rawPath = str(item.path);
            const filePath = rawPath?.startsWith("file://") ? safeDecode(rawPath.slice("file://".length)) : rawPath;
            if (!filePath) return;
            const input = { file_path: filePath };
            const state: CallState = { tool: "Read", input, status: "done", structured: false };
            this.emit({ type: "tool_call", id: callId, toolUseId: callId, tool: "Read", input, status: "done" });
            this.markCompleted(callId, state);
            return;
          }
          case "ContextCompaction":
            if (this.compactedEmitted) {
              this.compactedEmitted = false;
              return;
            }
            this.emit({ type: "compaction", id: str(item.id) ?? `compaction:${ordinal}` });
            return;
          case "CollabAgentToolCall":
            this.onCollab(payload, item, ordinal);
            return;
          default:
            return;
        }
      }
      if (payload.type === "task_complete") {
        const error = payload.error;
        if (error !== undefined && error !== null) {
          const message = isObj(error) ? str(error.message) : str(error);
          const text = message ?? (typeof error === "string" ? error : JSON.stringify(error));
          this.emit({ type: "notice", id: `error:${str(payload.turn_id) ?? ordinal}`, level: "warning", text });
        }
        return;
      }
      if (payload.type === "turn_aborted") {
        this.emit({ type: "turn_interrupted", id: `turn_interrupted:${str(payload.turn_id) ?? ordinal}` });
      }
      return;
    }

    if (type === "compacted") {
      const summary = str(payload.message);
      const id = `compaction:${str(payload.window_id) ?? num(payload.window_number) ?? ordinal}`;
      this.emit({ type: "compaction", id, ...(summary ? { summary } : {}) });
      this.compactedEmitted = true;
      return;
    }
    if (type === "token_usage_record") {
      this.readUsage(payload.usage ?? payload, this.contextWindow);
      return;
    }
    // Metadata-only records (session_meta, turn_context, world_state, thread_settings_applied, task_started, ...)
    // carry no displayable Part: they are read past here.
  }

  private onFunctionCall(payload: Record<string, any>, ordinal: number) {
    const callId = str(payload.call_id) ?? str(payload.id) ?? `call:${ordinal}`;
    const name = str(payload.name) ?? "tool";
    const parsed = parseArgs(payload.arguments);
    const existing = this.calls.get(callId);
    if (existing?.structured) return;
    let tool = name;
    let input: unknown = parsed;
    if (name === "exec_command" && isObj(parsed)) {
      const command = str(parsed.cmd) ?? str(parsed.command) ?? commandOf(parsed.command);
      if (command !== undefined) {
        tool = "Bash";
        input = { command, ...(str(parsed.workdir) && { workdir: parsed.workdir }) };
      }
    } else if (name === "view_image" && isObj(parsed)) {
      const filePath = str(parsed.path) ?? str(parsed.file_path);
      tool = "Read";
      input = filePath ? { file_path: filePath } : parsed;
    }
    if (existing) return;
    const state: CallState = { tool, input, status: "running", structured: false };
    this.calls.set(callId, state);
    this.emit({ type: "tool_call", id: callId, toolUseId: callId, tool, input, status: "running" });
  }

  private onCommandExecution(payload: Record<string, any>, item: Record<string, any>) {
    const callId = str(item.id) ?? str(payload.call_id) ?? `call:${num(payload.ordinal) ?? 0}`;
    const call = this.calls.get(callId);
    const exitCode = num(item.exit_code);
    const ok = item.status === "completed" && (exitCode === undefined || exitCode === 0);
    const status = ok ? "done" : "error";
    let tool = call?.tool;
    let input = call?.input;
    if (!call) {
      const command = commandOf(item.command);
      if (command !== undefined) {
        tool = "Bash";
        input = { command };
      } else {
        tool = "exec_command";
        input = {};
      }
    }
    const next: CallState = { tool: tool ?? "tool", status, structured: true, ...(exitCode !== undefined && { exitCode }) };
    this.emit({
      type: "tool_call",
      id: callId,
      toolUseId: callId,
      tool: next.tool,
      input,
      status,
      ...(exitCode !== undefined && { exitCode }),
    });
    const output = str(item.aggregated_output) ?? "";
    this.emit({ type: "tool_result", id: `${callId}:result`, toolUseId: callId, output, isError: !ok });
    this.markCompleted(callId, next);
  }

  private onFunctionCallOutput(payload: Record<string, any>) {
    const callId = str(payload.call_id) ?? str(payload.id);
    if (!callId) return;
    if (this.subagentCalls.has(callId)) return; // a subagent run's result is its child rollout, not a JSON blob
    const call = this.calls.get(callId);
    if (call?.structured) return; // CommandExecution was the structured source
    const output =
      typeof payload.output === "string"
        ? payload.output
        : payload.output === undefined
          ? ""
          : Array.isArray(payload.output)
            ? toolOutput(payload.output, this.env)
            : JSON.stringify(payload.output);
    const textOutput = typeof output === "string" ? output : "";
    const exitMatch = /Process exited with code (-?\d+)/.exec(textOutput);
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
    const isError =
      typeof output === "string" &&
      ((exitCode !== undefined && exitCode !== 0) || /^unsupported call:/m.test(textOutput) || /^Error:/m.test(textOutput));
    const status = isError ? "error" : "done";
    const tool = call?.tool ?? "tool";
    const input = call?.input ?? {};
    const next: CallState = { tool, status, structured: false, ...(exitCode !== undefined && { exitCode }) };
    this.emit({ type: "tool_call", id: callId, toolUseId: callId, tool, input, status, ...(exitCode !== undefined && { exitCode }) });
    this.emit({ type: "tool_result", id: `${callId}:result`, toolUseId: callId, output, isError });
    this.markCompleted(callId, next);
  }

  private onCollab(payload: Record<string, any>, item: Record<string, any>, ordinal: number) {
    const callId = str(item.id) ?? str(payload.call_id) ?? `spawn:${ordinal}`;
    const call = this.calls.get(callId);
    const callInput = isObj(call?.input) ? call.input : undefined;
    const description = str(item.prompt) ?? str(callInput?.message) ?? str(item.tool) ?? "Subagent";
    const status = toolStatusOf(item.status);
    const startedAt = num(payload.started_at_ms) ?? timestampMs(item.started_at) ?? timestampMs(payload.timestamp) ?? 0;
    const completedAt = num(payload.completed_at_ms);
    const endedAt = ENDED.has(status) ? (completedAt ?? timestampMs(payload.timestamp)) : undefined;
    addBounded(this.subagentCalls, callId, DEDUPE_IDS_MAX);
    this.emit({
      type: "subagent",
      id: callId,
      toolUseId: callId,
      description,
      status,
      startedAt,
      ...(endedAt !== undefined && { endedAt }),
    });
    if (call) this.markCompleted(callId, { ...call, structured: true, status, ...(call.exitCode !== undefined && { exitCode: call.exitCode }) });
    const ids: string[] = [];
    if (Array.isArray(item.receiver_thread_ids)) for (const id of item.receiver_thread_ids) if (typeof id === "string" && id) ids.push(id);
    if (Array.isArray(item.receiver_agents))
      for (const a of item.receiver_agents) if (isObj(a) && typeof a.thread_id === "string" && a.thread_id) ids.push(a.thread_id);
    for (const id of new Set(ids)) this.children.push({ id, parentId: callId });
  }
}

type ChildWatch = { id: string; parentId: string; file: string | undefined; stamp: string | undefined };
/** Incremental state of a cleanly newline-terminated rollout: the parsed offset and its prefix fingerprint. */
type LinearState = { converter: CodexConverter; offset: number; fingerprint: Buffer; ino: number; canAppend: boolean; visited: Set<string> };
type Entry = { stamp: string; window: PartWindow; prompts: PromptIndex; sink: IndexedSink; promptTitle: string | undefined; children: ChildWatch[]; contextUsage?: ContextUsage; linear?: LinearState };

const stampOf = (st: { ino: number | bigint; size: number; mtimeMs: number }) => `${Number(st.ino ?? 0)}:${st.size}:${st.mtimeMs}`;
const fileStamp = (file: string): string | undefined => {
  try {
    return stampOf(statSync(file));
  } catch {
    return undefined;
  }
};

/** Extracts the first real user message from a rollout file (title fallback when session_index has no title and the
 *  list's firstPrompt). Scans at most the first 2 MiB (the first prompt is near the top); never throws. */
export function firstUserMessage(file: string): string | undefined {
  const text = readRolloutPrefix(file);
  if (text === undefined) return undefined;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = row.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") continue;
    const take = (t: string) => (t ? (t.length > FIRST_PROMPT_MAX ? `${t.slice(0, FIRST_PROMPT_MAX)}…` : t) : undefined);
    if (row.type === "event_msg" && payload.type === "item_completed") {
      const item = payload.item as Record<string, unknown> | undefined;
      if (item?.type === "UserMessage") {
        const t = take(contentText(item.content));
        if (t) return t;
      }
    }
    if (row.type === "response_item" && payload.type === "message" && payload.role === "user") {
      const t = contentText(payload.content);
      const excerpt = t && !isHarnessText(t) ? take(t) : undefined;
      if (excerpt) return excerpt;
    }
  }
  return undefined;
}

export type CodexTranscriptReaderOptions = {
  /** `$CODEX_HOME/session_index.jsonl` titles, fresh per call (rename updates the index). */
  indexTitles: () => Map<string, string>;
  /** Fingerprint of `session_index.jsonl` (`size:mtimeMs`) so title checks can skip unchanged polls. */
  indexTitleStamp?: () => string;
  /** Locate any rollout file by conversation id (child rollouts included) for subagent runs. */
  findRolloutFile: (id: string) => string | undefined;
  /** Where Codex's clipboard images live (default: the system temp folder; tests pass a fake folder). */
  imageBases?: string[];
  /** Override the per-entry retained-parts hard byte cap (default 16 MiB). */
  windowHardMaxBytes?: number;
};

/** The read-only Codex rollout reader: a stamp-keyed cache, paged by part id, title from session_index then prompt. */
export function createCodexTranscriptReader(opts: CodexTranscriptReaderOptions): CliTranscriptReader {
  const cache = new Map<string, Entry>();
  const locks = new Map<string, Promise<void>>();
  const CACHE_MAX = 16;
  const imageBases = codexImageBases(opts.imageBases);
  const newPartWindow = () => new PartWindow(undefined, undefined, undefined, opts.windowHardMaxBytes);

  const touch = (file: string, entry: Entry) => {
    cache.delete(file);
    cache.set(file, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  };

  const loadChildren = async (refs: ChildRef[], sink: Sink, watch: ChildWatch[], visited: Set<string>, depth: number): Promise<void> => {
    if (depth > 8) return;
    for (const ref of refs) {
      const key = `${ref.parentId}:${ref.id}`;
      if (visited.has(key)) continue;
      addBounded(visited, key, DEDUPE_IDS_MAX);
      const file = opts.findRolloutFile(ref.id);
      const stamp = file ? fileStamp(file) : undefined;
      watch.push({ id: ref.id, parentId: ref.parentId, file, stamp });
      if (!file) continue;
      const child = new CodexConverter(sink, ref.parentId, imageBases);
      try {
        await streamRolloutJsonl(file, ({ row }) => {
          child.add(row);
        });
        child.finish();
      } catch {
        continue;
      }
      if (child.children.length) await loadChildren(child.children, sink, watch, visited, depth + 1);
    }
  };

  const convertFile = async (file: string, sink: Sink, parentId?: string): Promise<CodexConverter | undefined> => {
    const converter = new CodexConverter(sink, parentId, imageBases);
    try {
      await streamRolloutJsonl(file, ({ row }) => {
        converter.add(row);
        if (sink.done?.()) return FILE_STOP;
      });
    } catch {
      return undefined;
    }
    converter.finish();
    return converter;
  };

  const emptyEntry = (): Entry => {
    const sink = new IndexedSink(newPartWindow(), new PromptIndex());
    return { stamp: "", window: sink.window, prompts: sink.prompts, sink, promptTitle: undefined, children: [] };
  };

  const buildEntry = async (ref: CliTranscriptRef, stamp: string): Promise<Entry> => {
    const sink = new IndexedSink(newPartWindow(), new PromptIndex());
    const converter = new CodexConverter(sink, undefined, imageBases);
    let stats: StreamStats;
    try {
      stats = await streamRolloutJsonl(ref.file, ({ row, start }) => {
        sink.at?.(start);
        converter.add(row);
      });
    } catch {
      return emptyEntry();
    }
    converter.finish();
    const visited = new Set<string>();
    const children: ChildWatch[] = [];
    if (converter.children.length) await loadChildren(converter.children, sink, children, visited, 0);
    converter.children.length = 0;
    let linear: LinearState | undefined;
    // Compressed rollouts cannot be appended by byte offset: a stamp change rebuilds them from scratch under the bounds.
    if (!stats.trailingRow && !isCompressedRollout(ref.file)) {
      const offset = stats.committed;
      let fingerprint: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let canAppend = true;
      if (offset > 0) {
        try {
          const fh = await open(ref.file, "r");
          try {
            fingerprint = await fingerprintAt(fh, offset);
          } finally {
            await fh.close();
          }
        } catch {
          canAppend = false;
        }
      }
      if (canAppend) linear = { converter, offset, fingerprint, ino: stats.ino, canAppend: true, visited };
    }
    return { stamp, window: sink.window, prompts: sink.prompts, sink, promptTitle: converter.promptTitle, children, ...(converter.contextUsage && { contextUsage: converter.contextUsage }), ...(linear && { linear }) };
  };

  /** Applies only rows appended after the cached offset; false when the file was rewritten or changed shape. */
  const appendToEntry = async (entry: Entry, file: string): Promise<boolean> => {
    const state = entry.linear;
    if (!state?.canAppend) return false;
    let fh;
    try {
      fh = await open(file, "r");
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
      const stats = await streamJsonl(
        file,
        state.offset,
        ({ row, start }) => {
          entry.sink.at?.(start);
          state.converter.add(row);
        },
        { fh, stat: st, maxLineBytes: STREAM_MAX_LINE_BYTES },
      );
      if (stats.stopped) return false;
      if (stats.trailingRow) {
        // A complete row without its newline: parsed once, then reload on the next change (a newline may follow).
        state.converter.finish();
        state.offset = stats.end;
        state.canAppend = false;
        entry.stamp = stampOf(st);
        return true;
      }
      state.offset = stats.committed;
      state.fingerprint = stats.committed > 0 ? await fingerprintAt(fh, stats.committed) : Buffer.alloc(0);
      if (state.converter.children.length) await loadChildren(state.converter.children, entry.sink, entry.children, state.visited, 0);
      state.converter.children.length = 0;
      entry.promptTitle = state.converter.promptTitle;
      if (state.converter.contextUsage) entry.contextUsage = state.converter.contextUsage;
      entry.stamp = stampOf(st);
      return true;
    } catch {
      return false;
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  const childrenChanged = (entry: Entry): boolean => {
    for (const c of entry.children) {
      const file = c.file ?? opts.findRolloutFile(c.id);
      const stamp = file ? fileStamp(file) : undefined;
      if (file !== c.file || stamp !== c.stamp) return true;
    }
    return false;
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
    const hit = cache.get(ref.file);
    if (hit && hit.stamp === stamp && !childrenChanged(hit)) {
      touch(ref.file, hit);
      return hit;
    }
    if (hit && !childrenChanged(hit) && (await appendToEntry(hit, ref.file))) {
      touch(ref.file, hit);
      return hit;
    }
    const entry = await buildEntry(ref, stamp);
    if (!entry.stamp) return entry;
    touch(ref.file, entry);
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

  const titleOf = (ref: CliTranscriptRef, entry: Entry | undefined): string | undefined => {
    const index = opts.indexTitles().get(ref.id)?.trim();
    if (index) return index;
    return entry?.promptTitle;
  };

  const targetPage = async (ref: CliTranscriptRef, before: string | undefined, limit: number): Promise<{ parts: Part[]; older?: string; contextUsage?: ContextUsage } | undefined> => {
    const target = new TargetParts(before, limit);
    const converter = await convertFile(ref.file, target);
    if (!converter) return undefined;
    if (converter.children.length) await loadChildren(converter.children, target, [], new Set(), 0);
    const r = target.result();
    return r ? { ...r, ...(converter.contextUsage && { contextUsage: converter.contextUsage }) } : undefined;
  };

  type ForwardOpts = { wait?: { id: string; include: boolean }; limit: number; skip?: number };
  type ForwardResult = { parts: Part[]; newer: boolean; firstId?: string; sawBefore: boolean };

  const rangeForward = async (ref: CliTranscriptRef, offset: number, o: ForwardOpts): Promise<ForwardResult | undefined> => {
    const collector = new ForwardParts(o);
    const converter = new CodexConverter(collector, undefined, imageBases);
    try {
      await streamRolloutJsonl(
        ref.file,
        ({ row }) => {
          converter.add(row);
          if (collector.done()) return FILE_STOP;
        },
        { start: offset },
      );
    } catch {
      return undefined;
    }
    converter.finish();
    const children: ChildRef[] = converter.children;
    if (children.length) await loadChildren(children, collector, [], new Set(), 0);
    const r = collector.result();
    return r ? { ...r, firstId: collector.firstId, sawBefore: false } : undefined;
  };

  const fileForwardPage = async (ref: CliTranscriptRef, o: ForwardOpts): Promise<ForwardResult | undefined> => {
    const collector = new ForwardParts(o);
    const converter = await convertFile(ref.file, collector);
    if (!converter) return undefined;
    if (converter.children.length) await loadChildren(converter.children, collector, [], new Set(), 0);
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
    const title = titleOf(ref, entry);
    const withTitle = (r: { parts: Part[]; older?: string; newer?: string; contextUsage?: ContextUsage }): TuiTranscriptResult => ({ ...r, transcriptId: ref.id, ...(title !== undefined ? { title } : {}), ...(r.contextUsage ?? entry.contextUsage ? { contextUsage: r.contextUsage ?? entry.contextUsage } : {}) });
    if (o.anchor !== undefined) {
      const cached = windowForward(entry.window, { anchor: o.anchor }, limit);
      if (cached) {
        const parts = trimPage(cached.parts);
        const newer = cached.newer && parts.length ? encodeNewerCursor({ id: parts[parts.length - 1]!.id }) : undefined;
        return withTitle({ parts, ...(cached.older !== undefined && { older: cached.older }), ...(newer !== undefined && { newer }) });
      }
      const anchor = entry.prompts.get(o.anchor);
      if (anchor?.offset !== undefined && entry.linear) {
        const res = await rangeForward(ref, anchor.offset, { wait: { id: o.anchor, include: true }, limit });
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
          const res = await rangeForward(ref, cur.offset, { wait: { id: cur.anchor, include: true }, limit, skip: cur.skip });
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

  /** Re-converts rollout files with full media, to serve an image a cached page left out (never writes, C5). */
  const findFullPart = async (ref: CliTranscriptRef, partId: string, entry: Entry): Promise<Part | undefined> => {
    const files: string[] = [ref.file];
    for (const c of entry.children) {
      const file = c.file ?? opts.findRolloutFile(c.id);
      if (file && !files.includes(file)) files.push(file);
    }
    for (const file of files) {
      let found: Part | undefined;
      const sink: Sink = {
        add(part) {
          if (part.id === partId) found = part;
        },
      };
      const converter = new CodexConverter(sink, undefined, imageBases, true);
      try {
        await streamRolloutJsonl(
          file,
          ({ row }) => {
            converter.add(row);
          },
          { maxLineBytes: Number.POSITIVE_INFINITY },
        );
        converter.finish();
      } catch {
        continue;
      }
      if (found) return found;
    }
    return undefined;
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
      const full = await findFullPart(ref, partId, entry);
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
    prompts: async (ref, known) => (await load(ref)).prompts.delta(known, { transcriptId: ref.id }),
    context: async (ref) => (await load(ref)).contextUsage,
    media,
    ...(opts.indexTitleStamp && { titleStamp: () => opts.indexTitleStamp!() }),
    title: async (ref) => {
      const index = opts.indexTitles().get(ref.id)?.trim();
      if (index) return index;
      return (await load(ref)).promptTitle;
    },
    drop: (file) => {
      if (file === undefined) cache.clear();
      else cache.delete(file);
    },
  };
}
