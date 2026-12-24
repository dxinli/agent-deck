// Where the Codex CLI comes from (spec GH-47, spike): the user's own `codex` on PATH (or CODEX_UI_CODEX_BIN overriding
// it). agent-deck never bundles or installs a CLI.
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

const namesOf = (platform: NodeJS.Platform) => (platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat", "codex"] : ["codex"]);

/** The CLI path, or undefined when none is installed. `env`: PATH and CODEX_UI_CODEX_BIN. */
export function findCodexBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists = existsSync): string | undefined {
  const override = env.CODEX_UI_CODEX_BIN?.trim();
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
export function codexBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const bin = findCodexBin(env, platform);
  if (bin) return bin;
  const override = env.CODEX_UI_CODEX_BIN?.trim();
  throw new Error(
    override
      ? `CODEX_UI_CODEX_BIN=${override} does not point to an existing Codex CLI`
      : "the Codex CLI (codex) is not installed or not on PATH; install Codex CLI or set CODEX_UI_CODEX_BIN",
  );
}

export const CODEX_MISSING_HINT = "Install Codex CLI (npm install -g @openai/codex) and make sure `codex` is on PATH, or set CODEX_UI_CODEX_BIN to its path.";

/** The version baseline verified by the spike: codex-cli >= 0.179.0 with hooks stable and enabled. 0.179.0 also
 *  supports the `--no-daemon` launch baseline (GH-82), so no separate minimum is needed. */
export const CODEX_MIN_VERSION = "0.179.0";
