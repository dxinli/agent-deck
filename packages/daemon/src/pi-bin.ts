// Where the Pi CLI comes from (ADR-0014): the user's own `pi` on PATH (or PI_UI_PI_BIN overriding
// it). agent-deck never bundles or installs a CLI.
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const namesOf = (platform: NodeJS.Platform) => (platform === "win32" ? ["pi.exe", "pi.cmd", "pi.bat", "pi"] : ["pi"]);

/** The CLI path, or undefined when none is installed. `env`: PATH and PI_UI_PI_BIN. */
export function findPiBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists = existsSync): string | undefined {
  const override = env.PI_UI_PI_BIN?.trim();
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
export function piBin(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const bin = findPiBin(env, platform);
  if (bin) return bin;
  const override = env.PI_UI_PI_BIN?.trim();
  throw new Error(
    override
      ? `PI_UI_PI_BIN=${override} does not point to an existing Pi CLI`
      : "the Pi CLI (pi) is not installed or not on PATH; install Pi CLI or set PI_UI_PI_BIN",
  );
}

export const PI_MISSING_HINT = "Install Pi CLI (https://pi.dev) and make sure `pi` is on PATH, or set PI_UI_PI_BIN to its path.";

/** The version baseline verified by the spike: pi >= 1.11.0. */
export const PI_MIN_VERSION = "1.11.0";

/** The Pi agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export const piAgentDir = (env: NodeJS.ProcessEnv = process.env): string => env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".pi", "agent");