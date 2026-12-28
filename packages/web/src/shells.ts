// Shells list (GH-442; Claude Code /tasks): the shown session's background shells.
import type { Part } from "@agent-deck/protocol";
import type { ToolCall } from "./store.ts";

/** `text`: a bash mode shell (GH-485): its output is the part's own, no file read. */
export type Shell = ToolCall & { text?: string };

export const bashShell = (b: Extract<Part, { type: "bash" }>): Shell => ({
  type: "tool_call", id: b.id, toolUseId: b.id, tool: "Bash", input: { command: b.command }, status: b.status === "running" ? "running" : b.status,
  ...(b.exitCode !== undefined && { exitCode: b.exitCode }), text: [b.stdout, b.stderr].filter(Boolean).join("\n"),
});
