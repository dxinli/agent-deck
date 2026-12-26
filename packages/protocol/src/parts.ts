// Normalized message model. The UI renders only parts.
// Every part has an `id`; the client store is keyed by it and replaces a part on update.
import type { PermissionUpdate } from "./transcript.ts";

/** Claude's rule shape (inside `permission_request.suggestions`); stays the SDK type until another Engine maps its rules. */
export type { PermissionUpdate };

/** Unified Session state (TUI-only, ADR-0011): TUI hook/process state or an external conversation's holder state; `exited` when no process runs. */
export type SessionState = "running" | "needs_input" | "idle" | "exited";

/** `stopped`: a subagent run or background task stopped (Stop agent, or its CLI exited mid-run). */
export type ToolStatus = "pending" | "running" | "done" | "error" | "denied" | "stopped";

/** "allow" = Yes, "allow_always" = Yes and don't ask again, "deny" = No; "cancelled" = the SDK withdrew the request. */
export type PermissionDecision = "allow" | "allow_always" | "deny" | "cancelled";

/** One `AskUserQuestion` question as the SDK sends it; "Other" is not among `options`, the UI adds it. */
export type Question = {
  question: string;
  header: string;
  options: { label: string; description: string; preview?: string }[];
  multiSelect: boolean;
  /** A typed free answer (OpenCode 2 form field): the answer box is this input, checked before Next/Submit. */
  input?: QuestionInput;
  /** Shown only while every condition holds (OpenCode 2 `when`). */
  when?: QuestionCondition[];
  /** May be left empty (OpenCode 2 field with `required: false`). */
  optional?: boolean;
  /** Pre-filled answer (OpenCode 2 field `default`, as an option label or text). */
  default?: string;
};

/** The kind of a typed free answer; `pattern` is an ECMAScript regex, unanchored (JSON Schema). */
export type QuestionInput = {
  type: "text" | "number" | "integer" | "date" | "date-time" | "email" | "uri";
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  placeholder?: string;
};

/** `question` = another question's text, `value` = an answer of it (an option label, Yes/No, or text). */
export type QuestionCondition = { question: string; op: "eq" | "neq"; value: string };

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
};

/**
 * Context window usage: `totalTokens` of the `maxTokens` window, `percentage` rounded.
 * `categories`: what fills the window, deferred ones (not loaded) left out; `kind` `buffer` (autocompact reserve) and `free` are not in `totalTokens`.
 * `breakdown` (optional): the latest token usage record's split when the CLI reports one (e.g. Codex token_count). `cachedInputTokens` is a
 * subset of `inputTokens` and `reasoningTokens` a subset of `outputTokens`, so the parts are not additive and never change the totals.
 */
export type ContextTokenBreakdown = { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number };
export type ContextUsage = { totalTokens: number; maxTokens: number; percentage: number; categories: { name: string; tokens: number; kind: "used" | "free" | "buffer" }[]; breakdown?: ContextTokenBreakdown };

/** A slash command or skill; invoked by sending `/name args` as prompt text. */
export type SlashCommand = { name: string; description: string; argumentHint: string; aliases?: string[] };

/** One TodoWrite item. */
export type TodoItem = { content: string; status: "pending" | "in_progress" | "completed"; activeForm?: string };

/** `parentId` = the subagent part id when the part comes from inside that subagent. */
export type Part = { parentId?: string } & (
  /** `command`: the CLI's own slash-command invocation (not a navigator question); the text still renders in the Transcript. */
  | { type: "user_text"; id: string; text: string; images: string[]; command?: true }
  | { type: "assistant_text"; id: string; text: string; streaming: boolean }
  | { type: "thinking"; id: string; text: string; streaming: boolean }
  /**
   * `id` = `toolUseId`; re-emitted on every status change. `editedByUser`: `input` is the user's edit of Claude's input, accepted in the permission panel.
   * `shell` (Bash calls only; GH-440): "foreground" = the CLI registered the call's task in the foreground (task_started
   * is_backgrounded false), so Run in background applies while it runs; "background" = it runs as a background shell
   * (run_in_background, or moved there: task_updated is_backgrounded, a transcript's "manually backgrounded" result).
   * `startedAt`/`endedAt`: a Bash call the CLI ran as a task (shell set): its task registration (a restored moved shell: its placeholder result) and its end, daemon clock. `endedAt` alone on a done Artifact call (GH-176): its publish time (the result's transcript timestamp; absent without one).
   * `exitCode`: from the end notification's summary ("... exit code N"); none when killed or unknown.
   * `denial` (GH-711): the auto mode classifier denied this main-thread call (`reason` e.g. "[Git Destructive]"); `allowed`: Allow and retry
   * was used for it (daemon-emitted, in memory only: not restored); `rule` (GH-756): the allow rule Always allow would save (absent when no rule fits); `always`: Always allow saved it for that scope (memory only, with `allowed`). Absent for calls denied by the user, a rule, a mode or inside a subagent.
   */
  | { type: "tool_call"; id: string; toolUseId: string; tool: string; input: unknown; status: ToolStatus; editedByUser?: boolean; denial?: { by: "classifier"; reason?: string; rule?: string; allowed?: true; always?: "session" | "local" }; shell?: "foreground" | "background"; startedAt?: number; endedAt?: number; exitCode?: number }
  /**
   * `id` = `<toolUseId>:result`. `original`: the file before this call, on the first Edit/Write of a path in a live
   * query (null = the call created it); absent in a restored transcript, which does not keep it.
   */
  | { type: "tool_result"; id: string; toolUseId: string; output: unknown; isError: boolean; original?: string | null }
  /**
   * Bash mode (`!` in the prompt box, or a terminal CLI record): a shell command the user ran in the session cwd; Claude sees it
   * with the next prompt. `id` = its `<bash-input>` record's uuid. Live: re-emitted while output arrives (at most every 500 ms) and
   * at the end. `exitCode`: absent while running and in records without one. `stopped`: killed (Esc/Stop) or timed out.
   */
  | { type: "bash"; id: string; command: string; stdout: string; stderr: string; status: "running" | "done" | "error" | "stopped"; exitCode?: number; /** Moved to the background (Run in background, GH-485): runs on as a background shell; the session is free. */ shell?: "background" }
  /**
   * `id` = `requestId`; re-emitted once settled. `suggestions` are the SDK's rules for "don't ask again";
   * `title` is the SDK's prompt sentence when it sends one.
   */
  | {
      type: "permission_request";
      id: string;
      requestId: string;
      toolUseId: string;
      tool: string;
      input: unknown;
      /** ExitPlanMode: the plan text to show when the CLI's `input` has none (it keeps the plan in a file). Display only: never sent back as the input. */
      plan?: string;
      title?: string;
      /** The Engine cannot run an edited input (OpenCode): the panel hides "Edit content"; the diff stays. */
      noEdit?: true;
      suggestions: PermissionUpdate[];
      settled: boolean;
      decision?: PermissionDecision;
      /** Feedback sent to Claude with a "deny" decision. */
      message?: string;
      /** Accepted with the user's edit: `input` is then the applied input. */
      editedByUser?: boolean;
      /** Orchestration: the daemon marks a worker's request when it arrives; it goes to the user, the coordinator gets no event. */
      escalated?: boolean;
      /** When the daemon asked (ms, its clock): the Focus page's wait time. Absent in a restored or older log. */
      at?: number;
      /** "low" when the request is low tier (risk-tier.ts). Absent = high, or not read yet: Focus offers no Always allow. Sent as a second event of this part once read. */
      tier?: "low";
    }
  /**
   * `AskUserQuestion` waiting for an answer. `id` = `requestId`; re-emitted once settled.
   * `answers`: question text -> answer (several choices joined with ", "); absent when settled = cancelled.
   */
  | {
      type: "question";
      id: string;
      requestId: string;
      toolUseId: string;
      questions: Question[];
      settled: boolean;
      answers?: Record<string, string>;
      /** Same as on `permission_request`. */
      escalated?: boolean;
      /** Same as on `permission_request`. */
      at?: number;
      /** Orchestration: a coordinator's question. The daemon already answered the tool call and the session is not `needs_input`; the user's answer goes to the session as a new prompt starting with `QUESTION_ANSWER`. */
      detached?: true;
      /** A detached question settled without an answer here: `moved` = a /clear moved it to the new session; `elsewhere` = another daemon that shares sessions.json handled it (delivered its answer or moved it). */
      closed?: "moved" | "elsewhere";
    }
  /** `working`: only with `idle`; a background task (subagent run, background shell) of the session's own query still runs (Session.working()). */
  | { type: "session_state"; id: string; state: SessionState; working?: true; /** The idle that ends a keep-warm tick turn (the daemon's own): it makes no session unread and no finished notification. */ keepWarm?: true }
  | { type: "commands"; id: "commands"; commands: SlashCommand[] }
  /** `costUsd`: this turn's cost; absent when unknown (first turn after a daemon restart). */
  | { type: "turn_result"; id: string; durationMs: number; costUsd?: number; usage: TokenUsage; isError: boolean }
  /** Context window usage, after each turn and each compaction; a restored session gets it before its first prompt. */
  | { type: "context_usage"; id: "context_usage"; usage: ContextUsage }
  /** Latest TodoWrite list of the main agent; `id` = `<toolUseId>:todos`. */
  | { type: "todo_update"; id: string; items: TodoItem[] }
  /**
   * A subagent run (Agent/Task call); `id` = `toolUseId`, its `tool_result` is `<toolUseId>:result`, child parts have `parentId` = `id`.
   * Its own `parentId`: the run that started it (absent = the session). `startedAt` / `endedAt` (ms): transcript timestamps, else the
   * daemon's clock; `endedAt` once the status is done, error, denied or stopped (a background run: at its task_notification; a run
 * no query runs any more: at its last message). `agentType`: the Agent input `subagent_type`; `"fork"` = a Fork run.
   */
  | { type: "subagent"; id: string; toolUseId: string; description: string; status: ToolStatus; startedAt: number; endedAt?: number; agentType?: string }
  /** The turn was stopped (session.interrupt, or No without feedback); replaces its turn_result. */
  | { type: "turn_interrupted"; id: string }
  /** A CLI banner (system/informational, model refusal fallback): `notice` gray, `warning` prominent; `id` = its uuid. */
  | { type: "notice"; id: string; level: "notice" | "warning"; text: string }
  | { type: "raw"; id: string; message: unknown }
  /**
   * Compaction: live from `system/compact_boundary` (`trigger`), re-emitted with `summary` once the CLI sends the summary
   * Claude continues from; a restored transcript starts at that summary (no boundary).
   */
  | { type: "compaction"; id: string; trigger?: "manual" | "auto"; summary?: string }
  /** Conversation rewind: the client drops `userMessageId` and every part after it. */
  | { type: "rewind"; id: string; userMessageId: string }
  /** Refusal fallback (`retracted_message_uuids`): the client drops these parts of the refused messages. `id` = `<notice id>:retract`. */
  | { type: "retract"; id: string; partIds: string[] }
  /**
   * /clear (SDK `conversation_reset`): the live query goes on as session `sessionId`, a new transcript; this session keeps its
   * history and resumes its own transcript on its next prompt. Not rendered; a tab that shows this session live switches to `sessionId`.
   */
  | { type: "session_cleared"; id: string; sessionId: string }
  /**
   * A terminal CLI turn runs in this session (the live mirror sees its transcript growing, its last message not ending a turn);
   * the web app sends no prompt until `running` is false.
   */
  | { type: "external_turn"; id: "external_turn"; running: boolean }
);

/** Part types that are not timeline entries: they set session state or edit the order (never in `order`). The daemon's PartIndex skips them; the web store handles each one explicitly in applyEvent. */
export const TIMELINE_EXCLUDED: ReadonlySet<Part["type"]> = new Set<Part["type"]>([
  "session_state", "commands", "context_usage", "todo_update", "external_turn", "session_cleared", "rewind", "retract",
]);

/** Part types of which only the latest event matters ("heads": session state, commands, context usage, todos, ...). The daemon's PartIndex keeps the latest of each; a reconnect replay skips the superseded ones (GH-1192). */
export const HEAD_PART_TYPES: ReadonlySet<Part["type"]> = new Set<Part["type"]>(["session_state", "commands", "context_usage", "external_turn", "todo_update"]);

/** A session_state that makes the session unread: needs input, or finished (idle without background work) after being busy. */
export function isAttention(prev: SessionState, part: { state: SessionState; working?: true; keepWarm?: true }): boolean {
  if (part.keepWarm) return false;
  const busy = prev === "running" || prev === "needs_input";
  return part.state === "needs_input" || (busy && part.state === "idle" && !part.working);
}

/** A Bash call that runs or ran as a background shell: `run_in_background`, or moved to the background (GH-440). Any status. */
export const isBackgroundShell = (p: Part): p is Extract<Part, { type: "tool_call" }> =>
  p.type === "tool_call" && p.tool === "Bash" && (p.shell === "background" || (p.input as { run_in_background?: unknown } | null)?.run_in_background === true);
