// The Codex CLI adapter (GH-51, spec GH-47): the interactive Codex TUI behind the CliAdapter seam. Verified facts: `codex --no-daemon` starts the interactive TUI without the shared background
// server (GH-82; verified in 0.179.0), `codex --no-daemon resume -C <cwd> <id>` resumes with the recorded cwd, a new
// session has no id at launch (lock file first, rollout `session_meta` after the first prompt), and rollouts live under
// `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` (or compressed `.jsonl.zst`, read transparently and
// read-only, GH-80) alongside
// subagent child rollouts that are excluded from the session list (GH-53 reads them under their parent subagent run).
// GH-51 never uses a non-TUI Codex driver (no `codex exec --json`, app-server or ACP). Full hook injection is GH-52;
// the read-only rollout reader, list stamps and incremental patch are GH-53 (`codex-transcript.ts`).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, type Dirent, type Stats } from "node:fs";
import { open as openAsync, readdir as readdirAsync, stat as statAsync, type FileHandle } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { CODEX_MIN_VERSION, CODEX_MISSING_HINT, codexBin, findCodexBin } from "../codex-bin.ts";
import { codexTitleFromText, createCodexTranscriptReader, firstUserMessage } from "../codex-transcript.ts";
import { codexAttachmentInput, codexImageBases, findCodexPromptImage, inspectPromptImageFile } from "../codex-images.ts";
import { isCompressedRollout, readRolloutPrefix } from "../codex-jsonl.ts";
import { loginShellCommand, quote } from "../tui-session/quote.ts";
import { runBinary } from "./run-binary.ts";
import {
  CODEX_HOOK_SCRIPT_NAME,
  codexHooksPendingTrust,
  expireCodexCard,
  initialCodexHookState,
  installCodexHooks,
  parseCodexHook,
  reduceCodexHook,
  removeCodexHooks,
  sweepCodexHooks,
} from "./codex-hooks.ts";
import {
  CLI_CAPABILITY_KEYS,
  ownsRelocatedTranscript,
  type CliAdapter,
  type CliCapabilities,
  type CliDiscoveryAdapter,
  type CliFailure,
  type CliHolder,
  type CliHookInstallation,
  type CliResumeTarget,
  type CliTranscriptInfo,
  type CliTranscriptProbe,
  type CliTranscriptStamp,
  type CliVersionRun,
} from "./adapter.ts";

/** Filesystem surface the Codex adapter reads (tests inject counting/fake operations). */
type CodexFs = {
  statSync(path: string): Stats;
  readFileSync(path: string, encoding: "utf8"): string;
  readdirSync(path: string): string[];
  readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  existsSync(path: string): boolean;
  openSync(path: string, flags: string): number;
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number;
  closeSync(fd: number): void;
  promises: {
    readdir(path: string): Promise<string[]>;
    stat(path: string): Promise<Stats>;
    open(path: string, flags: string): Promise<FileHandle>;
  };
};

const nodeCodexFs: CodexFs = {
  statSync: (path) => statSync(path),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  readdirSync: ((path: string, options?: { withFileTypes?: boolean }) =>
    options?.withFileTypes ? readdirSync(path, { withFileTypes: true }) : readdirSync(path)) as CodexFs["readdirSync"],
  existsSync: (path) => existsSync(path),
  openSync: (path, flags) => openSync(path, flags),
  readSync: (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position),
  closeSync: (fd) => closeSync(fd),
  promises: {
    readdir: (path) => readdirAsync(path),
    stat: (path) => statAsync(path),
    open: (path, flags) => openAsync(path, flags),
  },
};

export type CodexFsOverrides = Partial<Omit<CodexFs, "promises">> & { promises?: Partial<CodexFs["promises"]> };

export type CodexAdapterOptions = {
  /** Binary resolver override (tests / daemon option); default: `findCodexBin() ?? codexBin()`. */
  codexBin?: () => string;
  /** The Codex home folder (`$CODEX_HOME` or `~/.codex`); undefined: transcript features answer empty. */
  codexHome?: string;
  /** Where Codex's clipboard images live (default: the system temp folder; tests pass a fake folder). */
  imageBases?: string[];
  /** Test seam: the `--version` runner; default spawns `<bin> --version`. */
  versionRun?: (bin: string) => Promise<CliVersionRun>;
  /** Test seam: the `features list` runner; default spawns `<bin> features list`. */
  featuresRun?: (bin: string) => Promise<CliVersionRun>;
  /** Extra env for a launch in `cwd`: the Project's Codex API key account (CODEX_API_KEY), never sent to clients. */
  envFor?: (cwd: string) => Record<string, string>;
  /** Test seam: the active holder map; default probes `<codexHome>/thread-writer-locks` with non-blocking `flock`. */
  liveHolders?: () => Map<string, CliHolder>;
  /** Test seam: the lock table used only when `flock` is unavailable; default `/proc/locks`. */
  procLocksPath?: string;
  /** Test seam: filesystem operations with injected counters/fakes; default node:fs. */
  fs?: CodexFsOverrides;
  /** Test seam: async flock probe of one lock file; default runs async `flock` with a timeout. */
  flock?: (path: string, timeoutMs: number) => Promise<boolean | undefined>;
  /** Timeout for one flock holder probe (default 1 s; tests shorten it). */
  flockTimeoutMs?: number;
  now?: () => number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** One `/proc/locks` FLOCK line + inode field (the device major:minor pair is hex, so e.g. `00:1a:` carries letters). */
const FLOCK_INODE_RE = /FLOCK\b.*?(?:[0-9a-f]+:[0-9a-f]+:)(\d+)/i;
/** How long an unresolved Codex conversation id skips new rollout-tree walks (new rollouts are found within 5 s). */
const ROLLOUT_NEGATIVE_MS = 5_000;
const LOCATE_CACHE_MAX = 2048;
const FLOCK_PROBE_CONCURRENCY = 4;
const FLOCK_PROBE_TIMEOUT_MS = 1_000;
const HOLDER_PROBE_COALESCE_MS = 100;

/** Codex's launch command: interactive TUI in the recorded cwd; a resume passes the recorded cwd with `-C` (the spike
 *  verified that a different cwd without `-C` blocks on a modal). Every launch includes `--no-daemon` (GH-82 baseline
 *  verified in codex-cli 0.179.0) so concurrent Sessions do not contend on the shared daemon's locks/rollouts; the
 *  adapter preflight in create/restart enforces `CODEX_MIN_VERSION` (already 0.179.0), so no older CLI can reach here.
 *  Every interpolated value goes through quote(). The internal command uses no non-TUI driver (`exec`, app-server, ACP). */
export const codexStartCommand = ({
  cwd,
  bin,
  cliSessionId,
  resume,
  env,
}: {
  cwd: string;
  bin: string;
  cliSessionId: string;
  resume?: string | boolean;
  /** Extra env for this launch only (GH-52: the per-session Codex hook guard); quoted like every shell value. */
  env?: Record<string, string>;
}): string => {
  const resumed = resume === true || (typeof resume === "string" && resume !== "new");
  const target = typeof resume === "string" && resume !== "new" ? resume : cliSessionId;
  const script = resumed ? `cd ${quote(cwd)} && exec ${quote(bin)} --no-daemon resume -C ${quote(cwd)} ${quote(target)}` : `cd ${quote(cwd)} && exec ${quote(bin)} --no-daemon`;
  const envPart = env ? Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`) : [];
  return loginShellCommand(script, envPart);
};

const parseSemver = (v: string): { nums: [number, number, number]; pre: boolean } | undefined => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
  if (!m) return undefined;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: v.includes("-") };
};

/** True when `version` is at least the spike baseline (a pre-release of the baseline is below it). */
export const meetsCodexBaseline = (version: string, min = CODEX_MIN_VERSION): boolean => {
  const a = parseSemver(version);
  const b = parseSemver(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.nums[i]! !== b.nums[i]!) return a.nums[i]! > b.nums[i]!;
  }
  return !a.pre;
};

/** The adapter's capability table: after the gap follow-ups (account switching, config dialogs, commit messages,
 *  interactive commands, image paste, context meter) Codex supports every feature in the app. Its commit-message
 *  model field takes a Codex model id; Claude aliases (`haiku`, ...) are ignored so Codex uses its own default. */
const CAPABILITIES: CliCapabilities = {
  ...(Object.fromEntries(CLI_CAPABILITY_KEYS.map((key) => [key, { supported: true }])) as CliCapabilities),
  commitMessage: { supported: true, commitMessageModelAliases: false },
  imagePaste: { supported: true, daemonImageAttach: true },
  contextMeter: { supported: true, contextMeterQuery: true },
  promptDelivery: { supported: false, reason: "Codex reports SessionStart only on the first prompt, so startup prompt delivery is unavailable" },
  skillInvocation: { supported: true, skillInvocationPrefix: "$" },
};

/** The first line of a file, read incrementally (session_meta lines can be large). */
const firstLine = (fs: CodexFs, file: string, cap = 2 * 1024 * 1024): string | undefined => {
  if (isCompressedRollout(file)) {
    const text = readRolloutPrefix(file, cap);
    if (!text) return undefined;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    let out = "";
    let total = 0;
    while (total < cap) {
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      total += n;
      const chunk = buf.subarray(0, n).toString("utf8");
      out += chunk;
      const nl = out.indexOf("\n");
      if (nl >= 0) return out.slice(0, nl);
    }
    return out || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined)
      try {
        fs.closeSync(fd);
      } catch {}
  }
};

type RolloutMeta = { id: string; cwd?: string; child: boolean; parent?: string };
type Rollout = { id: string; file: string; cwd?: string; mtimeMs: number; bornMs: number; size: number };

const uuidFromRolloutName = (name: string): string | undefined => {
  const m = UUID_ANY.exec(name);
  return m?.[0] && UUID_RE.test(m[0]) ? m[0] : undefined;
};

const parseMeta = (fs: CodexFs, file: string): RolloutMeta | undefined => {
  const line = firstLine(fs, file);
  if (!line) return undefined;
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!row || typeof row !== "object") return undefined;
  const rec = row as { type?: unknown; payload?: unknown };
  const payload = (rec.payload && typeof rec.payload === "object" ? rec.payload : rec) as Record<string, unknown>;
  if (rec.type !== undefined && rec.type !== "session_meta") return undefined;
  const id = typeof payload.id === "string" && UUID_RE.test(payload.id) ? payload.id : typeof payload.session_id === "string" && UUID_RE.test(payload.session_id) ? payload.session_id : uuidFromRolloutName(file.split(/[\\/]/).pop() ?? "");
  if (!id) return undefined;
  const source = payload.source;
  const child =
    payload.thread_source === "subagent" ||
    (!!source && typeof source === "object" && "subagent" in (source as Record<string, unknown>)) ||
    typeof payload.parent_thread_id === "string";
  return {
    id,
    child,
    ...(typeof payload.parent_thread_id === "string" && UUID_RE.test(payload.parent_thread_id) && { parent: payload.parent_thread_id }),
    ...(typeof payload.cwd === "string" && { cwd: payload.cwd }),
  };
};

const newer = (a: Rollout, b: Rollout) => b.mtimeMs - a.mtimeMs || b.bornMs - a.bornMs || b.size - a.size || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Builds the Codex CLI adapter. */
export function createCodexAdapter(o: CodexAdapterOptions = {}): CliAdapter {
  const codexHome = o.codexHome ?? (process.env.CODEX_HOME?.trim() || `${process.env.HOME ?? ""}/.codex`);
  const { promises: promisesOverride, ...fsOverrides } = o.fs ?? {};
  const fs: CodexFs = { ...nodeCodexFs, ...fsOverrides, promises: { ...nodeCodexFs.promises, ...promisesOverride } };
  const now = o.now ?? Date.now;
  const imageBases = codexImageBases(o.imageBases);
  const versionRun = o.versionRun ?? ((bin: string) => runBinary(bin, ["--version"]));
  const featuresRun = o.featuresRun ?? ((bin: string) => runBinary(bin, ["features", "list"]));
  const sessionsDir = join(codexHome, "sessions");
  const locksDir = join(codexHome, "thread-writer-locks");
  const metaCache = new Map<string, { mtimeMs: number; size: number; meta: RolloutMeta | undefined }>();
  const META_CACHE_MAX = 2048;
  const rememberMeta = (file: string, value: { mtimeMs: number; size: number; meta: RolloutMeta | undefined }) => {
    metaCache.set(file, value);
    while (metaCache.size > META_CACHE_MAX) metaCache.delete(metaCache.keys().next().value!);
  };

  const resolveBinary = (): { bin: string } | CliFailure => {
    try {
      const bin = o.codexBin ? o.codexBin() : (findCodexBin() ?? codexBin());
      if (!bin || !fs.existsSync(bin)) return { code: "codex_missing", message: `the Codex CLI${bin ? ` at ${bin}` : ""} is not installed. ${CODEX_MISSING_HINT}` };
      return { bin };
    } catch (e) {
      return { code: "codex_missing", message: `${(e as Error).message}. ${CODEX_MISSING_HINT}` };
    }
  };

  const metaOf = (file: string, st?: { mtimeMs: number; size: number }): RolloutMeta | undefined => {
    let s = st;
    if (!s) {
      try {
        const stat = fs.statSync(file);
        s = { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        return undefined;
      }
    }
    const cached = metaCache.get(file);
    if (cached && cached.mtimeMs === s.mtimeMs && cached.size === s.size) return cached.meta;
    const meta = parseMeta(fs, file);
    rememberMeta(file, { ...s, meta });
    return meta;
  };

  /** Every rollout file under `$CODEX_HOME/sessions/YYYY/MM/DD` (read-only). */
  const rolloutFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      let entries: Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < 4) walk(p, depth + 1);
        } else if (e.isFile() && e.name.startsWith("rollout-") && (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.zst"))) out.push(p);
      }
    };
    walk(sessionsDir, 0);
    return out;
  };

  /** The rollout row of one stated file whose header is `meta` (a main rollout). */
  const toRollout = (file: string, st: { mtimeMs: number; birthtimeMs: number; size: number }, meta: RolloutMeta): Rollout => ({
    id: meta.id,
    file,
    ...(meta.cwd && { cwd: meta.cwd }),
    mtimeMs: st.mtimeMs,
    bornMs: st.birthtimeMs,
    size: st.size,
  });

  /** Main-session rollouts (subagent child rollouts excluded), newest first. */
  const rollouts = (): Rollout[] => {
    const list: Rollout[] = [];
    for (const file of rolloutFiles()) {
      let st: Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const meta = metaOf(file, st);
      if (!meta || meta.child) continue;
      list.push(toRollout(file, st, meta));
    }
    return list.sort(newer);
  };

  /** Main rollouts of one thread id, from the rollout files named for it (`rollout-...-<id>.jsonl[.zst]`): one directory
   *  walk and one stat/header per candidate instead of every rollout on disk (the session list and the 1 s transcript
   *  poll ask for one conversation's file by id repeatedly). */
  const mainRolloutsOf = (id: string): Rollout[] => {
    const list: Rollout[] = [];
    const want = id.toLowerCase();
    for (const file of rolloutFiles()) {
      const named = uuidFromRolloutName(file.split(/[\\/]/).pop() ?? "");
      if (!named || named.toLowerCase() !== want) continue;
      let st: Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const meta = metaOf(file, st);
      if (!meta || meta.child || meta.id !== id) continue;
      list.push(toRollout(file, st, meta));
    }
    return list.sort(newer);
  };

  const sameDir = (a: string | undefined, b: string) => {
    if (!a) return false;
    try {
      return resolve(a) === resolve(b);
    } catch {
      return a === b;
    }
  };

  /** Positive/negative rollout path caches: a known id only checks the cached file, an unknown id backs off 5 s. */
  const mainLocated = new Map<string, string>();
  const mainMissingUntil = new Map<string, number>();
  const anyLocated = new Map<string, string>();
  const anyMissingUntil = new Map<string, number>();
  const rememberLocated = (cache: Map<string, string>, id: string, file: string) => {
    cache.delete(id);
    cache.set(id, file);
    while (cache.size > LOCATE_CACHE_MAX) cache.delete(cache.keys().next().value!);
  };
  const rememberMissing = (cache: Map<string, number>, id: string) => {
    cache.delete(id);
    cache.set(id, now() + ROLLOUT_NEGATIVE_MS);
    while (cache.size > LOCATE_CACHE_MAX) cache.delete(cache.keys().next().value!);
  };
  const missingRecently = (cache: Map<string, number>, id: string) => {
    const until = cache.get(id);
    if (until === undefined) return false;
    if (now() < until) return true;
    cache.delete(id);
    return false;
  };
  const namedForId = (file: string, id: string) => {
    const named = uuidFromRolloutName(file.split(/[\\/]/).pop() ?? "");
    return !!named && named.toLowerCase() === id.toLowerCase();
  };
  const rolloutOfFile = (file: string, id: string, mainOnly: boolean): Rollout | undefined => {
    let st: Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return undefined;
    }
    const meta = metaOf(file, st);
    if (!meta || meta.id !== id || (mainOnly && meta.child)) return undefined;
    return toRollout(file, st, meta);
  };

  const locate = (id: string, cwd?: string, file?: string): Rollout | undefined => {
    if (file && namedForId(file, id)) {
      const direct = rolloutOfFile(file, id, true);
      if (direct) {
        mainMissingUntil.delete(id);
        rememberLocated(mainLocated, id, direct.file);
        return direct;
      }
    }
    const cachedFile = mainLocated.get(id);
    if (cachedFile) {
      const cached = rolloutOfFile(cachedFile, id, true);
      if (cached && (!cwd || sameDir(cached.cwd, cwd))) {
        rememberLocated(mainLocated, id, cached.file);
        return cached;
      }
      if (!cached) mainLocated.delete(id);
      // A cached rollout from another cwd still yields to a same-cwd rollout: fall through to a rescan.
    }
    if (missingRecently(mainMissingUntil, id)) return undefined;
    const all = mainRolloutsOf(id);
    if (!all.length) {
      mainLocated.delete(id);
      rememberMissing(mainMissingUntil, id);
      return undefined;
    }
    mainMissingUntil.delete(id);
    let chosen = file ? all.find((r) => resolve(r.file) === resolve(file)) : undefined;
    if (!chosen && cwd) chosen = all.find((r) => sameDir(r.cwd, cwd));
    chosen ??= all[0];
    if (chosen) rememberLocated(mainLocated, id, chosen.file);
    return chosen;
  };

  /** Uploaded images of the current Codex composer prompt keyed by CLI Session ID: Codex shows `[Image #N]` at once
   *  but writes its rollout only on submit. `stamp` is the rollout stamp at the first pending image; a changed rollout
   *  starts a new prompt, and a submit hook clears the entry. */
  const pendingImages = new Map<string, { stamp: string; paths: Map<number, string> }>();
  const rolloutStamp = (cwd: string, cliSessionId: string): string => {
    const file = locate(cliSessionId, cwd)?.file;
    if (!file) return "";
    try {
      const st = fs.statSync(file);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return "";
    }
  };
  const pendingPrompt = (cwd: string, cliSessionId: string) => {
    const stamp = rolloutStamp(cwd, cliSessionId);
    const current = pendingImages.get(cliSessionId);
    if (current && current.stamp === stamp) return current;
    const next = { stamp, paths: new Map<number, string>() };
    pendingImages.delete(cliSessionId);
    pendingImages.set(cliSessionId, next);
    while (pendingImages.size > 256) pendingImages.delete(pendingImages.keys().next().value!);
    return next;
  };

  /** Rollout files named for thread `id` whose header names it (child rollouts included), without touching unrelated headers. */
  const namedRollouts = (id: string, files: readonly string[] = rolloutFiles()): { file: string; meta: RolloutMeta }[] => {
    const out: { file: string; meta: RolloutMeta }[] = [];
    const want = id.toLowerCase();
    for (const file of files) {
      const named = uuidFromRolloutName(file.split(/[\\/]/).pop() ?? "");
      if (!named || named.toLowerCase() !== want) continue;
      let st: Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const meta = metaOf(file, st);
      if (meta?.id === id) out.push({ file, meta });
    }
    return out;
  };

  /** Any rollout by conversation id, child rollouts included (subagent child parts, GH-53). A file whose name does not
   *  carry the id (unusual) is looked up by its header. */
  const rolloutFileById = (id: string): string | undefined => {
    const cached = anyLocated.get(id);
    if (cached) {
      const got = rolloutOfFile(cached, id, false);
      if (got) {
        rememberLocated(anyLocated, id, got.file);
        return got.file;
      }
      anyLocated.delete(id);
    }
    if (missingRecently(anyMissingUntil, id)) return undefined;
    const files = rolloutFiles();
    const named = namedRollouts(id, files);
    let found = named[0]?.file;
    if (!found) {
      for (const file of files) {
        let st: Stats;
        try {
          st = fs.statSync(file);
        } catch {
          continue;
        }
        if (metaOf(file, st)?.id === id) {
          found = file;
          break;
        }
      }
    }
    if (found) {
      anyMissingUntil.delete(id);
      rememberLocated(anyLocated, id, found);
      return found;
    }
    rememberMissing(anyMissingUntil, id);
    return undefined;
  };

  /** `session_index.jsonl` thread names, re-read only when its stat fingerprint (`mtimeMs` + `size`) changes. The
   *  cache keeps only the fingerprint and the parsed title lookup map, never the full raw index text. */
  const indexFile = join(codexHome, "session_index.jsonl");
  const EMPTY_TITLES = new Map<string, string>();
  const indexTitleStamp = (): string => {
    try {
      const st = fs.statSync(indexFile);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return "";
    }
  };
  let indexTitlesCache: { mtimeMs: number; size: number; map: Map<string, string> } | undefined;
  const indexTitles = (): Map<string, string> => {
    let st: Stats;
    try {
      st = fs.statSync(indexFile);
    } catch {
      indexTitlesCache = undefined;
      return EMPTY_TITLES;
    }
    if (indexTitlesCache && indexTitlesCache.mtimeMs === st.mtimeMs && indexTitlesCache.size === st.size) return indexTitlesCache.map;
    let raw: string;
    try {
      raw = fs.readFileSync(indexFile, "utf8");
    } catch {
      return EMPTY_TITLES;
    }
    const map = new Map<string, string>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
        if (typeof row.id === "string" && typeof row.thread_name === "string" && row.thread_name.trim()) map.set(row.id, row.thread_name.trim());
      } catch {}
    }
    indexTitlesCache = { mtimeMs: st.mtimeMs, size: st.size, map };
    return map;
  };

  /** The change stamp of the Codex transcript store: main rollouts and `session_index.jsonl` (child rollouts are not rows). */
  const transcriptStamp = async (): Promise<CliTranscriptStamp | undefined> => {
    try {
      const map = new Map<string, string>();
      try {
        const st = fs.statSync(indexFile);
        map.set("session_index.jsonl", `${st.size}:${st.mtimeMs}`);
      } catch {}
      const base = resolve(codexHome);
      for (const r of rollouts()) {
        const key = relative(base, resolve(r.file)).replaceAll("\\", "/");
        map.set(key, `${r.size}:${r.mtimeMs}`);
      }
      return map;
    } catch {
      return undefined;
    }
  };

  const infoOrder = (a: CliTranscriptInfo, b: CliTranscriptInfo) =>
    b.lastModified - a.lastModified ||
    (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
    (b.fileSize ?? 0) - (a.fileSize ?? 0) ||
    (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0);

  /** Incremental list refresh: only added/changed/removed main rollouts and index titles are re-read. */
  const patchTranscripts = async (
    last: { stamp: CliTranscriptStamp; result: CliTranscriptInfo[] },
    stamp: CliTranscriptStamp,
  ): Promise<CliTranscriptInfo[] | undefined> => {
    let changed = false;
    for (const [k, v] of stamp) {
      if (last.stamp.get(k) !== v) {
        changed = true;
        break;
      }
    }
    if (!changed) {
      for (const k of last.stamp.keys()) {
        if (!stamp.has(k)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return last.result;
    const titles = indexTitles();
    const indexChanged = last.stamp.get("session_index.jsonl") !== stamp.get("session_index.jsonl");
    if (indexChanged) {
      // A title rename/removal can affect any row: refresh metadata for the current main rollouts.
      return listInfos(titles);
    }
    const base = resolve(codexHome);
    const keyOf = (file: string) => relative(base, resolve(file)).replaceAll("\\", "/");
    const current = new Map(rollouts().map((r) => [resolve(r.file), r]));
    const touched = new Set([...stamp.keys()].filter((k) => last.stamp.get(k) !== stamp.get(k)));
    const removed = new Set([...last.stamp.keys()].filter((k) => !stamp.has(k)));
    const out: CliTranscriptInfo[] = [];
    for (const t of last.result) {
      if (!t.filePath) {
        out.push(t);
        continue;
      }
      const key = keyOf(t.filePath);
      if (removed.has(key) || touched.has(key)) continue;
      const r = current.get(resolve(t.filePath));
      if (!r) continue;
      out.push(t);
    }
    for (const key of touched) {
      if (key === "session_index.jsonl") continue;
      const r = current.get(resolve(base, key));
      if (r && !out.some((t) => t.sessionId === r.id)) out.push(infoOf(r, titles));
    }
    return out.sort(infoOrder);
  };

  const reader = codexHome ? createCodexTranscriptReader({ indexTitles, indexTitleStamp, findRolloutFile: rolloutFileById, imageBases }) : undefined;

  const infoOf = (r: Rollout, titles = indexTitles()): CliTranscriptInfo => {
    const first = firstUserMessage(r.file);
    const title = titles.get(r.id)?.trim() || (first ? codexTitleFromText(first) : undefined);
    return {
      sessionId: r.id,
      summary: title ?? (r.cwd ? r.cwd.split(/[\\/]/).filter(Boolean).pop() ?? r.id : r.id),
      lastModified: r.mtimeMs,
      fileSize: r.size,
      createdAt: r.bornMs || r.mtimeMs,
      ...(r.cwd && { cwd: r.cwd }),
      ...(first && { firstPrompt: first }),
      filePath: r.file,
    };
  };

  /** Every main rollout's metadata, one row per conversation id (the newest rollout of an id wins), sorted. */
  const listInfos = (titles = indexTitles()): CliTranscriptInfo[] => {
    const seen = new Set<string>();
    const out: CliTranscriptInfo[] = [];
    for (const r of rollouts()) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(infoOf(r, titles));
    }
    return out.sort(infoOrder);
  };

  /** Parses `/proc/locks` for active FLOCK inode numbers (read-only). `undefined` when the lock table cannot be read
   *  (non-Linux, or a test seam pointing at a missing path): the caller then falls back to `flock`. */
  const lockedInodes = (): Set<number> | undefined => {
    let raw: string;
    try {
      raw = fs.readFileSync(o.procLocksPath ?? "/proc/locks", "utf8");
    } catch {
      return undefined;
    }
    const set = new Set<number>();
    for (const line of raw.split("\n")) {
      const m = FLOCK_INODE_RE.exec(line);
      if (!m) continue;
      const n = Number(m[1]);
      if (Number.isFinite(n)) set.add(n);
    }
    return set;
  };

  /** Async non-blocking `flock` probe of one lock file: true held, false free, undefined when `flock` cannot run or
   *  times out. The file is opened read-only and passed as an inherited fd so a missing file is never created and the
   *  lock file is never written. (`spawn` instead of `execFile`: `execFile` drops extra stdio fds, so fd 3 would not
   *  be inherited.) */
  const probeFlock = (path: string, timeoutMs: number): Promise<boolean | undefined> =>
    new Promise((resolve) => {
      let settled = false;
      let handle: FileHandle | undefined;
      let child: ReturnType<typeof spawn> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean | undefined) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (child && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        if (handle) void handle.close().catch(() => {}).finally(() => resolve(value));
        else resolve(value);
      };
      timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
      void fs.promises.open(path, "r").then(
        (fh) => {
          if (settled) {
            void fh.close().catch(() => {});
            return;
          }
          handle = fh;
          try {
            child = spawn("flock", ["-n", "-E", "75", "/proc/self/fd/3", "true"], {
              stdio: ["ignore", "ignore", "ignore", fh.fd],
              windowsHide: true,
            });
          } catch {
            finish(undefined);
            return;
          }
          child.on("error", () => finish(undefined));
          child.on("close", (code) => {
            if (code === 75) finish(true);
            else if (code === 0) finish(false);
            else finish(undefined);
          });
        },
        () => finish(false), // a vanished/unreadable lock file is not a live holder (and must never be created)
      );
    });

  const withProbeTimeout = (probe: Promise<boolean | undefined>, timeoutMs: number): Promise<boolean | undefined> =>
    new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean | undefined) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
      probe.then((v) => finish(v), () => finish(undefined));
    });

  const flockProbe = o.flock ?? probeFlock;
  const flockTimeoutMs = o.flockTimeoutMs ?? FLOCK_PROBE_TIMEOUT_MS;
  let holderSnapshot = new Map<string, CliHolder>();
  let holderProbe: Promise<void> | undefined;
  let holderProbeAt: number | undefined;

  const probeFlockHolders = async (): Promise<Map<string, CliHolder>> => {
    const out = new Map<string, CliHolder>();
    let names: string[];
    try {
      names = await fs.promises.readdir(locksDir);
    } catch {
      return out;
    }
    const locks: { id: string; path: string }[] = [];
    for (const name of names) {
      const m = /^(.+)\.lock$/.exec(name);
      if (!m || !UUID_RE.test(m[1]!)) continue;
      locks.push({ id: m[1]!, path: join(locksDir, name) });
    }
    locks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let next = 0;
    const worker = async () => {
      while (next < locks.length) {
        const lock = locks[next++]!;
        try {
          const st = await fs.promises.stat(lock.path);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        let held: boolean | undefined;
        try {
          held = await withProbeTimeout(Promise.resolve(flockProbe(lock.path, flockTimeoutMs)), flockTimeoutMs);
        } catch {}
        if (held === true) out.set(lock.id, { sdk: false });
      }
    };
    await Promise.all(Array.from({ length: Math.min(FLOCK_PROBE_CONCURRENCY, locks.length) }, () => worker()));
    return out;
  };

  const refreshFlockHolders = (): Promise<void> => {
    if (holderProbe) return holderProbe;
    let run: Promise<void>;
    run = probeFlockHolders()
      .then((map) => {
        holderSnapshot = map;
        holderProbeAt = now();
      })
      .catch(() => {})
      .finally(() => {
        if (holderProbe === run) holderProbe = undefined;
      });
    holderProbe = run;
    return run;
  };

  const shouldRefreshHolders = () => !holderProbe && (holderProbeAt === undefined || now() - holderProbeAt >= HOLDER_PROBE_COALESCE_MS);

  const fallbackHolders = (): Map<string, CliHolder> => {
    if (shouldRefreshHolders()) void refreshFlockHolders();
    return new Map(holderSnapshot);
  };

  const fallbackHoldersAsync = async (): Promise<Map<string, CliHolder>> => {
    if (shouldRefreshHolders()) await refreshFlockHolders();
    else if (holderProbe) await holderProbe;
    return new Map(holderSnapshot);
  };

  /** `/proc/locks` readable branch: one lock-table read per call, sync inode matching; undefined on fallback. */
  const syncHolders = (): Map<string, CliHolder> | undefined => {
    const locked = lockedInodes();
    if (!locked) return undefined;
    const out = new Map<string, CliHolder>();
    let names: string[];
    try {
      names = fs.readdirSync(locksDir);
    } catch {
      return out;
    }
    for (const name of names) {
      const m = /^(.+)\.lock$/.exec(name);
      if (!m || !UUID_RE.test(m[1]!)) continue;
      const path = join(locksDir, name);
      let st: Stats;
      try {
        st = fs.statSync(path);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (locked.has(st.ino)) out.set(m[1]!, { sdk: false });
    }
    return out;
  };

  /** Active Codex holders (read-only). Prefers one `/proc/locks` inode scan, which spawns no process and never blocks
   *  the event loop on every session list; falls back to a coalesced async flock batch snapshot only when `/proc/locks`
   *  cannot be read (non-Linux, or a test seam). Neither path writes, creates or locks a lock file. */
  const defaultHolders = (): Map<string, CliHolder> => {
    const sync = syncHolders();
    return sync ?? fallbackHolders();
  };

  const holders = () => (o.liveHolders ? o.liveHolders() : defaultHolders());
  const holdersAsync = async (): Promise<Map<string, CliHolder>> => {
    if (o.liveHolders) return o.liveHolders();
    const sync = syncHolders();
    return sync ?? fallbackHoldersAsync();
  };

  const probe: CliTranscriptProbe = {
    async newestFor(cwd, floorMs) {
      return rollouts().find((r) => sameDir(r.cwd, cwd) && (floorMs === undefined || r.mtimeMs >= floorMs))?.id;
    },
    async newestHeldFor(cwd, floorMs) {
      const held = await holdersAsync();
      return rollouts().find((r) => sameDir(r.cwd, cwd) && (floorMs === undefined || r.mtimeMs >= floorMs) && held.has(r.id))?.id;
    },
    async heldBy(_cwd, id) {
      return (await holdersAsync()).has(id);
    },
    async heldByAny(_cwd, id) {
      return (await holdersAsync()).has(id);
    },
  };

  /** The session metadata of a thread id (child rollouts included), read from its rollout header if one exists. */
  const metaOfThread = (id: string, files: readonly string[] = rolloutFiles()): RolloutMeta | undefined => {
    if (!UUID_RE.test(id)) return undefined;
    return namedRollouts(id, files)[0]?.meta;
  };

  const snapshot = (): { rollouts: string[]; locks: string[] } => {
    let locks: string[] = [];
    try {
      locks = fs.readdirSync(locksDir).sort();
    } catch {}
    return { rollouts: rolloutFiles().sort(), locks };
  };

  const discover: CliDiscoveryAdapter = {
    snapshot: () => snapshot(),
    async find(opts) {
      const snap = (opts.snapshot && typeof opts.snapshot === "object" ? opts.snapshot : { rollouts: [], locks: [] }) as { rollouts?: string[]; locks?: string[] };
      const seenRollouts = new Set(snap.rollouts ?? []);
      const seenLocks = new Set(snap.locks ?? []);
      const files = rolloutFiles();
      // A session that was pointed at a subagent child thread (an old discovery adopted its lock) follows its parent main
      // thread back instead of staying on the subagent's conversation.
      const currentMeta = metaOfThread(opts.current, files);
      if (currentMeta?.child && currentMeta.parent && !opts.claimed(currentMeta.parent)) return { cliSessionId: currentMeta.parent };
      // A rollout is the authoritative conversation id; a new lock file is the launch-time hint before the first prompt.
      // Only files that appeared since the snapshot can be candidates: stat and read just those, never every rollout on
      // disk (this runs every second per running Codex session).
      let freshRollout: Rollout | undefined;
      for (const file of files) {
        if (seenRollouts.has(file)) continue;
        let st: Stats;
        try {
          st = fs.statSync(file);
        } catch {
          continue;
        }
        const meta = metaOf(file, st);
        if (!meta || meta.child) continue;
        const r = toRollout(file, st, meta);
        if (r.id === opts.current || opts.claimed(r.id) || !sameDir(r.cwd, opts.cwd) || r.mtimeMs < opts.since - 60_000) continue;
        if (!freshRollout || newer(r, freshRollout) < 0) freshRollout = r;
      }
      if (freshRollout) return { cliSessionId: freshRollout.id, transcriptPath: freshRollout.file };
      let names: string[] = [];
      try {
        names = fs.readdirSync(locksDir);
      } catch {}
      const freshLocks: { id: string; mtimeMs: number }[] = [];
      for (const name of names) {
        if (seenLocks.has(name)) continue;
        const m = /^(.+)\.lock$/.exec(name);
        if (!m || !UUID_RE.test(m[1]!)) continue;
        const id = m[1]!;
        if (id === opts.current || opts.claimed(id)) continue;
        // Subagent threads create their own lock (and a child rollout right after); never adopt one as this session's
        // conversation. When a rollout already exists for the thread, its cwd must match too: a lock only names the
        // writer, not the folder, so without this a same-machine launch in another cwd could be mistaken for ours.
        const meta = metaOfThread(id, files);
        if (meta && (meta.child || !sameDir(meta.cwd, opts.cwd))) continue;
        try {
          const st = fs.statSync(join(locksDir, name));
          if (st.mtimeMs < opts.since - 60_000) continue;
          freshLocks.push({ id, mtimeMs: st.mtimeMs });
        } catch {}
      }
      freshLocks.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      return freshLocks[0] ? { cliSessionId: freshLocks[0].id } : undefined;
    },
  };

  const version = async (bin: string): Promise<string | undefined> => {
    try {
      const res = await versionRun(bin);
      if (res.status !== 0) return undefined;
      return /codex-cli\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(res.stdout)?.[1] ?? /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(res.stdout)?.[1];
    } catch {
      return undefined;
    }
  };

  return {
    id: "codex",
    capabilities: CAPABILITIES,
    resolveBinary,
    login: { args: ["login"], title: "Codex login" },
    version,
    async preflight(bin: string): Promise<CliFailure | undefined> {
      const ver = await version(bin);
      if (!ver) {
        return {
          code: "codex_version_unsupported",
          message: `Could not determine the Codex CLI version. agent-deck requires codex-cli >= ${CODEX_MIN_VERSION} with hooks stable and enabled.`,
        };
      }
      if (!meetsCodexBaseline(ver)) {
        return {
          code: "codex_version_unsupported",
          message: `Codex CLI ${ver} is not supported. agent-deck requires codex-cli >= ${CODEX_MIN_VERSION} with hooks stable and enabled; upgrade Codex CLI and try again.`,
        };
      }
      let res: CliVersionRun;
      try {
        res = await featuresRun(bin);
      } catch {
        res = { status: 1, stdout: "", stderr: "" };
      }
      const m = res.status === 0 ? /^\s*hooks\s+(\S+)\s+(true|false)\s*$/m.exec(res.stdout) : null;
      if (!m || m[1] !== "stable" || m[2] !== "true") {
        return {
          code: "codex_hooks_unsupported",
          message: `Codex CLI ${ver} does not report hooks stable and enabled (codex features list must include \`hooks stable true\`). Upgrade Codex CLI to >= ${CODEX_MIN_VERSION}.`,
        };
      }
      return undefined;
    },
    isSessionId: (id: string) => UUID_RE.test(id),
    newSessionId: () => randomUUID(),
    launchCommand: ({ cwd, bin, cliSessionId, resume, hooks }) => {
      const env = { ...(hooks?.ok && hooks.env), ...(o.envFor?.(cwd) ?? {}) };
      return codexStartCommand({ cwd, bin, cliSessionId, resume, ...(Object.keys(env).length && { env }) });
    },
    hooks: {
      // GH-52 (ADR-0012 fallback): env-guarded, removable, idempotent hooks.json merge + per-session 0600 marker.
      install: ({ sessionId, token, baseUrl, hooksDir }): CliHookInstallation => {
        const installed = installCodexHooks({ sessionId, token, baseUrl, hooksDir, codexHome });
        return { ok: true, settingsFile: installed.settingsFile, env: installed.env };
      },
      remove: (hooksDir, sessionId) => removeCodexHooks(hooksDir, codexHome, sessionId),
      sweep: (hooksDir, keep) => sweepCodexHooks(hooksDir, codexHome, keep),

      initialState: initialCodexHookState,
      reduce: reduceCodexHook,
      expireCard: expireCodexCard,
      parse: (payload) => {
        const ev = parseCodexHook(payload);
        if (ev?.sessionId && (ev.kind === "UserPromptSubmit" || ev.kind === "SessionStart" || ev.kind === "SessionEnd")) pendingImages.delete(ev.sessionId);
        return ev;
      },
      trustPending: ({ hooksDir }) => codexHooksPendingTrust(codexHome, join(hooksDir, CODEX_HOOK_SCRIPT_NAME)),
      // Codex writes its rollout and emits SessionStart only on the first prompt; an idle fresh/resumed pane must not warn.
      idleUntilFirstPrompt: true,
    },
    transcript: {
      available: !!codexHome,
      // Same-cwd rollout first; when the record's cwd has none (a moved cwd), the rollout found by id wins.
      file: (cwd, cliSessionId) => locate(cliSessionId, cwd)?.file,
      ownsPath: (file, cwd, cliSessionId) => {
        try {
          const got = resolve(file);
          if (!got.startsWith(resolve(sessionsDir) + sep)) return false;
          const name = basename(got);
          if (!name.startsWith("rollout-") || !(name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"))) return false;
          const meta = metaOf(got);
          if (!meta || meta.child || meta.id !== cliSessionId) return false;
          if (sameDir(meta.cwd, cwd)) return true;
          return ownsRelocatedTranscript(got, locate(cliSessionId, cwd)?.file);
        } catch {
          return false;
        }
      },
      exists: (cwd, cliSessionId) => !!locate(cliSessionId, cwd),
      probe,
      reader,
      info: async (cliSessionId, opts) => {
        const hit = locate(cliSessionId, opts?.cwd, opts?.file);
        return hit ? infoOf(hit) : undefined;
      },
      list: async () => listInfos(),
      stamp: transcriptStamp,
      patch: patchTranscripts,
      find: async (cliSessionId, cwd) => {
        const hit = locate(cliSessionId, cwd);
        return hit ? { file: hit.file, ...(hit.cwd && { cwd: hit.cwd }) } : undefined;
      },
      resumeTarget: async (rt): Promise<CliResumeTarget> => {
        const newId = rt.newId ?? randomUUID;
        if (rt.fresh) return { cliSessionId: newId(), resumed: false, reason: "fresh" };
        const candidates = rollouts().filter(
          (r) => sameDir(r.cwd, rt.cwd) && r.mtimeMs >= rt.createdAt - 60_000 && (r.bornMs === 0 || r.bornMs >= rt.createdAt),
        );
        for (const c of candidates) {
          if (rt.claimed?.(c.id)) continue;
          if (rt.held && (await rt.held(c.id))) continue;
          return { cliSessionId: c.id, resumed: true, reason: "newest" };
        }
        if (rt.stored && locate(rt.stored, rt.cwd)) return { cliSessionId: rt.stored, resumed: true, reason: "stored" };
        return { cliSessionId: newId(), resumed: false, reason: rt.stored ? "no-file" : "fresh" };
      },
    },
    liveHolders: () => holders(),
    findImage: (cwd, cliSessionId, n, occurrence, o) => {
      if (!Number.isInteger(n) || n < 1) return undefined;
      const file = locate(cliSessionId, cwd)?.file;
      const fromRollout = file ? findCodexPromptImage(file, n, imageBases, occurrence) : undefined;
      if (fromRollout) return fromRollout;
      // Before the first prompt's rollout exists (or for the unsubmitted next prompt), Codex already shows `[Image #N]`:
      // resolve the uploaded file recorded for this prompt so the terminal can preview it.
      if (!o?.uploadDir) return undefined;
      const pending = pendingImages.get(cliSessionId);
      if (!pending || pending.stamp !== rolloutStamp(cwd, cliSessionId)) return undefined;
      const path = pending.paths.get(n);
      if (!path) return undefined;
      const checked = inspectPromptImageFile(path, { label: "Codex", bases: [o.uploadDir] });
      return checked.ok && checked.image.root ? { path: checked.image.path, root: checked.image.root } : undefined;
    },
    attachImage: (path, o) => {
      const result = codexAttachmentInput(path);
      if ("code" in result) return result;
      if (o?.cliSessionId && o.cwd) {
        const pending = pendingPrompt(o.cwd, o.cliSessionId);
        let n = 1;
        while (pending.paths.has(n)) n++;
        pending.paths.set(n, path as string);
      }
      return result;
    },
    discover,
  };
}
