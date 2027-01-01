// The Pi CLI adapter (ADR-0014): the interactive Pi TUI behind the CliAdapter seam. Verified facts: `pi` starts the interactive TUI (fullscreen by default); `--session-id <uuid>`
// creates/open a session in the cwd; `--session <uuid>` resumes an existing session or fails loudly; Pi has no native
// permission prompt and no session lock. The adapter writes one per-session `--extension <file>` that posts Pi lifecycle
// events to the loopback endpoint, reads the v3 tree JSONL read-only (active branch from a stamped `session_tree` leaf
// hint while current, else the last entry's parentId chain) and exposes the capability table. It never uses Pi's non-TUI
// drivers (`--mode rpc`/`--mode json`/SDK).
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { loginShellCommand, quote } from "../tui-session/quote.ts";
import { inspectPromptImageFile, shellQuote } from "../codex-images.ts";
import { PI_MIN_VERSION, PI_MISSING_HINT, findPiBin, piAgentDir, piBin } from "../pi-bin.ts";
import { createPiContextStore } from "../pi-context-store.ts";
import {
  createPiTranscriptReader,
  parsePiListModels,
  piFileStamp,
  piSessionHeader,
  readPiMeta,
  readPiModelWindows,
  type PiLeafHint,
  type PiTranscriptMeta,
} from "../pi-transcript.ts";
import { runBinary } from "./run-binary.ts";
import { createProcPiHolderProbe, PI_HOLDER_SESSION_ENV, PI_HOLDER_TUI_SESSION_ENV, type PiHolderProbe, type PiHolderSnapshot, type PiLiveProcess } from "./pi-holders.ts";
import { PI_IMAGE_MARKER_SESSIONS_FILE, createPiImageMarkerStore, findPiImage, reservePiImageMarker } from "./pi-images.ts";
import {
  expirePiCard,
  initialPiHookState,
  installPiHookExtension,
  parsePiHook,
  piContextUsageFromHook,
  reducePiHook,
  removePiHookExtension,
  sweepPiHookExtensions,
} from "./pi-hooks.ts";
import {
  CLI_CAPABILITY_KEYS,
  ownsRelocatedTranscript,
  type CliAdapter,
  type CliCapabilities,
  type CliFailure,
  type CliHolder,
  type CliHookInstallation,
  type CliHooksAdapter,
  type CliResumeTarget,
  type CliTranscriptInfo,
  type CliTranscriptProbe,
  type CliTranscriptStamp,
  type CliVersionRun,
} from "./adapter.ts";

export type PiAdapterOptions = {
  /** Binary resolver override (tests / daemon option); default: `findPiBin() ?? piBin()`. */
  piBin?: () => string;
  /** The Pi agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`); undefined: env/home default. */
  agentDir?: string;
  /** The Pi session directory override (`PI_CODING_AGENT_SESSION_DIR` / settings `sessionDir` / `<agentDir>/sessions`). */
  sessionDir?: string;
  /** Test seam: the `--version` runner; default spawns `<bin> --version`. */
  versionRun?: (bin: string) => Promise<CliVersionRun>;
/** Test seam: the live Pi process probe; default is the read-only Linux `/proc` probe at `procRoot`. */
  holderProbe?: PiHolderProbe;
  /** Test seam: the process filesystem root for the default probe; default `/proc`. */
  procRoot?: string;
  /** Test seam: the `--offline --list-models` runner; default spawns `<bin>` in an isolated agent dir. */
  listModelsRun?: (bin: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<CliVersionRun>;
  /** Daemon-owned context sidecar file keyed by CLI Session ID; undefined: memory only (direct adapter tests). */
  contextFile?: string;
  now?: () => number;
};

/** Pi session IDs accept letters, numbers, `.`, `_`, `-` and must start/end with a letter or number. */
const PI_SESSION_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;
const PI_LIST_MODELS_TIMEOUT_MS = 10_000;

const parseSemver = (v: string): { nums: [number, number, number]; pre: boolean } | undefined => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
  if (!m) return undefined;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: v.includes("-") };
};

/** True when `version` is at least the spike baseline (a pre-release of the baseline is below it). */
export const meetsPiBaseline = (version: string, min = PI_MIN_VERSION): boolean => {
  const a = parseSemver(version);
  const b = parseSemver(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.nums[i]! !== b.nums[i]!) return a.nums[i]! > b.nums[i]!;
  }
  return !a.pre;
};

/** The adapter's fixed capability table (ADR-0014): Pi supports every capability except the documented gaps. `imagePaste` is
 *  the per-session extension `input` transform scoped to the Session's own uploads folder, supported on the Pi >= 1.11.0
 *  baseline (preflight refuses older versions). `continueInTui` is replaced per adapter from the live-holder probe's
 *  platform availability. */
const PI_CONTINUE_GAP = "Live Pi holder detection requires a readable Linux /proc process table; this platform cannot prove another pi process is not holding a conversation, so Resume stays disabled.";

const BASE_CAPABILITIES: CliCapabilities = {
  ...(Object.fromEntries(CLI_CAPABILITY_KEYS.map((key) => [key, { supported: true }])) as CliCapabilities),
  permissionCard: { supported: false, reason: "Pi has no built-in permission prompts; its extension UI prompts only mark Needs input." },
  continueInTui: { supported: false, reason: PI_CONTINUE_GAP },
  subagents: { supported: false, reason: "Pi core has no subagent feature." },
  accountSwitch: { supported: false, reason: "Pi manages provider credentials with its own /login and auth.json; agent-deck does not switch Pi accounts." },
  imagePaste: { supported: true, daemonImageAttach: true },
  commitMessage: { supported: true, commitMessageModelAliases: false },
  contextMeter: { supported: true, contextMeterQuery: true },
  skillInvocation: { supported: true, skillInvocationPrefix: "/skill:" },
};

/** Pi's launch command: interactive TUI in the recorded cwd; new passes `--session-id`, resume passes `--session`. The
 *  launch exports the conversation id for the live-holder probe (agent-deck-managed processes only; user terminals have
 *  no marker). */
export const piStartCommand = ({
  cwd,
  bin,
  cliSessionId,
  sessionId,
  resume,
  extensionFile,
  sessionFile,
}: {
  cwd: string;
  bin: string;
  cliSessionId: string;
  /** The TUI Session id (stable across in-process `/new`, `/resume`, `/fork`). */
  sessionId?: string;
  resume?: string | boolean;
  /** The per-session hook extension passed with `--extension`. */
  extensionFile?: string;
  /** Relocated Resume: the transcript's absolute jsonl path to pass to `--session` instead of the id (Pi's native
   *  Continue / Fork / Cancel prompt). The managed-process marker still names the conversation id. */
  sessionFile?: string;
}): string => {
  const resumed = resume === true || (typeof resume === "string" && resume !== "new");
  const target = typeof resume === "string" && resume !== "new" ? resume : cliSessionId;
  const ext = extensionFile ? `--extension ${quote(extensionFile)} ` : "";
  const sessionArg = sessionFile ? quote(sessionFile) : quote(target);
  const script = `cd ${quote(cwd)} && exec ${quote(bin)} ${ext}${resumed || sessionFile ? `--session ${sessionArg}` : `--session-id ${quote(target)}`}`;
  const env = [`export ${PI_HOLDER_SESSION_ENV}=${quote(target)}`];
  if (sessionId) env.push(`export ${PI_HOLDER_TUI_SESSION_ENV}=${quote(sessionId)}`);
  return loginShellCommand(script, env);
};

const readSessionSettingsSessionDir = (agentDir: string): string | undefined => {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { sessionDir?: unknown };
    if (typeof raw?.sessionDir !== "string" || !raw.sessionDir.trim()) return undefined;
    const v = raw.sessionDir.trim();
    if (v.startsWith("~/")) return join(process.env.HOME ?? "", v.slice(2));
    return v.startsWith("/") ? v : resolve(agentDir, v);
  } catch {
    return undefined;
  }
};

const sessionDirOf = (agentDir: string, env: NodeJS.ProcessEnv, override?: string): string => {
  if (override) return override;
  const envDir = env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (envDir) return envDir;
  return readSessionSettingsSessionDir(agentDir) ?? join(agentDir, "sessions");
};

type PiSession = { id: string; file: string; cwd?: string; mtimeMs: number; bornMs: number; size: number; createdAt?: number };

const newer = (a: PiSession, b: PiSession) => b.mtimeMs - a.mtimeMs || b.bornMs - a.bornMs || b.size - a.size || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The session id of a raw Pi hook payload (used where the parsed SessionEnd shape omits it). */
const sessionIdFromPayload = (payload: unknown): string | undefined => {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const id = (payload as { sessionId?: unknown }).sessionId;
  return typeof id === "string" && id ? id : undefined;
};

/** The Pi adapter, plus the graceful-shutdown flush of its daemon-owned context sidecar. */
export type PiAdapter = CliAdapter & { flush(): Promise<void> };

/** Builds the Pi CLI adapter. */
export function createPiAdapter(o: PiAdapterOptions = {}): PiAdapter {
  const env = process.env;
  const agentDir = o.agentDir ?? piAgentDir(env);
  const sessionDir = sessionDirOf(agentDir, env, o.sessionDir);
  const versionRun = o.versionRun ?? ((bin: string) => runBinary(bin, ["--version"]));
  const holderProbe = o.holderProbe ?? createProcPiHolderProbe({ procRoot: o.procRoot });
  let tuiConversationLookup: ((o: { tuiSessionId?: string; pid: number }) => string | undefined) | undefined;
  const capabilities: CliCapabilities = {
    ...BASE_CAPABILITIES,
    continueInTui: holderProbe.supported ? { supported: true } : { supported: false, reason: PI_CONTINUE_GAP },
  };
  const listModelsRun = o.listModelsRun ?? ((bin: string, args: string[], runEnv?: NodeJS.ProcessEnv) => runBinary(bin, args, PI_LIST_MODELS_TIMEOUT_MS, runEnv));
  const headerCache = new Map<string, { mtimeMs: number; size: number; header: ReturnType<typeof piSessionHeader> }>();
  const metaCache = new Map<string, { stamp: string; meta: PiTranscriptMeta | undefined }>();
  /** Both caches are keyed by file version; bound them so a daemon seeing many sessions does not keep every metadata row. */
  const META_CACHE_MAX = 2048;
  const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
    map.set(key, value);
    while (map.size > META_CACHE_MAX) map.delete(map.keys().next().value!);
  };
  const contextStore = createPiContextStore(o.contextFile, { ...(o.now && { now: o.now }) });
  /** Running Pi extensions that advertised `[Image #N]` marker support, persisted beside `pi-context.json` so a daemon
   *  restart keeps marker input for already-running Pi processes. A Pi process with an old extension never advertised it. */
  const imageMarkers = createPiImageMarkerStore(o.contextFile ? join(dirname(o.contextFile), PI_IMAGE_MARKER_SESSIONS_FILE) : undefined);
  /** Pi `/tree` active-leaf hints keyed by CLI session id: in memory only, valid while the file stamp is unchanged. */
  const leafHints = new Map<string, PiLeafHint & { file: string }>();
  const LEAF_HINTS_MAX = 64;
  const setLeafHint = (id: string, hint: PiLeafHint & { file: string }) => {
    leafHints.delete(id);
    leafHints.set(id, hint);
    while (leafHints.size > LEAF_HINTS_MAX) leafHints.delete(leafHints.keys().next().value!);
  };
  let modelWindowsCache: { key: string; map: Map<string, number> } | undefined;
  let builtinModelsCache: { bin: string; promise: Promise<Map<string, number>> } | undefined;

  const resolveBinary = (): { bin: string } | CliFailure => {
    try {
      const bin = o.piBin ? o.piBin() : (findPiBin(env) ?? piBin(env));
      if (!bin || !existsSync(bin)) return { code: "pi_missing", message: `the Pi CLI${bin ? ` at ${bin}` : ""} is not installed. ${PI_MISSING_HINT}` };
      return { bin };
    } catch (e) {
      return { code: "pi_missing", message: `${(e as Error).message}. ${PI_MISSING_HINT}` };
    }
  };

  const headerOf = (file: string, st?: { mtimeMs: number; size: number }) => {
    let s = st;
    if (!s) {
      try {
        const stat = statSync(file);
        s = { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        return undefined;
      }
    }
    const cached = headerCache.get(file);
    if (cached && cached.mtimeMs === s.mtimeMs && cached.size === s.size) return cached.header;
    const header = piSessionHeader(file);
    remember(headerCache, file, { ...s, header });
    return header;
  };

  const sessionFiles = (): string[] => {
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
        } else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
      }
    };
    walk(sessionDir, 0);
    return out;
  };

  const sessions = (): PiSession[] => {
    const list: PiSession[] = [];
    for (const file of sessionFiles()) {
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      const header = headerOf(file, st);
      if (!header) continue;
      list.push({
        id: header.id,
        file,
        ...(header.cwd && { cwd: header.cwd }),
        mtimeMs: st.mtimeMs,
        bornMs: st.birthtimeMs,
        size: st.size,
        ...(header.createdAt !== undefined && { createdAt: header.createdAt }),
      });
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

  /** Sessions of one id from the files named for it (`<timestamp>_<id>.jsonl`): one walk, stat and header read only for
   *  the candidates (the session list and the 1 s transcript poll ask for one conversation's file by id repeatedly). */
  const sessionsOfId = (id: string): PiSession[] => {
    const list: PiSession[] = [];
    const suffix = `_${id}.jsonl`;
    for (const file of sessionFiles()) {
      if (!file.endsWith(suffix)) continue;
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      const header = headerOf(file, st);
      if (!header || header.id !== id) continue;
      list.push({ id: header.id, file, ...(header.cwd && { cwd: header.cwd }), mtimeMs: st.mtimeMs, bornMs: st.birthtimeMs, size: st.size, ...(header.createdAt !== undefined && { createdAt: header.createdAt }) });
    }
    return list.sort(newer);
  };

  const locate = (id: string, cwd?: string, file?: string): PiSession | undefined => {
    const all = sessionsOfId(id);
    if (file) {
      const got = all.find((s) => resolve(s.file) === resolve(file));
      if (got) return got;
    }
    if (cwd) {
      const hit = all.find((s) => sameDir(s.cwd, cwd));
      if (hit) return hit;
      if (!all.length) return undefined;
    }
    return all[0];
  };

  const modelWindows = (): Map<string, number> => {
    const files = [join(agentDir, "models.json"), join(agentDir, "models-store.json")];
    const key = files
      .map((f) => {
        try {
          const st = statSync(f);
          return `${f}:${st.size}:${st.mtimeMs}`;
        } catch {
          return `${f}:missing`;
        }
      })
      .join("|");
    if (modelWindowsCache?.key === key) return modelWindowsCache.map;
    const map = readPiModelWindows(files);
    modelWindowsCache = { key, map };
    return map;
  };

  const modelWindowIn = (map: Map<string, number>, provider: string | undefined, model: string): number | undefined => {
    if (provider) {
      const hit = map.get(`${provider}/${model}`);
      if (hit) return hit;
    }
    for (const [k, v] of map) if (k.endsWith(`/${model}`)) return v;
    return undefined;
  };

  /** Pi's own built-in model catalog through `pi --offline --list-models`, cached once per binary. The CLI runs with a
   *  throwaway `PI_CODING_AGENT_DIR` so it neither reads nor writes the user's Pi state (C5); custom models still come
   *  from models.json/models-store.json above. */
  const builtinModelWindows = (bin: string): Promise<Map<string, number>> => {
    if (builtinModelsCache?.bin === bin) return builtinModelsCache.promise;
    const promise = (async () => {
      let isolatedDir: string | undefined;
      try {
        isolatedDir = mkdtempSync(join(tmpdir(), "agent-deck-pi-models-"));
        const res = await listModelsRun(bin, ["--offline", "--list-models"], {
          PI_CODING_AGENT_DIR: isolatedDir,
          PI_CODING_AGENT_SESSION_DIR: join(isolatedDir, "sessions"),
        });
        return res.status === 0 ? parsePiListModels(res.stdout) : new Map<string, number>();
      } catch {
        return new Map<string, number>();
      } finally {
        if (isolatedDir) {
          try {
            rmSync(isolatedDir, { recursive: true, force: true });
          } catch {}
        }
      }
    })();
    builtinModelsCache = { bin, promise };
    return promise;
  };

  const modelWindowOf = async (provider: string | undefined, model: string | undefined): Promise<number | undefined> => {
    if (!model) return undefined;
    // Precise user-configured windows (models.json / models-store.json) always win over the built-in CLI catalog.
    const custom = modelWindowIn(modelWindows(), provider, model);
    if (custom !== undefined) return custom;
    const resolved = resolveBinary();
    if ("code" in resolved) return undefined;
    return modelWindowIn(await builtinModelWindows(resolved.bin), provider, model);
  };

  const reader = createPiTranscriptReader({
    contextOf: (id) => contextStore.get(id),
    modelWindowOf,
    leafOf: (ref) => {
      const hint = leafHints.get(ref.id);
      if (!hint) return undefined;
      try {
        if (resolve(ref.file) !== hint.file) return undefined;
      } catch {
        return undefined;
      }
      return { leafId: hint.leafId, stamp: hint.stamp };
    },
  });

  const metaOf = async (file: string, st?: { mtimeMs: number; size: number }): Promise<PiTranscriptMeta | undefined> => {
    let stamp = "";
    if (st) stamp = `${st.size}:${st.mtimeMs}`;
    else {
      try {
        const stat = statSync(file);
        stamp = `${stat.size}:${stat.mtimeMs}`;
      } catch {
        return undefined;
      }
    }
    const cached = metaCache.get(file);
    if (cached && cached.stamp === stamp) return cached.meta;
    const meta = await readPiMeta(file);
    remember(metaCache, file, { stamp, meta });
    return meta;
  };

  const infoOf = async (s: PiSession): Promise<CliTranscriptInfo> => {
    let meta: PiTranscriptMeta | undefined;
    try {
      meta = await metaOf(s.file);
    } catch {
      meta = undefined;
    }
    const cwd = meta?.cwd ?? s.cwd;
    const folder = cwd ? (cwd.split(/[\\/]/).filter(Boolean).pop() ?? s.id) : s.id;
    return {
      sessionId: s.id,
      summary: meta?.title ?? folder,
      lastModified: s.mtimeMs,
      fileSize: s.size,
      createdAt: s.createdAt ?? (s.bornMs || s.mtimeMs),
      ...(cwd && { cwd }),
      ...(meta?.customTitle && { customTitle: meta.customTitle }),
      ...(meta?.firstPrompt && { firstPrompt: meta.firstPrompt }),
      filePath: s.file,
    };
  };

  const infoOrder = (a: CliTranscriptInfo, b: CliTranscriptInfo) =>
    b.lastModified - a.lastModified ||
    (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
    (b.fileSize ?? 0) - (a.fileSize ?? 0) ||
    (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0);

  const listInfos = async (): Promise<CliTranscriptInfo[]> => {
    const seen = new Set<string>();
    const unique: PiSession[] = [];
    for (const s of sessions()) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      unique.push(s);
    }
    const out = await Promise.all(unique.map(infoOf));
    return out.sort(infoOrder);
  };

  const transcriptStamp = async (): Promise<CliTranscriptStamp | undefined> => {
    try {
      const map = new Map<string, string>();
      const base = resolve(sessionDir);
      for (const s of sessions()) {
        const key = relative(base, resolve(s.file)).replaceAll("\\", "/");
        map.set(key, `${s.size}:${s.mtimeMs}`);
      }
      return map;
    } catch {
      return undefined;
    }
  };

  const patchTranscripts = async (
    last: { stamp: CliTranscriptStamp; result: CliTranscriptInfo[] },
    stamp: CliTranscriptStamp,
  ): Promise<CliTranscriptInfo[] | undefined> => {
    if (last.stamp.size === stamp.size) {
      let same = true;
      for (const [k, v] of stamp) {
        if (last.stamp.get(k) !== v) {
          same = false;
          break;
        }
      }
      if (same) return last.result;
    }
    return listInfos();
  };

  const scan = (): PiHolderSnapshot => {
    if (!holderProbe.supported) return { processes: [], uncertain: false };
    try {
      return holderProbe.snapshot();
    } catch {
      return { processes: [], uncertain: true };
    }
  };

  /** A managed Pi process carries at least one launch marker (the conversation it started for and/or its TUI Session). */
  const isManaged = (p: PiLiveProcess) => !!(p.managedSessionId || p.managedTuiSessionId);
  /** The CLI conversation a managed process really holds now: after an in-process `/new`, `/resume`, or `/fork` the
   *  launch conversation marker is stale; resolve the TUI record's current conversation instead (legacy processes without
   *  the stable TUI Session marker keep their conversation marker). */
  const managedConversation = (p: PiLiveProcess): string | undefined => {
    const current = tuiConversationLookup?.({ pid: p.pid, ...(p.managedTuiSessionId && { tuiSessionId: p.managedTuiSessionId }) });
    return current ?? p.managedSessionId;
  };

  /** Live holders for external row state: managed launches are exact; an unmarked user-terminal Pi process (or an
   *  unreadable process) makes every Pi conversation unprovable-free, so every external Pi row stays live/read-only. */
  const holders = (): Map<string, CliHolder> => {
    const map = new Map<string, CliHolder>();
    if (!holderProbe.supported) return map;
    const snap = scan();
    for (const p of snap.processes) {
      if (!isManaged(p)) continue;
      const id = managedConversation(p);
      if (id) map.set(id, { sdk: false });
    }
    if (snap.uncertain || snap.processes.some((p) => !isManaged(p))) {
      for (const s of sessions()) map.set(s.id, { sdk: false });
    }
    return map;
  };

  /** Exact holder check for manager lifecycle checks: a managed process for this conversation, or an unmarked terminal
   *  Pi process sharing its folder (the only association observable when Pi hides its arguments). Processes belonging
   *  to the record itself (`exclude`) are not an external holder: a just-closed Session's Pi may outlive its pane for
   *  a moment and must not make `releaseClaimsHeldElsewhere` drop the exited record (which would list its transcript
   *  as a new External row). */
  const heldExact = (cwd: string, id: string, exclude?: { pid?: number; tuiSessionId?: string }): boolean => {
    if (!holderProbe.supported) return false;
    const snap = scan();
    const own = (p: PiLiveProcess) =>
      (exclude?.pid !== undefined && p.pid === exclude.pid) ||
      (exclude?.tuiSessionId !== undefined && p.managedTuiSessionId === exclude.tuiSessionId);
    if (snap.processes.some((p) => !own(p) && isManaged(p) && managedConversation(p) === id)) return true;
    return snap.processes.some((p) => !own(p) && !isManaged(p) && !!p.cwd && sameDir(p.cwd, cwd));
  };

  /** Fail-closed adoption gate: any unmarked terminal Pi process anywhere may have opened this conversation with hidden
   *  arguments (Pi does not chdir on `--session`/`--resume`), so only no Pi process (or only agent-deck-managed processes
   *  for other conversations) proves the conversation free. */
  const mayHold = (id: string): boolean => {
    if (!holderProbe.supported) return true;
    const snap = scan();
    if (snap.uncertain) return true;
    if (snap.processes.some((p) => isManaged(p) && managedConversation(p) === id)) return true;
    return snap.processes.some((p) => !isManaged(p));
  };

  const probe: CliTranscriptProbe = {
    async newestFor(cwd, floorMs) {
      return sessions().find((s) => sameDir(s.cwd, cwd) && (floorMs === undefined || s.mtimeMs >= floorMs))?.id;
    },
    async newestHeldFor(cwd, floorMs) {
      const held = holders();
      return sessions().find((s) => sameDir(s.cwd, cwd) && (floorMs === undefined || s.mtimeMs >= floorMs) && held.has(s.id))?.id;
    },
    async heldBy(cwd, id) {
      return heldExact(cwd, id);
    },
    async heldByAny(cwd, id, exclude) {
      return heldExact(cwd, id, exclude);
    },
    async mayHoldAny(_cwd, id) {
      return mayHold(id);
    },
  };

  const version = async (bin: string): Promise<string | undefined> => {
    try {
      const res = await versionRun(bin);
      if (res.status !== 0) return undefined;
      return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(res.stdout)?.[1];
    } catch {
      return undefined;
    }
  };

  const hooks: CliHooksAdapter = {
    install: ({ sessionId, token, baseUrl, hooksDir, uploadDir }): CliHookInstallation => {
      const { settingsFile } = installPiHookExtension({
        sessionId,
        token,
        baseUrl,
        hooksDir,
        ...(uploadDir !== undefined && { uploadDir }),
      });
      return { ok: true, settingsFile };
    },
    remove: (hooksDir, sessionId) => removePiHookExtension(hooksDir, sessionId),
    sweep: (hooksDir, keep) => sweepPiHookExtensions(hooksDir, keep),
    parse: (payload) => {
      const raw = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { imageMarkers?: unknown }) : undefined;
      const ev = parsePiHook(payload);
      const id = sessionIdFromPayload(payload);
      if (id) {
        if (raw?.imageMarkers === true) imageMarkers.remember(id);
        // A legacy extension's session_start has no handshake: drop a stale marker capability (downgrade/resume).
        else if (ev?.kind === "SessionStart") imageMarkers.forget(id);
      }
      const ctxUpdate = piContextUsageFromHook(payload);
      if (ctxUpdate) contextStore.set(ctxUpdate.cliSessionId, ctxUpdate.usage);
      if (ev?.kind === "SessionTree" && ev.sessionId && ev.newLeafId !== undefined) {
        const file = ev.transcriptPath;
        const stamp = file ? piFileStamp(file) : undefined;
        if (file && stamp) setLeafHint(ev.sessionId, { file: resolve(file), leafId: ev.newLeafId, stamp });
        else leafHints.delete(ev.sessionId);
      } else if (ev && (ev.kind === "SessionStart" || ev.kind === "SessionEnd")) {
        const id = ev.sessionId ?? sessionIdFromPayload(payload);
        if (id) leafHints.delete(id);
      }
      return ev;
    },
    initialState: initialPiHookState,
    reduce: reducePiHook,
    expireCard: expirePiCard,
  };

  return {
    id: "pi",
    capabilities,
    resolveBinary,
    login: { args: ["--no-session"], title: "Pi login" },
    version,
    async preflight(bin: string): Promise<CliFailure | undefined> {
      const ver = await version(bin);
      if (!ver) {
        return { code: "pi_version_unsupported", message: `Could not determine the Pi CLI version. agent-deck requires pi >= ${PI_MIN_VERSION}.` };
      }
      if (!meetsPiBaseline(ver)) {
        return { code: "pi_version_unsupported", message: `Pi CLI ${ver} is not supported. agent-deck requires pi >= ${PI_MIN_VERSION}; upgrade Pi CLI and try again.` };
      }
      return undefined;
    },
    isSessionId: (id: string) => PI_SESSION_ID_RE.test(id),
    newSessionId: () => randomUUID(),
    launchCommand: ({ cwd, bin, sessionId, cliSessionId, resume, hooks: installed, relocated }) => {
      const ext = installed?.ok ? installed.settingsFile : undefined;
      // A relocated Resume passes the transcript's absolute jsonl path so Pi offers Continue in D / Fork into D / Cancel
      // (passing only the id would just ask whether to fork the session found in another project).
      const sessionFile = relocated ? locate(cliSessionId, cwd)?.file : undefined;
      return piStartCommand({
        cwd,
        bin,
        cliSessionId,
        sessionId,
        resume,
        ...(sessionFile && { sessionFile: resolve(sessionFile) }),
        ...(ext && { extensionFile: ext }),
      });
    },
    deferRelocatedCwd: true,
    hooks,
    transcript: {
      available: true,
      // Same-cwd transcript first; when the record's cwd has none (a moved cwd), the transcript found by id wins.
      file: (cwd, cliSessionId) => locate(cliSessionId, cwd)?.file,
      ownsPath: (file, cwd, cliSessionId) => {
        try {
          const got = resolve(file);
          if (!got.startsWith(resolve(sessionDir) + sep)) return false;
          if (!got.endsWith(`_${cliSessionId}.jsonl`)) return false;
          if (!existsSync(got)) return true;
          const header = headerOf(got);
          if (!header || header.id !== cliSessionId) return false;
          if (sameDir(header.cwd, cwd)) return true;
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
      list: () => listInfos(),
      stamp: transcriptStamp,
      patch: patchTranscripts,
      find: async (cliSessionId, cwd) => {
        const hit = locate(cliSessionId, cwd);
        return hit ? { file: hit.file, ...(hit.cwd && { cwd: hit.cwd }) } : undefined;
      },
      resumeTarget: async (rt): Promise<CliResumeTarget> => {
        const newId = rt.newId ?? randomUUID;
        if (rt.fresh) return { cliSessionId: newId(), resumed: false, reason: "fresh" };
        const candidates = sessions().filter(
          (s) => sameDir(s.cwd, rt.cwd) && s.mtimeMs >= rt.createdAt - 60_000 && (s.bornMs === 0 || s.bornMs >= rt.createdAt),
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
    setTuiConversationLookup: (lookup) => {
      tuiConversationLookup = lookup;
    },
    launchedConversationOfPid: (pid) => scan().processes.find((p) => p.pid === pid)?.managedSessionId,
    findImage: (_cwd, _cliSessionId, n, _occurrence, o) => (o?.uploadDir ? findPiImage(o.uploadDir, n) : undefined),
    attachImage: (path, o) => {
      const checked = inspectPromptImageFile(path, { label: "Pi" });
      if (!checked.ok) return { code: checked.stage === "path" ? "bad_request" : "image_unsupported", message: checked.message };
      if (o?.uploadDir && o.cliSessionId && imageMarkers.has(o.cliSessionId)) {
        try {
          return { input: `[Image #${reservePiImageMarker(o.uploadDir, path as string)}] ` };
        } catch (e) {
          return { code: "fs_error", message: `could not record the pasted image: ${(e as Error).message}` };
        }
      }
      return { input: `${shellQuote(path as string)} ` };
    },
    flush: () => contextStore.flush(),
  };
}