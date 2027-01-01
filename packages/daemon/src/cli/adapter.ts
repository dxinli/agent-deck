// The narrow CLI adapter seam (GH-49, spec GH-47): everything a TUI Session needs from its interactive CLI lives
// behind this interface: binary/version resolution, new-session and resume launch command, per-session hook
// installation and hook payload parsing into Session State/Permission Card, Transcript location and the read-only
// reader, active-holder detection, and the capability/support table. The daemon Session manager, hooks, Transcript
// paths and session list consume adapters instead of calling CLI-specific helpers, and never branch on a CLI name.
// The Claude Code adapter (`claude.ts`) is the first implementation; a Codex adapter slots in behind the same seam.
import { resolve } from "node:path";
import type { CliCapabilities, CliCapabilityKey, CliCapabilitySupport, CliName, ContextUsage, PermissionCard, PromptIndexCursor, TuiTranscriptPromptsResult, TuiTranscriptResult } from "@agent-deck/protocol";
import { CLI_CAPABILITY_KEYS } from "@agent-deck/protocol";

/** One adapter failure as the wire sees it (the manager answers it directly). */
export type CliFailure = { code: string; message: string };

// ---- Capability/support table ----------------------------------------------------------------------------------------

// The capability key list and support shapes live in the protocol so the daemon adapter table and the wire flags cannot
// drift. These aliases keep the adapter vocabulary local.
export { CLI_CAPABILITY_KEYS };
export type CliCapability = CliCapabilityKey;
export type CliSupport = CliCapabilitySupport;
export type { CliCapabilities };

// ---- Hook event model, reducer state and effects ---------------------------------------------------------------------

/** The normalized hook event kinds known to the manager. Each adapter's parser accepts only its own CLI's kinds:
 *  Claude uses the first eleven; Codex adds the turn/compaction/subagent kinds below (no Notification/PostToolUseFailure);
 *  Pi adds UiPromptStart/UiPromptEnd (extension UI prompts and project trust, without a Permission Card), ContextUsage,
 *  TitleChanged, SessionTree (Pi /tree leaf navigation) and AttachFailed (extension-side image attachment errors). */
export const CLI_HOOK_EVENT_KINDS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PermissionDenied",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "SessionEnd",
  "Notification",
  "Interrupt",
  "SubagentStart",
  "PreCompact",
  "PostCompact",
  "UiPromptStart",
  "UiPromptEnd",
  "ContextUsage",
  "TitleChanged",
  "SessionTree",
  "AttachFailed",
] as const;

export type CliHookEventKind = (typeof CLI_HOOK_EVENT_KINDS)[number];

/** One parsed hook payload: the small, string-capped shape the state reducer and permission card use. */
export type CliHookEvent = {
  kind: CliHookEventKind;
  sessionId?: string;
  transcriptPath?: string;
  cwd?: string;
  toolName?: string;
  toolUseId?: string;
  promptId?: string;
  /** SessionStart: startup | resume | clear | compact | fork (unknown new values pass through). */
  source?: string;
  /** SessionEnd: clear | resume | logout | prompt_input_exit | other. */
  reason?: string;
  /** One-line activity for a tool event ("Bash: echo hi"). */
  summary?: string;
  /** Notification: `idle_prompt`, `permission_prompt`, an unknown value. */
  notificationType?: string;
  /** The raw PermissionRequest tool_input (already visible in the TUI). */
  toolInput?: unknown;
  /** SessionTree: the Pi `/tree` leaf the user moved to (null = before any entry, an empty branch). */
  newLeafId?: string | null;
  /** SessionTree: the previous Pi `/tree` leaf, when reported. */
  oldLeafId?: string | null;
  /** AttachFailed: the user-safe error line from the Pi image attachment extension. */
  message?: string;
};

export type CliHookLive = "running" | "needs_input" | "idle";

/** The runtime base state of one TUI session (never persisted; the registry keeps running/exited). */
export type CliHookState = {
  live: CliHookLive;
  /** The latest activity line; undefined = none. */
  activity?: string;
  /** The one open display-only permission card. */
  card?: PermissionCard;
  /** The prompt id of the current turn (for the late-hook guard). */
  promptId?: string;
  /** The prompt id a Stop ended: a PreToolUse of that prompt arriving late is ignored. */
  stoppedPromptId?: string;
  /** A turn of this runtime is under way (UserPromptSubmit/PreToolUse sets it, Stop/idle_prompt clears it). */
  turn?: boolean;
  /** A non-blocking error line shown in the Session header until the next prompt/session start (Pi image attach failure). */
  error?: string;
};

/** What the manager does after a reduction besides storing `next` (the state itself carries live/activity/error). */
export type CliHookEffect = {
  openCard?: PermissionCard;
  resolveCard?: { cardId: string; decision: "allow" | "deny" | "timeout" };
  /** Adopt the hook's authoritative conversation id / transcript path (immediate /clear drift). */
  adopt?: { cliSessionId: string; transcriptPath?: string };
  /** Reset the title to the cwd's basename (SessionStart source=clear). */
  titleReset?: string;
  transcriptChanged?: boolean;
  /** A SessionEnd with a real reason: the manager's exit path runs. */
  exited?: boolean;
};

export type CliHookReduceResult = { next: CliHookState; effect: CliHookEffect };

export type CliHookReduceContext = { now: number; newId: () => string };

/** What a per-session hook installation produced; the adapter's launch command reads its own fields. */
export type CliHookInstallation = { ok: boolean; settingsFile?: string; /** Env vars exported for this launch only (e.g. Codex's per-session hook guard); never sent to clients. */ env?: Record<string, string> };

export type CliHookInstallOptions = {
  sessionId: string;
  token: string;
  baseUrl: string;
  hooksDir: string;
  /** This Session's own uploads folder (`<uploadRoot>/<sessionId>/...`); Pi scopes its image transform to it. */
  uploadDir?: string;
};

export type CliHooksAdapter = {
  /** Writes the per-session hook settings/configuration; throws when the folder cannot be written (manager degrades). */
  install(o: CliHookInstallOptions): CliHookInstallation;
  /** Removes one session's hook installation (never the shared helper files owned by the adapter). */
  remove(hooksDir: string, sessionId: string): void;
  /** Removes hook installations of sessions `keep` rejects (orphan sweep after the reconcile). */
  sweep(hooksDir: string, keep: (sessionId: string) => boolean): void;
  /** Parses an untrusted hook payload; undefined for anything that is not a known event. Never throws. */
  parse(payload: unknown): CliHookEvent | undefined;
  /** The fresh live state of a new runtime. */
  initialState(): CliHookState;
  /** Reduces one parsed event into the runtime state and the manager's effects. */
  reduce(prev: CliHookState, ev: CliHookEvent, ctx: CliHookReduceContext): CliHookReduceResult;
  /** Closes an open permission card after its display TTL. */
  expireCard(prev: CliHookState): CliHookReduceResult;
  /** Optional read-only hook-trust check (Codex first-run review): true while hooks await the user's trust confirmation;
   *  false when trusted, unknown, or the CLI has no trust prompt (absent). */
  trustPending?(o: { hooksDir: string }): boolean;
  /** This CLI emits no hook until its first prompt (Codex): the startup health window re-arms while the transcript
   *  shows no activity instead of reporting a trusted idle pane as degraded (a pending trust prompt still degrades). */
  idleUntilFirstPrompt?: boolean;
};

// ---- Transcript location, reader, active holders and resume ----------------------------------------------------------

/** One transcript's metadata, as the session list and title adoption need it. */
export type CliTranscriptInfo = {
  sessionId: string;
  /** The adapter id that produced this metadata (set by the server's multi-adapter scan; adapters leave it unset). */
  cli?: CliName;
  /** The display title of the conversation (custom title, AI title, legacy summary or the first human prompt). */
  summary: string;
  lastModified: number;
  fileSize?: number;
  /** A genuine user-set custom title from the CLI's own title store (never an AI-generated title). */
  customTitle?: string;
  /** A CLI-generated/AI title, kept separate from `customTitle` so it is never frozen as a user title. */
  aiTitle?: string;
  firstPrompt?: string;
  gitBranch?: string;
  cwd?: string;
  tag?: string;
  createdAt?: number;
  /** Path of the file this metadata came from (the reader's own addition). */
  filePath?: string;
};

/** One transcript to read: its path (cache key and stat), and the reader's conversation id and cwd. */
export type CliTranscriptRef = { file: string; id: string; cwd: string };

/** One base64 image payload of a transcript part, as the file holds it. */
export type CliTranscriptMedia = { mime: string; base64: string };

export type CliTranscriptReader = {
  /** The newest page, the page before `before`, the page starting at `anchor`, or the page after the `after` cursor
   *  (at most one cursor parameter). Throws `bad_request`. */
  page(ref: CliTranscriptRef, o?: { before?: string; anchor?: string; after?: string; limit?: number }): Promise<TuiTranscriptResult>;
  /** The full-session prompt anchor index delta from the shared reader cache (`PromptIndex`). */
  prompts?(ref: CliTranscriptRef, known?: PromptIndexCursor): Promise<TuiTranscriptPromptsResult>;
  /** The newest context window usage of the conversation from the reader's cache (no transcript parts); undefined when it reports none. */
  context?(ref: CliTranscriptRef): Promise<ContextUsage | undefined>;
  /** One image payload of a part; undefined when absent. */
  media(ref: CliTranscriptRef, partId: string, index: number): Promise<CliTranscriptMedia | undefined>;
  /** The derived title, or undefined. */
  title(ref: CliTranscriptRef): Promise<string | undefined>;
  /** Fingerprint of title sources outside the transcript (e.g. a CLI title index's mtime/size), when present; undefined when titles derive only from the transcript. */
  titleStamp?(ref: CliTranscriptRef): string | undefined;
  /** Drops the cache of one transcript or all of it. */
  drop(file?: string): void;
};

/** One live holder of a conversation (for the external conversation rows). */
export type CliHolder = { sdk: boolean; status?: string };

/** The conversation one CLI process holds (`ofPid`). */
export type CliPidHolder = { cliSessionId: string; sdk: boolean; status?: string };

/** The record whose own process is not an "external" holder: its pane pid and stable TUI Session marker. */
export type CliHolderExclude = { pid?: number; tuiSessionId?: string };

/** The manager's seam over transcript reality (real files or a test fake). */
export type CliTranscriptProbe = {
  newestFor(cwd: string, floorMs?: number): Promise<string | undefined>;
  newestHeldFor(cwd: string, floorMs?: number): Promise<string | undefined>;
  /** A live TUI CLI holds it (drift). */
  heldBy(cwd: string, cliSessionId: string): Promise<boolean>;
  /** Any live CLI (TUI or SDK) holds it (restart: not this pane's target). `exclude` ignores the record's own pane
   *  process / managed TUI process so a just-closed session is never mistaken for an external CLI taking over. */
  heldByAny(cwd: string, cliSessionId: string, exclude?: CliHolderExclude): Promise<boolean>;
  /** Conservative adoption gate for Continue in TUI: true when a live CLI holds it or an unidentifiable process may
   *  hold it (Pi hides its arguments and does not chdir on resume, so an unmarked Pi process anywhere may hold any
   *  conversation). Absent: the adapter relies on heldByAny (Claude/Codex). */
  mayHoldAny?(cwd: string, cliSessionId: string): Promise<boolean>;
  /** The conversation the CLI process `pid` holds. Optional (tests, a hookless build). */
  holderOfPid?(pid: number): CliPidHolder | undefined;
  /** The CLI's own turn status (`busy` mid-turn, `waiting` at a dialog, `idle` at its prompt). */
  holderStatus?(cliSessionId: string, pid?: number): "busy" | "waiting" | "idle" | undefined;
  /** The conversation id this conversation continues into (a background fork), if any. */
  continuedIn?(cwd: string, cliSessionId: string): Promise<string | undefined>;
};

/** A restart's resume target from transcript reality. */
export type CliResumeTarget = { cliSessionId: string; resumed: boolean; reason: "fresh" | "newest" | "stored" | "no-file" };

export type CliResumeTargetOptions = {
  cwd: string;
  stored?: string;
  fresh: boolean;
  /** The session's creation time: the transcript floor is this minus 60 s. */
  createdAt: number;
  /** Whether another live CLI holds that conversation; such a transcript is not this pane's. */
  held?: (cliSessionId: string) => Promise<boolean>;
  /** Whether another TUI Session of this daemon already owns that conversation. */
  claimed?: (cliSessionId: string) => boolean;
  newId?: () => string;
};

/** The change stamp of the adapter's transcript store (for the incremental session list refresh). */
export type CliTranscriptStamp = ReadonlyMap<string, string>;

/** The moved-cwd fallback tail of an adapter's `ownsPath`: outside the record's cwd a hook-reported file counts only
 *  while cwd has no transcript and the file is the by-id transcript selected there. */
export const ownsRelocatedTranscript = (file: string, selected: string | undefined): boolean => !!selected && resolve(selected) === resolve(file);

export type CliTranscriptAdapter = {
  /** The adapter can locate transcripts (its transcript root is configured). */
  readonly available: boolean;
  /** The transcript file path for a conversation: the canonical path in cwd when present, else the transcript found by
   *  conversation id in another directory (Resume in another cwd); undefined when no file can be named. */
  file(cwd: string, cliSessionId: string): string | undefined;
  /** True when `file` is this conversation's transcript path: in cwd, or — when cwd has none — the by-id transcript in
   *  another directory (a hook-reported path worth trusting). */
  ownsPath(file: string, cwd: string, cliSessionId: string): boolean;
  /** Whether the conversation has a transcript file in cwd or, failing that, under another directory by conversation id. */
  exists(cwd: string, cliSessionId: string): boolean;
  /** Transcript-reality probe for resume/restart/drift; undefined when no transcript root is configured. */
  readonly probe: CliTranscriptProbe | undefined;
  /** Read-only paged reader; undefined when not configured (tests/hookless build). */
  readonly reader: CliTranscriptReader | undefined;
  /** Metadata of one conversation (custom title, summary) for external rows and title adoption. */
  info(cliSessionId: string, opts?: { cwd?: string; file?: string }): Promise<CliTranscriptInfo | undefined>;
  /** All conversations, newest first (external conversation rows). */
  list(): Promise<CliTranscriptInfo[]>;
  /** Change stamp of the transcript store; undefined when unreadable/unsupported. */
  stamp(): Promise<CliTranscriptStamp | undefined>;
  /** Incremental refresh of `list` given a previous stamp; undefined when a full list is needed. */
  patch(last: { stamp: CliTranscriptStamp; result: CliTranscriptInfo[] }, stamp: CliTranscriptStamp): Promise<CliTranscriptInfo[] | undefined>;
  /** Locate a transcript by conversation id (cwd first, else any folder). */
  find(cliSessionId: string, cwd?: string): Promise<{ file: string; cwd?: string } | undefined>;
  /** The resume target both restart and handoff resolve from transcript reality: the newest transcript in cwd within
   *  the creation floor, else the stored id when its file exists in cwd or, failing that, in another directory by id. */
  resumeTarget(o: CliResumeTargetOptions): Promise<CliResumeTarget>;
};

// ---- Launch and the adapter surface ----------------------------------------------------------------------------------

export type CliLaunchOptions = {
  cwd: string;
  /** The resolved CLI binary path. */
  bin: string;
  /** The TUI Session ID (for per-session hook files/config). */
  sessionId: string;
  /** The CLI conversation id for this launch (new or resumed). */
  cliSessionId: string;
  /** `true` or a conversation id: resume that conversation; absent or "new": start with `cliSessionId`. */
  resume?: string | boolean;
  /** `true`: the launch resumes a Missing-cwd Session in another directory (`cwd`) chosen by the user. Pi passes the
   *  transcript's absolute jsonl path to `--session` to trigger its native Continue / Fork / Cancel choice. */
  relocated?: boolean;
  /** What `hooks.install` produced for this launch (adapter-specific). */
  hooks?: CliHookInstallation;
};

export type CliVersionRun = { status: number; stdout: string; stderr: string };

/** Discovery of a new interactive session's CLI Session ID (a CLI that assigns the id after launch). */
export type CliDiscoveryOptions = {
  cwd: string;
  /** The Session's creation time: files created at/after this belong to it. */
  since: number;
  /** The adapter's launch-time snapshot (the files that already existed). */
  snapshot: unknown;
  /** The id the record currently holds (never re-adopted). */
  current: string;
  /** Whether another TUI Session already owns a conversation id. */
  claimed: (cliSessionId: string) => boolean;
};

export type CliDiscoveryResult = { cliSessionId: string; transcriptPath?: string };

export type CliDiscoveryAdapter = {
  /** Captures the conversation-store state before launch (read-only). */
  snapshot(cwd: string): unknown;
  /** Finds the conversation this new session started, if it is knowable yet. Never throws for a missing store. */
  find(o: CliDiscoveryOptions): Promise<CliDiscoveryResult | undefined>;
};

/** The dedicated login terminal of a CLI: the login subcommand args (run with `resolveBinary()`'s binary) and its title. */
export type CliLoginCommand = { args: string[]; title: string };

export type CliAdapter = {
  /** Stable adapter id persisted as the Session's `cli` and exposed on the wire. */
  readonly id: CliName;
  /** The capability/support table exposed as the Session's generic `capabilities` flags. */
  readonly capabilities: CliCapabilities;
  /** Resolves the installed CLI binary or a typed failure (`*_missing` with an install hint). */
  resolveBinary(): { bin: string } | CliFailure;
  /** The dedicated login terminal command (`terminal.create {login: <id>}`), never a shell. */
  login: CliLoginCommand;
  /** The installed CLI version, or undefined when it cannot be queried. */
  version(bin: string): Promise<string | undefined>;
  /** Optional launch gate (version/feature baseline); a failure is answered directly and never starts tmux. */
  preflight?(bin: string): Promise<CliFailure | undefined>;
  /** Optional late CLI Session ID discovery (a CLI that assigns the id after launch). */
  discover?: CliDiscoveryAdapter;
  /** Whether `id` is a valid conversation id for this CLI. */
  isSessionId(id: string): boolean;
  /** A fresh conversation id for a new session. */
  newSessionId(): string;
  /** The login-shell command that runs the interactive CLI (new or resumed) in tmux. */
  launchCommand(o: CliLaunchOptions): string;
  /** Optional: a relocated Resume only moves the record's cwd once the CLI actually starts the conversation (a
   *  SessionStart hook); the CLI may first prompt the user to Continue/Fork/Cancel (Pi). Absent: the move commits at
   *  launch. */
  deferRelocatedCwd?: boolean;
  /** Per-session hook installation and payload parsing/reduction. */
  hooks: CliHooksAdapter;
  /** Transcript location, read-only reader, metadata/listing and resume target. */
  transcript: CliTranscriptAdapter;
  /** Every conversation a live CLI process holds (for external conversation row states). */
  liveHolders(): Map<string, CliHolder>;
  /** Optional manager binding (Pi): resolve the current CLI conversation of the TUI record a managed process belongs to,
   *  by its stable TUI Session marker or its pane process id. Lets holder detection follow an in-process `/new` or
   *  `/resume` even though the launch env marker still names the initial conversation. */
  setTuiConversationLookup?(lookup: (o: { tuiSessionId?: string; pid: number }) => string | undefined): void;
  /** Optional (Pi): the CLI conversation a managed process at `pid` was launched for, even when it later switched in
   *  process. Reconcile records it as a previous conversation of the same TUI Session so its transcript is not listed as
   *  a separate External row. */
  launchedConversationOfPid?(pid: number): string | undefined;
  /** Locates the pasted image `n` of a conversation (validated file inside the CLI's private temp folder or the Session's
   *  uploads folder); `occurrence` (0-based) picks which `[Image #n]` marker of the conversation when the CLI reuses
   *  numbers across turns. `o` carries the Session's uploads folder for adapters that map markers to uploaded files. */
  findImage(cwd: string, cliSessionId: string, n: number, occurrence?: number, o?: { sessionId?: string; uploadDir?: string }): { path: string; root: string } | undefined;
  /** Validates an uploaded image (`fs.upload` path of the Session) and returns the terminal input that attaches it to
   *  the CLI prompt (`tui.imagePaste`), or a failure; nothing is written until this returns an input. Optional: absent
   *  means the pane types the uploaded path itself (legacy/older behavior). */
  attachImage?(path: string, o?: { sessionId: string; cliSessionId: string; cwd?: string; uploadDir?: string }): { input: string } | CliFailure;
};