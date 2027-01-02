// What the areas (area-*.ts) may reach of the daemon: one object, built once in createDaemon, named after the closures it replaces.
// Type only. Each area narrows it with `Pick<DaemonContext, ...>`, so a test fakes only what its area reads. TUI-only (ADR-0011).
import type { OutsideGrants } from "./outside-grants.ts";
import type { Conn, DaemonOptions } from "./server.ts";
import type { MachineInfo, ServerMessage, Settings } from "@agent-deck/protocol";
import type { createSettings } from "./settings.ts";
import type { createSecrets } from "./secrets.ts";
import type { createJira } from "./jira.ts";
import type { PerfMonitor } from "./perf.ts";
import type { createAddons } from "./addons.ts";
import type { Updater } from "./update.ts";
import type { testOutcome } from "./claude-test.ts";
import type { codexTestOutcome } from "./codex-test.ts";
import type { GitRequestContext } from "./git-request.ts";
import type { CreateWorktreeOptions, gitEscapes, gitStatus, limiter, listRepos } from "./git.ts";
import type { createLocalHistory } from "./local-history.ts";
import type { MediaReadResult, WorktreeRemoveResult } from "@agent-deck/protocol";
import type { ServerResponse } from "node:http";
import type { createReplaceUndo } from "./replace.ts";
import type { FsOpsContext } from "./fs-ops.ts";
import type { createUploads } from "./uploads.ts";
import type { createTerminals } from "./terminals.ts";
import type { createTuiManager } from "./tui-session/manager.ts";
import type { WorkflowService } from "./workflow.ts";
import type { HandoffService } from "./handoff.ts";
import type { createConfig } from "./config.ts";
import type { createPlugins } from "./plugins.ts";
import type { createCodexConfig } from "./codex-config.ts";
import type { createPiConfig } from "./pi-config.ts";
import type { createListVersions } from "./list-versions.ts";
import type { Projects } from "./projects.ts";
import type { ListResult } from "@agent-deck/protocol";
import type { CliAdapter, CliTranscriptInfo } from "./cli/adapter.ts";
import type { CliName } from "@agent-deck/protocol";
import type { GhRunner } from "./work-tracker.ts";
import type { DatabasesEnvironment } from "./databases.ts";
import type { DatabasesEndpointManager } from "./databases-endpoints.ts";
import type { MediaBlobCache, MediaDecodeCache, MediaLocator } from "./media.ts";

/** Lifecycle callbacks for daemon.stop / daemon.restart (main.ts owns the shutdown sequence and the process exit). */
export type DaemonLifecycle = {
  /** Graceful stop (daemon.stop): the daemon exits 0. */
  stop: () => void;
  /** Graceful restart (daemon.restart): the daemon exits 75 (RESTART_CODE) so the launcher starts it again. */
  restart: () => void;
  /** Runs as a systemd unit (INVOCATION_ID): stop/restart are refused with the systemctl hint. */
  managedBySystemd: boolean;
  /** Started by the agent-deck launcher (AGENT_DECK_LAUNCHER=1): restart exits 75 for the launcher. */
  launcher: boolean;
  /** Started by another computer's attach (AGENT_DECK_STARTED_BY=attach): restart is refused, launcher-managed or not. */
  attached: boolean;
};

/** Piece of a media file: undefined when it can no longer be read (gone, outside the roots, side stopped). */
export type MediaRead = (offset: number, length: number) => Promise<MediaReadResult | undefined>;
/** fs.media capabilities: nonce -> a hub file (canonical path, streamed from disk), bytes read in pieces (a file at a commit, a side's file), or a transcript locator read on demand; issuing connection, creation time. */
export type MediaEntry = { src: { kind: "file"; path: string; root?: string } | { kind: "page"; named: string; path: string; key: string; root?: string } | { kind: "bytes"; read: MediaRead; mime: string; name: string; locator?: MediaLocator } | { kind: "sidePage"; page: string; assets: boolean; read: (key: string, offset: number, length: number) => Promise<MediaReadResult | undefined> }; ws: Conn; createdAt: number; live?: Set<ServerResponse> };

export type DaemonContext = {
  /** This daemon's machine facts (platform, HOME, canonical roots; ADR 0015). */
  machine: MachineInfo;
  /** Databases external environment (ADR-0036): host probe, protocol probe, Docker, Tailscale, relay, endpoint file. */
  databases: DatabasesEnvironment;
  /** Databases Data endpoint lifecycle (ADR-0036): allocation, relays and Tailscale TCP watchers. */
  databaseEndpoints: DatabasesEndpointManager;
  // Roots and paths
  allowed(path: unknown): string | undefined;
  outsideGrants: OutsideGrants;
  inside(p: string): boolean;
  refused(p: string): boolean;
  roots: string[];
  missingInRoots(path: unknown): boolean;
  /** User-level CLI config directories of this daemon's machine (Provider apply targets, ADR-0049). */
  claudeDir: string;
  codexHome: string;
  piAgentDir: string;
  // Git and worktrees
  git: GitRequestContext;
  statusOf(cwd: string): ReturnType<typeof gitStatus>;
  reposOf(cwd: string, open: string[], fresh?: boolean): ReturnType<typeof listRepos>;
  lastOpen: Map<string, string[]>;
  localHistory: ReturnType<typeof createLocalHistory>;
  netSlot: ReturnType<typeof limiter>;
  gitOutside(cwd: string): ReturnType<typeof gitEscapes>;
  createIn(cwd: string, o?: Pick<CreateWorktreeOptions, "name" | "branch" | "base" | "checkout" | "onCreated">): Promise<{ path: string; branch: string }>;
  removeIn(cwd: string, path: string, o: { expectSafe?: boolean; expect?: { uncommitted: number; ahead: number; ignored?: number }; deleteBranch?: boolean }): Promise<WorktreeRemoveResult>;
  isRemoving(cwd: string): boolean;
  inDir(cwd: string, p: string): boolean;
  // Files, terminals and configuration
  media: Map<string, MediaEntry>;
  /** Shared decoded transcript-media LRU (default 32 MiB; eviction only clears the cache, never a nonce). */
  mediaDecodeCache?: MediaDecodeCache;
  /** Daemon-wide content-addressed LRU of checked git blobs (shared by every connection). */
  mediaBlobs: MediaBlobCache;
  fsOps: FsOpsContext;
  replaceUndo: ReturnType<typeof createReplaceUndo>;
  uploads: ReturnType<typeof createUploads>;
  terminals: ReturnType<typeof createTerminals>;
  tui: ReturnType<typeof createTuiManager>;
  /** ADR-0046: the Workflow action/run service (Hub only). */
  workflow?: WorkflowService;
  /** ADR-0055: session-level Handoff tracking (runs on the Session's owning Daemon, Hub or Side). */
  handoff?: HandoffService;
  config: ReturnType<typeof createConfig>;
  plugins: ReturnType<typeof createPlugins>;
  /** Codex CLI config dialogs (MCP, plugins, skills). */
  codexConfig: ReturnType<typeof createCodexConfig>;
  /** Pi CLI config dialogs (MCP, Pi packages, read-only skills + prompts). */
  piConfig: ReturnType<typeof createPiConfig>;
  /** Slash commands per cwd (kept for the config areas' invalidation hook). */
  commandCache: Map<string, { at: number; list: Promise<unknown[]> }>;
  /** GitHub CLI runner for tracker Tickets (injected in tests; never calls the network there). */
  ghRunner: GhRunner;
  /** daemon.stop / daemon.restart callbacks (main.ts). */
  lifecycle: DaemonLifecycle;
  // Settings and accounts
  appSettings: ReturnType<typeof createSettings>;
  secrets: ReturnType<typeof createSecrets>;
  jira: ReturnType<typeof createJira>;
  settingsReply(settings?: Settings): object;
  broadcastSettings(settings?: Settings): void;
  testAccount(id: string, token: string, env: NodeJS.ProcessEnv): Promise<ReturnType<typeof testOutcome>>;
  testCodexAccount(id: string, token: string, env: NodeJS.ProcessEnv): Promise<ReturnType<typeof codexTestOutcome>>;
  applyAccountToken(): void;
  /** A CLI login terminal exited 0: broadcast settings so clients refresh login-derived state. */
  loginChanged(): void;
  accountOf(cwd: string): { env: NodeJS.ProcessEnv; global: boolean };
  /** Extra env for Codex processes of `cwd` (the Project's Codex API key account). */
  codexEnvFor(cwd: string): Record<string, string>;
  perfMon: PerfMonitor;
  syncRunning(): void;
  addons: ReturnType<typeof createAddons> | undefined;
  updater: Updater | undefined;
  focused: Map<Conn, string>;
  covered: Map<Conn, Set<string>>;
  // Sessions (TUI-only)
  list(): Promise<ListResult>;
  listVersions: ReturnType<typeof createListVersions>;
  sessionIds(): Promise<string[]>;
  addProject(cwd: string): void;
  projects: Projects;
  sessionCwd(cwd: string): string;
  transcripts(): Promise<CliTranscriptInfo[]>;
  /** The adapter for a CLI id (a row's `cli`); an absent/unknown id resolves to the registry's first adapter. */
  cliFor(id: CliName | undefined): CliAdapter;
  port(): number | undefined;
  checkArtifact(named: string, kind?: "page" | "asset", confine?: string[]): { path: string; size: number; mtime: number } | { code: string; message: string };
  readArtifactPiece(src: Extract<MediaEntry["src"], { kind: "page" }>, key: string, offset: number, length: number): MediaReadResult | { code: string; message: string };
  scratchpadRoot(cwd: string, sessionId: string): string | undefined;
  sessionMediaFile(path: unknown, sessionId: unknown): { path: string; root: string } | undefined;
  within(path: string, dir: string): boolean;
  broadcast(m: ServerMessage, o?: { reposChanged?: boolean }): void;
  opts: Pick<DaemonOptions, "keepAwake" | "push" | "shortcut" | "openExternal" | "claudeBin">;
};
