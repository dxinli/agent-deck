// The Claude Code CLI adapter (GH-49): the existing Claude Code-specific behaviour behind the narrow CliAdapter
// seam. It composes the current Claude helpers (binary lookup, `--settings` hooks, hook payload parser/reducer,
// `~/.claude/projects` reader/probe/holders, image paste folder, launch command) so the manager, hooks and Transcript
// paths consume one adapter interface and never call Claude helpers directly. Behaviour is unchanged from GH-19..GH-20.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CLAUDE_MISSING_HINT, claudeBin, findClaudeBin } from "../claude-bin.ts";
import { claudeImagesOf, scratchpadBases } from "../artifact-preview.ts";
import { patchScan, transcriptStamp } from "../session-scan.ts";
import { liveHolders } from "../transcript.ts";
import { findTranscriptFile, getTranscriptInfo, listTranscripts, projectFolder, transcriptFile, UUID } from "../transcript-reader.ts";
import { createTimelineReader } from "../tui-hooks/timeline.ts";
import { parseHook } from "../tui-hooks/events.ts";
import { HOOK_SCRIPT_NAME, hookUrl, removeSettings, settingsJson, writeHookScript, writeSettings } from "../tui-hooks/settings.ts";
import { expireCard, initialHookState, reduce } from "../tui-hooks/state.ts";
import { createTranscriptProbe, resumeTarget as claudeResumeTarget } from "../tui-session/transcript-probe.ts";
import { quote } from "../tui-session/quote.ts";
import {
  CLI_CAPABILITY_KEYS,
  type CliAdapter,
  type CliCapabilities,
  type CliFailure,
  type CliHookInstallation,
  type CliTranscriptInfo,
  type CliTranscriptProbe,
  type CliVersionRun,
} from "./adapter.ts";

export type ClaudeAdapterOptions = {
  /** Binary resolver override (tests / daemon option); default: `findClaudeBin() ?? claudeBin()`. */
  claudeBin?: () => string;
  /** The env of the CLI started for `cwd`: the Project's Claude account (ADR-0011). */
  envFor?: (cwd: string) => NodeJS.ProcessEnv;
  /** The Claude projects folder (`~/.claude/projects`); undefined: transcript features answer empty. */
  projectsDir?: string;
  /** The Claude config folder (`~/.claude`); holder files live in `<claudeDir>/sessions/<pid>.json`. */
  claudeDir?: string;
  /** Test seam: transcript-reality probe override. */
  transcript?: CliTranscriptProbe;
  /** Test seam / daemon legacy read path: the transcript main-chain source. */
  mainOf?: (ref: { file: string; id: string; cwd: string }) => Promise<readonly unknown[]>;
  /** Read transcript files directly (streaming, incremental appends, bounded cache); the daemon production path. */
  incrementalTranscripts?: boolean;
  /** Where the Claude CLI's temp folders live (scratchpad and pasted images); default scratchpadBases. */
  imageBases?: string[];
  /** Test seam: the `--version` command runner; default spawns `<bin> --version`. */
  versionRun?: (bin: string) => Promise<CliVersionRun>;
};

/** The launch command of tmux `new-session` (DESIGN section 7): the login shell in `cwd` running `claude` with a fresh
 *  or resumed Claude Session ID; every interpolated value goes through quote() (C9). `resume: true` or a Claude Session
 *  ID resumes that conversation (`--resume`); absent or "new" starts `--session-id <sessionId>`.
 *  The inner script is built first and quoted exactly once as the `-c` argument: quote() of a value inside single quotes
 *  cannot nest (a `'` closes the quoting), so the values are quoted inside the script and the script itself is quoted. */
export const claudeStartCommand = ({
  cwd,
  claudeBin: bin,
  sessionId,
  resume,
  settingsFile,
  env,
}: {
  cwd: string;
  claudeBin: string;
  sessionId: string;
  /** `true` or a Claude Session ID: resume that conversation (`--resume`); absent or "new": start `--session-id <sessionId>`. */
  resume?: string | boolean;
  /** M2: the per-session hook settings file, merged by the CLI (`--settings`). */
  settingsFile?: string;
  /** The CLI's env (ADR-0011: the Project's Claude account): only the keys that differ from this daemon's environment are applied. */
  env?: NodeJS.ProcessEnv;
}): string => {
  const resumed = resume === true || (typeof resume === "string" && resume !== "new");
  const settings = settingsFile ? `--settings ${quote(settingsFile)} ` : "";
  const script = `cd ${quote(cwd)} && exec ${quote(bin)} ${settings}${resumed ? `--resume ${quote(sessionId)}` : `--session-id ${quote(sessionId)}`}`;
  let envPart = "";
  if (env) {
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const) {
      const value = env[key];
      if (value === process.env[key]) continue;
      envPart += value === undefined ? `unset ${key}; ` : `export ${key}=${quote(value)}; `;
    }
  }
  return `unset PATH; ${envPart}exec "$SHELL" -lic ${quote(script)}`;
};

/** The Claude `--version` runner: bounded, never throws (a missing binary answers status 127 like a shell). */
const spawnVersionRun = (bin: string): Promise<CliVersionRun> =>
  new Promise((resolve) => {
    const child = spawn(bin, ["--version"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => (stdout += d));
    child.stderr?.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, 5_000);
    timer.unref?.();
    const done = (status: number) => {
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, stdout, stderr });
    };
    child.on("error", (err) => done((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1));
    child.on("close", (code) => done(code ?? 1));
  });

/** The adapter's capability table: Claude Code currently supports every feature in the app. */
const CAPABILITIES: CliCapabilities = Object.fromEntries(CLI_CAPABILITY_KEYS.map((key) => [key, { supported: true }])) as CliCapabilities;

/** Builds the Claude Code CLI adapter. Every Claude-specific path/format lives here or in the Claude helper modules it
 *  composes; callers see only the CliAdapter interface. */
export function createClaudeAdapter(o: ClaudeAdapterOptions = {}): CliAdapter {
  const projectsDir = o.projectsDir;
  const claudeDir = o.claudeDir ?? `${process.env.HOME ?? ""}/.claude`;
  const probe = o.transcript ?? (projectsDir ? createTranscriptProbe({ projectsDir, claudeDir }) : undefined);
  const reader = o.mainOf ? createTimelineReader({ mainOf: o.mainOf }) : o.incrementalTranscripts ? createTimelineReader({ incremental: true }) : undefined;
  const versionRun = o.versionRun ?? spawnVersionRun;

  const resolveBinary = (): { bin: string } | CliFailure => {
    try {
      const bin = o.claudeBin ? o.claudeBin() : (findClaudeBin() ?? claudeBin());
      if (!bin || !existsSync(bin)) return { code: "claude_missing", message: `the Claude Code CLI${bin ? ` at ${bin}` : ""} is not installed. ${CLAUDE_MISSING_HINT}` };
      return { bin };
    } catch (e) {
      return { code: "claude_missing", message: `${(e as Error).message}. ${CLAUDE_MISSING_HINT}` };
    }
  };

  const inside = (p: string, dir: string) => {
    const rel = relative(dir, p);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };

  return {
    id: "claude",
    capabilities: CAPABILITIES,
    resolveBinary,
    async version(bin: string): Promise<string | undefined> {
      try {
        const res = await versionRun(bin);
        if (res.status !== 0) return undefined;
        return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(res.stdout)?.[1];
      } catch {
        return undefined;
      }
    },
    isSessionId: (id: string) => UUID.test(id),
    newSessionId: () => randomUUID(),
    launchCommand: ({ cwd, bin, cliSessionId, resume, hooks }) =>
      claudeStartCommand({
        cwd,
        claudeBin: bin,
        sessionId: cliSessionId,
        resume,
        ...(hooks?.ok && hooks.settingsFile && { settingsFile: hooks.settingsFile }),
        ...(o.envFor && { env: o.envFor(cwd) }),
      }),
    hooks: {
      install: ({ sessionId, token, baseUrl, hooksDir }): CliHookInstallation => {
        const script = writeHookScript(hooksDir);
        const settingsFile = join(hooksDir, `${sessionId}.json`);
        writeSettings(settingsFile, settingsJson(hookUrl(baseUrl, sessionId, token), { node: process.execPath, script }));
        return { ok: true, settingsFile };
      },
      remove: (hooksDir, sessionId) => removeSettings(join(hooksDir, `${sessionId}.json`)),
      sweep: (hooksDir, keep) => {
        for (const name of readdirSync(hooksDir)) {
          if (name === HOOK_SCRIPT_NAME) continue;
          const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i.exec(name);
          if (m && !keep(m[1]!)) removeSettings(join(hooksDir, name));
        }
      },
      parse: parseHook,
      initialState: initialHookState,
      reduce,
      expireCard,
    },
    transcript: {
      available: !!projectsDir,
      file: (cwd, cliSessionId) => (projectsDir ? transcriptFile(projectsDir, cwd, cliSessionId) : undefined),
      ownsPath: (file, cwd, cliSessionId) => {
        if (!projectsDir) return false;
        try {
          const got = resolve(file);
          return dirname(got) === resolve(projectsDir, projectFolder(cwd)) && basename(got) === `${cliSessionId}.jsonl`;
        } catch {
          return false;
        }
      },
      exists: (cwd, cliSessionId) => {
        if (!projectsDir) return false;
        return existsSync(transcriptFile(projectsDir, cwd, cliSessionId));
      },
      probe,
      reader,
      info: (cliSessionId, opts) => (projectsDir ? getTranscriptInfo(projectsDir, cliSessionId, opts) : Promise.resolve(undefined)),
      list: (): Promise<CliTranscriptInfo[]> => (projectsDir ? listTranscripts(projectsDir) : Promise.resolve([])),
      stamp: () => (projectsDir ? transcriptStamp(projectsDir) : Promise.resolve(undefined)),
      patch: (last, stamp) => (projectsDir ? patchScan(last, stamp, projectsDir, (id) => getTranscriptInfo(projectsDir, id)) : Promise.resolve(undefined)),
      find: (cliSessionId, cwd) => (projectsDir ? findTranscriptFile(projectsDir, cliSessionId, cwd) : Promise.resolve(undefined)),
      resumeTarget: (rt) =>
        projectsDir
          ? claudeResumeTarget({ ...rt, projectsDir })
          : Promise.resolve(
              rt.fresh
                ? { claudeSessionId: (rt.newId ?? randomUUID)(), resumed: false, reason: "fresh" }
                : { claudeSessionId: rt.stored ?? (rt.newId ?? randomUUID)(), resumed: rt.stored !== undefined, reason: rt.stored ? "stored" : "fresh" },
            ),
    },
    liveHolders: () => liveHolders(claudeDir),
    findImage: (cwd, cliSessionId, n) => {
      const nameRe = new RegExp(`^${n}\\.(png|jpe?g|gif|webp|avif|bmp)$`, "i");
      for (const base of o.imageBases ?? scratchpadBases(process.platform, tmpdir(), process.getuid?.())) {
        const dir = claudeImagesOf(cwd, cliSessionId, base);
        if (!dir) continue;
        try {
          const l = lstatSync(dir);
          if (l.isSymbolicLink() || !l.isDirectory()) continue;
          const root = realpathSync(dir);
          const baseReal = realpathSync(base);
          if (!inside(root, baseReal)) continue;
          const entry = readdirSync(root).find((f) => nameRe.test(f));
          if (!entry) continue;
          const candidate = join(root, entry);
          const lf = lstatSync(candidate);
          if (lf.isSymbolicLink() || !lf.isFile()) continue;
          const file = realpathSync(candidate);
          if (!inside(file, root)) continue;
          return { path: file, root };
        } catch {
          continue;
        }
      }
      return undefined;
    },
  };
}