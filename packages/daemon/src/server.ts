// HTTP server for the built web app plus the WebSocket endpoint at /ws. TUI-only daemon (ADR-0011): TUI Sessions and
// read-only external terminal conversations; the SDK session runtime, OpenCode engines and their features are gone.
import { localSettingsFiles } from "./local-settings.ts";
import { closeSync, createReadStream, existsSync, fstatSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unwatchFile, watchFile, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir, hostname as osHostname, tmpdir } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { LOCAL_SIDE, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, isRemoteEditor, parseWorktreePath, type ArtifactPreviewResult, type ClientMessage, type CliName, type FsOpenExternalTargetResult, type HtmlPreviewResult, type MachineInfo, type MachineOpenExternalTargetResult, type ListResult, type MediaReadResult, type ServerMessage, type SessionListItem, type Settings, type Worktree, editorLabel, type EditorId } from "@agent-deck/protocol";
import { ARTIFACT_ASSET_HEADERS, ARTIFACT_PREVIEW_MAX, artifactHeaders, assetKey, assetRequestAllowed, assetType, scratchpadBases, scratchpadOf, sideArtifactUrl } from "./artifact-preview.ts";
import { configDir } from "./token.ts";
import { createLocalHistory } from "./local-history.ts";
import { createSleepWatch, SLEEP_CHECK_MS, SLEEP_KEEP_MS, type Slept } from "./sleep-watch.ts";
import { createReplaceUndo } from "./replace.ts";
import { clearSearchCache } from "./search.ts";
import { createReposCache } from "./repos-cache.ts";
import { createOutsideGrants } from "./outside-grants.ts";
import { foreignPointer, refusedPath, winPathKind } from "./remote-path.ts";
import { type FsOpsContext } from "./fs-ops.ts";
import { openChecked, OPEN_READ, readAt, real } from "./fd-check.ts";
import { createMediaBlobCache, createMediaDecodeCache, MEDIA_BLOB_CACHE_MAX, MEDIA_CHUNK, MEDIA_HEADERS, MEDIA_SWEEP_MS, MEDIA_TTL_MS, mediaType, parseRange } from "./media.ts";
import { performance } from "node:perf_hooks";
import { createPerf, setPerf, type PerfMonitor } from "./perf.ts";
import { connectAreas } from "./areas.ts";
import type { DaemonContext, DaemonLifecycle, MediaEntry, MediaRead } from "./daemon-context.ts";
import type { Connection } from "./dispatch.ts";
import { createJira, jiraOrigin } from "./jira.ts";
import { createSecrets, type Secrets } from "./secrets.ts";
import { createWorktree, gitDirsOf, gitEscapes, gitStatus, gitTopOf, limiter, listRepos, listWorktrees, originKeyOf, removeWorktree, WorktreeError, markRepoStale, markWorktreeStale, type CreateWorktreeOptions } from "./git.ts";
import type { Push } from "./push.ts";
import { createSettings, type AppSettings } from "./settings.ts";
import { runGh, type GhRunner } from "./work-tracker.ts";
import { createProjects, trim, type Projects } from "./projects.ts";
import { claudeEnv, setClaudeToken, usesOauthToken } from "./claude-env.ts";
import { externalProviders, hasExternalClaudeProvider, hasExternalCodexProvider } from "./external-provider.ts";
import { defaultCliFor, historySettings, jiraSettings, projectOverrides } from "./project-overrides.ts";
import { TEST_ARGS, TEST_TIMEOUT_MS, testOutcome } from "./claude-test.ts";
import { createTerminals, type Terminals } from "./terminals.ts";
import { createTuiManager, type TuiManager } from "./tui-session/manager.ts";
import { createWorkflowService, type WorkflowService } from "./workflow.ts";
import { createHandoffService } from "./handoff.ts";
import { invalidateWorkCacheCwd } from "./work-cache.ts";
import { createHookEndpoint, type HookEndpoint } from "./tui-hooks/endpoint.ts";
import { ConfigError, createConfig, runCli, timed, type CliRunner } from "./config.ts";
import { createPlugins } from "./plugins.ts";
import { createCodexConfig, runCodexCli } from "./codex-config.ts";
import { createPiConfig } from "./pi-config.ts";
import { createPiAdapter } from "./cli/pi.ts";
import { piAgentDir as piAgentDirOf } from "./pi-bin.ts";
import { testCodexKey } from "./codex-test.ts";
import { addonAssetHeaders, addonHeaders, createAddons } from "./addons.ts";
import { VISUALIZE_HEADERS, VISUALIZE_SHELL } from "./visualize.ts";
import { MAX_THEME_CSS, scopeCss } from "./addon-css.ts";
import { createClaudeAdapter } from "./cli/claude.ts";
import { createCodexAdapter } from "./cli/codex.ts";
import type { CliAdapter, CliHolder } from "./cli/adapter.ts";
import type { KeepAwake } from "./keep-awake.ts";
import { EDITORS, isOpenWith, remoteCommand, type OpenExternalService } from "./open-external.ts";
import { createRouter, type Sides } from "./sides.ts";
import { createListVersions } from "./list-versions.ts";
import { createUploads } from "./uploads.ts";
import { createUpdater, type Updater } from "./update.ts";
import type { AddressInfo } from "node:net";
import { serveAppIcon } from "./app-icon.ts";
import { serveStatic } from "./static.ts";
import { machineFacts } from "./machine-facts.ts";
import { createTranscriptStampCache, type Scanned } from "./session-scan.ts";
import { resolveDatabasesEnvironment, resolveSourceTarget, type DatabasesEnvironment } from "./databases.ts";
import { createDatabasesEndpointManager, isVisibleProjectSource, parseEndpointStoreKey } from "./databases-endpoints.ts";

/**
 * What the connection handler and the keep-alive pinger use of a socket. Both a `ws` WebSocket and a side's SideSocket (sides.ts)
 * satisfy it; typing the handler against `ws.WebSocket` and casting a SideSocket to it hid a missing ping()/terminate() (GH-263).
 */
export interface Conn {
  readonly OPEN: number;
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(): void;
  ping(): void;
  terminate(): void;
  on(event: "message", listener: (data: RawData) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "pong", listener: () => void): unknown;
  on(event: "close", listener: (code?: number) => void): unknown;
}
// Compile-time check: a real ws socket satisfies Conn (wss.on/emit are loosely typed, so nothing else would notice a new Conn member it lacks).
void ((w: WebSocket): Conn => w);

/** ws maxPayload (default 100 MiB): generous for a large media frame or upload. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Orphaned upload folders are looked for this often (uploads.ts sweep). */
const UPLOAD_SWEEP_MS = 6 * 3600_000;
const PING_MS = 15_000;
const PING_MAX_SILENT_TICKS = 8;
const LAG_TICK_MS = 500;
const LAG_LOG_MS = 1_000;
const MEM_LOG_MS = 10 * 60_000;
const mb = (n: number) => Math.round(n / 2 ** 20);
const LOCAL_HOSTNAMES = ["127.0.0.1", "localhost"];
const sameMachine = (req: IncomingMessage | undefined) => {
  try {
    return !!req && [...LOCAL_HOSTNAMES, "[::1]"].includes(new URL("http://" + req.headers.host).hostname) && /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? "");
  } catch {
    return false;
  }
};

type WorktreeStampCache = {
  dirs: Map<string, { fp: string; value: { own: string; common: string } | undefined }>;
  pointers: Map<string, { fp: string; path: string }>;
  names: Map<string, { fp: string; value: string[] }>;
};

/** Fingerprint of a stat-able path, used to reuse parsed files/directories without caching stale results. */
const statFp = (p: string) => {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}:${st.ino}:${st.isDirectory() ? 1 : 0}`;
  } catch {
    return "-";
  }
};

/** `gitDirsOf` memoized by the `.git` entry's stat fingerprint (an input fingerprint, never a TTL). */
function gitDirsOfCached(cwd: string, cache: WorktreeStampCache["dirs"]) {
  const fp = statFp(join(cwd, ".git"));
  const hit = cache.get(cwd);
  if (hit?.fp === fp) return hit.value;
  const value = gitDirsOf(cwd);
  cache.set(cwd, { fp, value });
  return value;
}

function worktreeStamp(cwd: string, cache?: WorktreeStampCache) {
  const dirs = cache ? gitDirsOfCached(cwd, cache.dirs) : gitDirsOf(cwd);
  if (!dirs) return "-";
  const stamp = (p: string) => {
    try {
      const st = statSync(p);
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return "-";
    }
  };
  // The checkout's path (a `git worktree move` rewrites only it) and its `.git` file (gone when the folder was deleted).
  // A relative path (worktree.useRelativePaths) is relative to the gitdir file's folder. The parsed pointer is reused
  // while the file's stat fingerprint is unchanged (no sync read on every list; the file itself stays the truth).
  const checkout = (gitdirFile: string) => {
    try {
      let path: string;
      if (cache) {
        const fp = stamp(gitdirFile);
        const hit = cache.pointers.get(gitdirFile);
        if (hit?.fp === fp) path = hit.path;
        else {
          path = readFileSync(gitdirFile, "utf8").trim();
          cache.pointers.set(gitdirFile, { fp, path });
        }
      } else path = readFileSync(gitdirFile, "utf8").trim();
      if (foreignPointer(path, gitdirFile)) return "-";
      return `${path}@${stamp(resolve(dirname(gitdirFile), path))}`;
    } catch {
      return "-";
    }
  };
  const wts = join(dirs.common, "worktrees");
  const wtsFp = stamp(wts);
  let names: string[] = [];
  const cachedNames = cache?.names.get(wts);
  if (cache && cachedNames?.fp === wtsFp) names = cachedNames.value;
  else {
    try {
      names = readdirSync(wts).sort();
    } catch {
      // No linked worktree yet.
    }
    cache?.names.set(wts, { fp: wtsFp, value: names });
  }
  return [dirs.common, stamp(join(dirs.common, "HEAD")), wtsFp, ...names.flatMap((n) => [n, stamp(join(wts, n, "HEAD")), checkout(join(wts, n, "gitdir"))])].join("|");
}

/** Deep equality of the small list-metadata values (arrays, plain records and primitives) used to reuse stable references. */
function sameListData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameListData(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const key = ak[i]!;
    if (key !== bk[i] || !sameListData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/** Live TUI managers whose Attach PTYs must end at process exit (a signal ends in process.exit; tmux survives, C3). One
 *  shared hook: a test process creates many daemons, and one listener per manager would trip the 10-listener warning. */
const tuiManagersAtExit = new Set<TuiManager>();
let tuiExitHook = false;
const installTuiExitHook = () => {
  if (tuiExitHook) return;
  tuiExitHook = true;
  process.once("exit", () => {
    for (const t of tuiManagersAtExit) t.closeProcess?.();
    tuiManagersAtExit.clear();
  });
};



export function createDaemon(opts: {
  /** Hub only: addons and their checkouts. Unset: addons.* fail addons_unavailable. */
  addonsDir?: string;
  /** Directory no page preview may read: the daemon's config dir (token, settings). Default configDir(). */
  privateDir?: string;
  /** This daemon's persistent identity for `daemon_hello` (main.ts: `loadDaemonId()`); default a random id per run. */
  daemonId?: string;
  webRoot: string;
  token: string;
  roots: string[];
  /** This daemon's machine facts (ADR 0015): platform, HOME and canonical roots. */
  machine?: MachineInfo;
  push?: Push;
  uploadDir?: string;
  /** Orphan sweep of the upload parent: first run after 60 s, then every `uploadSweepMs` (default 6 h); 0 = off (tests). */
  uploadSweepMs?: number;
  uploadSweepFirstMs?: number;
  projectsDir?: string;
  claudeDir?: string;
  projects?: Projects;
  /** App-wide settings (settings.json); in memory when omitted. Readers call `get()` each time. */
  appSettings?: AppSettings;
  /** Local history store (GH-565); main.ts passes `<configDir>/history`. Default: a fresh folder in the temp dir (tests; created on first entry). */
  historyDir?: string;
  /** Write-only secrets (secrets.json); in memory when omitted. */
  secrets?: Secrets;
  /** Test seam (GH-447): the fetch of the Jira client. */
  jiraFetch?: typeof fetch;
  listCache?: boolean;
  /** Test seam: the transcript change stamp's reuse window (default TRANSCRIPT_STAMP_TTL_MS, 0 walks on every list) and its clock. */
  listStamp?: { ttlMs?: number; now?: () => number };
  /** Interval of the WebSocket ping that drops a half-open socket (default 15 s; tests use a few hundred ms). */
  pingMs?: number;
  /** Test seam: the Claude CLI binary (also what `terminal.create {login: true}` runs). */
  claudeBin?: string;
  hostnames?: string[];
  host?: string;
  desktopForcedOff?: boolean;
  /** List once when the server starts listening (transcript scan), so the first browser connect does not pay for it. */
  warmUp?: boolean;
  cli?: CliRunner;
  configHoldMs?: number;
  configPollMs?: number;
  /** Test seam: the config control process factory. */
  controlConfig?: Parameters<typeof createConfig>[0]["control"];
  /** Test seam: the Codex CLI runner (config dialogs and account test). */
  codexRunner?: Parameters<typeof createCodexConfig>[0]["runner"];
  /** Test seam: the held Codex login process starter for MCP sign-in. */
  codexLogin?: Parameters<typeof createCodexConfig>[0]["login"];
  /** Longest wait for one media piece from a side before its GET is cut (default 30 s; tests shorten it). */
  sideCallTimeoutMs?: number;
  /** Total bytes of git blobs cached across every connection for media.read pieces (default 128 MiB). */
  mediaBlobCacheMaxBytes?: number;
  sides?: Sides;
  keepAwake?: KeepAwake;
  /** Test seam: the TUI Session manager (a fake stands in for tmux and the Attach PTY, C11). */
  tui?: TuiManager;
  /** Test seam: the shell terminal manager (a fake stands in for node-pty). */
  terminals?: Terminals;
  /** Test seam: the CLI adapter (default: the Claude Code adapter configured from projectsDir/claudeDir). */
  cliAdapter?: CliAdapter;
  /** Test seam: every CLI adapter, by id or list (default: Claude Code + Codex adapters). */
  cliAdapters?: readonly CliAdapter[] | Partial<Record<CliName, CliAdapter>>;
  /** Test seam: the Codex adapter beside the Claude one (default: created from codexHome/codexBin). */
  codexAdapter?: CliAdapter;
  codexBin?: string;
  codexHome?: string;
  /** Test seam: the Pi adapter beside the Claude/Codex ones (default: created from piBin/piAgentDir). */
  piAdapter?: CliAdapter;
  piBin?: string;
  piAgentDir?: string;
  piSessionDir?: string;
  /** Test seam: the Pi CLI runner (config dialogs). */
  piRunner?: Parameters<typeof createPiConfig>[0]["runner"];
  /** Test seam: the held Pi login process starter for MCP sign-in. */
  piLogin?: Parameters<typeof createPiConfig>[0]["login"];
  /** Test seam: the Pi config backend. */
  piConfig?: ReturnType<typeof createPiConfig>;
  /** Test seam: the GitHub CLI runner for tracker Tickets (never called with the real network in tests). */
  ghRunner?: GhRunner;
  /** Test seam: the Workflow monitor's GitHub refresh interval (default 15 s) and clock. */
  workflowPollMs?: number;
  workflowNow?: () => number;
  /** Test seam: max total bytes of the shared decoded transcript-media LRU (default 32 MiB; configurable). */
  mediaDecodeCacheMaxBytes?: number;
  /** Test seam: interval of the expired media nonce sweep (default 60 s). */
  mediaSweepMs?: number;
  /** Graceful shutdown callbacks for daemon.stop / daemon.restart; absent: stop is a no-op and restart is unavailable. */
  lifecycle?: DaemonLifecycle;
  openExternal?: OpenExternalService;
  watchSleep?: { everyMs?: number; now?: () => number };
  onRunning?: (running: boolean) => void;
  attached?: boolean;
  buildInfo?: { version?: string; stale(): string | undefined };
  perf?: PerfMonitor;
  shortcut?: { installed(): boolean; set(on: boolean): Promise<boolean> };
  update?: Omit<Parameters<typeof createUpdater>[0], "busy" | "broadcast">;
  /** Databases external environment seam (ADR-0036); real implementations are the defaults. */
  databases?: Partial<DatabasesEnvironment>;
}) {
  const hostnames = new Set([...LOCAL_HOSTNAMES, ...(opts.hostnames ?? [])]);
  const logEpoch = randomUUID();
  const daemonId = opts.daemonId ?? randomUUID();
  /** The versions of the lists sent to pages (`session.list {since}` answers a delta, GH-767); one per daemon, a reconnect is a new connection. */
  const listVersions = createListVersions(logEpoch);
  /** fs.upload storage: one private folder per session. */
  const uploads = createUploads({ dir: opts.uploadDir });
  const claudeDir = opts.claudeDir ?? (process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const codexHome = opts.codexHome ?? (process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
  const piDir = opts.piAgentDir ?? piAgentDirOf(process.env);
  const projectsDir = opts.projectsDir ?? join(claudeDir, "projects");
  // Obsolete two-kind era files are removed at startup (ADR-0011): stale state must not linger.
  const dataDir = opts.privateDir ?? configDir();
  const databases = resolveDatabasesEnvironment(dataDir, opts.databases);
  for (const legacy of ["transcript-kinds.json", "sessions.json"]) {
    try {
      rmSync(join(dataDir, legacy), { force: true });
    } catch {}
  }
  const projects = opts.projects ?? createProjects();
  const appSettings = opts.appSettings ?? createSettings();
  const connections = new Set<Conn>();
  const lifecycle: DaemonLifecycle = opts.lifecycle ?? { stop: () => {}, restart: () => {}, managedBySystemd: false, launcher: false, attached: false };
  const terminals = opts.terminals ?? createTerminals();
  const reposCache = createReposCache();
  const lastOpen = new Map<string, string[]>();
  const dropRepoCaches = () => (reposCache.clear(), clearSearchCache());
  const roots = opts.roots.map(real).filter((r) => r !== undefined);
  const machine = opts.machine ?? machineFacts(roots);
  const uncRoots = [...opts.roots, ...roots].filter((r) => winPathKind(r) === "unc");
  const refused = (p: string) => refusedPath(p, uncRoots);
  const inRoots = (path: string) =>
    roots.some((r) => {
      const rel = relative(r, path);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
  const inside = (p: string) => inRoots(real(p) ?? p);
  const gitOutside = (cwd: string) => gitEscapes(cwd, inside);
  const allowed = (path: unknown) => {
    const p = typeof path === "string" && isAbsolute(path) && !refused(path) ? real(path) : undefined;
    return p && inRoots(p) ? p : undefined;
  };
  const allowedProjectCwds = () =>
    projects
      .list([])
      .map((cwd) => allowed(cwd))
      .filter((cwd): cwd is string => !!cwd);
  const databaseEndpoints = createDatabasesEndpointManager(databases, {
    tailscaleEnabled: databases.tailscaleEnabled,
    ...(databases.tailscaleHostname ? { tailscaleHostname: databases.tailscaleHostname } : {}),
    resolveTarget: async (storeKey) => {
      const parsed = parseEndpointStoreKey(storeKey);
      if (parsed.side) return { side: parsed.side, sourceKey: parsed.sourceKey };
      return resolveSourceTarget(databases, allowedProjectCwds(), parsed.sourceKey);
    },
    connectSide: (side, sourceKey, client) => (opts.sides ? opts.sides.connectDatabaseRelay(side, sourceKey, client) : Promise.reject(new Error("Sides are not configured"))),
    visibleSource: (sourceKey) => isVisibleProjectSource(sourceKey, allowedProjectCwds()),
  });
  const sessionCwd = (cwd: string) => (process.platform === "win32" && allowed(cwd)) || cwd;
  const outsideGrants = createOutsideGrants({ real, refused, allowed });
  const missingInRoots = (path: unknown) => {
    if (typeof path !== "string" || !isAbsolute(path) || refused(path) || existsSync(path)) return false;
    let dir = dirname(resolve(path));
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    return !!allowed(dir);
  };
  /** `<project>/.claude/worktrees/<name>`: the open Project (the longest Project prefix) that owns missing worktree path `cwd`, else undefined. */
  const missingWorktreeOf = (cwd: string, openProjects: readonly string[]): string | undefined => {
    const parsed = parseWorktreePath(cwd);
    if (!parsed) return undefined;
    const root = resolve(parsed.project);
    return [...openProjects].sort((a, b) => b.length - a.length).find((project) => resolve(project) === root);
  };
  /** One Missing worktree row of an open Project: `main: false`, no branch. */
  const missingWorktreeRow = (path: string): Worktree => ({ path, main: false, missing: true });
  /** The undo records of applied `fs.replace` calls, shared by every connection. */
  const replaceUndo = createReplaceUndo();
  /** Git blobs read for media.read/fs.media, shared by every connection (content-addressed, bounded). */
  const mediaBlobs = createMediaBlobCache(opts.mediaBlobCacheMaxBytes ?? MEDIA_BLOB_CACHE_MAX);
  /** Local history (local-history.ts): `before()` is the one entry point for every write that replaces file content. */
  const localHistory = createLocalHistory({ dir: opts.historyDir ?? join(tmpdir(), `agent-deck-history-${randomUUID()}`), settings: (path) => historySettings(appSettings.get(), path), allowed: (p) => allowed(p) });
  const secrets = opts.secrets ?? createSecrets();
  const jira = createJira({ config: (project) => jiraSettings(appSettings.get(), project), token: (o) => secrets.jiraToken(o), ...(opts.jiraFetch && { fetch: opts.jiraFetch }) });
  const accountToken = () => {
    const a = appSettings.get().claude.account;
    return a === "cli" ? null : a ? secrets.claudeToken(a) : undefined;
  };
  /** The Claude env of `cwd`: an external provider (ADR-0043) makes the account settings yield (Default). */
  const claudeEnvFor = (cwd: string) => {
    if (hasExternalClaudeProvider(claudeDir)) return claudeEnv(process.env, undefined);
    const a = projectOverrides(appSettings.get(), cwd).account;
    return a === undefined ? claudeEnv() : claudeEnv(process.env, a === "cli" ? null : a ? secrets.claudeToken(a) : undefined);
  };
  /** The Codex account a Session in `cwd` runs on: its Project `account` override, else `settings.codex.account`; "" = Default. */
  const codexAccountKeyOf = (cwd: string) => {
    const a = projectOverrides(appSettings.get(), cwd).account ?? appSettings.get().codex.account;
    return a && secrets.codexAccounts().some((x) => x.id === a) ? a : "";
  };
  /** Extra env for Codex processes of `cwd` (the Project's Codex account): CODEX_API_KEY only for a saved key account; none while an external provider owns the Codex config (ADR-0043). */
  const codexEnvFor = (cwd: string): Record<string, string> => {
    if (hasExternalCodexProvider(codexHome)) return {};
    const id = codexAccountKeyOf(cwd);
    const token = id ? secrets.codexToken(id) : undefined;
    return token ? { CODEX_API_KEY: token } : {};
  };
  /** The CLI adapter registry (GH-49, GH-51): Claude Code and Codex by default; an injected adapter keeps tests isolated from real CLIs. */
  const claudeAdapter =
    opts.cliAdapter ??
    createClaudeAdapter({
      projectsDir,
      claudeDir,
      envFor: claudeEnvFor,
      incrementalTranscripts: true,
      ...(opts.claudeBin && { claudeBin: () => opts.claudeBin! }),
    });
  const clis: CliAdapter[] = [];
  const addCli = (a: CliAdapter | undefined) => {
    if (a && !clis.some((x) => x.id === a.id)) clis.push(a);
  };
  if (opts.cliAdapters) {
    if (Array.isArray(opts.cliAdapters)) for (const a of opts.cliAdapters) addCli(a);
    else for (const a of Object.values(opts.cliAdapters)) addCli(a as CliAdapter | undefined);
    addCli(opts.cliAdapter);
  } else addCli(claudeAdapter);
  if (opts.codexAdapter) addCli(opts.codexAdapter);
  else if (opts.cliAdapter || opts.cliAdapters) {
    // A test registry is complete on its own; no real Codex probe.
  } else
    addCli(
      createCodexAdapter({
        codexHome,
        ...(opts.codexBin && { codexBin: () => opts.codexBin! }),
        envFor: codexEnvFor,
      }),
    );
  if (opts.piAdapter) addCli(opts.piAdapter);
  else if (opts.cliAdapter || opts.cliAdapters) {
    // A test registry is complete on its own; no real Pi probe.
  } else
    addCli(
      createPiAdapter({
        agentDir: piDir,
        ...(opts.piSessionDir && { sessionDir: opts.piSessionDir }),
        ...(opts.piBin && { piBin: () => opts.piBin! }),
        contextFile: join(dataDir, "pi-context.json"),
      }),
    );
  if (!clis.length) throw new Error("createDaemon needs at least one CLI adapter");
  /** Graceful shutdown: flush daemon-owned adapter sidecars (Pi context usage) before returning. */
  const flushAdapters = async () => {
    await Promise.all(
      clis.map((a) => {
        const flush = (a as CliAdapter & { flush?: () => Promise<void> }).flush;
        return typeof flush === "function" ? Promise.resolve(flush.call(a)).catch(() => {}) : undefined;
      }),
    );
  };
  /** The adapter for a CLI id (a row's `cli`); an absent/unknown id resolves to the registry's first adapter. */
  const cliFor = (id: CliName | undefined): CliAdapter => clis.find((a) => a.id === id) ?? clis[0]!;
  const adapterFor = (id: CliName | undefined): CliAdapter => cliFor(id);
  const transcriptCaches = new Map<CliName, ReturnType<typeof createTranscriptStampCache>>();
  if (opts.listCache !== false)
    for (const a of clis) transcriptCaches.set(a.id, createTranscriptStampCache({ ...opts.listStamp, walk: () => a.transcript.stamp() }));
  const accountKey = (a: string) => (a === "" || a === "cli" || secrets.claudeAccounts().some((x) => x.id === a) ? a : "");
  const globalAccount = () => accountKey(appSettings.get().claude.account);
  const accountKeyOf = (cwd: string) => accountKey(projectOverrides(appSettings.get(), cwd).account ?? appSettings.get().claude.account);
  const claudeEnvOf = (key: string) => claudeEnv(process.env, key === "cli" ? null : key ? secrets.claudeToken(key) : undefined);
  setClaudeToken(accountToken());
  const accountTests = new Map<string, Promise<ReturnType<typeof testOutcome>>>();
  const testAccount = (id: string, token: string, env: NodeJS.ProcessEnv) => {
    let p = accountTests.get(id);
    if (!p) {
      const dir = mkdtempSync(join(tmpdir(), "agent-deck-test-"));
      p = (async () => testOutcome(await (opts.cli ?? runCli)(TEST_ARGS, dir, "", TEST_TIMEOUT_MS, { ...env, CLAUDE_CONFIG_DIR: dir }), token))().finally(() => {
        rmSync(dir, { recursive: true, force: true });
        accountTests.delete(id);
      });
      accountTests.set(id, p);
    }
    return p;
  };
  const codexAccountTests = new Map<string, ReturnType<typeof testCodexKey>>();
  const testCodexAccount = (id: string, token: string, env: NodeJS.ProcessEnv) => {
    let p = codexAccountTests.get(id);
    if (!p) {
      p = testCodexKey({ key: token, runner: opts.codexRunner ?? runCodexCli, env }).finally(() => codexAccountTests.delete(id));
      codexAccountTests.set(id, p);
    }
    return p;
  };
  const broadcast = (m: ServerMessage, o: { reposChanged?: boolean } = {}) => {
    if (m.type === "sessions.changed") {
      for (const c of transcriptCaches.values()) c.invalidate();
      if (o.reposChanged) dropRepoCaches();
    }
    if (!connections.size) return;
    // One JSON serialization per broadcast, shared by every connection (the old path serialized once per socket).
    const data = JSON.stringify(m);
    const chars = data.length; // UTF-16 units, as the page counts its side: a byte scan of every broadcast frame is not worth it
    connections.forEach((ws) => sendData(ws, data, chars));
  };
  const broadcastSettings = (settings = appSettings.get()) => {
    const r = settingsReply(settings);
    broadcast({ type: "settings_changed", settings, jiraToken: r.jiraToken, jiraTokens: r.jiraTokens, claudeAccounts: r.claudeAccounts, codexAccounts: r.codexAccounts });
  };
  const perfMon = opts.perf ?? createPerf({ version: opts.buildInfo?.version, poll: () => appSettings.get().performance.monitor });
  setPerf(perfMon);
  perfMon.setEnabled(appSettings.get().performance.monitor);
  const reposOf = (cwd: string, open: string[], fresh = false) => {
    const settings = appSettings.get().git;
    const key = [cwd, JSON.stringify(settings), [...open].sort().join("\0")].join("\0");
    return reposCache.get(key, () => listRepos(cwd, { settings, openFiles: open, refused, allowed: inside }), fresh);
  };
  const commandCache = new Map<string, { at: number; list: Promise<unknown[]> }>();
  const config = createConfig({ envFor: claudeEnvFor, cli: opts.cli, holdMs: opts.configHoldMs, pollMs: opts.configPollMs, ...(opts.controlConfig && { control: opts.controlConfig }), onChanged: (kind, cwd) => (commandCache.clear(), broadcast({ type: "config.changed", kind, cwd })) });
  const plugins = createPlugins({
    cli: opts.cli ?? runCli,
    reload: async () => ({ reloaded: 0, failed: [], errorCount: 0 }),
    restart: () => {},
    onChanged: (cwd, reload) => {
      config.dropAll();
      commandCache.clear();
      broadcast({ type: "config.changed", kind: "plugins", cwd, ...(reload && { reloadFailed: reload.failed }) });
    },
  });
  const codexConfig = createCodexConfig({
    codexHome,
    ...(opts.codexRunner && { runner: opts.codexRunner }),
    ...(opts.codexLogin && { login: opts.codexLogin }),
    onChanged: (kind, cwd) => {
      commandCache.clear();
      broadcast({ type: "config.changed", kind, cwd });
    },
  });
  const piConfig =
    opts.piConfig ??
    createPiConfig({
      agentDir: piDir,
      ...(opts.piRunner && { runner: opts.piRunner }),
      ...(opts.piLogin && { login: opts.piLogin }),
      onChanged: (kind, cwd) => {
        commandCache.clear();
        broadcast({ type: "config.changed", kind, cwd });
      },
    });
  const addons = opts.addonsDir ? createAddons({ dir: opts.addonsDir, file: join(opts.addonsDir, "addons.json"), onChanged: () => broadcast({ type: "config.changed", kind: "addons", cwd: "" }), appVersion: opts.buildInfo?.version }) : undefined;
  const root = resolve(opts.webRoot);
  const focused = new Map<Conn, string>();
  const covered = new Map<Conn, Set<string>>();
  let localWas = false;
  const syncRunning = () => {
    const local = tui.list().some((s) => !s.external && ["running", "needs_input"].includes(s.state));
    if (local !== localWas) (localWas = local), opts.onRunning?.(local);
    opts.keepAwake?.update(appSettings.get().power.keepAwake && (local || !!opts.sides?.anyRunning()));
  };
  let slept: Slept | undefined;
  const sleepWatch = opts.watchSleep && createSleepWatch({ now: opts.watchSleep.now, running: () => localWas || !!opts.sides?.anyRunning(), onSleep: (s) => ((slept = s), broadcast({ type: "daemon_slept", ...s })) });
  const sleepTimer = sleepWatch && setInterval(sleepWatch.check, opts.watchSleep!.everyMs ?? SLEEP_CHECK_MS);
  sleepTimer?.unref();
  const daemonInfo = () => ({ host: opts.host ?? osHostname(), externalProvider: externalProviders(claudeDir, codexHome), ...(opts.buildInfo?.version && { version: opts.buildInfo.version }), ...(opts.desktopForcedOff && { desktopForcedOff: true as const }), ...(usesOauthToken(process.env) && { claudeEnvToken: true as const }), ...(opts.keepAwake && { keepAwake: opts.keepAwake.status() }), ...(opts.shortcut && { shortcut: { installed: opts.shortcut.installed() } }), ...(opts.openExternal && { editors: [...[...opts.openExternal.editors().keys()].map((id) => ({ id: id as EditorId | "custom", label: EDITORS[id].label })), ...(appSettings.get().editor.command ? [{ id: "custom" as const, label: editorLabel(appSettings.get().editor) }] : [])] }) });
  const settingsReply = (settings = appSettings.get()) => ({ settings, daemon: daemonInfo(), jiraToken: !!secrets.jiraToken(jiraOrigin(settings.jira.url)), jiraTokens: secrets.jiraOrigins(), projectPatch: true as const, claudeAccounts: secrets.claudeAccounts(), codexAccounts: secrets.codexAccounts(), ...(secrets.jiraTokenReset() && { jiraTokenReset: true as const }) });
  opts.keepAwake?.onStatus(() => broadcastSettings());
  opts.sides?.onRunning(syncRunning);
  const updater: Updater | undefined =
    opts.update && createUpdater({ ...opts.update, busy: () => ({ sessions: tui.list().filter((s) => !s.external && s.state === "running").length, terminals: terminals.count() }), broadcast });
  updater?.start();
  const removing = new Set<string>();
  const inDir = (cwd: string, p: string) => cwd === p || cwd.startsWith(p.endsWith(sep) ? p : p + sep);
  const isRemoving = (cwd: string) => [...removing].some((p) => inDir(cwd, p));
  let worktreePaths = new Set<string>();
  const ofAddedRepository = (cwd: string) => {
    const dirs = gitDirsOf(cwd);
    if (!dirs || dirs.own === dirs.common || basename(dirs.common) !== ".git") return false;
    const main = allowed(dirname(dirs.common));
    return !!main && projects.has(main);
  };
  function addProject(cwd: string) {
    if (projects.has(cwd) || worktreePaths.has(cwd) || ofAddedRepository(cwd)) return;
    try {
      projects.open(cwd);
      broadcast({ type: "sessions.changed" }, { reposChanged: true });
    } catch (err) {
      console.error("saving projects failed:", err);
    }
  }
  const worktreeLists = new Map<string, { stamp: string; list: Promise<Worktree[] | null> }>();
  const worktreeStampState: WorktreeStampCache = { dirs: new Map(), pointers: new Map(), names: new Map() };
  const worktreesOf = (cwd: string) => {
    const stamp = worktreeStamp(cwd, worktreeStampState);
    const hit = worktreeLists.get(cwd);
    if (hit && hit.stamp === stamp) return hit.list;
    const sp = perfMon.span("worktree.list");
    const list = (async () => {
      try {
        return await listWorktrees(cwd, inside);
      } finally {
        sp.end();
      }
    })();
    const entry = { stamp, list };
    worktreeLists.set(cwd, entry);
    void entry.list.then((l) => l === null && stamp !== "-" && worktreeLists.get(cwd) === entry && worktreeLists.delete(cwd));
    return entry.list;
  };
  const originKeys = new Map<string, { stamp: string; key: Promise<string | undefined> }>();
  const originOf = (cwd: string) => {
    const common = gitDirsOf(cwd)?.common;
    if (!common) return Promise.resolve(undefined);
    const config = join(common, "config");
    let stamp = "-";
    try {
      const st = statSync(config);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {}
    const hit = originKeys.get(common);
    if (hit?.stamp === stamp) return hit.key;
    const entry: { stamp: string; key: Promise<string | undefined> } = {
      stamp,
      key: originKeyOf(cwd).catch(() => {
        if (originKeys.get(common) === entry) originKeys.delete(common);
        return undefined;
      }),
    };
    originKeys.set(common, entry);
    return entry.key;
  };
  const statusOf = (cwd: string) => gitStatus(cwd, { allowed: inside, ignoreSubmodules: appSettings.get().git.ignoreSubmodules });
  const createIn = async (cwd: string, o: Pick<CreateWorktreeOptions, "name" | "branch" | "base" | "checkout" | "onCreated"> = {}) => {
    const r = await createWorktree(cwd, { ...o, allowed: inside, claudeDir, onCreated: (r) => { worktreePaths.add(r.path); return o.onCreated?.(r); } });
    markRepoStale(cwd);
    broadcast({ type: "sessions.changed" }, { reposChanged: true });
    return r;
  };
  const netSlot = limiter(2);
  const projectWorktrees = async (cwd: string): Promise<Worktree[] | undefined> => {
    const found = (await worktreesOf(cwd))?.map((w) => ({ ...w, path: real(w.path) ?? w.path }));
    if (!found?.some((w) => w.path === (real(cwd) ?? cwd))) return undefined;
    return found.map((w) => ({ ...(inRoots(w.path) ? w : { ...w, outsideRoots: true }), ...(isRemoving(w.path) && { removing: true as const }) }));
  };
  let tui!: TuiManager;
  const projectOf = (cwd: string) => cwd;
  const removeIn = async (cwd: string, path: string, o: { expectSafe?: boolean; expect?: { uncommitted: number; ahead: number; ignored?: number }; deleteBranch?: boolean }) => {
    const marked: string[] = [];
    let announced = false;
    if (path.includes(`${sep}.claude${sep}worktrees${sep}`)) {
      marked.push(path);
      removing.add(path);
    }
    try {
      if (await gitOutside(cwd)) throw new WorktreeError("cwd_not_allowed", "The repository is outside the allowed roots");
      const result = await removeWorktree(cwd, path, inside, {
        ...o,
        mark: (w) => {
          for (const m of new Set([w.path, path])) {
            if (!marked.includes(m)) marked.push(m);
            removing.add(m);
          }
          if (!announced) (announced = true), broadcast({ type: "sessions.changed" });
        },
        beforeRemove: async () => {
          const rows = tui.list().filter((s) => !s.external && isRemoving(s.cwd));
          if (rows.some((s) => ["running", "needs_input"].includes(s.state))) throw new WorktreeError("has_sessions_running", "A session in this worktree is running or needs input: stop it first");
          for (const r of tui.list().filter((s) => isRemoving(s.cwd))) await tui.delete(r.id).catch(() => {});
          await terminals.closeIn(isRemoving);
          syncRunning();
        },
      });
      return result;
    } finally {
      markRepoStale(cwd);
      for (const m of marked) removing.delete(m);
      broadcast({ type: "sessions.changed" }, { reposChanged: true });
    }
  };

  /** A live TUI session's cwd or a worktree being removed is this path or below it: the tree may not delete or rename it (GH-360). */
  const fsOps: FsOpsContext = {
    allowed,
    refused,
    missingInRoots: (p) => missingInRoots(p),
    roots,
    busy: (t) => {
      const under = (cwd: string) => {
        const rel = relative(t, real(cwd) ?? cwd);
        return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      };
      return tui.list().some((s) => !s.external && under(s.cwd)) || [...removing].some(under) || terminals.any(under);
    },
  };

  /** The transcript list across every reader-capable adapter, scanning only changed files (a short change-stamp cache per adapter). */
  let scan: Promise<Scanned> | undefined;
  let nextScan: Promise<Scanned> | undefined;
  const lastScans = new Map<CliName, { stamp: ReadonlyMap<string, string>; result: Scanned }>();
  function transcripts(): Promise<Scanned> {
    if (!scan) {
      return (scan = (async () => {
        const out: Scanned = [];
        // An adapter without an available reader contributes no external rows.
        const readable = clis.filter((a) => a.transcript.available && a.transcript.reader);
        await Promise.all(
          readable.map(async (a) => {
            const cache = transcriptCaches.get(a.id);
            const stamp = cache ? await cache.stamp(a.id) : undefined;
            const last = lastScans.get(a.id);
            let rows: Scanned | undefined;
            if (stamp && last) {
              const sp = perfMon.span("session.scan");
              try {
                rows = await a.transcript.patch(last, stamp);
              } finally {
                sp.end();
              }
              if (rows) lastScans.set(a.id, { stamp, result: rows });
            }
            if (!rows) {
              const sp = perfMon.span("session.scanAll");
              try {
                rows = await a.transcript.list();
              } finally {
                sp.end();
              }
              if (stamp === undefined) lastScans.delete(a.id);
              else lastScans.set(a.id, { stamp, result: rows });
            }
            for (const t of rows) out.push({ ...t, cli: a.id });
          }),
        );
        return out.sort((a, b) => b.lastModified - a.lastModified);
      })().finally(() => (scan = undefined)));
    }
    return (nextScan ??= scan.catch(() => {}).then(() => ((nextScan = undefined), transcripts())));
  }
  /** The CLI support tables do not change for this daemon; keep one reference so listVersions reuses its fragment. */
  const cliCapabilities = Object.fromEntries(clis.map((a) => [a.id, a.capabilities]));
  /** The last list metadata references: unchanged values keep their object/array identity (no TTL; compared freshly). */
  let listMeta = {
    projects: [] as ListResult["projects"],
    recentProjects: [] as ListResult["recentProjects"],
    worktrees: {} as NonNullable<ListResult["worktrees"]>,
    origins: {} as NonNullable<ListResult["origins"]>,
  };
  /** The single session list: TUI Sessions plus External terminal conversations (any transcript without a TUI record). */
  let listing: Promise<ListResult> | undefined;
  let nextListing: Promise<ListResult> | undefined;
  function list(): Promise<ListResult> {
    if (!listing) return (listing = listNow().finally(() => (listing = undefined)));
    return (nextListing ??= listing.catch(() => {}).then(() => ((nextListing = undefined), list())));
  }
  async function sessionIds(): Promise<string[]> {
    const ids = new Set<string>();
    const dismissed = tui.dismissedConversationIds();
    for (const id of tui.conversationIds()) ids.add(id);
    for (const r of tui.list()) {
      ids.add(r.id);
      if (r.cliSessionId) ids.add(r.cliSessionId);
    }
    for (const t of await transcripts()) if (!dismissed.has(t.sessionId)) ids.add(t.sessionId);
    return [...ids];
  }
  async function listNow(): Promise<ListResult> {
    // One session snapshot for this list round; the round-local maps memoize existence/ancestor checks without TTL.
    const tuiRows = tui.list();
    const existsMemo = new Map<string, boolean>();
    const allowedMemo = new Map<string, string | undefined>();
    const missingMemo = new Map<string, boolean>();
    const removedMemo = new Map<string, boolean>();
    const existsRound = (p: string) => {
      if (!existsMemo.has(p)) existsMemo.set(p, existsSync(p));
      return existsMemo.get(p)!;
    };
    const allowedRound = (p: string) => {
      if (!allowedMemo.has(p)) allowedMemo.set(p, allowed(p));
      return allowedMemo.get(p);
    };
    const missingRound = (path: unknown): boolean => {
      if (typeof path !== "string" || !isAbsolute(path) || refused(path)) return false;
      if (missingMemo.has(path)) return missingMemo.get(path)!;
      let missing = false;
      if (!existsRound(path)) {
        let dir = dirname(resolve(path));
        while (!existsRound(dir) && dirname(dir) !== dir) dir = dirname(dir);
        missing = !!allowedRound(dir);
      }
      missingMemo.set(path, missing);
      return missing;
    };
    const rows = new Map<string, SessionListItem>();
    for (const row of tuiRows) rows.set(row.id, row);
    const ownedByTui = tui.conversationIds();
    const dismissed = tui.dismissedConversationIds();
    for (const r of tuiRows) {
      ownedByTui.add(r.cliSessionId);
      ownedByTui.add(r.id);
    }
    const holders = new Map<string, CliHolder>();
    for (const a of clis) for (const [id, h] of a.liveHolders()) if (!holders.has(id)) holders.set(id, h);
    const removedAtOrAbove = (cwd: string) => {
      if (removedMemo.has(cwd)) return removedMemo.get(cwd)!;
      let removed = false;
      for (let dir = cwd; ; ) {
        if (projects.isRemoved(dir)) {
          removed = true;
          break;
        }
        const up = dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      removedMemo.set(cwd, removed);
      return removed;
    };
    const canon = (cwd: string) => allowedRound(cwd);
    for (const t of await transcripts()) {
      if (!t.cwd) continue;
      const existingCwd = canon(t.cwd);
      // A transcript whose cwd was deleted stays listed inside the roots (a cleaned-up worktree), so the sidebar can
      // show it under its Missing worktree row; outside the roots, or under a removed Project, it stays hidden.
      if (!existingCwd && (!missingRound(t.cwd) || removedAtOrAbove(trim(t.cwd)))) continue;
      if (ownedByTui.has(t.sessionId) || dismissed.has(t.sessionId) || rows.has(t.sessionId)) continue;
      const holder = holders.get(t.sessionId);
      const state = !holder ? "exited" : holder.status === "busy" ? "running" : holder.status === "waiting" ? "needs_input" : "idle";
      const a = adapterFor(t.cli);
      const cwd = existingCwd ?? trim(t.cwd);
      rows.set(t.sessionId, {
        id: t.sessionId,
        cwd: existingCwd ? sessionCwd(t.cwd) : cwd,
        state,
        cli: a.id,
        capabilities: a.capabilities,
        external: true,
        cliSessionId: t.sessionId,
        title: t.summary || basename(cwd) || "New session",
        lastActivity: t.lastModified,
        transcript: true,
      });
    }
    const listed = [...rows.values()];
    if (!projects.seeded)
      try {
        const saved = new Set(tuiRows.map((r) => r.id));
        projects.seed(listed.filter((s) => saved.has(s.id) && !!allowedRound(s.cwd)));
      } catch (err) {
        console.error("saving projects failed:", err);
      }
    // Only existing added projects stay in `projects`. Missing cwds are attributed below: under an open Project's
    // `.claude/worktrees/<name>` they become a Missing worktree row of that Project, otherwise an independent fallback group.
    const existing = projects.list(listed).filter((cwd) => !!allowedRound(cwd));
    const open = [...existing];
    const worktrees: Record<string, Worktree[]> = {};
    await Promise.all(
      existing.map(async (cwd) => {
        const l = await projectWorktrees(cwd);
        if (l) worktrees[cwd] = l.map((w) => (!w.main && missingRound(w.path) ? missingWorktreeRow(w.path) : w));
      }),
    );
    const origins: Record<string, string> = {};
    await Promise.all(
      existing.map(async (cwd) => {
        const key = await originOf(cwd);
        if (key) origins[cwd] = key;
      }),
    );
    const worktreeRows = new Set(Object.values(worktrees).flatMap((l) => l.map((w) => w.path)));
    const missingCwds = new Map<string, { cwd: string; lastActivity: number }>();
    for (const s of listed) {
      const cwd = trim(s.cwd);
      if (!missingRound(cwd) || removedAtOrAbove(cwd)) continue;
      const hit = missingCwds.get(cwd);
      if (hit) hit.lastActivity = Math.max(hit.lastActivity, s.lastActivity);
      else missingCwds.set(cwd, { cwd, lastActivity: s.lastActivity });
    }
    const fallback = new Map<string, { cwd: string; lastActivity: number }>();
    for (const { cwd } of [...missingCwds.values()].sort((a, b) => b.lastActivity - a.lastActivity)) {
      if (worktreeRows.has(cwd)) continue;
      const project = missingWorktreeOf(cwd, existing);
      if (project) (worktrees[project] ??= []).push(missingWorktreeRow(cwd));
      else fallback.set(cwd, { cwd, lastActivity: missingCwds.get(cwd)!.lastActivity });
    }
    worktreePaths = new Set(Object.values(worktrees).flatMap((l) => l.filter((w) => !w.outsideRoots).map((w) => w.path)));
    const shown = new Set([...open, ...worktreePaths]);
    // A Session must not vanish because its cwd was deleted outside any Project's worktree convention: keep its group
    // visible as a display-only fallback project until the user removes it or an ancestor Project. Never resurrect an
    // explicitly removed project.
    for (const { cwd } of [...fallback.values()].sort((a, b) => b.lastActivity - a.lastActivity)) {
      if (shown.has(cwd)) continue;
      open.push(cwd);
      shown.add(cwd);
    }
    const topIds = new Set(listed.filter((s) => shown.has(trim(s.cwd))).map((s) => s.id));
    const recentProjects = projects.recent(listed).filter((r) => !shown.has(r.cwd) && !missingRound(r.cwd));
    const projectsOut = sameListData(listMeta.projects, open) ? listMeta.projects : open;
    const recentOut = sameListData(listMeta.recentProjects, recentProjects) ? listMeta.recentProjects : recentProjects;
    const worktreesOut = sameListData(listMeta.worktrees, worktrees) ? listMeta.worktrees : worktrees;
    const originsOut = sameListData(listMeta.origins, origins) ? listMeta.origins : origins;
    listMeta = { projects: projectsOut, recentProjects: recentOut, worktrees: worktreesOut, origins: originsOut };
    return {
      projects: projectsOut,
      recentProjects: recentOut,
      worktrees: worktreesOut,
      origins: originsOut,
      cliCapabilities,
      sessions: listed
        .filter((s) => topIds.has(s.id))
        .sort((a, b) => b.lastActivity - a.lastActivity)
        .map((s) => (missingRound(trim(s.cwd)) ? { ...s, missing: true as const } : s)),
    };
  }

  const digest = (t: string) => createHash("sha256").update(t).digest();
  const expected = digest(opts.token);
  const isToken = (t: string | undefined) => t !== undefined && timingSafeEqual(digest(t), expected);
  const hasToken = (req: IncomingMessage) =>
    (req.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((p) => p.trim())
      .some((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX) && isToken(p.slice(TOKEN_PROTOCOL_PREFIX.length)));
  const media = new Map<string, MediaEntry>();
  /** Shared decoded transcript-media LRU: global to this daemon (across connections), bounded by total bytes. */
  const mediaDecodeCache = createMediaDecodeCache(opts.mediaDecodeCacheMaxBytes);
  const mediaHead = (type: string, name: string, size: number, start: number, end: number, ranged: boolean) => ({
    ...MEDIA_HEADERS,
    "content-type": type,
    "content-length": size === 0 ? 0 : end - start + 1,
    ...(ranged && { "content-range": `bytes ${start}-${end}/${size}` }),
    "content-disposition": `${type === "image/svg+xml" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
  });
  /** Writes bytes `start..end` of a file of `size` and `mtime` to a response whose headers are sent, in MEDIA_CHUNK pieces, one at a time, waiting for drain. A piece that fails, is short, or sees another size or mtime (the file changed) destroys the response. */
  const streamPieces = async (res: ServerResponse, read: MediaRead, size: number, mtime: number, start: number, end: number) => {
    let closed = false;
    res.on("close", () => (closed = true));
    for (let at = start; at <= end; ) {
      const want = Math.min(MEDIA_CHUNK, end + 1 - at);
      const p = await read(at, want);
      if (closed) return;
      const data = p && p.size === size && p.mtime === mtime ? Buffer.from(p.data, "base64") : undefined;
      if (!data || data.length !== want) return void res.destroy();
      at += want;
      if (!res.write(data)) await new Promise<void>((ok) => (res.once("drain", ok), res.once("close", ok)));
    }
    res.end();
  };
  /** A bytes entry: size from a first empty read, then the range in MEDIA_CHUNK pieces, one at a time, waiting for drain. A piece that fails, is short, or sees another size or mtime (the file changed) cuts the response. */
  const serveBytes = async (req: IncomingMessage, res: ServerResponse, src: { read: MediaRead; mime: string; name: string }) => {
    const head = await src.read(0, 0);
    if (!head) return void res.writeHead(404).end();
    const { size, mtime } = head;
    const r = parseRange(req.headers.range, size);
    if (r === "unsatisfiable") return void res.writeHead(416, { ...MEDIA_HEADERS, "content-range": `bytes */${size}` }).end();
    const start = r?.start ?? 0;
    const end = r?.end ?? size - 1;
    res.writeHead(r ? 206 : 200, mediaHead(src.mime, src.name, size, start, end, !!r));
    if (req.method === "HEAD" || size === 0) return void res.end();
    await streamPieces(res, src.read, size, mtime, start, end);
  };
  const mediaEntry = (nonce: string) => {
    const e = media.get(nonce);
    if (e && Date.now() - e.createdAt < MEDIA_TTL_MS) return e; // closing the connection deletes its nonces
    media.delete(nonce);
    return undefined;
  };
  /** Host, Origin and Sec-Fetch-Site of a /media or /artifact request: the own host names, own origin, same-origin or direct navigation only. */
  const hostOk = (req: IncomingMessage) => {
    try {
      return hostnames.has(new URL("http://" + req.headers.host).hostname);
    } catch {
      return false;
    }
  };
  const requestOk = (req: IncomingMessage) => {
    const site = req.headers["sec-fetch-site"];
    return hostOk(req) && !(req.headers.origin && !isOwnOrigin(req, hostnames)) && !(site && site !== "same-origin" && site !== "none");
  };
  const privateDir = real(opts.privateDir ?? configDir());
  const within = (path: string, dir: string) => {
    const rel = relative(dir, path);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
  };
  /** The uploads folder may lie inside the config dir (POSIX): it is exempt from the config-dir deny, and nothing else in the config dir is. */
  /** This session's scratchpad as the CLI names it (scratchpadOf), when that folder exists as a plain directory inside <tmp>/claude: its real path. Anything else (the CLI changed its convention, a link) gives undefined: the preview then confines to the cwd only, never wider. */
  const scratchpadRoot = (cwd: string, sessionId: string) => {
    for (const b of scratchpadBases(process.platform, tmpdir(), process.getuid?.())) {
      const d = scratchpadOf(cwd, sessionId, b);
      if (!d) return undefined;
      try {
        const l = lstatSync(d);
        if (l.isSymbolicLink() || !l.isDirectory()) continue;
      } catch {
        continue;
      }
      const r = real(d);
      const base = real(b);
      if (r && base && within(r, base)) return r;
    }
    return undefined;
  };
  const uploadsReal = (() => {
    const u = real(uploads.parent);
    return u && privateDir && u !== privateDir && within(u, privateDir) ? u : undefined;
  })();
  /** A media file of session `sessionId` outside the roots (markdown `![](/abs/path)`): its canonical path when it lies in the session's uploads folder or its Claude scratchpad, with that folder as `root`. */
  const sessionMediaFile = (path: unknown, sessionId: unknown): { path: string; root: string } | undefined => {
    if (typeof path !== "string" || !isAbsolute(path) || typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || refused(path)) return undefined;
    const file = real(path);
    if (!file || !mediaType(file)) return undefined;
    const cwd = tui.sessionCwd(sessionId) ?? tui.list().find((r) => r.cliSessionId === sessionId)?.cwd;
    const up = real(join(uploads.parent, sessionId));
    const upBase = real(uploads.parent);
    const roots = [up && upBase && up !== upBase && within(up, upBase) ? up : undefined, cwd ? scratchpadRoot(cwd, sessionId) : undefined];
    const root = roots.find((r): r is string => r !== undefined && within(file, r));
    return root ? { path: file, root } : undefined;
  };
  /** The canonical file of a named Artifact page, or why not (GH-175): no UNC/device path, the named file itself no symlink, a regular file within the cap. */
  const checkArtifact = (named: string, kind: "page" | "asset" = "page", confine: string[] = []): { path: string; size: number; mtime: number } | { code: string; message: string } => {
    if (refused(named)) return { code: "path_not_allowed", message: `refused path: ${named}` };
    let l;
    try {
      l = lstatSync(named);
    } catch {
      return { code: "not_found", message: `file is gone: ${named}` };
    }
    if (l.isSymbolicLink()) return { code: "path_not_allowed", message: `a symlink: ${named}` };
    if (!l.isFile()) return { code: "not_a_file", message: `not a file: ${named}` };
    if (kind === "asset" && l.nlink > 1) return { code: "path_not_allowed", message: `hard-linked file: ${named}` };
    const path = real(named);
    if (!path || refused(path)) return { code: "path_not_allowed", message: `refused path: ${named}` };
    if (privateDir && within(path, privateDir) && !(uploadsReal && within(path, uploadsReal))) return { code: "path_not_allowed", message: `refused path: ${named}` };
    // A supporting file must lie in the session's cwd or the page's directory (GH-335): a file the model names elsewhere is never served.
    if (kind === "asset" && !confine.some((d) => within(path, d))) return { code: "path_not_allowed", message: `outside the project and the page's directory: ${named}` };
    if (kind === "page" && !/\.html?$/i.test(path)) return { code: "unsupported_type", message: `not an HTML page: ${named}` };
    if (l.size > ARTIFACT_PREVIEW_MAX) return { code: "too_large", message: `larger than 16 MiB: ${named}` };
    return { path, size: l.size, mtime: l.mtimeMs };
  };
  /** Streams an open file of exactly `size` bytes (never past it, even if it grows) as the response body. */
  const streamFile = (req: IncomingMessage, res: ServerResponse, fd: number, size: number, head: Record<string, string | number>) => {
    res.writeHead(200, { ...head, "content-length": size });
    if (req.method === "HEAD" || size === 0) {
      closeSync(fd);
      return void res.end();
    }
    const stream = createReadStream("", { fd, start: 0, end: size - 1 });
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };
  /** Opens a checked artifact file: no-follow, device/inode match as /media; undefined when it is not a regular file within the cap. */
  const openArtifact = (path: string, asset = false) => {
    try {
      const fd = openChecked(path, OPEN_READ);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > ARTIFACT_PREVIEW_MAX || (asset && st.nlink > 1)) {
        closeSync(fd);
        return undefined;
      }
      return { fd, size: st.size };
    } catch {
      return undefined;
    }
  };
  /** The file a preview key names, before any check of the file (GH-1020: one resolver for a GET here and a hub's preview.read, so a side applies the same rules). A published Artifact looks the key up in its asset map; a project page by its path below its folder, on every request. `path` pins the canonical file of the page and of a published file. */
  const resolvePreviewKey = (src: Extract<MediaEntry["src"], { kind: "page" }>, key: string): { named: string; path?: string; asset: boolean; type: string; confine: string[] } | undefined => {
    if (key === src.key) return { named: src.named, path: src.path, asset: false, type: "text/html", confine: [] };
    const type = src.root ? assetType(key) : undefined;
    return src.root && type ? { named: join(src.root, ...key.split("/")), asset: true, type, confine: [src.root] } : undefined;
  };
  /** One piece of a checked artifact file for the hub (preview.read): the same checks as a GET on this daemon, repeated per piece. */
  const readArtifactPiece = (src: Extract<MediaEntry["src"], { kind: "page" }>, key: string, offset: number, length: number): MediaReadResult | { code: string; message: string } => {
    const gone = { code: "not_found", message: `no preview file ${key}` };
    const r = resolvePreviewKey(src, key);
    if (!r) return gone;
    const c = checkArtifact(r.named, r.asset ? "asset" : "page", r.confine);
    if ("code" in c || (r.path !== undefined && c.path !== r.path)) return gone;
    const f = openArtifact(c.path, r.asset);
    if (!f) return gone;
    try {
      const st = fstatSync(f.fd);
      const buf = readAt(f.fd, offset, Math.max(0, Math.min(length, st.size - offset)));
      return { data: buf.toString("base64"), size: st.size, mtime: st.mtimeMs, mime: r.type };
    } catch {
      return gone;
    } finally {
      closeSync(f.fd);
    }
  };
  /** The body of a side's preview file: size and mtime from a first empty read, then pieces that must keep them (no Range). The response is registered with the entry, so closing the connection ends it. */
  const serveSidePiece = async (req: IncomingMessage, res: ServerResponse, entry: MediaEntry, key: string, head: Record<string, string | number>) => {
    const src = entry.src as Extract<MediaEntry["src"], { kind: "sidePage" }>;
    const live = (entry.live ??= new Set());
    live.add(res);
    res.once("close", () => live.delete(res));
    const first = await src.read(key, 0, 0);
    if (!first || !Number.isSafeInteger(first.size) || first.size < 0 || first.size > ARTIFACT_PREVIEW_MAX) return void res.writeHead(404).end();
    res.writeHead(200, { ...head, "content-length": first.size });
    if (req.method === "HEAD" || first.size === 0) return void res.end();
    await streamPieces(res, (offset, length) => src.read(key, offset, length), first.size, first.mtime, 0, first.size - 1);
  };
  /** GET /artifact/<nonce>/<page name | published path> (GH-175, GH-335): the page in a sandbox CSP (iframe only), or a supporting file named in the same publish (a subresource load only). Lookup is by key, never a file system path. */
  const serveArtifact = (req: IncomingMessage, res: ServerResponse, nonce: string, rest: string) => {
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
    const entry = mediaEntry(nonce);
    if (!entry || (entry.src.kind !== "sidePage" && entry.src.kind !== "page")) return void res.writeHead(404).end();
    const key = assetKey(rest);
    if (key === undefined) return void res.writeHead(404).end();
    const src = entry.src;
    if (key !== (src.kind === "page" ? src.key : src.page)) {
      const h = req.headers;
      if (!hostOk(req) || !assetRequestAllowed({ origin: h.origin, dest: h["sec-fetch-dest"] as string | undefined, mode: h["sec-fetch-mode"] as string | undefined }, isOwnOrigin(req, hostnames))) return void res.writeHead(403).end();
      if (src.kind === "sidePage") {
        // The type is the hub's decision from the extension, never the side's.
        const type = assetType(key);
        if (!type || !src.assets) return void res.writeHead(404).end();
        return void serveSidePiece(req, res, entry, key, { ...ARTIFACT_ASSET_HEADERS, "content-type": type, ...(type === "image/svg+xml" && { "content-disposition": "attachment" }) }).catch(() => res.destroy());
      }
      const a = resolvePreviewKey(src, key);
      if (!a) return void res.writeHead(404).end();
      const c = checkArtifact(a.named, "asset", a.confine);
      if ("code" in c || (a.path !== undefined && c.path !== a.path)) return void res.writeHead(404).end();
      const f = openArtifact(c.path, true);
      if (!f) return void res.writeHead(404).end();
      return streamFile(req, res, f.fd, f.size, { ...ARTIFACT_ASSET_HEADERS, "content-type": a.type, ...(a.type === "image/svg+xml" && { "content-disposition": "attachment" }) });
    }
    const dest = req.headers["sec-fetch-dest"];
    if (!requestOk(req) || (dest && dest !== "iframe")) return void res.writeHead(403).end();
    if (src.kind === "sidePage") {
      const sideBase = src.assets ? `http://${new URL("http://" + req.headers.host).host}/artifact/${nonce}/` : undefined;
      return void serveSidePiece(req, res, entry, key, artifactHeaders(sideBase)).catch(() => res.destroy());
    }
    const c = checkArtifact(src.named);
    if ("code" in c || c.path !== src.path) return void res.writeHead(404).end();
    const f = openArtifact(c.path);
    if (!f) return void res.writeHead(404).end();
    const base = src.root !== undefined ? `http://${new URL("http://" + req.headers.host).host}/artifact/${nonce}/` : undefined;
    streamFile(req, res, f.fd, f.size, artifactHeaders(base));
  };
  /** A theme's CSS file rewritten under its theme root (addon-css.ts). A file that does not scan (broken CSS) or is over the cap is replaced by an empty stylesheet, so a defect costs the theme its rules and never leaks them to other themes (the lint reports it). Cached per file content (a hash, so an edit that keeps size and mtime is seen). */
  const scopedCss = new Map<string, Buffer>();
  const EMPTY_CSS = Buffer.from("/* theme css not served: it is broken or over 512 KB (see the addon lint) */\n");
  const serveScopedCss = (req: IncomingMessage, res: ServerResponse, o: { fd: number; size: number }, path: string, scope: string, names: string | undefined, baseCss: string[] = []) => {
    let body: Buffer;
    try {
      const st = fstatSync(o.fd);
      if (st.size > MAX_THEME_CSS) body = EMPTY_CSS; // over the cap: the file is not read into memory
      else {
        const raw = readFileSync(o.fd);
        // Base css files of an extending theme (their names are shared): read with the cap, part of the cache key.
        const bases = baseCss.flatMap((p) => {
          try {
            return statSync(p).size <= MAX_THEME_CSS ? [readFileSync(p, "utf8")] : [];
          } catch {
            return [];
          }
        });
        const key = `${path}\0${scope}\0${createHash("sha1").update(raw).update(bases.join("\0")).digest("hex")}`;
        let hit = scopedCss.get(key);
        if (!hit) {
          try {
            hit = Buffer.from(scopeCss(raw.toString("utf8"), scope, names, bases));
          } catch {
            hit = EMPTY_CSS; // CssScanError, or any other failure of the scan; cached so a bad file costs one scan per version
          }
          for (const k of scopedCss.keys()) if (k.startsWith(`${path}\0${scope}\0`)) scopedCss.delete(k); // the older versions of this file under this scope
          scopedCss.set(key, hit);
          if (scopedCss.size > 64) scopedCss.delete(scopedCss.keys().next().value!);
        }
        body = hit;
      }
    } catch {
      closeSync(o.fd);
      return void res.writeHead(500).end();
    }
    closeSync(o.fd);
    res.writeHead(200, { ...addonAssetHeaders, "content-type": "text/css; charset=utf-8", "content-length": body.length });
    res.end(req.method === "HEAD" ? undefined : body);
  };
  /** GET /addon/<nonce>/<name>/<path> (GH-516): a file of an enabled addon. HTML only as a frame (addon CSP); other files as subresources. */
  const serveAddon = (req: IncomingMessage, res: ServerResponse, nonce: string, name: string, rest: string) => {
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
    const theme = /^[a-z0-9]+(-[a-z0-9]+)*$/.exec(new URL(req.url ?? "/", "http://x").searchParams.get("theme") ?? "")?.[0];
    const as = new URL(req.url ?? "/", "http://x").searchParams.get("as") ?? undefined;
    const f = addons && nonce === addons.nonce ? addons.serve(name, rest, theme, as) : undefined;
    if (!f) return void res.writeHead(404).end();
    const h = req.headers;
    const dest = h["sec-fetch-dest"] as string | undefined;
    if (f.html) {
      if (!requestOk(req) || (dest && dest !== "iframe")) return void res.writeHead(403).end();
    } else if (!hostOk(req) || !assetRequestAllowed({ origin: h.origin, dest, mode: h["sec-fetch-mode"] as string | undefined }, isOwnOrigin(req, hostnames))) return void res.writeHead(403).end();
    const o = openArtifact(f.path, !f.html);
    if (!o) return void res.writeHead(404).end();
    if (f.scope) return serveScopedCss(req, res, o, f.path, f.scope, f.names, f.baseCss);
    const base = `http://${new URL("http://" + h.host).host}/addon/${nonce}/${name}/`;
    streamFile(req, res, o.fd, o.size, f.html ? addonHeaders(base, f.net) : { ...addonAssetHeaders, "content-type": f.type, ...(f.type === "image/svg+xml" && { "content-disposition": "attachment" }) });
  };
  /** GET /media/<nonce>/<name>: the file comes only from the nonce entry; <name> is cosmetic. */
  const serveMedia = (req: IncomingMessage, res: ServerResponse, nonce: string) => {
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
    if (!requestOk(req)) return void res.writeHead(403).end();
    const entry = mediaEntry(nonce);
    if (!entry || (entry.src.kind !== "file" && entry.src.kind !== "bytes")) return void res.writeHead(404).end(); // a preview nonce never serves under /media
    if (entry.src.kind === "bytes") {
      // The connection's close ends a response still waiting on a side's piece.
      const live = (entry.live ??= new Set());
      live.add(res);
      res.once("close", () => live.delete(res));
      return void serveBytes(req, res, entry.src).catch(() => res.destroy());
    }
    const path = entry.src.path;
    const type = mediaType(path);
    if (!type || (allowed(path) !== path && !(entry.src.root && real(path) === path && within(path, entry.src.root)))) return void res.writeHead(404).end();
    let fd: number;
    let size: number;
    try {
      // ponytail: the open file must be the canonical path's file (device and inode, no link component): a swapped directory is detected. Remaining limit: hard links (a second name for an outside file). O_NONBLOCK keeps a swapped-in FIFO from blocking the open (fstat isFile then refuses it).
      fd = openChecked(path, OPEN_READ);
      const st = fstatSync(fd);
      if (!st.isFile()) {
        closeSync(fd);
        return void res.writeHead(404).end();
      }
      size = st.size;
    } catch {
      return void res.writeHead(404).end();
    }
    const r = parseRange(req.headers.range, size);
    if (r === "unsatisfiable") {
      closeSync(fd);
      return void res.writeHead(416, { ...MEDIA_HEADERS, "content-range": `bytes */${size}` }).end();
    }
    const start = r?.start ?? 0;
    const end = r?.end ?? size - 1;
    res.writeHead(r ? 206 : 200, mediaHead(type, basename(path), size, start, end, !!r));
    if (req.method === "HEAD" || size === 0) {
      closeSync(fd);
      return void res.end();
    }
    const stream = createReadStream("", { fd, start, end });
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };

  /** The M2 hook route runs in the ladder before `/auth` and static files; assigned once the manager exists. */


  /** The M2 hook route runs in the ladder before `/auth` and static files; assigned once the manager exists. */
  let handleHook: HookEndpoint | undefined;
  const http = createServer((req, res) => {
    let path: string;
    const rawPath = (req.url ?? "/").split("?")[0] ?? "";
    if (handleHook?.(req, res)) return;
    if (rawPath.startsWith("/media/")) {
      const m = /^\/media\/([0-9a-f]{32})\/[^/]*$/.exec(rawPath);
      return m ? serveMedia(req, res, m[1]!) : void res.writeHead(404).end();
    }
    if (rawPath.startsWith("/artifact/")) {
      const m = /^\/artifact\/([0-9a-f]{32})\/(.*)$/.exec(rawPath);
      return m ? serveArtifact(req, res, m[1]!, m[2]!) : void res.writeHead(404).end();
    }
    if (rawPath === "/visualize") {
      if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
      const dest = req.headers["sec-fetch-dest"];
      if (!requestOk(req) || (dest && dest !== "iframe")) return void res.writeHead(403).end();
      return void res.writeHead(200, VISUALIZE_HEADERS).end(req.method === "HEAD" ? undefined : VISUALIZE_SHELL);
    }
    if (rawPath.startsWith("/addon/")) {
      const m = /^\/addon\/([0-9a-f]{32})\/([a-z0-9-]{1,64})\/(.+)$/.exec(rawPath);
      return m ? serveAddon(req, res, m[1]!, m[2]!, m[3]!) : void res.writeHead(404).end();
    }
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    } catch {
      return void res.writeHead(400).end("malformed URL");
    }
    // Pairing probe: a browser cannot read the 401 of a rejected WebSocket upgrade, so it asks here (client.ts).
    if (path === "/auth") return void res.writeHead(isToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]) ? 204 : 401).end();
    if (serveAppIcon(req, res, root, path, () => appSettings.get().app)) return;
    serveStatic(req, res, root, path);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, handleProtocols: (offered) => (offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false) });
  http.on("upgrade", (req, socket, head) => {
    // Never put request headers in these responses: they carry the token.
    const reject = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on("error", () => socket.destroy());
    // String compare, not new URL: a malformed request target must not throw here (uncaught in an upgrade listener).
    if (req.url?.split("?")[0] !== "/ws") return reject("404 Not Found");
    if (!isOwnOrigin(req, hostnames)) return reject("403 Forbidden");
    if (!hasToken(req)) return reject("401 Unauthorized");
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  // A side's start, failure or stop changes the side list every client shows: the existing `side` marker on
  // sessions.changed distinguishes this explicit Side status signal from ordinary Hub session changes (no wire shape change).
  opts.sides?.onChange(() => (broadcast({ type: "sessions.changed", side: LOCAL_SIDE }), syncRunning()));
  if (opts.warmUp) http.once("listening", () => void list().catch((e) => console.warn("warm-up list failed:", (e as Error).message)));
  /** This daemon has the session: a TUI record, or a transcript inside the roots. */
  const isLocalSession = async (id: string) => {
    if (tui.list().some((r) => r.id === id || r.cliSessionId === id)) return true;
    for (const a of clis) if (await a.transcript.find(id).catch(() => undefined)) return true;
    return false;
  };
  const drop = (ws: Conn) => {
    try {
      ws.terminate();
    } catch (err) {
      console.warn("ws: drop:", (err as Error).message);
      connections.delete(ws);
      try {
        ws.close();
      } catch {}
    }
  };
  const pinger = setInterval(() => {
    const secs = (opts.pingMs ?? PING_MS) / 1000;
    for (const ws of [...connections]) {
      const st = connStats.get(ws);
      if (st) {
        const buffered = ws.bufferedAmount;
        if (!st.ponged) {
          st.silent++;
          const received = st.recvMsgs - st.recvAtTick;
          const draining = buffered < st.bufAtTick;
          st.idleTicks = !received && !draining ? st.idleTicks + 1 : 0;
          const cap = st.silent >= PING_MAX_SILENT_TICKS;
          if (cap || st.idleTicks >= 2) {
            const why = cap ? `no pong for ${st.silent} ticks (${st.silent * secs}s)` : `no pong for ${st.idleTicks} ticks (${st.idleTicks * secs}s), no upstream messages and backlog is not draining`;
            console.warn(`${new Date().toISOString()} ws: ${why}, dropped (${connections.size - 1} left); open ${Math.round((Date.now() - st.openedAt) / 1000)}s, ${statText(st, `buffered ${mbText(buffered)} (prev tick ${mbText(st.bufAtTick)})`)}`);
            drop(ws);
            continue;
          }
          const kept = received ? `${received} msgs received` : draining ? `draining ${mbText(st.bufAtTick)} -> ${mbText(buffered)}` : `silent ${st.idleTicks}/${2} ticks`;
          console.warn(`${new Date().toISOString()} ws: no pong in ${secs}s, kept: ${kept}`);
        } else {
          st.silent = 0;
          st.idleTicks = 0;
        }
        st.ponged = false;
        st.recvAtTick = st.recvMsgs;
        st.bufAtTick = buffered;
      }
      try {
        ws.ping();
      } catch {
        drop(ws);
      }
    }
  }, opts.pingMs ?? PING_MS).unref();
  // Perf log: an event loop blocked ≥1 s delays every reply and pong (a page probe times out, a socket is dropped).
  let lagAt = performance.now();
  const lagWatch = setInterval(() => {
    const t = performance.now();
    const late = t - lagAt - LAG_TICK_MS;
    lagAt = t;
    if (late < LAG_LOG_MS) return;
    const m = process.memoryUsage();
    console.warn(`${new Date().toISOString()} perf: event loop blocked ${Math.round(late)}ms, rss ${mb(m.rss)}MB, heap ${mb(m.heapUsed)}MB, ${connections.size} sockets`);
  }, LAG_TICK_MS).unref();
  // Perf log: memory every 10 min, to see a leak over a day.
  const memLog = setInterval(() => {
    const m = process.memoryUsage();
    console.log(`${new Date().toISOString()} perf: rss ${mb(m.rss)}MB, heap ${mb(m.heapUsed)}/${mb(m.heapTotal)}MB, ${connections.size} sockets, ${tui.list().length} TUI sessions`);
  }, MEM_LOG_MS).unref();
  // Expired media nonce sweep: independent 60 s cadence (the perf log's 10 min cadence would keep a never-fetched
  // preview nonce for 10-20 min); TTL stays MEDIA_TTL_MS (10 min) from issuance. Connection close still clears its own.
  const mediaSweep = setInterval(() => {
    const now = Date.now();
    for (const [nonce, entry] of media) {
      if (now - entry.createdAt < MEDIA_TTL_MS) continue;
      entry.live?.forEach((r) => r.destroy());
      media.delete(nonce);
    }
  }, opts.mediaSweepMs ?? MEDIA_SWEEP_MS).unref();
  http.on("close", () => (clearInterval(pinger), clearInterval(lagWatch), clearInterval(memLog), clearInterval(mediaSweep)));

  let workflowService: WorkflowService | undefined;
  /** The TUI Session manager: this daemon's tmux socket and config file (DESIGN section 7), gated by the same
   *  allowlist the sessions and terminals answer through, broadcasting on its own. `opts.tui`: a test seam. */
  tui = opts.tui ??
    createTuiManager({
      socket: join(dataDir, "tmux.sock"),
      configFile: join(configDir(), "tmux.conf"),
      stateDir: dataDir,
      clis,
      defaultCli: (cwd) => defaultCliFor(appSettings.get(), cwd),
      allowed,
      broadcast,
      addProject,
      uploadRoot: uploads.parent,
      onSessionEvent: (e) => workflowService?.onSessionEvent(e),
      hookBase: () => {
        const a = http.address();
        return a && typeof a === "object" ? `http://127.0.0.1:${a.port}` : undefined;
      },
    });
  workflowService = createWorkflowService({
    allowed,
    missingInRoots,
    tui: {
      create: (o) => tui.create(o),
      // `sendPrompt` returns undefined on success and a failure object on error; only a missing manager method is not_running.
      sendPrompt: (sessionId, prompt) => (tui.sendPrompt ? tui.sendPrompt(sessionId, prompt) : { code: "not_running", message: `TUI session ${sessionId} is not running` }),
      list: () => tui.list(),
      workflowRuns: () => tui.workflowRuns?.() ?? [],
      setWorkflow: (sessionId, workflow) => tui.setWorkflow?.(sessionId, workflow) ?? false,
    },
    ghRunner: opts.ghRunner ?? runGh,
    cliCapabilities: (cli) => clis.find((a) => a.id === cli)?.capabilities,
    settings: () => appSettings.get(),
    ...(opts.workflowNow && { now: opts.workflowNow }),
    ...(opts.workflowPollMs !== undefined && { pollMs: opts.workflowPollMs }),
    onRunsChanged: (cwd, runs) => broadcast({ type: "workflow.runs", cwd, runs }),
    onWorkChanged: (cwd) => invalidateWorkCacheCwd(cwd),
  });
  // Session-level Handoff (ADR-0055) lives on every Daemon (Hub or Side) because `.scratch/handoff` is local to the source Session.
  const handoffService = createHandoffService({
    tui,
    allowed,
    cliCapabilities: (cli) => clis.find((a) => a.id === cli)?.capabilities,
  });
  // The M2 loopback hook endpoint (ADR-0008): per-session token, in-memory state update, no await on the CLI's path.
  handleHook = createHookEndpoint({
    hook: (sessionId, token, payload) => tui.hook(sessionId, token, payload),
    sameMachine,
    log: (message) => console.log(message),
  });
  http.once("listening", () => tui.hooksReady?.());
  // The startup reconcile (ADR-0002): fire-and-forget, never blocks `listen`; the Workflow monitor rebuilds from the
  // restored Session records once reconciliation has applied.
  const tuiStart = tui.start?.();
  if (tuiStart) void tuiStart.then(() => workflowService?.start()).catch((e: unknown) => console.error("tui: startup reconcile failed:", e));
  else void workflowService.start();
  tuiManagersAtExit.add(tui);
  installTuiExitHook();
  http.once("close", () => tuiManagersAtExit.delete(tui));


  const loginChanged = () => {
    // New TUI Sessions read the current account at start; broadcast settings after a CLI login terminal succeeds.
    broadcastSettings();
  };
  /** What the areas (area-*.ts) reach of this daemon. */
  const ctx: DaemonContext = {
    machine,
    databases,
    databaseEndpoints,
    allowed,
    outsideGrants,
    inside,
    refused,
    roots,
    missingInRoots,
    claudeDir,
    codexHome,
    piAgentDir: piDir,
    git: { allowed, inside, topOf: gitTopOf, markStale: (cwd) => (markRepoStale(cwd), dropRepoCaches()) },
    statusOf,
    reposOf,
    lastOpen,
    localHistory,
    netSlot,
    gitOutside,
    createIn,
    removeIn,
    isRemoving,
    inDir,
    media,
    mediaDecodeCache,
    mediaBlobs,
    fsOps,
    replaceUndo,
    uploads,
    terminals,
    tui,
    workflow: workflowService,
    handoff: handoffService,
    config,
    plugins,
    codexConfig,
    piConfig,
    commandCache,
    appSettings,
    secrets,
    jira,
    settingsReply,
    broadcastSettings,
    testAccount,
    testCodexAccount,
    applyAccountToken: () => setClaudeToken(accountToken()),
    loginChanged,
    accountOf: (cwd: string) => ({ env: claudeEnvFor(cwd), global: accountKeyOf(cwd) === globalAccount() }),
    codexEnvFor,
    perfMon,
    syncRunning,
    addons,
    updater,
    focused,
    covered,
    list,
    listVersions,
    sessionIds,
    addProject,
    projects,
    sessionCwd,
    transcripts,
    cliFor,
    port: () => (http.address() as AddressInfo | null)?.port,
    checkArtifact,
    readArtifactPiece,
    scratchpadRoot,
    sessionMediaFile,
    within,
    broadcast,
    ghRunner: opts.ghRunner ?? runGh,
    lifecycle,
    opts,
  };


  wss.on("connection", (ws: Conn, req?: IncomingMessage) => {
    // Whole-machine trust (ADR 0015) is fixed here, once: a real browser gets it only when it reached the Hub over loopback
    // (`sameMachine`), and a Side virtual connection gets only what the authenticated Hub delegated on its first `{c,o}`.
    // It is never read from a message body and never widened by `sameHost` (which exists for WSL openExternal only).
    const delegated = virtual.get(ws);
    const sameBrowser = sameMachine(req);
    const machineTrust = delegated !== undefined ? delegated : sameBrowser;
    const sameHost = sameBrowser || (delegated !== undefined && !!opts.openExternal?.winPath);
    sleepWatch?.check();
    connections.add(ws);
    const openedAt = Date.now();
    const stat: ConnStat = { openedAt, sentMsgs: 0, sentBytes: 0, recvMsgs: 0, lastRecvAt: undefined, ua: String(req?.headers["user-agent"] ?? "-").slice(0, 160), ponged: true, silent: 0, idleTicks: 0, recvAtTick: 0, bufAtTick: 0 };
    connStats.set(ws, stat);
    ws.on("pong", () => (stat.ponged = true));
    ws.on("message", () => (stat.recvMsgs++, (stat.lastRecvAt = Date.now())));
    send(ws, { type: "daemon_hello", daemonId, logEpoch });
    updater?.messages().forEach((m) => send(ws, m));
    const stale = opts.buildInfo?.stale();
    if (stale) send(ws, { type: "daemon_stale", note: stale });
    if (slept && (opts.watchSleep?.now ?? Date.now)() - slept.at > SLEEP_KEEP_MS) slept = undefined;
    if (slept) send(ws, { type: "daemon_slept", ...slept });
    const mediaNonces = new Map<string, string>();
    const nonceFor = (key: string) => mediaNonces.get(key) ?? (mediaNonces.set(key, randomBytes(16).toString("hex")), mediaNonces.get(key)!);
    ws.on("error", (err) => console.warn("ws:", err.message));
    ws.on("close", (code) => {
      console.log(`${new Date().toISOString()} ws: closed${code ? ` code ${code}` : ""} after ${Math.round((Date.now() - openedAt) / 1000)}s (${connections.size - 1} left); ${statText(stat)}`);
      router?.close();
      connections.delete(ws);
      mediaNonces.forEach((n) => (media.get(n)?.live?.forEach((r) => r.destroy()), media.delete(n)));
      areas.close();
      focused.delete(ws);
      covered.delete(ws);
    });
    const onMessage = async (data: RawData | object, receivedAt = 0) => {
      let msg: ClientMessage;
      try {
        // A side's virtual connection (sides.ts runSide) hands over the already-parsed message object: no second parse.
        msg = parseIncoming(data) as ClientMessage;
      } catch {
        return send(ws, { type: "error", code: "bad_json", message: "invalid JSON" });
      }
      if (typeof msg !== "object" || msg === null || Array.isArray(msg))
        return send(ws, { type: "error", code: "bad_message", message: "message must be a JSON object" });
      if (msg.type === "ping" && msg.note) console.warn(`${new Date().toISOString()} ws: page reconnected after: ${String(msg.note).slice(0, 600)}`);
      if (msg.type === "ping") return send(ws, { type: "reply", reqId: msg.reqId, result: {} });
      const end = perfMon.request(String(msg.type), typeof (msg as { cwd?: unknown }).cwd === "string" ? (msg as { cwd: string }).cwd : undefined, receivedAt);
      try {
        if (router) return await router.handle(msg as ClientMessage & Record<string, unknown>);
        return await local(msg, (m) => send(ws, m));
      } finally {
        end();
      }
    };
    /** fs.openExternal / machine.openExternal of an SSH Side for a Host-local browser (ADR 0032): the Side validates the target, the Hub machine's editor (VS Code, Cursor, OpenIDEA, Winc) opens it through SSH. */
    const sideRemoteApp = async (id: string, msg: Extract<ClientMessage, { type: "fs.openExternal" | "machine.openExternal" }>, call: (m: ClientMessage) => Promise<ServerMessage>): Promise<ServerMessage> => {
      const fail = (code: string, message: string): ServerMessage => ({ type: "error", reqId: msg.reqId, code, message });
      if (machineTrust !== true) return fail("not_local", "Open in app is only available from a browser on the daemon machine");
      if (!opts.openExternal) return fail("unknown_type", `${msg.type} is not available here`);
      const how = msg.with;
      if (!isOpenWith(how)) return fail("bad_request", `unknown with: ${String(how)}`);
      if (!isRemoteEditor(how)) return fail("side_unsupported", `Opening with ${how} is not available for files on an SSH host`);
      const ask = msg.type === "fs.openExternal" ? { type: "fs.openExternalTarget", path: msg.path, cwd: msg.cwd, reqId: "" } : { type: "machine.openExternalTarget", path: msg.path, reqId: "" };
      const r = await call(ask as ClientMessage);
      if (r.type !== "reply") return { ...r, reqId: msg.reqId } as ServerMessage;
      const raw = r.result as Partial<FsOpenExternalTargetResult & MachineOpenExternalTargetResult> | null;
      const target = raw?.path;
      const isDir = raw?.isDir;
      if (typeof target !== "string" || !posix.isAbsolute(target) || target.includes("\0") || typeof isDir !== "boolean") return fail("bad_side_reply", "the Side sent an unusable target path");
      let root: string;
      if (msg.type === "fs.openExternal") {
        const sideRoot = raw?.root;
        if (typeof sideRoot !== "string" || !posix.isAbsolute(sideRoot) || sideRoot.includes("\0")) return fail("bad_side_reply", "the Side sent an unusable target path");
        if (!(target === sideRoot || target.startsWith(sideRoot === "/" ? "/" : `${sideRoot}/`))) return fail("bad_side_reply", "the Side sent a target outside its root");
        root = sideRoot;
      } else root = isDir ? target : posix.dirname(target);
      const launcher = opts.openExternal.editors().get(how);
      if (!launcher) return fail("editor_missing", `${EDITORS[how].label} is not installed`);
      const alias = id.slice(id.indexOf(":") + 1);
      try {
        await opts.openExternal.run(remoteCommand(process.platform, how, alias, target, root, isDir, launcher));
        return { type: "reply", reqId: msg.reqId, result: {} };
      } catch (err) {
        return fail("open_failed", (err as Error).message);
      }
    };
    /** The Side's `/media/<nonce>/<name>` URL of `tui.image` / `tui.transcriptMedia`, before the Hub re-signs it. */
    const sideMediaUrl = (url: unknown): { nonce: string; name: string } | undefined => {
      if (typeof url !== "string") return undefined;
      const m = /^\/media\/([0-9a-f]{32})\/([^/?#]+)(?:\?[^#]*)?$/.exec(url);
      if (!m) return undefined;
      let name: string;
      try {
        name = decodeURIComponent(m[2]!);
      } catch {
        return undefined;
      }
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) return undefined;
      return { nonce: m[1]!, name: name.slice(0, 200) };
    };
    /** tui.image / tui.transcriptMedia of a Side: the Side resolves the image and issues its nonce URL; the Hub issues its own URL
     *  and reads the bytes from the Side per GET (media.read with that nonce), so the browser only visits the Hub's /media. */
    const sideTuiMedia = async (id: string, msg: Extract<ClientMessage, { type: "tui.image" | "tui.transcriptMedia" }>, call: (m: ClientMessage) => Promise<ServerMessage>): Promise<ServerMessage> => {
      const bad = (message: string): ServerMessage => ({ type: "error", reqId: msg.reqId, code: "bad_side_reply", message });
      const r = await call({ ...msg, reqId: "" } as ClientMessage);
      if (r.type !== "reply") return { ...r, reqId: msg.reqId, ...(r.type === "error" && { side: id }) } as ServerMessage;
      const raw = r.result as { url?: unknown; mime?: unknown } | null;
      const u = raw && typeof raw === "object" ? sideMediaUrl(raw.url) : undefined;
      if (!u || typeof raw?.mime !== "string" || !raw.mime.startsWith("image/") || raw.mime.length > 200) return bad("the side sent an unusable media reply");
      const ask = (offset: number, length: number) => call({ type: "media.read", nonce: u.nonce, offset, length, reqId: "" } as ClientMessage);
      const headMsg = await ask(0, 0);
      if (headMsg.type !== "reply") return headMsg.type === "error" ? ({ ...headMsg, reqId: msg.reqId, side: id } as ServerMessage) : bad("the side sent no media for its URL");
      const head = headMsg.result as MediaReadResult | null;
      if (!head || typeof head !== "object" || typeof head.data !== "string" || !Number.isSafeInteger(head.size) || head.size < 0 || !Number.isFinite(head.mtime) || typeof head.mime !== "string") return bad("the side sent an unusable media size");
      const mime = head.mime.startsWith("image/") ? head.mime : raw.mime;
      const size = head.size;
      const mtime = head.mtime;
      const nonce = nonceFor(`tui-media\0${id}\0${u.nonce}`);
      const read = async (offset: number, length: number) => {
        const a = await ask(offset, length);
        return a.type === "reply" ? (a.result as MediaReadResult) : undefined;
      };
      media.set(nonce, { src: { kind: "bytes", read, mime, name: u.name }, ws, createdAt: Date.now() });
      return { type: "reply", reqId: msg.reqId, side: id, result: { url: `/media/${nonce}/${encodeURIComponent(u.name)}?v=${mtime}`, mime, size, mtime } };
    };
    /** fs.media of a side's file or commit: the side checks it (media.read, length 0); the hub issues its own URL and reads the bytes from the side per GET. */
    const sideMedia = async (id: string, msg: Extract<ClientMessage, { type: "fs.media" | "tui.image" | "tui.transcriptMedia" }>, call: (m: ClientMessage) => Promise<ServerMessage>): Promise<ServerMessage> => {
      if (msg.type === "tui.image" || msg.type === "tui.transcriptMedia") return sideTuiMedia(id, msg, call);
      const args = { path: msg.path, ...(typeof msg.sessionId === "string" && { sessionId: msg.sessionId }), ...(msg.hash !== undefined && { cwd: msg.cwd, hash: msg.hash, ...(msg.exact === true && { exact: true }) }) };
      const ask = (offset: number, length: number) => call({ type: "media.read", reqId: "", ...args, offset, length } as ClientMessage);
      const head = await ask(0, 0);
      if (head.type !== "reply") return { ...head, reqId: msg.reqId } as ServerMessage;
      const r = head.result as MediaReadResult;
      const mime = mediaType(msg.path);
      if (!mime) return { type: "error", reqId: msg.reqId, code: "unsupported_type", message: `not an image, video or audio file: ${msg.path}` };
      const name = msg.path.split(/[\\/]/).pop() ?? "";
      const nonce = nonceFor(`${id}\0${msg.cwd ?? ""}\0${msg.hash ?? ""}\0${msg.path}`);
      const read: MediaRead = async (offset, length) => {
        const a = await ask(offset, length);
        return a.type === "reply" ? (a.result as MediaReadResult) : undefined;
      };
      media.set(nonce, { src: { kind: "bytes", read, mime, name }, ws, createdAt: Date.now() });
      return { type: "reply", reqId: msg.reqId, result: { url: `/media/${nonce}/${encodeURIComponent(name)}?v=${msg.hash ?? r.mtime}`, mime, size: r.size, mtime: r.mtime } };
    };
    /** fs.htmlPreview of a side's project: the side builds the preview; the hub validates its reply, issues its own URL and reads the bytes per GET (preview.read). */
    const sidePage = async (id: string, msg: ClientMessage, call: (m: ClientMessage) => Promise<ServerMessage>): Promise<ServerMessage> => {
      const r = await call({ ...msg, reqId: "" } as ClientMessage);
      if (r.type !== "reply") return { ...r, reqId: msg.reqId } as ServerMessage;
      const raw = r.result as (HtmlPreviewResult & { assets?: unknown }) | null;
      if (typeof raw !== "object" || raw === null) return { type: "error", reqId: msg.reqId, code: "bad_side_reply", message: "the side sent an unusable preview" };
      const { assets, ...result } = raw;
      const u = sideArtifactUrl(result.url);
      if (!u || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > ARTIFACT_PREVIEW_MAX || !Number.isFinite(result.mtime)) return { type: "error", reqId: msg.reqId, code: "bad_side_reply", message: "the side sent an unusable preview" };
      const nonce = nonceFor(`page\0${id}\0${u.nonce}`);
      const read = async (key: string, offset: number, length: number) => {
        const a = await call({ type: "preview.read", reqId: "", nonce: u.nonce, key, offset, length });
        return a.type === "reply" ? (a.result as MediaReadResult) : undefined;
      };
      media.set(nonce, { src: { kind: "sidePage", page: u.page, assets: Number.isSafeInteger(assets) && assets! > 0, read }, ws, createdAt: Date.now() });
      return { type: "reply", reqId: msg.reqId, result: { url: `/artifact/${nonce}/${u.page.split("/").map(encodeURIComponent).join("/")}?v=${result.mtime}`, size: result.size, mtime: result.mtime, ...(result.outside === true && { outside: true }) } };
    };
    const conn: Connection = { ws, send: (m) => send(ws, m), sameHost, sameBrowser, machineTrust, fromHub: virtual.has(ws), nonceFor };
    const areas = connectAreas(ctx, conn);
    const local = areas.dispatch;
    const router =
      opts.sides &&
      createRouter({
        sides: opts.sides,
        machineTrust,
        send: (m) => send(ws, m),
        sendSerialized: (data) => sendData(ws, data, data.length),
        local: (msg) => local(msg, (m) => send(ws, m)),
        localCall: (msg) =>
          new Promise<ServerMessage>((resolve) =>
            local(msg, resolve).catch((err) => (console.error("request handler failed:", err), resolve({ type: "error", reqId: msg.reqId, code: "internal_error", message: "request failed" }))),
          ),
        isLocalSession,
        localSessionIds: async () => new Set(await sessionIds()),
        media: sideMedia,
        page: sidePage,
        remoteApp: sideRemoteApp,
        databaseEndpoints,
        mediaTimeoutMs: opts.sideCallTimeoutMs,
      });
    ws.on("message", (data) =>
      onMessage(data, perfMon.stamp()).catch((err) => {
        console.error("request handler failed:", err);
        let reqId: unknown;
        try {
          reqId = (parseIncoming(data) as { reqId?: unknown } | null)?.reqId;
        } catch {}
        send(ws, { type: "error", reqId: typeof reqId === "string" ? reqId : undefined, code: "internal_error", message: "request failed" });
      }),
    );
  });

  /** Serves a connection that is not a WebSocket of this server: a side's virtual connection (sides.ts runSide).
   *  The boolean is the whole-machine trust the Hub delegated for that connection (ADR 0015). */
  const virtual = new Map<Conn, boolean>();
  const accept = (ws: Conn, machineTrust = false) => (virtual.set(ws, machineTrust), ws.on("close", () => virtual.delete(ws)), void wss.emit("connection", ws, undefined));
  const sweepMs = opts.uploadSweepMs ?? UPLOAD_SWEEP_MS;
  const localTranscript = async (id: string) => {
    for (const a of clis) if ((await a.transcript.find(id).catch(() => undefined)) !== undefined) return true;
    return false;
  };
  const sweepUploads = () =>
    uploads
      .sweep(async (id) => tui.list().some((r) => r.id === id) || uploads.hasDraftId(id) || (await localTranscript(id)))
      .then((gone) => gone.length && console.log(`uploads: removed ${gone.length} orphaned folder(s)`))
      .catch((e) => console.error("uploads: sweep failed:", e));
  const firstSweep = sweepMs > 0 ? setTimeout(() => void sweepUploads(), opts.uploadSweepFirstMs ?? 60_000).unref() : undefined;
  const sweeper = sweepMs > 0 ? setInterval(() => void sweepUploads(), sweepMs).unref() : undefined;
  let endpointStop: Promise<void> | undefined;
  const stopEndpoints = () => (endpointStop ??= databaseEndpoints.stopAll());
  void databaseEndpoints.rebuildSaved().catch((e: unknown) => console.error("databases: rebuilding Data endpoints failed:", e));
  http.on("close", () => (handoffService.stop(), workflowService?.stop(), void stopEndpoints().catch(() => {}), clearInterval(sleepTimer), addons?.close(), opts.keepAwake?.close(), clearTimeout(firstSweep), clearInterval(sweeper), perfMon.close(), tui.close(), replaceUndo.close(), void flushAdapters(), mediaBlobs.clear()));
  return Object.assign(http, {
    accept,
    /** The actual target of a Discovered source on this daemon (Side database relay, ADR-0048): resolved per connection. */
    databaseTarget: (sourceKey: string) => resolveSourceTarget(databases, allowedProjectCwds(), sourceKey),
    transcriptCaches: () => [],
    loadedSessions: () => [] as string[],
    /** Browser connections: the real WebSocket clients, not the virtual connections of attached Hubs. */
    browsers: () => connections.size - virtual.size,
    /** Attach server (ADR 0023): a TUI session or shell terminal runs. */
    busy: () => tui.list().some((s) => !s.external && ["running", "needs_input"].includes(s.state)),
    /** Graceful stop (attach Grace period, daemon.stop/restart): closes every terminal and the TUI manager (saves the registry; never kill-session). */
    stopAll: async () => {
      await stopEndpoints().catch((e) => console.error("databases: stopping Data endpoints failed:", e));
      await terminals.closeIn(() => true);
      handoffService.stop();
      tui.close();
      replaceUndo.close();
      await flushAdapters();
    },
    /** Closes every open connection (browser and attached Hub) without touching terminals or TUI sessions. */
    closeClients: () => {
      for (const ws of [...connections]) {
        try {
          ws.terminate();
        } catch {
          try {
            ws.close();
          } catch {}
        }
      }
    },
    /** Test seams: the live media nonce table and its shared decoded LRU. */
    media,
    mediaDecodeCache,
  });
}


/** The options of `createDaemon` (the areas name the ones they read). */
export type DaemonOptions = Parameters<typeof createDaemon>[0];


/**
 * The Origin must be the origin the browser used to reach this daemon (its Host header), and that host
 * must be loopback or a configured hostname: a cross-site page has a foreign Origin, a DNS-rebinding page has a foreign Host.
 */
function isOwnOrigin(req: IncomingMessage, hostnames: Set<string>) {
  const { origin, host } = req.headers;
  if (!origin || !host) return false;
  try {
    const o = new URL(origin);
    return (o.protocol === "http:" || o.protocol === "https:") && o.host === host && hostnames.has(o.hostname);
  } catch {
    return false;
  }
}

/** What the keep-alive and the drop and close log lines know of one connection. */
interface ConnStat {
  openedAt: number;
  sentMsgs: number;
  sentBytes: number;
  recvMsgs: number;
  lastRecvAt: number | undefined;
  ua: string;
  /** A pong came since the previous tick. */
  ponged: boolean;
  /** Ticks in a row without a pong. */
  silent: number;
  /** Consecutive ticks with no pong, no upstream message and no lower bufferedAmount (ADR 0053). */
  idleTicks: number;
  /** `recvMsgs` and `bufferedAmount` at the previous tick. */
  recvAtTick: number;
  bufAtTick: number;
}
const connStats = new WeakMap<Conn, ConnStat>();
const mbText = (n: number) => `${(n / 2 ** 20).toFixed(1)}MB`;
/** Counters of the drop and close lines: `sent 412 msgs 3.1MB, ... recv 37 msgs, last recv 12s ago`. */
const statText = (st: ConnStat, buffered?: string) =>
  `sent ${st.sentMsgs} msgs ${mbText(st.sentBytes)}${buffered ? `, ${buffered}` : ""}, recv ${st.recvMsgs} msgs${buffered ? `, last recv ${st.lastRecvAt === undefined ? "never" : `${Math.round((Date.now() - st.lastRecvAt) / 1000)}s ago`}` : ""}, ua ${JSON.stringify(st.ua)}`;

/**
 * One incoming message as an object: raw socket data (Buffer, ArrayBuffer or Buffer[]) is JSON-parsed; a Side's virtual
 * socket (sides.ts runSide) hands over the message object it already parsed from its pipe frame.
 */
function parseIncoming(data: RawData | object): unknown {
  if (Buffer.isBuffer(data)) return JSON.parse(data.toString("utf8"));
  if (Array.isArray(data)) return JSON.parse(Buffer.concat(data).toString("utf8"));
  if (data instanceof ArrayBuffer) return JSON.parse(Buffer.from(data).toString("utf8"));
  if (typeof data === "object" && data !== null) return data;
  return JSON.parse(String(data));
}

function sendData(ws: Conn, data: string, chars: number) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(data);
  const st = connStats.get(ws);
  if (st) (st.sentMsgs++, (st.sentBytes += chars));
}

function send(ws: Conn, m: ServerMessage) {
  if (ws.readyState !== ws.OPEN) return;
  const data = JSON.stringify(m);
  sendData(ws, data, data.length);
}
