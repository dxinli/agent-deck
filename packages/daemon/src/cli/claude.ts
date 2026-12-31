// The Claude Code CLI adapter (GH-49): the existing Claude Code-specific behaviour behind the narrow CliAdapter
// seam. It composes the current Claude helpers (binary lookup, `--settings` hooks, hook payload parser/reducer,
// `~/.claude/projects` reader/probe/holders, image paste folder, launch command) so the manager, hooks and Transcript
// paths consume one adapter interface and never call Claude helpers directly. Behaviour is unchanged from GH-19..GH-20.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CLAUDE_MISSING_HINT, claudeBin, findClaudeBin } from "../claude-bin.ts";
import { claudeImagesOf, scratchpadBases } from "../artifact-preview.ts";
import { inspectPromptImageFile } from "../codex-images.ts";
import { patchScan, transcriptStamp } from "../session-scan.ts";
import { liveHolders } from "../transcript.ts";
import { findTranscriptFile, findTranscriptFileSync, getTranscriptInfo, listTranscripts, projectFolder, transcriptFile, UUID } from "../transcript-reader.ts";
import { createTimelineReader } from "../tui-hooks/timeline.ts";
import { parseHook } from "../tui-hooks/events.ts";
import { HOOK_SCRIPT_NAME, hookUrl, removeSettings, settingsJson, writeHookScript, writeSettings } from "../tui-hooks/settings.ts";
import { expireCard, initialHookState, reduce } from "../tui-hooks/state.ts";
import { createTranscriptProbe, resumeTarget as claudeResumeTarget } from "../tui-session/transcript-probe.ts";
import { loginShellCommand, quote } from "../tui-session/quote.ts";
import { runBinary } from "./run-binary.ts";
import {
  CLI_CAPABILITY_KEYS,
  ownsRelocatedTranscript,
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
  const envPart: string[] = [];
  if (env) {
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const) {
      const value = env[key];
      if (value === process.env[key]) continue;
      envPart.push(value === undefined ? `unset ${key}` : `export ${key}=${quote(value)}`);
    }
  }
  return loginShellCommand(script, envPart);
};

/** The Claude `--version` runner: bounded, never throws (a missing binary answers status 127 like a shell). */
const spawnVersionRun = (bin: string): Promise<CliVersionRun> => runBinary(bin, ["--version"]);

/** The adapter's capability table: Claude Code currently supports every feature in the app, and its commit-message
 *  model field accepts Claude model aliases (`haiku`, `sonnet`, ...). `imagePaste` is the daemon's bracketed-paste
 *  path input (`tui.imagePaste`), which the CLI itself turns into a `[Image #N]` attachment and its own paste file. */
const CAPABILITIES: CliCapabilities = {
  ...(Object.fromEntries(CLI_CAPABILITY_KEYS.map((key) => [key, { supported: true }])) as CliCapabilities),
  imagePaste: { supported: true, daemonImageAttach: true },
  commitMessage: { supported: true, commitMessageModelAliases: true },
  skillInvocation: { supported: true, skillInvocationPrefix: "/" },
};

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
    login: { args: ["auth", "login"], title: "Claude login" },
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
      file: (cwd, cliSessionId) => {
        if (!projectsDir) return undefined;
        // The canonical path of the record's cwd, else the transcript found by id in another project folder (Resume
        // in another directory keeps writing the original file); the canonical path stays when no file exists yet.
        return findTranscriptFileSync(projectsDir, cliSessionId, cwd)?.file ?? transcriptFile(projectsDir, cwd, cliSessionId);
      },
      ownsPath: (file, cwd, cliSessionId) => {
        if (!projectsDir) return false;
        try {
          const got = resolve(file);
          if (basename(got) !== `${cliSessionId}.jsonl`) return false;
          if (dirname(got) === resolve(projectsDir, projectFolder(cwd))) return true;
          // Another folder's file counts only while the record's own cwd has none: the moved-cwd fallback.
          return ownsRelocatedTranscript(got, findTranscriptFileSync(projectsDir, cliSessionId, cwd)?.file);
        } catch {
          return false;
        }
      },
      exists: (cwd, cliSessionId) => !!projectsDir && !!findTranscriptFileSync(projectsDir, cliSessionId, cwd),
      probe,
      reader,
      info: (cliSessionId, opts) => (projectsDir ? getTranscriptInfo(projectsDir, cliSessionId, opts) : Promise.resolve(undefined)),
      list: (): Promise<CliTranscriptInfo[]> => (projectsDir ? listTranscripts(projectsDir) : Promise.resolve([])),
      stamp: () => (projectsDir ? transcriptStamp(projectsDir) : Promise.resolve(undefined)),
      patch: (last, stamp) => (projectsDir ? patchScan(last, stamp, projectsDir, (id, file) => getTranscriptInfo(projectsDir, id, file ? { file } : {})) : Promise.resolve(undefined)),
      find: (cliSessionId, cwd) => (projectsDir ? findTranscriptFile(projectsDir, cliSessionId, cwd) : Promise.resolve(undefined)),
      resumeTarget: (rt) =>
        projectsDir
          ? claudeResumeTarget({ ...rt, projectsDir })
          : Promise.resolve(
              rt.fresh
                ? { cliSessionId: (rt.newId ?? randomUUID)(), resumed: false, reason: "fresh" }
                : { cliSessionId: rt.stored ?? (rt.newId ?? randomUUID)(), resumed: rt.stored !== undefined, reason: rt.stored ? "stored" : "fresh" },
            ),
    },
    liveHolders: () => liveHolders(claudeDir),
    attachImage: (path) => {
      const checked = inspectPromptImageFile(path, { label: "Claude" });
      if (!checked.ok) return { code: checked.stage === "path" ? "bad_request" : "image_unsupported", message: checked.message };
      // Send the path as a bracketed paste: Claude Code's paste handler reads the image file itself, replaces the paste
      // with `[Image #N]` and copies the image into its own paste folder (where findImage resolves it for preview).
      return { input: `\x1b[200~${path}\x1b[201~ ` };
    },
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