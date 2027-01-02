// Session-level Handoff model (ADR-0055): compact a source TUI Session into a Markdown document under
// `.scratch/handoff/` via the installed `handoff` skill, then hand that file to a chosen receiving TUI Session.
// Handoff is NOT a Session kind and NOT a Workflow run; this module holds only shared types and prompt templates.
import type { CliName } from "./cli.ts";
import type { SessionState } from "./parts.ts";

export type HandoffTarget = { mode: "new"; cli?: CliName; cwd?: string } | { mode: "existing"; sessionId: string };

export type HandoffStatus = "writing" | "delivering" | "compacting" | "needs_manual" | "done" | "failed";

export type HandoffSummary = {
  id: string;
  sourceSessionId: string;
  /** Absolute path of the Handoff document (`<source cwd>/.scratch/handoff/handoff-*.md`). */
  filePath: string;
  focus?: string;
  target: HandoffTarget;
  status: HandoffStatus;
  /** The receiving Session id once created / known. */
  receivingSessionId?: string;
  /** Present when the receiving Session cannot auto-receive the prompt (Codex startup delivery / manual fallback). */
  manualPrompt?: string;
  error?: string;
  createdAt: number;
};

export type HandoffCandidate = { id: string; title: string; cwd: string; cli: CliName; state: SessionState };

export type HandoffStartResult = { handoff: HandoffSummary };
export type HandoffListResult = {
  handoffs: HandoffSummary[];
  candidates: HandoffCandidate[];
  /** Existing Handoff documents already on disk in `<source cwd>/.scratch/handoff` (newest first), for resuming interrupted flows. */
  existingFiles?: { path: string; mtimeMs: number }[];
};

/** Relative directory of Handoff documents inside a checkout (kept out of git via its own `.gitignore`). */
export const HANDOFF_DIR_NAME = ".scratch/handoff";

/** Compact instruction sent to an existing receiving Session before it reads the handoff document. */
export const HANDOFF_COMPACT_PROMPT = "/compact 保留当前工作进度与关键决定";

/** Compact prompt for a receiving Session: optional handoff focus narrows what the summary must keep. */
export function handoffCompactPrompt(focus?: string): string {
  const f = focus?.trim();
  return f
    ? `/compact 保留当前工作进度、关键决定与关键上下文，尤其保留与接下来交接目标相关的细节和未解决事项：${f}`
    : "/compact 保留当前工作进度、关键决定与关键上下文，供接下来的交接继续使用";
}

/** Prompt sent to the source Session: invokes the `handoff` skill with optional focus and the pinned absolute path. */
export function handoffSourcePrompt(o: { skillPrefix: string; filePath: string; focus?: string }): string {
  const parts = [
    o.focus?.trim(),
    `Save the handoff document to exactly this absolute path: ${o.filePath} (create parent folders if needed; do not use $TMPDIR or any other directory; overwrite that file if it exists).`,
  ].filter(Boolean);
  return `${o.skillPrefix}handoff ${parts.join(" — ")}`.replace(/\s+/g, " ").trim();
}

/** Plain-language prompt for the receiving Session (never a skill invocation). */
export function handoffTargetPrompt(filePath: string, focus?: string): string {
  const base = `Read the handoff document at ${filePath} and continue the work described in it.`;
  const f = focus?.trim();
  return (f ? `${base} Focus: ${f}` : base).replace(/\s+/g, " ").trim();
}
