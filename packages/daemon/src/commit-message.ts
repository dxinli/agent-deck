// Claude writes a commit message for the checked files (Commit box; wire `git.commitMessage`): one-shot
// `claude -p` on the user's Claude Code CLI (ADR-0011; the agent SDK is gone). The diff comes from `gitCommitDiff`;
// nothing is logged.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeError } from "./git.ts";
import type { CommitDiff } from "./git-write.ts";
import { CLAUDE_MISSING_HINT, claudeBin } from "./claude-bin.ts";
import { claudeEnv } from "./claude-env.ts";
import { CODEX_MISSING_HINT, codexBin } from "./codex-bin.ts";
import { PI_MISSING_HINT, piBin } from "./pi-bin.ts";
import { DEFAULT_COMMIT_INSTRUCTION, type Settings } from "@agent-deck/protocol";

/** The Claude model when none is set (`git.commitMessageModel`): one-shot, cheap and fast. */
export const DEFAULT_COMMIT_MODEL = "haiku";
/** Test seam: the generation timeout. */
export const generateConfig = { timeout: 120_000 };

export const DEFAULT_INSTRUCTION = DEFAULT_COMMIT_INSTRUCTION;
/** The system prompt of the generator. */
export const COMMIT_SYSTEM = "You write git commit messages. Reply with the commit message only: no preamble, no code fence, no quotes. Keep every length limit the instruction sets; count the characters of the subject line. Wrap body lines at 72 characters unless the instruction says otherwise.";

/** The project's own instruction, else the global one, else the built-in; a blank value counts as unset. */
export function instructionFor(git: Pick<Settings["git"], "commitMessageInstruction" | "commitMessageInstructions">, project?: string): string {
  const own = project !== undefined && Object.hasOwn(git.commitMessageInstructions, project) ? git.commitMessageInstructions[project]!.trim() : "";
  return own || git.commitMessageInstruction.trim() || DEFAULT_INSTRUCTION;
}

export function promptFor(instruction: string, d: CommitDiff): string {
  const note =
    d.cut === "chars" ? `\nThe diff was truncated to ${d.diff.length} of ${d.total} characters; the file list above is complete.`
    : d.cut === "patch" ? "\nThe patch was too large to include; only the file list is given."
    : "";
  return `${instruction}\n\nThe changes to commit (git diff):\n\n${d.diff}${note}`;
}

const LOGIN_TEXT = "Not logged in · Please run /login";
const LOGIN_RE = /not logged in|please run \/login|invalid api key|authentication_error|authentication failed/i;

/** The reply text: trimmed, one surrounding code fence removed. */
export const unfence = (text: string) => text.trim().replace(/^```[^\n]*\n([\s\S]*?)\n?```$/, "$1").trim();

/** Arguments of the one-shot CLI: print mode, JSON result, one turn, no tools, MCP servers, plugins or hooks.
 *  User settings stay loaded so the provider configured there (ADR-0043: base URL, token, model) is used; --safe-mode
 *  skips plugins, hooks and custom commands while keeping auth and model selection. */
export function commitArgs(prompt: string, model: string): string[] {
  return [
    "-p",
    prompt,
    "--model",
    model || DEFAULT_COMMIT_MODEL,
    "--max-turns",
    "1",
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "",
    "--system-prompt",
    COMMIT_SYSTEM,
    "--setting-sources",
    "user",
    "--safe-mode",
    "--strict-mcp-config",
    "--disable-slash-commands",
  ];
}

type CliResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timeout: boolean };

function runOneShot(args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, timeoutMs: number, bin = claudeBin(), stdin?: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: [stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      reject(e);
      return;
    }
    if (stdin !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(stdin);
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    let timeout = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const timer = setTimeout(() => {
      timeout = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d: Buffer) => (stdout = (stdout + d.toString("utf8")).slice(-4 * 1024 * 1024)));
    child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-256 * 1024)));
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", (code, sig) => finish(() => resolve({ code, signal: sig, stdout, stderr, timeout })));
  });
}

/** The JSON result object of the print output, scanning lines from the end. */
function resultOf(stdout: string): { subtype?: string; is_error?: boolean; result?: unknown; errors?: unknown; type?: string } | undefined {
  for (const line of stdout.split("\n").reverse()) {
    try {
      const j = JSON.parse(line);
      if (j && typeof j === "object" && !Array.isArray(j)) return j;
    } catch {
      // a log line
    }
  }
  return undefined;
}

/** Asks Claude once through `claude -p`. Throws WorktreeError `cancelled`, `timeout`, `generate_auth` or `generate_failed`. */
export async function generateCommitMessage(o: { cwd: string; prompt: string; signal: AbortSignal; model?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  if (o.signal.aborted) throw new WorktreeError("cancelled", "cancelled");
  let bin: string;
  try {
    bin = claudeBin();
  } catch (e) {
    throw new WorktreeError("generate_failed", `${(e as Error).message}. ${CLAUDE_MISSING_HINT}`);
  }
  let r: CliResult;
  try {
    r = await runOneShot(commitArgs(o.prompt, o.model || DEFAULT_COMMIT_MODEL), o.cwd, o.env ?? claudeEnv(), o.signal, generateConfig.timeout, bin);
  } catch (e) {
    throw o.signal.aborted ? new WorktreeError("cancelled", "cancelled") : new WorktreeError("generate_failed", (e as Error).message);
  }
  if (o.signal.aborted) throw new WorktreeError("cancelled", "cancelled");
  if (r.timeout) {
    throw new WorktreeError("timeout", "Claude did not answer in time");
  }
  if (r.signal && r.code === null) {
    // Killed externally: the abort listener was not ours vs timeout.
    throw new WorktreeError("generate_failed", "Claude was stopped before it answered");
  }
  const res = resultOf(r.stdout);
  const text = typeof res?.result === "string" ? res.result : "";
  const errors = Array.isArray(res?.errors) ? res.errors.filter((x): x is string => typeof x === "string").join("; ") : "";
  if (res && res.is_error === false && res.subtype !== "error") {
    const msg = unfence(text);
    if (!msg) throw new WorktreeError("generate_failed", "Claude returned no message");
    return msg;
  }
  const detail = [text, errors, r.stderr].filter(Boolean).join("\n").trim();
  if (LOGIN_RE.test(detail)) throw new WorktreeError("generate_auth", text.trim() || LOGIN_TEXT);
  throw new WorktreeError("generate_failed", detail.split("\n").find((l) => l.trim())?.slice(0, 400) || `Claude failed (${res?.subtype ?? `exit ${r.code}`})`);
}

/** Claude model aliases the default `git.commitMessageModel` may hold; a Codex run lets Codex pick its own model instead. */
const CLAUDE_MODEL_RE = /^(?:claude|haiku|sonnet|opus)/i;

/** The `--model` value for a Codex run: omitted for an empty value or a Claude alias (`haiku` is the default). */
export const codexCommitModel = (model?: string): string | undefined => {
  const m = (model ?? "").trim();
  return !m || CLAUDE_MODEL_RE.test(m) ? undefined : m;
};

/** Arguments of the one-shot Codex generator: ephemeral (no rollout written), read-only sandbox, final message to `outFile`, prompt on stdin. */
export function codexCommitArgs(outFile: string, model?: string): string[] {
  const args = ["exec", "--ephemeral", "--sandbox", "read-only", "--color", "never", "--skip-git-repo-check"];
  const m = codexCommitModel(model);
  if (m) args.push("--model", m);
  args.push("--output-last-message", outFile, "-");
  return args;
}

/** Asks Codex once through `codex exec` (one-shot, like `claude -p` for Claude): no rollouts, read-only sandbox. Throws WorktreeError cancelled, timeout, generate_auth or generate_failed. */
export async function generateCodexCommitMessage(o: { cwd: string; prompt: string; signal: AbortSignal; model?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  if (o.signal.aborted) throw new WorktreeError("cancelled", "cancelled");
  let bin: string;
  try {
    bin = codexBin();
  } catch (e) {
    throw new WorktreeError("generate_failed", `${(e as Error).message}. ${CODEX_MISSING_HINT}`);
  }
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-commit-"));
  const outFile = join(dir, "message.txt");
  try {
    let r: CliResult;
    try {
      r = await runOneShot(codexCommitArgs(outFile, o.model), o.cwd, o.env ?? process.env, o.signal, generateConfig.timeout, bin, `${COMMIT_SYSTEM}\n\n${o.prompt}`);
    } catch (e) {
      throw o.signal.aborted ? new WorktreeError("cancelled", "cancelled") : new WorktreeError("generate_failed", (e as Error).message);
    }
    if (o.signal.aborted) throw new WorktreeError("cancelled", "cancelled");
    if (r.timeout) throw new WorktreeError("timeout", "Codex did not answer in time");
    const detail = [r.stderr, r.stdout].filter(Boolean).join("\n").trim();
    if (r.code !== 0 || r.signal) {
      if (LOGIN_RE.test(detail)) throw new WorktreeError("generate_auth", detail.split("\n").find((l) => l.trim())?.slice(0, 400) || LOGIN_TEXT);
      throw new WorktreeError("generate_failed", detail.split("\n").find((l) => l.trim())?.slice(0, 400) || `Codex failed (exit ${r.code ?? r.signal})`);
    }
    let text = "";
    try {
      text = readFileSync(outFile, "utf8");
    } catch {
      // Older or changed Codex: fall back to the last non-empty output line.
      text = r.stdout.trim().split("\n").at(-1) ?? "";
    }
    const msg = unfence(text);
    if (!msg) throw new WorktreeError("generate_failed", "Codex returned no message");
    return msg;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The `--model` value for a Pi run: omitted for an empty value or a Claude alias (Pi picks its own model; ADR-0014). */
export const piCommitModel = (model?: string): string | undefined => {
  const m = (model ?? "").trim();
  return !m || CLAUDE_MODEL_RE.test(m) ? undefined : m;
};

/** Arguments of the one-shot Pi generator: print mode, no session, no tools/extensions/skills/context/MCP; prompt on stdin. */
export function piCommitArgs(model?: string): string[] {
  const args = ["--print", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp", "--system-prompt", COMMIT_SYSTEM];
  const m = piCommitModel(model);
  if (m) args.push("--model", m);
  return args;
}

/** Asks Pi once through `pi --print --no-session` (one-shot, like `claude -p`): no session file, no tools. Throws WorktreeError cancelled, timeout, generate_auth or generate_failed. */
export async function generatePiCommitMessage(o: { cwd: string; prompt: string; signal: AbortSignal; model?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  if (o.signal.aborted) throw new WorktreeError("cancelled", "cancelled");
  let bin: string;
  try {
    bin = piBin();
  } catch (e) {
    throw new WorktreeError("generate_failed", `${(e as Error).message}. ${PI_MISSING_HINT}`);
  }
  let r: CliResult;
  try {
    r = await runOneShot(piCommitArgs(o.model), o.cwd, o.env ?? process.env, o.signal, generateConfig.timeout, bin, o.prompt);
  } catch (e) {
    throw o.signal.aborted ? new WorktreeError("cancelled", "cancelled") : new WorktreeError("generate_failed", (e as Error).message);
  }
  if (o.signal.aborted) throw new WorktreeError("cancelled", "cancelled");
  if (r.timeout) throw new WorktreeError("timeout", "Pi did not answer in time");
  if (r.signal && r.code === null) throw new WorktreeError("generate_failed", "Pi was stopped before it answered");
  const detail = [r.stderr, r.stdout].filter(Boolean).join("\n").trim();
  if (r.code !== 0) {
    if (LOGIN_RE.test(detail)) throw new WorktreeError("generate_auth", detail.split("\n").find((l) => l.trim())?.slice(0, 400) || LOGIN_TEXT);
    throw new WorktreeError("generate_failed", detail.split("\n").find((l) => l.trim())?.slice(0, 400) || `Pi failed (exit ${r.code})`);
  }
  const msg = unfence(r.stdout);
  if (!msg) throw new WorktreeError("generate_failed", "Pi returned no message");
  return msg;
}
