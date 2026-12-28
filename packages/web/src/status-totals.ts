// Pure status totals and shell counts (no React); status-bar.tsx re-exports them.
import { bashShell, type Shell } from "./shells.ts";
import { inlineTaskTool } from "./tools.ts";
import { wholeParts, type SessionView } from "./store.ts";

/** `input`: uncached input + cache writes (status line In); `uncached`, `cacheWrite`, `cost` (sum of the known turn costs; `costPartial` when some turn has none): the context breakdown. */
export type Totals = { input: number; output: number; cached: number; uncached: number; cacheWrite: number; cost?: number; costPartial?: boolean };

/** 453, 241.1k, 54.4M. */
export const tokens = (n: number) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`);

/** Running Bash calls the CLI runs as a foreground task, running bash mode commands, and running foreground inline tasks: Run in background applies (GH-440, GH-485, GH-1075). */
export const foregroundShells = (v: SessionView, inline = true): Shell[] =>
  wholeParts(v).flatMap((p) => (p.type === "bash" && p.status === "running" && !p.shell ? [bashShell(p)] : p.type === "tool_call" && p.tool === "Bash" && p.status === "running" && p.shell === "foreground" ? [p] : inline && p.type === "tool_call" && inlineTaskTool(p.tool) && p.status === "running" && !(p.input as { run_in_background?: unknown } | undefined)?.run_in_background ? [p] : []));
