// The Codex CLI adapter (GH-51, spec GH-47): the interactive Codex TUI behind the CliAdapter seam. Verified facts: `codex --no-daemon` starts the interactive TUI without the shared background
// server (GH-82; verified in 0.179.0), `codex --no-daemon resume -C <cwd> <id>` resumes with the recorded cwd, a new
// session has no id at launch (lock file first, rollout `session_meta` after the first prompt), and rollouts live under
// `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` (or compressed `.jsonl.zst`, read transparently and
// read-only, GH-80) alongside
// subagent child rollouts that are excluded from the session list (GH-53 reads them under their parent subagent run).
// GH-51 never uses a non-TUI Codex driver (no `codex exec --json`, app-server or ACP). Full hook injection is GH-52;
// the read-only rollout reader, list stamps and incremental patch are GH-53 (`codex-transcript.ts`).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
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
  now?: () => number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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
const firstLine = (file: string, cap = 2 * 1024 * 1024): string | undefined => {
  if (isCompressedRollout(file)) {
    const text = readRolloutPrefix(file, cap);
    if (!text) return undefined;
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  }
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    let out = "";
    let total = 0;
    while (total < cap) {
      const n = readSync(fd, buf, 0, buf.length, total);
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
        closeSync(fd);
      } catch {}
  }
};

type RolloutMeta = { id: string; cwd?: string; child: boolean; parent?: string };
type Rollout = { id: string; file: string; cwd?: string; mtimeMs: number; bornMs: number; size: number };

const uuidFromRolloutName = (name: string): string | undefined => {
  const m = UUID_ANY.exec(name);
  return m?.[0] && UUID_RE.test(m[0]) ? m[0] : undefined;
};

const parseMeta = (file: string): RolloutMeta | undefined => {
  const line = firstLine(file);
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
      if (!bin || !existsSync(bin)) return { code: "codex_missing", message: `the Codex CLI${bin ? ` at ${bin}` : ""} is not installed. ${CODEX_MISSING_HINT}` };
      return { bin };
    } catch (e) {
      return { code: "codex_missing", message: `${(e as Error).message}. ${CODEX_MISSING_HINT}` };
    }
  };

  const metaOf = (file: string, st?: { mtimeMs: number; size: number }): RolloutMeta | undefined => {
    let s = st;
    if (!s) {
      try {
        const stat = statSync(file);
        s = { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        return undefined;
      }
    }
    const cached = metaCache.get(file);
    if (cached && cached.mtimeMs === s.mtimeMs && cached.size === s.size) return cached.meta;
    const meta = parseMeta(file);
    rememberMeta(file, { ...s, meta });
    return meta;
  };

  /** Every rollout file under `$CODEX_HOME/sessions/YYYY/MM/DD` (read-only). */
  const rolloutFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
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
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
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
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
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

  const locate = (id: string, cwd?: string, file?: string): Rollout | undefined => {
    const all = mainRolloutsOf(id);
    if (file) {
      const got = all.find((r) => resolve(r.file) === resolve(file));
      if (got) return got;
    }
    if (cwd) {
      const hit = all.find((r) => sameDir(r.cwd, cwd));
      if (hit) return hit;
      if (!all.length) return undefined;
    }
    return all[0];
  };

  /** Uploaded images of the current Codex composer prompt keyed by CLI Session ID: Codex shows `[Image #N]` at once
   *  but writes its rollout only on submit. `stamp` is the rollout stamp at the first pending image; a changed rollout
   *  starts a new prompt, and a submit hook clears the entry. */
  const pendingImages = new Map<string, { stamp: string; paths: Map<number, string> }>();
  const rolloutStamp = (cwd: string, cliSessionId: string): string => {
    const file = locate(cliSessionId, cwd)?.file;
    if (!file) return "";
    try {
      const st = statSync(file);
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
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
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
    const named = namedRollouts(id);
    if (named.length) return named[0]!.file;
    for (const file of rolloutFiles()) {
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      if (metaOf(file, st)?.id === id) return file;
    }
    return undefined;
  };

  /** `session_index.jsonl` thread names, parsed again only when its content changed (the reader's title check asks every
   *  second per session). Keyed by the raw text, not stat: a same-size rewrite within one timestamp tick is still seen. */
  let indexTitlesCache: { raw: string | undefined; map: Map<string, string> } | undefined;
  const indexTitles = (): Map<string, string> => {
    let raw: string | undefined;
    try {
      raw = readFileSync(join(codexHome, "session_index.jsonl"), "utf8");
    } catch {}
    if (indexTitlesCache && indexTitlesCache.raw === raw) return indexTitlesCache.map;
    const map = new Map<string, string>();
    for (const line of raw?.split("\n") ?? []) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
        if (typeof row.id === "string" && typeof row.thread_name === "string" && row.thread_name.trim()) map.set(row.id, row.thread_name.trim());
      } catch {}
    }
    indexTitlesCache = { raw, map };
    return map;
  };

  /** The change stamp of the Codex transcript store: main rollouts and `session_index.jsonl` (child rollouts are not rows). */
  const transcriptStamp = async (): Promise<CliTranscriptStamp | undefined> => {
    try {
      const map = new Map<string, string>();
      try {
        const st = statSync(join(codexHome, "session_index.jsonl"));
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

  const reader = codexHome ? createCodexTranscriptReader({ indexTitles, findRolloutFile: rolloutFileById, imageBases }) : undefined;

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
      raw = readFileSync(o.procLocksPath ?? "/proc/locks", "utf8");
    } catch {
      return undefined;
    }
    const set = new Set<number>();
    for (const line of raw.split("\n")) {
      if (!line.includes("FLOCK")) continue;
      // The device major:minor pair is printed in hex, so a device like `00:1a:` has letters.
      for (const m of line.matchAll(/(?:[0-9a-f]+:[0-9a-f]+:)(\d+)/gi)) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) set.add(n);
      }
    }
    return set;
  };

  /** Non-blocking `flock` probe of one lock file (the spike's verified holder check, the fallback when `/proc/locks` is
   *  unreadable): true held, false free, undefined when `flock` itself cannot run. The file is opened read-only and
   *  passed as an inherited fd so a missing file is never created and the lock file is never written. */
  const flockHeld = (path: string): boolean | undefined => {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return false; // a vanished/unreadable lock file is not a live holder (and must never be created)
    }
    try {
      const r = spawnSync("flock", ["-n", "-E", "75", "/proc/self/fd/3", "true"], { stdio: ["ignore", "ignore", "ignore", fd], windowsHide: true });
      if (r.error) return undefined;
      if (r.status === 75) return true;
      if (r.status === 0) return false;
      return undefined;
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  };

  /** Active Codex holders (read-only). Prefers one `/proc/locks` inode scan, which spawns no process and never blocks
   *  the event loop on every session list; falls back to per-file non-blocking `flock` only when `/proc/locks` cannot be
   *  read (non-Linux, or a test seam). Neither path writes, creates or locks a lock file. */
  const defaultHolders = (): Map<string, CliHolder> => {
    const out = new Map<string, CliHolder>();
    let names: string[];
    try {
      names = readdirSync(locksDir);
    } catch {
      return out;
    }
    const locks: { id: string; path: string; ino: number }[] = [];
    for (const name of names) {
      const m = /^(.+)\.lock$/.exec(name);
      if (!m || !UUID_RE.test(m[1]!)) continue;
      const path = join(locksDir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      locks.push({ id: m[1]!, path, ino: st.ino });
    }
    const locked = lockedInodes();
    if (locked) {
      for (const l of locks) if (locked.has(l.ino)) out.set(l.id, { sdk: false });
      return out;
    }
    for (const l of locks) if (flockHeld(l.path) === true) out.set(l.id, { sdk: false });
    return out;
  };

  const holders = () => (o.liveHolders ? o.liveHolders() : defaultHolders());

  const probe: CliTranscriptProbe = {
    async newestFor(cwd, floorMs) {
      return rollouts().find((r) => sameDir(r.cwd, cwd) && (floorMs === undefined || r.mtimeMs >= floorMs))?.id;
    },
    async newestHeldFor(cwd, floorMs) {
      const held = holders();
      return rollouts().find((r) => sameDir(r.cwd, cwd) && (floorMs === undefined || r.mtimeMs >= floorMs) && held.has(r.id))?.id;
    },
    async heldBy(_cwd, id) {
      return holders().has(id);
    },
    async heldByAny(_cwd, id) {
      return holders().has(id);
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
      locks = readdirSync(locksDir).sort();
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
        let st: import("node:fs").Stats;
        try {
          st = statSync(file);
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
        names = readdirSync(locksDir);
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
          const st = statSync(join(locksDir, name));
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
