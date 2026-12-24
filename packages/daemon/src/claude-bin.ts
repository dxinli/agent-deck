// Where the Claude Code CLI comes from (ADR-0011, OPS "Claude Code CLI"): the user's own `claude` on PATH (or
// AGENT_DECK_CLAUDE_BIN overriding it). agent-deck no longer bundles a CLI through an agent SDK.
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

const namesOf = (platform: NodeJS.Platform) => (platform === "win32" ? ["claude.exe", "claude.cmd", "claude.bat", "claude"] : ["claude"]);

/** The CLI path, or undefined when none is installed. `env`: PATH and AGENT_DECK_CLAUDE_BIN. */
export function findClaudeBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists = existsSync): string | undefined {
  const override = env.AGENT_DECK_CLAUDE_BIN?.trim();
  if (override) return exists(override) ? override : undefined;
  const path = env.PATH ?? env.Path ?? "";
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    for (const name of namesOf(platform)) {
      const file = join(dir, name);
      if (!exists(file)) continue;
      if (platform !== "win32") {
        try {
          if (!statSync(file).isFile()) continue;
          // A non-executable file on PATH is not the CLI.
          if ((statSync(file).mode & 0o111) === 0) continue;
        } catch {
          continue;
        }
      }
      return file;
    }
  }
  return undefined;
}

/** The CLI path; throws with an install hint when no CLI is found. */
export function claudeBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const bin = findClaudeBin(env, platform);
  if (bin) return bin;
  const override = env.AGENT_DECK_CLAUDE_BIN?.trim();
  throw new Error(
    override
      ? `AGENT_DECK_CLAUDE_BIN=${override} does not point to an existing Claude Code CLI`
      : "the Claude Code CLI (claude) is not installed or not on PATH; install Claude Code or set AGENT_DECK_CLAUDE_BIN",
  );
}

export const CLAUDE_MISSING_HINT = "Install Claude Code (https://claude.com/claude-code) and make sure `claude` is on PATH, or set AGENT_DECK_CLAUDE_BIN to its path.";