// WebSocket wire protocol. JSON, one message per frame. TUI-only (ADR-0011):
// a Session is a TUI Session (owned by the daemon) or an external terminal conversation (a transcript only, read-only;
// Delete hides it until the CLI's own cleanup removes the transcript, ADR-0034).
import type { ContextUsage, Part, SessionState } from "./parts.ts";
import type { HistSummary } from "./histogram.ts";
import type { CliCapabilities, CliName } from "./cli.ts";
import type { CommitMessageFormat } from "./commit-message.ts";
import type { WorkflowActionClis, WorkflowInvokeActionId, WorkflowRunSummary, WorkflowSessionInfo, WorkflowTarget } from "./workflow.ts";
import type { HandoffTarget } from "./handoff.ts";

/**
 * A Session row: a TUI Session owned by the daemon, or an external terminal conversation (`external`: a transcript with
 * no TUI record, read-only). `state` is the unified state: `running`, `needs_input`, `idle` or `exited`.
 * `terminalId` is the Attach PTY id of a TUI Session; `cli` is the CLI that runs it (fixed at creation); `cliSessionId`
 * is the CLI conversation id of the transcript it owns (or, on an external row, the transcript's CLI Session ID).
 * `capabilities` are the generic flags of that CLI's adapter support table (`reason` explains a gap).
 */
export type SessionInfo = {
  id: string;
  cwd: string;
  state: SessionState;
  cli: CliName;
  capabilities: CliCapabilities;
  terminalId?: string;
  external?: true;
  cliSessionId?: string;
  /** A Missing-cwd Session: its cwd no longer exists (inside the allowed roots). */
  missing?: true;
  /** The Workflow run bound to this Session, when it was started by a Workflow action (ADR-0046). */
  workflow?: WorkflowSessionInfo;
};
/**
 * A `session.list` entry: a TUI row or an external terminal conversation, with its title, last activity (ms) and
 * whether a readable transcript exists.
 */
export type SessionListItem = SessionInfo & { title: string; lastActivity: number; transcript: boolean };
export type FsEntry = { name: string; path: string; isDir: boolean };
/** Reply of `fs.openExternalTarget`: the canonical target and the session root (both inside the roots), and whether the target is a folder. */
export type FsOpenExternalTargetResult = { path: string; root: string; isDir: boolean };
/** Reply of `machine.openExternalTarget`: the canonical target under the connection's machine policy, and whether it is a folder. */
export type MachineOpenExternalTargetResult = { path: string; isDir: boolean };

/** The machine facts of one Side (the Side daemon's own OS, user HOME and allowlisted roots). */
export type MachinePlatform = "linux" | "darwin" | "win32" | "other";
export type MachineInfo = {
  platform: MachinePlatform;
  /** The resolved HOME of the Side daemon's user; absent when it cannot be resolved. */
  home?: string;
  /** The Side's canonical allowlisted roots. */
  roots: string[];
};
/**
 * One real entry of a machine directory (Filesystem tab, ADR 0015). `special` entries (sockets, FIFOs, device nodes) are
 * display-only and never opened. A symlink shows `target` only while the target stays inside the permitted boundary; an
 * out-of-bound link carries `outside: true` and no target. A link loop carries `loop: true`.
 */
export type MachineEntry = {
  name: string;
  path: string;
  kind: "file" | "dir" | "link" | "special";
  /** Only a real directory can be expanded. */
  expandable: boolean;
  /** Byte size from lstat; absent on synthetic Roots entries. */
  size?: number;
  /** Last modification time in milliseconds since the epoch from lstat; absent on synthetic Roots entries. */
  mtime?: number;
  target?: string;
  outside?: true;
  loop?: true;
  readOnly?: true;
  /** A directory that is itself a mount point (renaming/deleting/moving it is refused). */
  mount?: true;
};
/** What a machine connection may do on a Side: whole-machine for a Host-local browser, else that Side's roots. */
export type MachineInfoResult = {
  side: string;
  platform: MachinePlatform;
  home?: string;
  roots: string[];
  /** Host-local browser trust was delegated by the Hub for this connection. */
  wholeMachine: boolean;
  /** The HOME directory is reachable in this view (whole machine, or inside a root on a POSIX Side). */
  homeUsable: boolean;
  /** The HOME Terminal entry is available. */
  terminalUsable: boolean;
  /** Why HOME / the HOME Terminal is unavailable. */
  reason?: "no_home" | "home_outside_roots" | "windows_unsupported";
  /** The Remote browser view starts at a synthetic Roots list (more than one root). */
  syntheticRoots: boolean;
};
/** `path` is the listed directory (`null` for the top level: `/` on a whole-machine view, the synthetic Roots list remotely). */
export type MachineListResult = { path: string | null; entries: MachineEntry[]; readOnly?: true };
/** `writable`: the page editor may save this path (`wholeMachine`, or inside the Side's roots). */
export type MachineReadResult = FsReadResult & { writable: boolean; readOnly?: true };

/** The database / message service engines discovered by the Databases page. */
export const DATABASE_KINDS = ["postgres", "mysql", "redis", "mongodb", "rabbitmq"] as const;
export type DatabaseKind = (typeof DATABASE_KINDS)[number];
/** A source's engine: one of the supported DatabaseKinds, or `other` for an explicitly unsupported engine. */
export type DatabaseSourceKind = DatabaseKind | "other";
/** One discovered Data source. Never carries credentials. */
export type DatabaseSource = {
  /** Stable identity key within its target machine, e.g. `host:postgres:5432`; the same key can exist on the Hub and on a Side (Hub endpoints scope it per Side). */
  key: string;
  kind: DatabaseSourceKind;
  /** The engine name when `kind` is `other`, e.g. `kafka`. */
  engine?: string;
  status: "reachable" | "unreachable" | "unsupported" | "missing_credentials" | "not_running";
  host: string;
  port: number;
  /** `host:port` for display and connections. */
  address: string;
  name?: string;
  /** Whether a password was found in a known environment variable; the value is never returned. */
  hasPassword?: boolean;
  /** The known environment variable that holds the password or password-file reference; never its value. */
  credentialSource?: string;
  /** Why a source is not reachable, when the reason is actionable. */
  reason?: "no_published_port";
  /** Project config grouping (Projects section only): Project cwd, compose file path relative to it, and service name. */
  projectCwd?: string;
  composeRel?: string;
  service?: string;
};
/** Docker discovery state for the Machine section; a Docker failure leaves host-service results intact. */
export type DockerScanState =
  | { status: "ok"; warnings?: string[] }
  | { status: "not_installed" | "not_running" | "permission" | "error"; error: string };
export type DatabaseScanState =
  | { status: "ok"; platform?: MachinePlatform; sources: DatabaseSource[]; docker?: DockerScanState }
  | { status: "unsupported"; platform: MachinePlatform; sources: DatabaseSource[]; docker?: DockerScanState }
  | { status: "error"; error: string; platform?: MachinePlatform; sources: DatabaseSource[]; docker?: DockerScanState };
/** Allocation of one Data endpoint; `port` is fixed for the lifetime of the mapping. */
export type DatabaseEndpointState =
  | { status: "unallocated" }
  | { status: "allocated"; port: number; host: string; address: string; active?: boolean; error?: string }
  | { status: "unavailable"; reason: "tailscale_disabled" | "unreachable" | "unsupported" | "port_exhausted" | "error"; message: string };

/** One Data source's stable endpoint information in `databases.list` (never a password); `sourceKey` is the target's source key. */
export type DatabaseSourceEndpoint = { sourceKey: string; state: DatabaseEndpointState };

/** Machine/Projects scan state of the target (this Hub or a Side) plus the Data endpoint assignments visible for it on this Hub (`endpoints` and `tailscale` are always the Hub's; a Side never exposes its own endpoints). */
export type DatabasesListResult = {
  machine: DatabaseScanState;
  projects: DatabaseScanState;
  endpoints?: DatabaseSourceEndpoint[];
  tailscale?: { enabled: boolean; hostname?: string };
};

/** Structured connection descriptor for `databases.connection`; passwords only when explicitly requested. `host`/`port` are the target on the owning machine; `endpoint` is always the Hub's Data endpoint (for a Side source the Hub relays bytes through the Side pipe). */
export type DataSourceDescriptor = {
  sourceKey: string;
  kind: DatabaseSourceKind;
  engine?: string;
  name?: string;
  host: string;
  port: number;
  user?: string;
  password?: string;
  database?: string;
  vhost?: string;
  endpoint: { port: number; host: string; address: string };
};

export type DataSourceDescriptorResult = { descriptor: DataSourceDescriptor };

export type DatabaseForgetResult = { sourceKey: string; retiredPort?: number };

export type DataEndpointErrorCode =
  | "unknown_source"
  | "source_unreachable"
  | "tailscale_disabled"
  | "endpoint_allocation_failed"
  | "port_range_exhausted";

/**
 * Every client message carries a `reqId`; the daemon answers with a `reply` or an `error` with the same `reqId`.
 * `side`: the side (SideInfo.id) that handles it, on a daemon with sides; without it the daemon routes by session, terminal or path.
 * For `databases.*` absent or `"local"` is this Hub and `side: <sideId>` targets that Side's sources while the Hub still owns and listens the Data endpoint.
 * TUI-only (ADR-0011): no SDK session, prompt, permission, question, model, usage, aside, discussion, back, worker or
 * handoff messages exist.
 */
export type ClientMessage = { reqId: string; side?: string } & (
  | { type: "fs.htmlPreview"; path: string; cwd: string }
  // images: data URLs (`data:image/png;base64,...`); png, jpeg, gif, webp. Reply `{}`; `{ local: true }` (PromptResult) when the Engine ran the text as its own command (OpenCode `/compact`, `/undo`, `/redo`, `/clear`): no `user_text` echo follows, the client drops its pending bubble. `/undo` also sets `draft`: the undone prompt, which the client puts back into the prompt box.
  // once: a repeat with the same key on the same session is not sent again; it gets the first one's reply or error (a retry after a lost reply). Ignored by an older daemon.
  // cold (› "Cold cache"): absent = no check. "check" (the prompt box): by the setting `sessions.coldCacheCompact` an eligible prompt is held back and the reply carries `cold` (Ask), compacts in place first (Always) or goes as is (Never, not eligible). "compact": the user picked Compact and send. "send": the user picked Send. The reply of "check"/"compact" carries `compacted` when a compact ran or was refused; a refused or failed compact never loses the prompt.
  | { type: "fs.upload"; name: string; data: string; cwd?: string; sessionId?: string; draft?: string }
  /**
   * The session list of one target (ADR-0048). Absent or `"local"`: this Hub's own list (structure, order, version/delta as
   * before). `side: <sideId>`: the Hub forwards it to that Side and returns only that Side's list. A list reply carries no
   * Hub-wide discovery fields (`side.list` answers the configured Sides).
   */
  | { type: "session.list"; since?: string; side?: string }
  /** Every session ID this daemon has (live, or a transcript inside its roots), added project or not; the hub's lookup of an unlisted ID (GH-328), which names no ID. Reply SessionIdsResult. */
  | { type: "session.ids" }
  /** Adds a directory inside the roots to the known projects (kept across daemon restarts). */
  | { type: "project.open"; cwd: string }
  /** Removes a project from the list; files and transcripts stay. */
  | { type: "project.remove"; cwd: string }
  /** New project: a new folder `name` in `path` (the parent, inside the roots), `git init` unless `gitInit` is false; added to the projects. Reply ProjectOpenResult. Errors: bad_name, exists, path_not_allowed, not_found, git_failed (the folder stays, not added). */
  | { type: "project.create"; path: string; name: string; gitInit?: boolean; side?: string }
  /** Clone `url` into `name` in `path` (the parent) on the Side that owns `path`, then add it to the projects. `id` (client-made) names the clone for `project.cloneCancel` and tags the `project.clone.progress` stream. The clone runs on the Daemon until it ends, also when the browser closes. Reply ProjectOpenResult. Errors: bad_url, bad_name, exists, path_not_allowed, not_a_dir, auth_failed, git_failed, cancelled. */
  | { type: "project.clone"; path: string; url: string; name: string; id: string; side?: string }
  /** Stops the running clone `id` (kills git); the partial folder stays. The clone answers `cancelled`. Reply `{}`. */
  | { type: "project.cloneCancel"; path: string; id: string; side?: string }
  /** Lists the Specs of a Project: GitHub Spec issues when the Project uses the GitHub tracker, plus every `.scratch/<feature-slug>/spec.md` in `cwd`. Reply SpecListResult. */
  | { type: "spec.list"; cwd: string }
  /** Reads one Spec of a Project: a `.scratch` spec by its canonical `path`, or a GitHub Spec issue by numeric `id` (exactly one). Reply SpecReadResult. Errors: bad_request, not_found, path_not_allowed, tracker_unavailable, gh_failed. */
  | { type: "spec.read"; cwd: string; path?: string; id?: string }
  /** Closes one open Spec by the tracker's standard: `.scratch` spec by `path` sets `Status: resolved`; GitHub Spec issue by `id` runs `gh issue close`. Reply `{ ok: true }`. Errors: bad_request, not_found, path_not_allowed, tracker_unavailable, gh_failed, fs_error. */
  | { type: "spec.close"; cwd: string; path?: string; id?: string }
  /** Lists the Tickets of a Project: the recognized issue tracker when available, else `.scratch/<feature-slug>/issues/*.md`. Reply TicketsListResult. */
  | { type: "tickets.list"; cwd: string }
  /** Reads one Ticket. `id` is the `TicketSummary.id`. Reply TicketDetailResult. */
  | { type: "tickets.read"; cwd: string; id: string }
  /** Writes a Ticket: claim, close, triage status, a `.scratch` acceptance checkbox or a GitHub issue title and body edit. Reply TicketDetailResult. Errors: bad_request, not_found, path_not_allowed, tracker_unavailable, gh_failed, unsupported_action, fs_error. */
  | { type: "tickets.update"; cwd: string; id: string; action: TicketUpdateAction }
  /** Lists the local HTML Artifacts of a Project: every `.scratch/<feature>/<name>.html` in `cwd`. Reply ArtifactListResult. */
  | { type: "artifact.list"; cwd: string }
  /** Aggregated Work pane list: Specs, Tickets, explicit parent relations, Artifacts summary, tracker state and this Project's Workflow runs, with no bodies. `filter` defaults to `open`; GitHub closed issues are only fetched for `closed` and `all`. `fresh` bypasses the short-lived daemon cache. Reply WorkListResult. Errors: bad_request, path_not_allowed, not_found. */
  | { type: "work.list"; cwd: string; filter?: WorkFilter; fresh?: boolean }
  /** Starts (or reuses) a Workflow run from a Work pane action: validates the target and action, chooses the CLI, creates a TUI Session in `cwd` with the skill prompt delivered after CLI readiness, or opens the existing active run for the same target. Grilling (`grill-with-docs`) is targetless and takes a required `topic`; same-session follow-ups (`publish-notes`, `to-spec`, and `to-tickets` on a linked Grilling chain) address a Grilling run by `target: { kind: "grilling", sessionId }`; `to-tickets` with a Spec target starts a new run, or continues/reuses the active linked chain run in its Session (sending `/to-tickets <ref>` when idle and not yet started, otherwise only opening it). Reply WorkflowActionResult. Errors: bad_request, path_not_allowed, not_found, target_closed, action_unavailable, prompt_delivery_unsupported, tracker_unavailable, gh_failed, session_not_idle, not_running, input_backlog, pty_write_failed, plus the CLI/tmux failures of `tui.create`. Hub only. */
  | { type: "workflow.action"; cwd: string; action: WorkflowInvokeActionId; target?: WorkflowTarget; topic?: string }
  /** Reply `{settings}`. */
  | { type: "settings.get" }
  /** Sets only the fields in `patch`; reply `{settings}`, error `bad_settings` for an invalid value. Broadcasts `settings_changed`. */
  | { type: "settings.set"; patch: SettingsPatch }
  /** Provider apply (ADR-0049) preview: parse and validate the uploaded CLI provider files (no target path, never writes) and reply ProviderApplyPreviewResult with a summary and a redacted field-level diff. `hub` route; an authenticated Remote browser may send it. Errors: bad_request, too_large, bad_provider, target_invalid. */
  | { type: "provider.preview"; input: ProviderApplyInput }
  /** Provider apply (ADR-0049): re-parse and validate `input` like `provider.preview`, then write only the Hub user-level CLI config for `input.cli` (same-directory timestamp backup, temp file + atomic replace, 0600; unchanged input writes and backs up nothing). Reply ProviderApplyResult. `hub` route, never forwarded to a Side. Errors: bad_request, too_large, bad_provider, target_invalid, write_failed. */
  | { type: "provider.apply"; input: ProviderApplyInput }
  /** Sets one Project's entry of `projects.overrides` (`side`: its Side id, `cwd`: its own folder) and keeps every other entry, so two browsers saving different Projects both persist. `overrides` replaces that Project's entry; `null` or an empty object removes it. Same checks as the whole-map patch. Reply SettingsResult, error `bad_settings`; broadcasts `settings_changed`. A daemon that replies `projectPatch` has it; an older one answers `unknown_type`. */
  | { type: "settings.project"; side: string; cwd: string; overrides: ProjectOverrides | null }
  /** GH-622 "I'll be back": upserts the Back mark of an assistant reply. A new mark makes the daemon send the brief turn at once. `remindMs` (a whole number, BACK_REMIND_MIN_MS..BACK_REMIND_MAX_MS) sets the reminder `now + remindMs` on the daemon's clock and re-arms a fired one (Snooze); `null` removes it (Dismiss). Reply `{}`; broadcasts `settings_changed`. Errors bad_request, unknown_session, too_many_marks, back_unsupported (a Side). */
  | { type: "jira.token"; token: string | null; project?: ProjectRef }
  /** Saves a named Claude token (from `claude setup-token`) in secrets.json; write-only, at most 20. Reply SettingsResult; broadcasts `settings_changed`. Error `bad_settings`. Hub only. */
  | { type: "claude.account.add"; name: string; token: string }
  /** Removes a token account; when it was the active one the account falls back to Default. Reply SettingsResult; broadcasts `settings_changed`. Hub only. */
  | { type: "claude.account.remove"; id: string }
  /** Checks a token account with one minimal CLI turn (Haiku, no tools) in a throwaway CLI config; never changes the active account or any session. Reply {} on success; errors claude_auth (token refused: invalid, expired, revoked), claude_test_failed (network, timeout, other; message = the CLI's one-line reason), bad_settings (unknown id, cloud provider env). Hub only. */
  | { type: "claude.account.test"; id: string }
  /** Saves a named Codex API key account (injected as CODEX_API_KEY for Codex Sessions of the account) in secrets.json; write-only, at most 20. Reply SettingsResult; broadcasts `settings_changed`. Hub only. */
  | { type: "codex.account.add"; name: string; token: string }
  /** Removes a Codex API key account; when it was the active one the account falls back to Default. Reply SettingsResult; broadcasts `settings_changed`. Hub only. */
  | { type: "codex.account.remove"; id: string }
  /** Checks a saved Codex API key account with one minimal ephemeral one-shot `codex exec` call (read-only sandbox, no rollout/session) in a throwaway CODEX_HOME with that key as CODEX_API_KEY; never changes the active account, project overrides or any session. Reply {} on success; errors codex_auth (key refused), codex_test_failed (network, timeout, other; message = the CLI's one-line reason), codex_missing (Codex CLI not installed), bad_settings (unknown id, missing key). Hub only. */
  | { type: "codex.account.test"; id: string }
  /** Test connection with the saved Jira settings and token (with `project`: the Jira settings that Project's overrides replace, and the token of their URL's origin). Reply `{user}` (display name); errors jira_not_configured, jira_auth, jira_unreachable, jira_failed. */
  | { type: "jira.test"; project?: ProjectRef }
  /** Ticket tab: no `text` = the Ticket filter's tickets (`settings.jira.jql`, default my open ones; 20); a key or ticket URL = that ticket; other text = summary search (inside the Ticket filter when set). `project`: as `jira.test`. Reply JiraSearchResult; errors as `jira.test`. */
  | { type: "jira.search"; text?: string; project?: ProjectRef }
  /** Performance data of this daemon; reply PerfReport. */
  | { type: "perf.report" }
  /** First-send timings of this browser: ms since send pressed, per mark; reply {}. Ignored while the monitor is off. */
  | { type: "perf.client"; marks: Partial<Record<PerfClientMark, number>> }
  /** Empties the performance store; reply {}. */
  | { type: "perf.clear" }
  /** Sets the SDK custom title (the terminal CLI shows it too). Needs a transcript: a session with no prompt yet has none. */
  | { type: "fs.list"; path?: string }
  /**
   * Starts a side (WSL distro, Docker container); replies when it is ready, `side_failed` with the next step for the user otherwise.
   * `setup`: `never` runs only a build that is installed (none: `side_failed`, the side stays `off`), `needed` (default) installs it
   * first when this build is not installed, `force` installs it again.
   */
  | { type: "side.start"; side: string; setup?: SideSetup }
  /** `error` row with a `mismatch` (remote older), or a ready Side whose Hub an attach started: runs `agent-deck update` there; this Hub attaches again afterwards. */
  | { type: "side.updateRemote"; side: string }
  /** Read-only look at a side (nothing is installed or started; the hub answers it, a side never sees it): reply `SideCheck`, error `unknown_side`. */
  | { type: "side.check"; side: string }
  /** Lightweight status of the configured sides (this Hub first as `local`): reply `SideListResult`. */
  | { type: "side.list" }
  /** Remove a Configured Side from this Hub: clears saved, attached, runtime connections and cache; the Side's daemon, sessions, projects and data stay. Labels and project overrides stay. Reply `{}`; error `unknown_side`. */
  | { type: "side.remove"; side: string }
  /** Settings only (ADR-0048): discover Side candidates (WSL distros on a Windows Hub, running Linux Docker containers, ssh config hosts with Include) and run the read-only Side handshake on each. Reply `SideDiscoveryResult`; handshake failures, Self and duplicate-fingerprint candidates are already filtered / merged. Nothing is installed, started or written on any machine. */
  | { type: "side.discover" }
  /** Add SSH host: writes a `Host` block for `ssh user@host -p N [-i key] [-J jump]` to the ssh config (alias defaults to the host name). Reply `SshAddResult`; error `bad_request` with the reason (bad command, alias exists, no ssh). Broadcasts nothing: the list is read again. */
  | { type: "ssh.add"; command: string; alias?: string }
  /** "Start with Agent Deck" (`start`: the hub starts the side with itself) and "Update automatically" (`update`) of a side; reply `{}`; error `unknown_side`, `bad_request`. */
  | { type: "side.prefs"; side: string; start?: boolean; update?: boolean }
  | { type: "fs.search"; cwd: string; query: string }
  /** Find in files: git grep over the cwd's files, one reply FsGrepResult. A new one on the connection cancels the running one; a blank query only cancels. `includeIgnored` undefined: false in a git repository, true elsewhere. */
  | { type: "fs.grep"; cwd: string; query: string; regex?: boolean; globs?: string; includeIgnored?: boolean }
  /** Replace in files: rewrites the listed match lines of files under `cwd`. `dryRun`: nothing is written, the reply has each line's new text. Apply: `mtime`/`size` from the dry run are required; a file that differs is skipped `changed`. */
  | { type: "fs.replace"; cwd: string; query: string; regex?: boolean; replace: string; dryRun?: boolean; files: { path: string; lines: number[]; mtime?: number; size?: number }[] }
  /** Undo of one applied replace (`FsReplaceResult.undoId`); `unsaved`: relative paths left alone (unsaved editor tabs). */
  | { type: "fs.replaceUndo"; cwd: string; id: string; unsaved?: string[] }
  /** Content search: streams `sessions.search.result`, then the reply SessionsSearchResult. A new search on the connection cancels the running one; a query under MIN_SEARCH_CHARS only cancels. */
  | { type: "sessions.search"; query: string; cwd?: string }
  /** Liveness probe: answered with `{}` by the daemon itself (never routed to a side). The page sends it after waking to find a zombie socket. */
  /** `note`: why the page's previous socket went down (close code, probe timeout), sent once after a reconnect; the daemon logs it. */
  | { type: "ping"; note?: string }
  /** The daemon's VAPID public key, for `PushManager.subscribe()`. */
  | { type: "push.key" }
  | { type: "push.subscribe"; subscription: WebPushSubscription }
  /**
   * The session this tab shows while focused and visible (none otherwise); pushes for it are suppressed.
   * `covered` (GH-158): the sessions this page shows in-app notification cards for (in-app on, page focused and visible); no push or desktop notification for them either. Absent otherwise; an empty array is a page with in-app on and no listed session.
   */
  | { type: "push.focus"; sessionId?: string; covered?: string[] }
  /** Opens a file or folder (absolute, inside the roots; `cwd` is the session folder, also inside) in the OS file manager (`reveal`), the default app (`default`, files only) or a detected editor. Only a Host-local browser may ask; the app starts on the daemon machine. A WSL Side opens the app there; an SSH Side validates the path there and opens it in the Hub machine's VS Code, Cursor, OpenIDEA or Winc through Remote-SSH (`--remote ssh-remote+<alias>`, `ssh://<alias>/<folder>`, or the editor's SSH CLI; no reveal, default app, custom editor or IntelliJ IDEA). A Docker Side: `side_unsupported`. A Remote browser is refused with `not_local`; it opens its own VS Code, Cursor or OpenIDEA via the `vscode://` / `cursor://` / `openidea://` URI scheme. Reply `{}`. Other errors: `bad_request`, `cwd_not_allowed`, `path_not_allowed`, `not_found`, `not_local`, `editor_missing`, `open_failed`. */
  | { type: "fs.openExternal"; path: string; cwd: string; with: "reveal" | "default" | EditorId | "custom" }
  /** Hub to Side only: resolves `fs.openExternal`'s target to its canonical path, session root and folder kind after the Side's roots check (for an SSH Side, whose editor runs on the Hub machine). Reply FsOpenExternalTargetResult; errors as `fs.openExternal` (without `open_failed`). */
  | { type: "fs.openExternalTarget"; path: string; cwd: string }
  /** Text files only; `mtime` (ms) identifies the disk version. */
  | { type: "fs.read"; path: string }
  /** A file or folder outside the allowlisted roots (GH-1112). Without `grant`: what it is (`inside`: no grant needed; `granted`; `ask`: needs the user's confirm). With `grant` (files only): grants read-only access (`fs.read`, `fs.watch`) for the daemon's lifetime, to browsers on the daemon machine. Errors: `bad_request`, `path_not_allowed` (UNC or device path), `not_local` (browser not on the daemon machine, for any path outside the roots), `not_found`, `not_a_file`. Reply FsOutsideResult. */
  | { type: "fs.outside"; path: string; grant?: true }
  /** Image, SVG, video or audio file (extension allowlist): a URL that serves its bytes to this connection. */
  /** Image, SVG, video or audio file (extension allowlist): a URL that serves its bytes to this connection. With `hash` (and `cwd`): the file at that commit, `path` relative to the repository top as in git.fileAt, at most 32 MiB (a gitlink path: `bad_request` "Submodule: open its repository"; `exact` applies with `hash` only). A side's file or commit is served by the hub (bytes read with media.read). `sessionId`: a file outside the roots is served too when it lies in that session's uploads folder or Claude scratchpad (markdown images). */
  | { type: "fs.media"; path: string; cwd?: string; hash?: string; exact?: true; sessionId?: string }
  /** Bytes of a media file, or of the file at a commit (`cwd` + `hash`, as fs.media): `length` at most 1 MiB, 0 for only size, mtime and type. The hub reads a side's media with it for GET /media. `nonce` (Hub to Side only): a piece behind a media nonce this connection issued (e.g. `tui.image` / `tui.transcriptMedia`). Reply MediaReadResult. */
  | { type: "media.read"; path?: string; nonce?: string; cwd?: string; hash?: string; offset: number; length: number; exact?: true; sessionId?: string }
  /** Bytes of a preview file (the page or a supporting file `key`) of a nonce this connection got from artifact.preview; `length` at most 1 MiB, 0 for only size and mtime. Hub to side only: from a browser, `bad_request`. The side checks the file with the rules of /artifact on every piece. Reply MediaReadResult; errors `unknown_nonce`, `not_found`. */
  | { type: "preview.read"; nonce: string; key: string; offset: number; length: number }
  /** Overwrites an existing file. Fails with `conflict` when `baseMtime` is given and the disk version differs, and `too_large` when the content is larger than 32 MiB. */
  | { type: "fs.write"; path: string; content: string; baseMtime?: number }
  /** Local history of a file (`path` must be inside the roots, else `path_not_allowed`). Reply HistoryListResult, newest first. */
  | { type: "history.list"; path: string }
  /** Content of one entry (`not_found` for an unknown id). Reply `{ content }`. */
  | { type: "history.read"; path: string; id: string }
  /** Snapshots the current content (reason `restore`), then writes the entry's content like fs.write (`conflict` when `baseMtime` differs). Reply `{ mtime }`. */
  | { type: "history.restore"; path: string; id: string; baseMtime?: number }
  /** `label`: 1..100 characters, no control characters. Reply `{}`. */
  | { type: "history.rename"; path: string; id: string; label: string }
  | { type: "history.delete"; path: string; id: string }
  /** A named entry of the file on disk (no merge, no dedupe; `too_large` over 256 KB). Reply `{ entry }`. */
  | { type: "history.create"; path: string; label: string }
  /** New empty file, or folder with `dir` (one level: the parent must exist). Fails `exists`, `bad_name`, `path_not_allowed`. Reply FsPathResult. */
  | { type: "fs.create"; path: string; dir?: boolean }
  /**
   * New name in the same folder (`name`: one path segment). A link is renamed, never followed. Fails `exists`, `bad_name`, `not_found`, `root_protected`, `in_use`. Reply FsPathResult.
   * GH-555: `dir` moves it into that folder (an existing folder in the roots; `into_itself` when `dir` is `path` or below it). `replace`: an existing target is replaced (a file: Local history entry `paste`; a folder: the whole folder).
   */
  | { type: "fs.rename"; path: string; name: string; dir?: string; replace?: boolean }
  /** GH-555: every file, folder and link below `path` (`path` itself first, `rel` ""); links are never followed. Fails `not_found`, `path_not_allowed`, `too_many` (> TRANSFER_MAX_ENTRIES), `too_large` (> TRANSFER_MAX_BYTES). Reply FsWalkResult. */
  | { type: "fs.walk"; path: string }
  /** GH-555: copies one file or link to `to` (same Daemon; `to` must not exist: `exists`; a folder: `not_a_file`). Reply FsPathResult. */
  | { type: "fs.copy"; from: string; to: string }
  /** GH-555: `length` bytes (at most CHUNK_BYTES, else `bad_request`) of a file from `offset`. Fails `not_a_file`. Reply FsChunkResult. */
  | { type: "fs.readChunk"; path: string; offset: number; length: number }
  /** GH-555: `data` (base64) at `offset`. Offset 0 creates the file exclusively (`exists`); later pieces need the file to have exactly `offset` bytes (`conflict`). `mode`: permission bits. Reply `{ size }`. */
  | { type: "fs.writeChunk"; path: string; offset: number; data: string; mode?: number }
  /** Deletes for good (no trash): a file, a link (never its target) or a folder with everything in it. `dryRun`: only counts. Fails `not_found`, `root_protected`, `in_use`. Reply FsDeleteResult. */
  | { type: "fs.delete"; path: string; dryRun?: boolean }
  /** Copy of a file next to it, named "<name> copy<.ext>", "<name> copy 2<.ext>", ... Files only (`not_a_file`), at most 512 MiB (`too_large`). Reply FsPathResult. */
  | { type: "fs.duplicate"; path: string }
  /** Replaces this connection's watched files; each change on disk sends `fs.changed`. */
  | { type: "fs.watch"; paths: string[] }
  /** Starts the user's shell in a PTY in `cwd` (inside the roots of the owning machine). It runs until closed or its shell exits, across reconnects.
   *  `login`: `true` (the legacy Claude login, sent by older clients and kept for older daemons) or a CLI id whose
   *  adapter runs its dedicated login terminal. `side`: the explicit owning Side or `local` (ADR-0048); absent routes by `cwd`'s folder. */
  | { type: "terminal.create"; cwd: string; cols: number; rows: number; login?: true | CliName; side?: string }
  /** The terminals running in `cwd` on `side` (absent: routed by folder), oldest first. */
  | { type: "terminal.list"; cwd: string; side?: string }
  /** Replies the scrollback, then streams `terminal.output` to this connection. Attaching again is a no-op for the stream.
   *  `side`: the explicit owning Side or `local` (ADR-0048); absent routes by the terminal's learned owner. */
  | { type: "terminal.attach"; terminalId: string; side?: string }
  /** Stops streaming that terminal to this connection; it keeps running. `side`: the explicit owning Side or `local`. */
  | { type: "terminal.detach"; terminalId: string; side?: string }
  | { type: "terminal.input"; terminalId: string; data: string; side?: string }
  | { type: "terminal.resize"; terminalId: string; cols: number; rows: number; side?: string }
  /** Kills the shell. `side`: the explicit owning Side or `local`. */
  | { type: "terminal.close"; terminalId: string; side?: string }
  /**
   * Filesystem tab and HOME Terminal (ADR 0015): whole-machine for a Host-local browser, else the Side's roots only.
   * Every `machine.*` message names its Side explicitly (`side`) and never falls back to path routing; the Hub-to-Side
   * resolvers (`machine.openExternalTarget`) are answered by the daemon that receives them.
   */
  | { type: "machine.info" }
  /** List one directory. `path: null` lists the top level (whole-machine `/`, or the synthetic Roots list remotely). */
  | { type: "machine.list"; path?: string | null }
  | { type: "machine.read"; path: string }
  | { type: "machine.write"; path: string; content: string; baseMtime?: number }
  | { type: "machine.create"; path: string; dir?: boolean }
  /** New name in the same folder or move into `dir`; refuses `/`, mount points and their ancestors, and `in_use` paths. */
  | { type: "machine.rename"; path: string; name: string; dir?: string; replace?: boolean }
  | { type: "machine.copy"; from: string; to: string; toSide?: string }
  | { type: "machine.walk"; path: string }
  | { type: "machine.readChunk"; path: string; offset: number; length: number }
  | { type: "machine.writeChunk"; path: string; offset: number; data: string; mode?: number }
  | { type: "machine.delete"; path: string; dryRun?: boolean }
  | { type: "machine.duplicate"; path: string }
  /** Opens a file or folder in the Filesystem tab (machine policy: whole machine for a Host-local browser, else the Side's roots) in the OS file manager (`reveal`), the default app (`default`, files only) or a detected editor. Only a Host-local browser may ask (`not_local` for a Remote browser, which opens its own VS Code, Cursor or OpenIDEA). Local and WSL Sides open the app there; an SSH Side validates the path there and opens it in the Hub machine's VS Code, Cursor, OpenIDEA or Winc through Remote-SSH (`code`/`cursor`/`openidea`/`winc`); Docker: `side_unsupported`. Reply `{}`; errors as `fs.openExternal`. */
  | { type: "machine.openExternal"; path: string; with: "reveal" | "default" | EditorId | "custom" }
  /** Hub to Side only: resolves `machine.openExternal`'s target under the connection's machine policy. Reply MachineOpenExternalTargetResult; errors as `machine.read`. */
  | { type: "machine.openExternalTarget"; path: string }
  /** Lists Data sources of the target (this Hub or a Side) for the Databases page (Machine and Projects; ADR-0048). Absent or `side: "local"` is this Hub; `side: <sideId>` asks that Side (and fails `unknown_side` / `side_not_ready` when it cannot answer). Never returns passwords; `endpoints` and `tailscale` are always the Hub's. Reply DatabasesListResult. */
  | { type: "databases.list" }
  /** Describes how to connect to one Data source of the target and allocates a Hub Data endpoint on demand (for a Side source the Hub relays bytes through the Side pipe). Never returns a password unless explicitly requested. Reply DataSourceDescriptorResult; errors unknown_source, source_unreachable, tailscale_disabled, endpoint_allocation_failed, port_range_exhausted, unknown_side, side_not_ready. */
  | { type: "databases.connection"; sourceKey: string; includePassword?: boolean }
  /** Removes a Hub Data endpoint mapping for the target's source and permanently retires its port; never touches the underlying service, a Side source or Project files. Reply DatabaseForgetResult; errors unknown_source, endpoint_allocation_failed, unknown_side, side_not_ready. */
  | { type: "databases.forget"; sourceKey: string }
  /** Bounded search inside an explicitly selected directory (never `/`, never across nested mount points or links). */
  | { type: "machine.search"; cwd: string; query: string }
  | { type: "machine.grep"; cwd: string; query: string; regex?: boolean; globs?: string; includeIgnored?: boolean }
  /** Dry run, apply and undo of a batch replace inside an explicitly selected directory (never `/`). */
  | { type: "machine.replace"; cwd: string; query?: string; replace?: string; regex?: boolean; dryRun?: boolean; files?: { path: string; lines: number[]; mtime?: number; size?: number }[] }
  | { type: "machine.replaceUndo"; cwd: string; id: string; unsaved?: string[] }
  /** HOME Terminal: the per-Side shared `home` group of Shell Terminals (cwd = that Side's HOME). */
  | { type: "machine.terminal.list" }
  | { type: "machine.terminal.create"; cols: number; rows: number }
  | { type: "machine.terminal.attach"; terminalId: string }
  | { type: "machine.terminal.detach"; terminalId: string }
  | { type: "machine.terminal.input"; terminalId: string; data: string }
  | { type: "machine.terminal.resize"; terminalId: string; cols: number; rows: number }
  | { type: "machine.terminal.close"; terminalId: string }
  /** TUI Session mode (docs/architecture/sessions.md): creates a tmux-hosted CLI TUI session in `cwd` (an allowlisted
   * root of the owning daemon: the Hub or the Side that owns `cwd`; ADR-0048). `name`: the session's label; `resume`: "new" (a fresh CLI Session ID) or omitted; "last" is
   * `bad_request` until a per-project resume choice exists. `resumeSessionId`: resume that existing transcript into the
   * new TUI Session (the Resume action of an exited external terminal conversation), refused while another live CLI holds
   * it (`session_running`), when another TUI Session owns it (`session_owned`), when the conversation was deleted
   * (`session_deleted`) or when no transcript exists (`no_transcript`). A resumed conversation's title is derived from its
   * own transcript (read-only); only `tui.rename` marks a title as user-set. A concurrent lifecycle action on the same
   * source is `busy`.
   * The daemon allocates a Session ID and tmux session `adeck_<sessionId>`, starts the CLI in it, and replies
   * TuiCreateResult (`terminalId` is `tui:<sessionId>`).
   * Errors: `claude_missing` (the Claude CLI is not installed), `tmux_missing` (tmux is not installed), `port_in_use` (its
   * tmux socket is taken), `cwd_not_allowed` (outside the roots or gone), `bad_request` (resume "last" or a malformed
   * resumeSessionId), `no_transcript`, `session_running`, `session_owned`, `session_deleted`, `tmux_failed` (any other tmux
   * failure; its message is the user's). */
  | { type: "tui.create"; name: string; cwd: string; /** Which CLI adapter runs the new Session; omitted = the resolved default (Project `cli` override, else `sessions.defaultCli`, else `claude`). */ cli?: CliName; resume?: "new" | "last"; resumeSessionId?: string; /** Optional initial prompt written to the terminal (plus Enter) only after the CLI is ready; never during a startup/trust/login dialog. Errors: `prompt_delivery_unsupported` for a CLI without a startup readiness signal (Codex). */ prompt?: string }
  /** Attachs this connection to the TUI session's Attach PTY (DESIGN §6.2): the daemon registers a listener, captures the
   * pane's current screen and geometry, then sends `tui.attach.result` (its own message shape, with this request's `reqId`);
   * output produced during the capture is released after that reply, and live `terminal.output` frames (base64) follow on
   * the same socket. Multiple attachments are allowed (R2); attaching again from the same connection replaces that
   * connection's listener. `already_attached` is reserved and never sent: it must not become a reattach failure. Input and
   * size arrive as `terminal.input` / `terminal.resize` for the `tui:` terminal id; every size change is fanned out to all
   * attached views as `terminal.geometry`. Errors: `session_not_found`. */
  | { type: "tui.attach"; sessionId: string }
  /** Stops streaming that TUI session to this connection; the session keeps running in tmux (DESIGN §6.2, C3). Reply `{}`
   * (idempotent: no `session_not_found` for a session this connection was not attached to). */
  | { type: "tui.detach"; sessionId: string }
  /** Restarts an exited TUI Session in a new tmux session under the same Session ID (DESIGN §5): its reconciled Claude
   * Session ID is resumed (transcript reality, not the stale metadata), or `fresh: true` starts a new conversation
   * (`fresh` is an API capability only; the web UI has no action for it). `sessionId` is the Session ID (same record,
   * same row, same terminalId). Only an exited session restarts. The web re-attaches on the `tui.state` running frame.
   * A Missing-cwd Session needs the explicit target directory `cwd`: it must exist as a directory inside the allowlisted
   * roots; after a successful start the record's `cwd` becomes that directory (the session then belongs to its group and
   * later restarts need no target). A normal-cwd session keeps its recorded cwd (the optional `cwd` is ignored).
   * Errors: `session_not_found`, `not_exited` (it is running), `no_transcript`, `session_running` (an external CLI holds
   * the conversation while moving it), `bad_request`, `tmux_missing`, `claude_missing`, `cwd_not_allowed` (missing cwd
   * with no valid target directory), `tmux_failed`. Reply TuiRestartResult. */
  | { type: "tui.restart"; sessionId: string; fresh?: boolean; /** Missing-cwd Session only: target directory D (existing, inside the roots). */ cwd?: string }
  /** Closes a running TUI Session (R1/R15): kills its tmux session, stops its runtime and keeps the record/row as `exited`
   * (the exit code when known). The Claude Code Transcript is untouched (C5), and an exited session stays restartable
   * (`tui.restart`). Distinct from `tui.delete`, which removes the record. Errors: `session_not_found`, `not_running` (the
   * session already exited), `tmux_failed` (the tmux kill failed; it keeps running). Reply TuiCloseResult. Broadcasts
   * `tui.state` with `exited` and `sessions.changed`. */
  | { type: "tui.close"; sessionId: string }
  /** Renames a TUI Session (R1/R13/R15): `name` is 1..200 characters of a user title, which wins over any title later derived
   * from the Transcript (adoption never overrides a user title, not even after a `/clear`). Persisted in the registry.
   * Errors: `session_not_found`, `bad_name` (empty or over 200 characters). Reply `{}`. Broadcasts `sessions.changed`. */
  | { type: "tui.rename"; sessionId: string; name: string }
  /** Starts a session-level Handoff (ADR-0055): writes a Handoff document via the `handoff` skill in `sessionId` (the source Session), then hands it to the chosen receiving Session. With `filePath` it skips the source step and delivers that existing document from `<source cwd>/.scratch/handoff/`. Non-idempotent by design; no target lock. Reply HandoffStartResult. Errors: not_running, session_not_idle, not_found, bad_request, path_not_allowed. */
  | { type: "tui.handoff"; sessionId: string; focus?: string; target: HandoffTarget; filePath?: string }
  /** Lists this source Session's in-memory Handoff tracks plus receiving candidates and existing Handoff documents on disk. Reply HandoffListResult. */
  | { type: "tui.handoffs"; sessionId: string }
  /** Manually delivers a tracked Handoff document to its target now (skips compaction wait). Reply HandoffStartResult. */
  | { type: "tui.handoffDeliver"; sessionId: string; handoffId: string }
  /** Re-sends the source `/handoff` prompt on the source Session (for a track whose source prompt never ran or failed to write a document). Reply HandoffStartResult. */
  | { type: "tui.handoffRetry"; sessionId: string; handoffId: string }
  | { type: "tui.handoffDismiss"; sessionId: string; handoffId: string }
  /** Deletes a session for good (R15, ADR-0034): a TUI Session is closed/killed even while running, then its record, its
   * settings file and its FIFO are removed; an external terminal conversation has no record and is only hidden. In both
   * cases the CLI conversation ids are dismissed: the single list omits them and `tui.create resumeSessionId` refuses them
   * (`session_deleted`) until the CLI's own cleanup removes the transcript. The transcript is never touched (C5: read-only).
   * Attached tabs are detached. Errors: `session_not_found`, `delete_failed` (the tmux kill failed; the record stays).
   * Reply `{}`. Broadcasts `sessions.changed` with `deleted`. */
  | { type: "tui.delete"; sessionId: string }
  /** Reads the transcript of a terminal conversation (a TUI Session ID, or an external terminal conversation's session
   *  id with `cwd`): the read-only Transcript panel pages through its parts with `before` / `anchor` / `after` and
   *  `limit` (at most one cursor parameter). `anchor` starts a page at that prompt anchor's Turn; `after` continues
   *  forward from the opaque `newer` cursor of an earlier page. Reply TuiTranscriptResult. Errors: `session_not_found`,
   *  `cwd_not_allowed`, `no_transcript`, `bad_request`. */
  | { type: "tui.transcript"; sessionId: string; cwd?: string; before?: string; anchor?: string; after?: string; limit?: number }
  /** The light full-session list of user prompts (`PromptAnchor`) for the Turn navigator, read from the same reader
   *  cache as `tui.transcript` (no extra scan). `known` is the client's previous prefix cursor; the reply is a reset
   *  (all prompts) or a small delta (updated tail + appended prompts). Reply TuiTranscriptPromptsResult. Errors:
   *  `session_not_found`, `cwd_not_allowed`, `bad_request`. */
  | { type: "tui.transcriptPrompts"; sessionId: string; cwd?: string; known?: PromptIndexCursor }
  /** The newest context window usage of one TUI Session's conversation, read from the adapter's transcript reader cache
   *  without sending transcript parts (`cwd` addresses an external terminal conversation, like `tui.transcript`).
   *  Reply TuiContextResult. Errors: `session_not_found` (unknown session, or external without `cwd`). */
  | { type: "tui.context"; sessionId: string; cwd?: string }
  /** The pasted image of one `[Image #N]` placeholder of a TUI Session's terminal: the Claude CLI's own paste file of this
   *  session and N (`<tmp>/claude-<uid>/<cwd slug>/<Claude Session ID>/images/<N>.<ext>`), for Codex the validated
   *  `codex-clipboard-*` temp file named by the rollout's `<image name=[Image #N] path=...>` wrapper (or before the
   *  rollout exists, the uploaded file pending for this prompt's marker), or for Pi the uploaded file recorded under N
   *  in the Session's uploads folder, served through `/media`. `occurrence` (optional,
   *  0-based) selects which `[Image #N]` marker of the conversation (in turn order) is meant; absent picks the latest
   *  (older clients). Reply TuiImageResult. Errors: `session_not_found`, `not_found`, `bad_request` (n/occurrence invalid). */
  | { type: "tui.image"; sessionId: string; n: number; occurrence?: number }
  /** Attaches an uploaded image (the `fs.upload` path of this Session) to the running CLI prompt: the CLI adapter
   *  validates the file and formats the reference (Claude bracketed-pastes the path so its paste handler attaches it as
   *  `[Image #N]`; Codex shell-quotes the path; Pi writes an `[Image #N]` marker mapped to the file), then the daemon
   *  writes it to the session's terminal input. `path` must be a file inside this Session's
   *  own uploads folder (C9 allowlist). A failed or unsupported attachment writes nothing, so the prompt text is
   *  unchanged. Reply `{}`. Errors: `session_not_found`,
   *  `bad_request`, `path_not_allowed`, `not_running`, `image_unsupported`, `pty_write_failed`, `input_backlog`. */
  | { type: "tui.imagePaste"; sessionId: string; path: string }
  /** One image payload a `tui.transcript` page left out (`omittedImage` / `omitMedia`): `partId` is the part, `index` the
   *  image's index in `user_text.images` or in a `tool_result`'s output blocks; `cwd` for an external terminal
   *  conversation. The daemon reads the transcript file (never writes it) and serves the bytes through `/media`.
   *  Reply TuiTranscriptMediaResult. Errors: `session_not_found`, `bad_request`, `not_found` (no such image, or not an image). */
  | { type: "tui.transcriptMedia"; sessionId: string; partId: string; index: number; cwd?: string }
  /**
   * Status bar: branch and diff size of `cwd` (a session's cwd, inside the roots).
   * `exact` (every git.* message below and `fs.media` / `media.read` with `hash`): refused with `not_git` "Not a repository top" unless `cwd` is its repository's top (an uninitialised submodule folder would answer for the superproject).
   */
  | { type: "git.status"; cwd: string; exact?: true }
  /** The refs stamp of `cwd`'s repository (as `GitStatus.refs`), from file stats only (no git process, never waits for a graph read). Reply GitRefsResult. */
  | { type: "git.refs"; cwd: string; exact?: true }
  /** Repository list of `cwd`: own repository, nested repositories and submodules found as VS Code finds them (Settings › Git), file system only (no git process). `openFiles`: absolute paths of open editor tabs (at most 50). `fresh`: skip the 10 s cache. Reply GitReposResult. */
  | { type: "git.repos"; cwd: string; openFiles?: string[]; fresh?: true }
  /** Commit graph page: `skip` commits already loaded; `ref` a full ref name (refs/heads/… or refs/remotes/…) or `HEAD`, else all refs; `author`/`text` case-insensitive substrings; `fresh`: skip the daemon's page and branch caches (the Refresh button). Reply GitLogResult. */
  | { type: "git.log"; cwd: string; skip?: number; limit?: number; ref?: string; author?: string; text?: string; fresh?: boolean; exact?: true; /** Timeline (GH-565): `path` relative to the top; only the commits touching that file (`HEAD --follow`, no `ref`, no `branches` in the reply). */ path?: string }
  /** Reply GitCommitResult. */
  | { type: "git.commit"; cwd: string; hash: string; exact?: true }
  /** File text at a commit (`path` relative to the repository top). Same limits and error codes as fs.read (too_large, binary, not_utf8), not_found when absent, `bad_request` "Submodule: open its repository" for a gitlink (submodule) path. Reply `{ content }`. */
  | { type: "git.fileAt"; cwd: string; hash: string; path: string; exact?: true }
  /** Annotate (GH-564): `git blame` of the working-tree file (`path` relative to the repository top), so uncommitted lines come back `null`. Reply GitBlameResult. `too_large` (with `size`) over the editor read limit (2 MiB), `not_found`, `not_a_file`, `cwd_not_allowed`, `bad_request` bad path. */
  | { type: "git.blame"; cwd: string; path: string; exact?: true }
  /** Changes tab git modes: the working tree (staged, unstaged, untracked) against HEAD (`base: "head"`) or against the merge base of HEAD and `ref` (`base: "branch"`; full ref under refs/heads or refs/remotes; omitted: the default branch). Reply GitDiffResult. */
  | { type: "git.diff"; cwd: string; base: "head" | "branch" | "commit"; ref?: string; exact?: true; fresh?: true }
  /** Graph tab Fetch: `git fetch --all` in `cwd`'s repository (Graph tab). Reply GitRemoteResult; `remote` null outside a git work tree. */
  | { type: "git.fetch"; cwd: string; exact?: true; /** Fetch only the default branch's remote with `--prune` (Clean up). */ defaultRemote?: boolean }
  /** Branch menu data (Graph tab): where push/pull go, the exact git argv of each and the local branch's pullRequest entry; `ref` a full refs/heads/ or refs/remotes/ name (remote-tracking refs: merge/rebase data only). Reply GitBranchResult. */
  | { type: "git.branch"; cwd: string; ref: string; exact?: true }
  /** Push `ref` as `git.branch` showed it; `local`: the sha shown; `argv`: the git command shown in the dialog (the daemon runs it only when it computes the same, else `stale`); `lease`: force push with --force-with-lease=<remoteRef>:<lease>. Reply GitRemoteResult. */
  | { type: "git.push"; cwd: string; ref: string; local: string; argv: string[]; lease?: string; /** The remote-tracking hash the dialog showed (`trackingHash`), absent when none; a different one now is `stale`. */ tracking?: string; exact?: true }
  /** Changes tab Commit: commits exactly `paths` (relative to the repository top, as `git.diff` names them; a rename: both sides) with their working-tree content; other index and work-tree entries stay; hooks run. `amend`: rewrites HEAD (no path: its message only). `push`: the reply also carries the push dialog data of HEAD's branch. `project`: project cwd key of the Commit message format override (absent: `cwd`). When the effective format is `conventional`, the daemon validates `message` before committing (`bad_request` with the rule). Reply GitCommitFilesResult. */
  | { type: "git.commitFiles"; cwd: string; paths: string[]; message: string; amend?: boolean; push?: boolean; project?: string; exact?: true }
  /** Changes tab Rollback, step 1 (GH-558): what a rollback of `paths` (as `git.commitFiles`) would do and the token it needs. Reply GitRollbackPreviewResult. */
  | { type: "git.rollbackPreview"; cwd: string; paths: string[]; exact?: true }
  /** Changes tab Rollback, step 2: `paths` back to HEAD in the work tree and the index; `token` from the preview (changed since: `stale`); `deleteAdded`: also delete added (new) files, else they stay untracked. Reply GitRollbackResult. */
  | { type: "git.rollback"; cwd: string; paths: string[]; token: string; deleteAdded?: boolean; exact?: true }
  /** Changes tab hunk Rollback: undoes one hunk of the diff of `path` in the work tree only. `hunk.lines`: unified-diff lines (" x", "-x", "+x", "\\ No newline at end of file"); `newStart`: unified convention. The text no longer matching: `stale`. Reply GitRollbackResult. */
  | { type: "git.rollbackHunk"; cwd: string; path: string; hunk: { newStart: number; lines: string[] }; exact?: true }
  /** Branch menu Merge: `git merge --no-edit <ref>` into HEAD, as `git.branch` showed it (`local`, `headRef`, `headHash` and `argv` are the shown values; a change is `stale`). A conflict is a success whose reply carries `operation`. Reply GitWriteResult. */
  | { type: "git.merge"; cwd: string; ref: string; local: string; headRef: string; headHash: string; argv: string[]; exact?: true }
  /** Branch menu Rebase: `git rebase <ref>` of HEAD, same fields as `git.merge`. Reply GitWriteResult. */
  | { type: "git.rebase"; cwd: string; ref: string; local: string; headRef: string; headHash: string; argv: string[]; exact?: true }
  /** Conflict banner Continue: marks the conflicted files resolved (refused while conflict markers remain), then `<kind> --continue`; kind `conflict` only clears the unmerged entries. `kind` is the operation the banner showed (a different one now is `stale`). Reply GitWriteResult. */
  | { type: "git.continue"; cwd: string; kind: GitOperationKind; exact?: true }
  /** Conflict banner Abort: `<kind> --abort`; kind `conflict`: `git reset --merge`. Reply GitWriteResult. */
  | { type: "git.abort"; cwd: string; kind: GitOperationKind; exact?: true }
  /** Branch menu New branch: `git branch <name> <at|HEAD>`, or with `checkout` `git switch -c <name> [<at>]`. `at`: a full commit hash (absent = HEAD). Tracked local changes that would be overwritten: error code `local_changes`; `smart` stashes them, switches and applies them again (a conflict is a success whose reply carries `operation`). Refused while a merge, rebase or conflict is unfinished. Reply GitWriteResult. */
  | { type: "git.branchCreate"; cwd: string; name: string; at?: string; checkout?: boolean; smart?: boolean; exact?: true }
  /** Graph New Tag: `git tag <name> <hash>`, or `git tag -a -m <message> <name> <hash>` when `message` has text. `hash`: a full commit hash. `argv` must equal `tagCreateArgv(name, hash, message)` (else `stale`). Existing or invalid name: `bad_request`. Allowed during an unfinished operation. Reply GitWriteResult. */
  | { type: "git.tagCreate"; cwd: string; hash: string; name: string; message?: string; sign?: boolean; argv: string[]; exact?: true }
  /** Graph New Tag dialog data: the effective signing config (`tag.gpgSign`, `gpg.format`, `user.signingKey`), no signer is run. Reply GitTagSigningResult. */
  | { type: "git.tagSigning"; cwd: string; exact?: true }
  /** Stops this connection's running signed `git.tagCreate` (it replies `cancelled`, nothing is created). Reply {}. */
  | { type: "git.tagCancel"; cwd: string; exact?: true }
  /** Graph Remove Tag dialog data: the local tag and the configured remotes (no network). Unknown tag: `bad_request`. Reply GitTagResult. */
  | { type: "git.tag"; cwd: string; name: string; exact?: true }
  /** Graph Remove Tag dialog: whether `remote` has the tag (`git ls-remote`, network, credentials never asked). Reply GitTagRemoteResult. */
  | { type: "git.tagRemote"; cwd: string; name: string; remote: string; exact?: true }
  /** Graph Remove Tag: deletes `name` on each of `remotes` (lease on the shown `hash`), then locally. `hash` and every `argv` are what `git.tag`/`git.tagRemote` and the dialog showed (a change is `stale`). A remote failure stops before the local delete. Reply GitWriteResult. */
  | { type: "git.tagDelete"; cwd: string; name: string; hash: string; argv: string[]; remotes?: { remote: string; hash: string; argv: string[] }[]; exact?: true }
  /** Branch menu Checkout: `git switch --no-guess <branch>` for `refs/heads/x`, `git switch --track <ref>` for `refs/remotes/r/b` (a new local branch). Errors, `smart` and the reply as `git.branchCreate`. */
  | { type: "git.checkout"; cwd: string; ref: string; smart?: boolean; exact?: true }
  /** Graph commit menu data (GH-562): what Undo Commit, Revert Commit, Cherry-Pick and Reset Current Branch to Here can do for `hash`, with the exact git argv of each. `hard`: also the files a hard reset would lose (`lose`, `loseCount`, `dirty`). Reply GitCommitMenuResult. */
  | { type: "git.commitMenu"; cwd: string; hash: string; hard?: true; exact?: true }
  /** Commit menu Undo Commit, Revert Commit, Cherry-Pick: run the `argv` `git.commitMenu` showed against the shown HEAD (`headRef`, `headHash`); a change is `stale`. A conflict is a success whose reply carries `operation`. Reply GitWriteResult. */
  | { type: "git.undoCommit" | "git.revert" | "git.cherryPick"; cwd: string; hash: string; headRef: string; headHash: string; argv: string[]; exact?: true }
  /** Graph Edit Commit Message: `argv` = `rewordArgv(mode, hash, message, parent)` as shown, against the shown HEAD (`headRef`, `headHash`); a change is `stale`. A signing commit (`commit.gpgSign`) ends at a short timeout or on `git.rewordCancel` with "signing did not finish". Reply GitWriteResult. */
  | { type: "git.reword"; cwd: string; hash: string; message: string; headRef: string; headHash: string; argv: string[][]; exact?: true }
  /** Aborts this connection's running `git.reword` (also on connection close); the repository is put back as before. */
  | { type: "git.rewordCancel"; cwd: string; exact?: true }
  /** Commit menu Reset Current Branch to Here: `mode` and `argv` as shown; `dirty` (required for `hard`): the `git.commitMenu` fingerprint of the files the reset would lose. Reply GitWriteResult. */
  | { type: "git.reset"; cwd: string; hash: string; mode: "soft" | "mixed" | "hard"; headRef: string; headHash: string; argv: string[]; dirty?: string; exact?: true }
  /** The unfinished git operation of `cwd`'s repository (the Changes tab banner in Session mode, which has no `git.diff`). Reply GitOperationResult. */
  | { type: "git.operation"; cwd: string; exact?: true }
  /** Graph tab stash list of `cwd`'s repository, newest first (at most 500). Reply GitStashListResult. */
  | { type: "git.stashList"; cwd: string; exact?: true }
  /** Stash the local changes (`git stash push`); `includeUntracked`: also untracked files. Nothing to save: `bad_request`. Reply GitWriteResult. */
  | { type: "git.stashPush"; cwd: string; message?: string; includeUntracked?: boolean; exact?: true }
  /** Apply, pop or drop `stash@{index}`; `hash`: the entry's commit as the list showed it (another one there now: `stale`). Apply/pop conflict: a success whose reply carries `operation`. Reply GitWriteResult. */
  | { type: "git.stashApply" | "git.stashPop" | "git.stashDrop"; cwd: string; index: number; hash: string; exact?: true }
  /** Claude writes a commit message for `paths` (GH-559). `project`: the project cwd, the key of `git.commitMessageInstructions`. */
  | { type: "git.commitMessage"; cwd: string; paths: string[]; project?: string; exact?: true }
  /** Stops this connection's running `git.commitMessage` (it replies `cancelled`). `cwd`: that request's `cwd`, routing only (the Side that runs it). */
  | { type: "git.commitMessageCancel"; cwd: string }
  /** Pull `ref` as `git.branch` showed it; `local`: the sha shown; `argv`: the command shown; `strategy`: `ff` (default, fast-forward only), `rebase` (`git pull --rebase`) or `merge` (`git pull --no-rebase --no-edit`). Reply GitRemoteResult. */
  | { type: "git.pull"; cwd: string; ref: string; local: string; argv: string[]; strategy?: "ff" | "rebase" | "merge"; /** The remote-tracking hash the dialog showed (`upstreamHash`), absent when none; a different one now is `stale`. */ tracking?: string; exact?: true }
  /**
 * Creates a worktree in `<repo>/.claude/worktrees/`. `name` only: folder `<name>` on branch `worktree-<name>`; nothing: a generated
   * name. `branch` (GH-447, may contain `/`): a new Created branch, folder = `branch` with `/` → `-`; `base`: its start point (a commit-ish, the Base picker
   * sends a full ref), default the "Worktrees" base rule. `checkout`: an existing branch (`refs/heads/x`, or `refs/remotes/<remote>/x` as a new local
   * `x` tracking it), not marked; no name, branch or base with it. Reply WorktreeCreateResult. Broadcasts `sessions.changed`.
   */
  | { type: "worktree.create"; cwd: string; name?: string; branch?: string; base?: string; checkout?: string }
  /** Local and remote branches for the Create worktree modal (GH-447); `fetch`: `git fetch --prune origin` first. Reply WorktreeBranchesResult. */
  | { type: "worktree.branches"; cwd: string; fetch?: boolean }
  /** A pasted pull request link (GitHub, GitLab, Bitbucket Server) of `cwd`'s origin: the origin branches at its head commit. Reply PullRequestBranchesResult; errors pr_other_repo, pr_not_found, pr_unsupported, git_failed. */
  | { type: "worktree.pr"; cwd: string; url: string }
  /** What removing `path` loses and whether it may be removed; reply WorktreeStatusResult. */
  | { type: "worktree.status"; cwd: string; path: string; /** A Clean up scan or warming read: low git priority, cancelled by `worktree.cancel`. */ scan?: string }
  /** The last preview status of each path, without git (GH-463); `stale: true` when it would be recomputed. Reply WorktreeCachedResult. */
  | { type: "worktree.cached"; cwd: string; paths: string[] }
  /** Cancels the queued and running `worktree.status` requests of `scan` (replied `cancelled`). Reply {}. `cwd`: the scan's `worktree.status` `cwd`, routing only (the Side that runs it). */
  | { type: "worktree.cancel"; cwd: string; scan: string }
  /**
   * `git worktree remove --force` of a linked worktree inside the roots (not main, not locked, not a symlink), then `git branch -D` for a Created branch (git config `branch.<name>.agentDeckCreated`, or legacy `worktree-*`; ADR 0021),
   * `git branch -d` for another one only with `deleteBranch`; `expectSafe`: refused with `stale` unless status is still safe; `expect`: refused with `stale` when the current status has more uncommitted files, commits ahead or ignored files than listed (checked before and after the sessions and terminals close). Transcripts stay.
   * Reply WorktreeRemoveResult. Broadcasts `sessions.changed`.
   */
  | { type: "worktree.remove"; cwd: string; path: string; expectSafe?: boolean; expect?: { uncommitted: number; ahead: number; ignored?: number }; deleteBranch?: boolean }
  // MCP servers dialog: a per-project CLI control query in `cwd`.
  /** Reply McpListResult. */
  | { type: "mcp.list"; cwd: string }
  /** `toggleMcpServer()`: persists for new sessions of the project; reply McpListResult. `scope`: the config file to change when the CLI has more than one (optional for older clients). */
  | { type: "mcp.toggle"; cwd: string; name: string; enabled: boolean; scope?: ConfigScope }
  /** Reply McpListResult. */
  | { type: "mcp.reconnect"; cwd: string; name: string }
  /** Reply McpAuthResult; the CLI then waits for the OAuth redirect on its callback port. `scope`: Pi user/project (optional; older clients omit and the backend finds the server's file). */
  | { type: "mcp.authenticate"; cwd: string; name: string; scope?: ConfigScope }
  /** The redirect URL pasted from a browser that could not reach the CLI's callback port. */
  | { type: "mcp.oauthCallback"; cwd: string; name: string; callbackUrl: string }
  /** HTTP/SSE servers only. `scope`: Pi user/project (optional; older clients omit and the backend finds the server's file). */
  | { type: "mcp.clearAuth"; cwd: string; name: string; scope?: ConfigScope }
  /** Ends a waiting OAuth sign-in flow (cancel, timeout or dialog close) and its process; reply {}. */
  | { type: "mcp.cancelAuth"; cwd: string; name: string }
  /** `claude mcp add --scope <scope>`; running sessions do not get it. Broadcasts `config.changed`. */
  | { type: "mcp.add"; cwd: string; name: string; scope: ConfigScope; config: McpAddConfig }
  /** `claude mcp remove --scope <scope>`; running sessions keep it until restarted. Broadcasts `config.changed`. */
  | { type: "mcp.remove"; cwd: string; name: string; scope: ConfigScope }
  // "Slash commands" dialog: a per-project CLI control query in `cwd`.
  /** `getSkillsDialog()`; reply SkillsResult (empty when the CLI does not support it). */
  | { type: "skills.list"; cwd: string }
  /** `claude edit-skill-overrides --json`, then `reloadSkills()` and a poll until the row shows `state`; reply SkillsSetStateResult. Broadcasts `config.changed`. */
  | { type: "skills.setState"; cwd: string; name: string; state: SkillState; handles?: SkillHandles }
  // Manage Plugins dialog: `claude plugin …` in `cwd`; each write broadcasts `config.changed` (kind plugins).
  /** Reply PluginsListResult. */
  | { type: "plugins.list"; cwd: string }
  /** Reply PluginWriteResult. */
  | { type: "plugins.install"; cwd: string; pluginId: string; scope: ConfigScope }
  /** `scope`: the installed row's (the CLI uninstalls from user scope otherwise). */
  | { type: "plugins.uninstall"; cwd: string; pluginId: string; scope?: PluginScope }
  | { type: "plugins.setEnabled"; cwd: string; pluginId: string; enabled: boolean }
  /** Reply PluginUpdateResult. */
  | { type: "plugins.update"; cwd: string; pluginId: string; scope: PluginScope }
  /** `reloadPlugins()` in every live query; reply ReloadResult. */
  | { type: "plugins.reload"; cwd: string }
  | { type: "marketplace.list"; cwd: string }
  /** `source`: GitHub repo, URL or path. Reply `{}`. */
  | { type: "marketplace.add"; cwd: string; source: string }
  /** Uninstalls its plugins too. Reply PluginWriteResult. */
  | { type: "marketplace.remove"; cwd: string; name: string }
  /** Refreshes its catalog. Reply `{}`. */
  | { type: "marketplace.update"; cwd: string; name: string }
  // Addons: Hub only, never routed to a Side. Each write broadcasts `config.changed` (kind addons, cwd "").
  /** Reply AddonsListResult. Re-reads local-folder addons. */
  | { type: "addons.list" }
  /** Clones (git) or reads (local) and validates; stored with approved [] (state needs_approval). Reply AddonInfo. */
  | { type: "addons.install"; source: AddonSource }
  /** Lists the `addon.json` files of a git repository (clone without checkout, no install). Reply AddonCandidate[]. */
  | { type: "addons.discover"; source: { kind: "git"; url: string; ref?: string } }
  /** git fetch; reply AddonUpdateCheck. */
  | { type: "addons.checkUpdate"; name: string }
  /** Checks out `sha` (the last checkUpdate's latest). Reply AddonInfo. */
  | { type: "addons.update"; name: string; sha: string }
  /** Approves `capabilities` (must equal the declared set) and enables. Reply AddonInfo. */
  | { type: "addons.approve"; name: string; capabilities: string[] }
  | { type: "addons.setEnabled"; name: string; enabled: boolean }
  /** Dev mode of a local-folder addon: the daemon watches the folder while the addon is enabled (`rev` of the AddonInfo changes on an edit). Reply AddonInfo. */
  | { type: "addons.setDev"; name: string; dev: boolean }
  /** Removes the record and, for git, `<config>/addons/<name>/`. Reply `{}`. */
  | { type: "addons.uninstall"; name: string }
  /** `target`: `fence:<lang>` or `tool:<name>`. Reply `{}`. */
  | { type: "addons.pickRenderer"; target: string; name: string }
  // Updates.
  /** Asks the update manifest now (Settings > About, the palette); reply UpdateCheckResult. A newer version also goes out as update_available. */
  | { type: "update.check" }
  /** Installs the available version into the daemon's versions dir; reply UpdateInstallResult. The daemon keeps running. */
  | { type: "update.install" }
  /** Restarts into the installed version once every session is idle (`now`: at once); reply UpdateRestartResult. */
  | { type: "update.restart"; now?: boolean }
  // Daemon lifecycle (Lifecycle command: `agent-deck stop` / `agent-deck restart`).
  /** Asks the daemon to stop gracefully; reply `{}`, then the daemon exits 0. */
  | { type: "daemon.stop" }
  /** Asks a launcher-started daemon to restart gracefully; reply `{}`, then it exits 75 so the launcher starts it again. */
  | { type: "daemon.restart" }
  /** Creates (on) or removes the OS launcher shortcut on the Hub's machine. Reply `{installed}`; errors shortcut_unavailable, shortcut_failed. */
  | { type: "launcher.shortcut"; on: boolean }
);

/** `PushSubscription.toJSON()`. */
export type WebPushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type PushKeyResult = { publicKey: string };
/** Decrypted Web Push payload the service worker shows as a notification. */
export type PushPayload = {
  sessionId: string;
  title: string;
  body: string;
  /** Notification tag; absent: the session ID. A newer notification with the same tag replaces the older one. */
  tag?: string;
  /** No sound or vibration. */
  silent?: boolean;
  /** Only replaces an earlier notification (a request that settled); the desktop fallback shows nothing for it. */
  replace?: boolean;
  /** The Side that owns the session this notification is about (ADR-0048); absent for the Hub's own sessions. */
  side?: string;
};

/** One normalized event applied to a client view (seq-ordered, idempotent). */
export type Event = { type: "event"; sessionId: string; seq: number; part: Part };
/** A part with its position (seq) in the session. */
export type PosPart = { part: Part; pos: number };

export type ServerMessage =
  | { type: "reply"; reqId: string; result: unknown; side?: string }
  /** The first message on every connection: this daemon's persistent identity (`<config dir>/daemon-id`). A side daemon's hello is not relayed by the Hub. */
  | { type: "daemon_hello"; daemonId: string; logEpoch: string }
  /** A watched file changed on disk; `path` as given in `fs.watch`, `mtime` 0 when it was deleted. `side`: the Side that forwarded it (ADR-0048); absent on the Hub's own. */
  | { type: "fs.changed"; path: string; mtime: number; side?: string }
  /** Sent to every connection after a rename, delete, project open or project remove, worktree create or remove, TUI state change: refetch `session.list`; `deleted`: drop that session. `side`: the Side that forwarded it (ADR-0048). */
  | { type: "sessions.changed"; deleted?: string; side?: string }
  /** One session's hits of a running `sessions.search`; `reqId` is the search request's. */
  | ({ type: "sessions.search.result"; reqId: string; side?: string } & SessionSearchHits)
  /** Progress of a running `project.clone` (`reqId` is the clone request's): `line` is git's last progress line, `phase` and `percent` when it names them. At most 5 per second. */
  | { type: "project.clone.progress"; reqId: string; line: string; phase?: string; percent?: number; side?: string }
  /** Output of an attached terminal. `reset: true` marks a paused slow listener: the frame carries `data: ""` and the
   *  daemon stops streaming further frames to that connection until it re-attaches (`tui.attach`) for a fresh screen
   *  snapshot. `side`: the Side that forwarded it (ADR-0048); absent on the Hub's own. */
  | { type: "terminal.output"; terminalId: string; data: string; reset?: true; side?: string }
  /** The terminal's shell exited (or it was closed); sent to every attached connection. The terminal is gone. */
  | { type: "terminal.exit"; terminalId: string; exitCode: number; side?: string }
  /** A TUI terminal's pane geometry changed (another viewer resized the Attach PTY): the live terminal.output frames are
   *  laid out at `cols` x `rows`, so every attached view resizes its terminal grid to match before writing them. */
  | { type: "terminal.geometry"; terminalId: string; cols: number; rows: number; side?: string }
  /** HOME Terminal output: the per-Side `home` Shell Terminal group (`terminalId` is a HOME terminal). */
  | { type: "machine.terminal.output"; terminalId: string; data: string }
  | { type: "machine.terminal.exit"; terminalId: string; exitCode: number }
  | { type: "machine.terminal.geometry"; terminalId: string; cols: number; rows: number }
  /** The reply of tui.attach: `scrollback` is a screen snapshot (or RingBuffer snapshot as base64) laid out at `cols` x
   *  `rows`, followed by this connection's live terminal.output frames (also laid out at `cols` x `rows`). The client
   *  must size its terminal grid to `cols` x `rows` before writing `scrollback`: the snapshot uses absolute rows with
   *  autowrap off and is truncated in any other grid. */
  | { type: "tui.attach.result"; reqId: string; sessionId: string; terminalId: string; scrollback: string; cols: number; rows: number; side?: string }
  /** The TUI session's state (R13). `attached`: this session has subscribers now (overlay badge only); `activity`: latest hook event summary; `hooks`: hook channel health; `hookTrust`: optional first-run hook-trust flag ("pending" when the CLI waits for the user to trust its hooks). `side`: the Side that forwarded it (ADR-0048). */
  | { type: "tui.state"; sessionId: string; state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown"; hookTrust?: "pending"; error?: string; side?: string }
  /** A Permission Card from the PermissionRequest hook: read-only display. `permission.resolved` follows with the outcome. */
  | { type: "permission"; sessionId: string; card: PermissionCard; side?: string }
  /** The outcome of one permission request: `decision` "allow", "deny" or "timeout". Closes the matching card. */
  | { type: "permission.resolved"; sessionId: string; cardId: string; decision: "allow" | "deny" | "timeout"; side?: string }
  /** The session's Transcript file changed on disk (mtime or a new file): a client showing a transcript timeline refetches it (DESIGN section 9). */
  | { type: "transcript.changed"; sessionId: string; side?: string }
  /** To every connection of this daemon after `settings.set`. */
  | { type: "settings_changed"; settings: Settings; jiraToken?: boolean; jiraTokens?: string[]; claudeAccounts?: ClaudeAccountInfo[]; codexAccounts?: CodexAccountInfo[]; side?: string }
  /** On connect: this daemon runs older code than is on disk. `note` says which. */
  | { type: "daemon_stale"; note: string }
  /** GH-518: the Hub's machine slept while a session ran; to every connection when found, the last one again to each new connection. */
  | { type: "daemon_slept"; at: number; gapMs: number }
  /** To every connection after a config write (e.g. `mcp.add`) in `cwd`: an open dialog of that project refreshes (`cwd` "" for addons: Hub-wide). `reloadFailed`: sessions whose plugin reload failed (unused by TUI-only; kept for wire compatibility). */
  | { type: "config.changed"; kind: ConfigKind; cwd: string; reloadFailed?: string[] }
  /** This Project's Workflow runs changed (status, completed, created or deleted): replace the runs shown for `cwd`. */
  | { type: "workflow.runs"; cwd: string; runs: WorkflowRunSummary[] }
  /** A newer agent-deck is in the update manifest: on connect and when a check finds it. */
  | { type: "update_available"; version: string; current: string }
  /** The update under way, to every connection; after an install failure `update_available` is sent again. */
  | ({ type: "update_state" } & UpdateState)
  /** `size`: bytes of the file, on an fs.read refusal (binary, not_utf8, too_large). */
  | { type: "error"; reqId?: string; code: string; message: string; size?: number; side?: string };

/**
 * `installing`: npm runs. `waiting`: the restart waits for `waitingFor` busy sessions (running turn, pending input or running
 * subagent run); "Restart now" would also end `terminals` terminals. `manual`: installed, but the daemon cannot restart itself
 * (systemd or a non-launcher start); `command` is the manual restart command. `restarting`: the daemon exits; the browser reconnects.
 */
export type UpdateState = { phase: "installing" | "restarting" } | { phase: "waiting"; waitingFor: number; terminals: number } | { phase: "manual"; command: string };
/** `latest`: the newer version the daemon offers, none when this one is the latest. */
export type UpdateCheckResult = { current: string; latest?: string };
export type UpdateInstallResult = { installed: string };
/** `waitingFor`: busy sessions; `terminals`: open terminals holding the restart. `manual`: the daemon cannot restart itself and names the command instead. */
export type UpdateRestartResult = { waitingFor: number; terminals?: number; manual?: string };

/** `messageId`: a prompt's transcript uuid, an answer's API message id. `snippet`: at most ~120 chars around the first match, redacted. */
export type SearchHit = { messageId: string; role: "user" | "assistant"; snippet: string };
export type SessionSearchHits = { sessionId: string; cwd: string; title: string; hits: SearchHit[] };
/** `stopped`: why the scan ended before the last transcript: cap of sessions, time or byte budget, or a newer search. */
export type SessionsSearchResult = { scannedFiles: number; scannedBytes: number; ms: number; firstMs?: number; stopped?: "sessions" | "time" | "bytes" | "canceled" };
export const MIN_SEARCH_CHARS = 2;
export const MAX_SEARCH_CHARS = 200;
/** fs.upload: a secret draft token, 32 random bytes as lowercase hex (unused by TUI-only; kept for the upload endpoint). */
export const DRAFT_TOKEN = /^[0-9a-f]{64}$/;
/** fs.upload size cap; the client checks it before reading the file. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export type UploadResult = { path: string };

/** Provider apply (ADR-0049): largest uploaded file accepted by `provider.preview` / `provider.apply` (UTF-8 bytes); bigger input is refused with `too_large`. */
export const MAX_PROVIDER_APPLY_BYTES = 2 * 1024 * 1024;
/** Provider apply: largest total uploaded content and serialized request of one `provider.preview` / `provider.apply` message (UTF-8 bytes); bigger input is refused with `too_large`. */
export const MAX_PROVIDER_APPLY_TOTAL_BYTES = 3 * 1024 * 1024;
/** The CLIs Provider apply supports (ADR-0049). */
export type ProviderApplyCli = "claude" | "codex" | "pi";
/** The uploaded Provider profile files, keyed by role; never a target path. Claude: `settings`; Codex: `config` and optional `catalog`; Pi: `models` and optional `settings`. */
export type ProviderApplyInput =
  | { cli: "claude"; settings: string }
  | { cli: "codex"; config: string; catalog?: string }
  | { cli: "pi"; models: string; settings?: string };
/** One field-level diff entry; `before`/`after` are display values already redacted on the daemon (`***` for credentials). */
export type ProviderApplyDiff = { path: string; change: "add" | "update" | "remove"; before?: string; after?: string; secret?: true };
/** One parsed Provider profile summary entry (already redacted). */
export type ProviderApplySummaryItem = { key: string; value: string; secret?: true };
/** The parsed Provider profile summary: file roles, number of profile fields and redacted field values. */
export type ProviderApplySummary = { cli: ProviderApplyCli; files: string[]; fields: number; items: ProviderApplySummaryItem[] };
/** Reply to `provider.preview`: parsed summary and redacted field-level diff; `changed` is false when the Hub config already matches. */
export type ProviderApplyPreviewResult = { cli: ProviderApplyCli; summary: ProviderApplySummary; diff: ProviderApplyDiff[]; changed: boolean };
/** Reply to `provider.apply`: whether anything was written and the backup file names created in the target directory. */
export type ProviderApplyResult = { cli: ProviderApplyCli; changed: boolean; backups: string[] };

/**
 * WebSocket subprotocols (browsers cannot set headers on a WebSocket): the client offers
 * `[WS_PROTOCOL, TOKEN_PROTOCOL_PREFIX + token]`; the daemon answers with `WS_PROTOCOL`.
 */
export const WS_PROTOCOL = "agent-deck";
export const TOKEN_PROTOCOL_PREFIX = "token.";

/** Reply to `session.ids`. */
export type SessionIdsResult = { ids: string[] };

/** Where a Project's Tickets come from. `none` when neither an issue tracker config nor `.scratch` tickets exist. */
export type TicketSource = "github" | "scratch";
/** A recognized tracker and whether this daemon can use it now. */
export type TrackerState =
  | { kind: "github"; repo?: string; available: boolean; reason?: string }
  | { kind: "local"; available: true }
  | { kind: "none"; available: false };
/** One Spec of a Project: a `.scratch/<feature-slug>/spec.md` file or a GitHub Spec issue. */
export type SpecSummary =
  | { source: "scratch"; slug: string; title: string; path: string; mtime?: number }
  | { source: "github"; id: string; title: string; status: "open" | "closed" };
/** Reply to `spec.list`. `fallback`: the GitHub tracker was unavailable, so `specs` only has local `.scratch` Specs. */
export type SpecListResult = { specs: SpecSummary[]; tracker: TrackerState; fallback: boolean };
export type SpecReadResult = SpecSummary & { markdown: string };
/** One Ticket: a vertical work unit from the tracker or a `.scratch` issue file. */
export type TicketSummary = {
  id: string;
  title: string;
  source: TicketSource;
  /** Raw triage status (`ready-for-agent`, `claimed`, ...) or the tracker state. */
  status: string;
  labels: string[];
  blockers: string[];
  blocked: boolean;
  claimed: boolean;
  completed: boolean;
  /** Open, unblocked and unclaimed: the next ticket to start. */
  frontier: boolean;
  /** `.scratch` feature slug; absent for tracker tickets. */
  feature?: string;
  /** `.scratch` file path; absent for tracker tickets. */
  path?: string;
};
export type TicketAcceptance = { index: number; text: string; checked: boolean };
export type TicketDetail = TicketSummary & { body: string; acceptance: TicketAcceptance[] };
export type TicketsListResult = { tickets: TicketSummary[]; tracker: TrackerState; source: TicketSource; fallback: boolean };
export type TicketDetailResult = { ticket: TicketDetail };
export type TicketUpdateAction =
  | { kind: "claim" }
  | { kind: "close" }
  | { kind: "status"; status: string }
  | { kind: "check"; index: number; checked: boolean }
  /** Edits only the title and body of a GitHub issue (`gh issue edit`); `.scratch` tickets edit through `fs.write`. */
  | { kind: "edit"; title: string; body: string };
/** One local `.scratch` HTML page. The client previews it with `fs.htmlPreview`. */
export type ScratchArtifact = { path: string; title: string; feature: string; mtime?: number };
export type ArtifactListResult = { artifacts: ScratchArtifact[] };

/** Status filter of the Work pane list: `open` hides closed items; `closed` and `all` fetch them. */
export type WorkFilter = "open" | "closed" | "all";
/** Full child-ticket progress of a Spec/map parent, independent of the display filter when the daemon can know it (e.g. closed `.scratch` files, GitHub `subIssuesSummary`). */
export type WorkProgress = { done: number; total: number };
/** One Spec (or GitHub wayfinder map) row of `work.list`, with its open/closed state. `map`: a `wayfinder:map` issue, a parent group that is not a Spec for `spec.list`/`spec.read` (ADR-0035). */
export type WorkSpecSummary =
  | { source: "scratch"; slug: string; title: string; path: string; mtime?: number; status: "open" | "closed"; progress?: WorkProgress }
  | { source: "github"; id: string; title: string; status: "open" | "closed"; map?: true; progress?: WorkProgress };
/** One Ticket row of `work.list`, with its explicit parent Spec key (`github:<id>` or `scratch:<slug>`); absent when unlinked. */
export type WorkTicketSummary = TicketSummary & { parentKey?: string };
/** `work.list` cache key (daemon and client share it); the filter is part of the key. */
export const workListKey = (cwd: string, filter: WorkFilter): string => `${cwd}\0${filter}`;
/** The Project cwd part of a `work.list` cache key. */
export const workListKeyCwd = (key: string): string => {
  const at = key.lastIndexOf("\0");
  return at < 0 ? key : key.slice(0, at);
};
/** Reply to `work.list`: one aggregate, lightweight list (no bodies). */
export type WorkListResult = {
  specs: WorkSpecSummary[];
  tickets: WorkTicketSummary[];
  artifacts: ScratchArtifact[];
  tracker: TrackerState;
  source: TicketSource;
  /** The GitHub tracker was unavailable and only local `.scratch` items were listed. */
  fallback: boolean;
  /** Workflow runs of this Project (all, regardless of the status filter), newest first. Absent from an older daemon. */
  runs?: WorkflowRunSummary[];
};

/**
 * `projects`: added project cwds (project.open, a created session, a deep link), newest activity first, plus display-only
 * fallback entries for Missing-cwd Sessions whose cwd disappeared inside the roots outside any open Project's
 * `.claude/worktrees/<name>` convention (unless that project or an ancestor was removed).
 * `sessions`: only sessions of those projects and of their worktrees inside the roots.
 * `recentProjects`: cwds with sessions that are not added, newest activity first: suggestions for the Open project dialog.
 * Per target (ADR-0048): `session.list { side }` returns only that Side's sessions, projects, worktrees, recent projects and origins (or this Hub's for absent / `local`).
 * Hub-wide discovery (`sides`, `docker`, `ssh`) is not part of this reply; `side.list` answers the configured Sides.
 */
export type ListResult = {
  sessions: SessionListItem[];
  projects: string[];
  recentProjects: RecentProject[];
  /** Side of each listed project, recent project and session cwd that is not local (on a Side's own list, its Side id). Absent: the Hub's own list. */
  cwdSides?: Record<string, string>;
  /** Git worktrees of each listed project that is in a git repository, the main worktree first. */
  worktrees?: Record<string, Worktree[]>;
  /**
   * Repository of each listed project that is in a git repository with an `origin` remote: host and path of the URL, lower case, without
 * scheme, user, credentials, port and `.git` (`github.com/acme/repo`).
   * Absent: no such project, or an older daemon.
   */
  origins?: Record<string, string>;
  /**
   * The support table of every CLI adapter this daemon runs (GH-54), keyed by CLI id: the same capability flags a
   * Session row carries, available before a Session exists (the new-session draft and the settings dialogs gate
   * their controls by the selected or default CLI). Absent: an older daemon (no CLI gating).
   */
  cliCapabilities?: Partial<Record<CliName, CliCapabilities>>;
  /** Names this list for `session.list {since}`. Absent: an older daemon, never a delta. */
  version?: string;
  /** A reply to `since`: `sessions` holds only the rows added or changed since that version, `ids` every listed session id in list order. The other fields are whole. */
  delta?: true;
  ids?: string[];
};
/**
 * A git worktree of a project's repository, identified by its directory (canonical path). `main`: the repository's own checkout.
 * `branch`: the short hash on a detached HEAD. `outsideRoots`: listed, but no session can start there. `locked`: `git worktree lock`; never removable. `detached`: HEAD is detached (`branch` is then a short hash, not a branch).
 * `missing`: a Missing worktree — the directory of `<project>/.claude/worktrees/<name>` was deleted, but Missing-cwd Sessions still belong to it; `main` is false and there is no `branch`.
 */
export type Worktree = { path: string; branch?: string; main: boolean; missing?: true; outsideRoots?: boolean; locked?: true; detached?: true; /** A removal is running (`worktree.remove` holds its mark). */ removing?: true };
export type WorktreeCreateResult = { path: string; branch: string };
/** One branch name of `worktree.branches`: `local` (refs/heads), `remote` (full ref, `origin` preferred), `worktree`: the path it is checked out in. */
export type BranchRow = { name: string; local: boolean; remote?: string; worktree?: string };
/**
 * `defaultBase`: the start point a new branch gets without a base, as text (`origin/main`, `HEAD`). `fetched`: the fetch ran;
 * `fetchError`: it failed (offline), the list holds the local refs.
 */
/** `worktree.pr`: the pull request number and the origin branch names at its head (empty: merged and deleted, or pushed over). */
export type PullRequestBranchesResult = { number: number; branches: string[] };
export type WorktreeBranchesResult = { branches: BranchRow[]; defaultBase: string; fetched?: boolean; fetchError?: string };
/** A Jira ticket row of the Ticket tab. */
export type JiraTicket = { key: string; type: string; summary: string; status: string };
export type JiraSearchResult = { tickets: JiraTicket[] };
/** Why a worktree cannot be removed now. */
export type WorktreeBlock = "locked" | "symlink" | "outside_roots" | "sessions_running" | "removing" | "contains_worktree";
/**
 * `uncommitted`: changed and untracked files (ignored not); `untracked`: the untracked part of it; `commits`: commits only this worktree's branch
 * (or detached HEAD) holds, 0 when the branch is kept (not a Created branch); `ahead`: commits of HEAD in neither the base branch nor the upstream
 * (nor a same-name remote branch); `branchMerged`: a kept branch (not a Created branch, not detached) has no commit outside base or upstream (`git branch -d` may delete it);
 * `ignored`: ignored files that removal deletes (ignored directories git reports as a whole are not counted); absent in the preview (counted at removal only); `headTime`: ms of HEAD's last reflog write; `running`: its sessions that run or need input. `safety`: "blocked" when `blocked` is set, else
 * "has_work" when `uncommitted` or `ahead` (unless `mergedInto`), else "safe".
 */
export type WorktreeCachedResult = { statuses: Record<string, WorktreeStatusResult & { stale?: true }> };
export type WorktreeStatusResult = { /** ms since epoch of the git read behind this result. */ checkedAt: number; uncommitted: number; untracked: number; commits: number; ahead: number; ignored?: number; branch: string; branchMerged: boolean; headTime?: number; running: number; safety: "safe" | "has_work" | "blocked"; blocked?: WorktreeBlock; /** The changes are already in this base ref (squash or rebase merged). */ mergedInto?: string; /** The upstream branch was deleted on the remote (`[gone]`). */ upstreamGone?: true; /** GH-447: the branch is a Created branch (ADR 0021); removal deletes it. */ createdBranch?: true; /** GH-663: with `blocked: "workers_running"`, the worker (chain path) whose busy tree holds the worktree; absent for a plain session. */ heldBy?: string };
/** `branchKept`: why a kept branch the caller asked to delete stays (git's message). */
/** `ignoredDeleted`: ignored files removal deleted (counted at removal; the preview does not count them). */
export type WorktreeRemoveResult = { branchKept?: string; ignoredDeleted?: number };
/** Claude Code's worktree name rule; undefined when `name` is valid. */
export function worktreeNameError(name: string): string | undefined {
  if (!name || name.length > 64) return "Name must be 1 to 64 characters";
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return "Only letters, numbers, dots, hyphens, and underscores";
  if (name === "." || name.includes("..") || name.toLowerCase() === ".git") return "Name cannot be ., .git or contain ..";
}
/**
 * One Claude Code install the daemon reaches: its own (`local`), a WSL distro (`wsl:<distro>`), a running Docker container (`docker:<name>`) or an SSH host (`ssh:<alias>`), each with its own login,
 * transcripts, settings, MCP servers and plugins. `off`: not started yet (side.start sets it up); `error`: `message` says what to do.
 */
export type SideInfo = {
  id: string;
  label: string;
  /** This Hub's own hostname (only the local row); tooltip / subtitle of the local entry in selectors and status. */
  hostname?: string;
  /** The Side's own machine facts (platform, HOME, canonical roots); absent for an older Side or one not ready. */
  machine?: MachineInfo;
  /** `reconnecting`: the pipe to the Hub of the Side dropped; that Hub keeps running and this hub attaches again. */
  state: "off" | "starting" | "ready" | "reconnecting" | "error";
  message?: string;
  phase?: SidePhase;
  /** Docker, while starting: the install uses the host-assembled bundle (no npm in the container). */
  bundle?: boolean;
  /** Docker, while starting or after a failed start: why the install uses npm in the container instead of the bundle. */
  fallback?: string;
  /** While starting: why the Node.js found in the container or distro was not used (it did not start agent-deck), so agent-deck brings its own. */
  nodeNote?: string;
  /** Saved: the hub starts this side with itself ("Start with Agent Deck"). */
  autoStart?: true;
  /** Only `false`: the hub does not update this side's agent-deck by itself. */
  autoUpdate?: false;
  /** Ready: the Hub there was started by an attach and runs another build; it is replaced by this build once nothing runs there. */
  updatePending?: true;
  /** `error`: the Hub there speaks no frame schema of ours (ADR 0023). `remoteOlder`: Update (side.updateRemote) can fix it; else this agent-deck must be updated. `remoteSchema` absent: a Hub without an attach socket. */
  mismatch?: { local: string; remote: string; localSchema: [number, number]; remoteSchema?: [number, number]; remoteOlder: boolean };
  /** `off` and the installed agent-deck is not this build: an update is needed (Update). */
  update?: true;
  /** A Configured Side the hub does not list now (a Docker container that is not running); named for Settings. */
  missing?: true;
  /** A Configured Side that cannot be used until a dependency is fixed (tmux or a supported CLI missing): stays in Settings only. */
  blocked?: { reason: SideCheckReason; message: string };
};
/** Reply of `side.list`: the configured sides (this Hub's own `local` row first). */
export type SideListResult = { sides: SideInfo[] };
/** What a starting side is doing (`SideInfo.phase`, only while `state` is `starting`). `downloading`: the hub fetches bundle parts. */
export type SidePhase = "downloading" | "packing" | "copying" | "installing" | "starting";
/** One way to reach a Side candidate: a WSL distro, Linux Docker container or SSH host alias. */
export type SideCandidateKind = "wsl" | "docker" | "ssh";
/** How one alias of a merged Side candidate is reached. */
export type SideCandidateAlias = { id: string; kind: SideCandidateKind; name: string; label: string };
/**
 * A reachable machine found by Settings › Sides (ADR-0048): the read-only Side handshake passed and its machine fingerprint differs
 * from this Hub's (not Self). Candidates sharing a machine fingerprint are merged into one entry with switchable aliases.
 */
export type SideCandidate = {
  /** Side id of the primary alias (`wsl:<distro>`, `docker:<name>`, `ssh:<alias>`). */
  id: string;
  kind: SideCandidateKind;
  name: string;
  label: string;
  /** Every alias to this machine (the primary one first); more than one when aliases / containers share the fingerprint. */
  aliases: SideCandidateAlias[];
  /** Irreversible digest of the machine identity (platform, hostname and stable machine id); the raw id is never sent. */
  fingerprint: string;
  platform: MachinePlatform;
  hostname: string;
  /** A running agent-deck found by the handshake; absent when none runs there. */
  agentDeck?: { version: string; schema?: [number, number]; compatible: boolean };
};
/** Reply of `side.discover`: reachable, non-Self candidates, grouped by machine fingerprint. */
export type SideDiscoveryResult = { candidates: SideCandidate[] };
/** The Docker engine as the hub sees it (Settings discovery and saved Docker Side polling; not part of `ListResult`). */
export type DockerState = "ok" | "down" | "empty";
/** `side.start` setup mode: run only what is installed, install when needed (default), install again. */
export type SideSetup = "never" | "needed" | "force";
/** `running`/`starting`: the side is up (nothing was run); `installed`: this build is installed, or a schema-compatible Hub runs there (can start); `install`/`update`: setup is needed; `blocked`: see `reason`. */
export type SideCheckVerdict = "running" | "starting" | "installed" | "install" | "update" | "blocked";
/** Why a check is blocked. */
export type SideCheckReason = "gone" | "not_running" | "unreachable" | "no_build" | "package_unreadable" | "tmux_missing" | "cli_missing" | "node_missing" | "node_old" | "build_tools_missing" | "unpack_tools_missing" | "no_writable_path" | "npm_missing" | "windows_host" | "check_failed";
export type SideCheckFacts = {
  reachable: boolean;
  running?: boolean;
  /** Node.js version, e.g. "22.4.0"; absent when there is none. */
  node?: string;
  nodeOk?: boolean;
  buildTools?: { make: boolean; python3: boolean; cxx: boolean };
  /** This build (`current`), another build (`other`, named by `installedKey`) or nothing. */
  installed: "current" | "other" | "none";
  installedKey?: string;
  /** Docker: the writable folders among /tmp, /dev/shm and the home folder. */
  writable?: string[];
  /** Docker, WSL or SSH: the CPU (`uname -m`), C library and glibc version; `os`: an SSH host's `uname -s` (absent: Linux). */
  target?: { arch: string; libc: "glibc" | "musl" | "unknown"; glibc?: string; os?: string };
  /** Docker, WSL or SSH: how an install gets agent-deck in: the host-assembled bundle, or npm in the container, distro or host (`reason`: why not the bundle). */
  install?: { method: "bundle" | "npm"; reason?: string; /** Bundle only, when the hub looked at its cache: every part file is there (`cached`), or the start must download them (`download`). */ parts?: "cached" | "download" };
  /** Docker, WSL or SSH: tools and libraries found (each item of "What this container needs"). */
  tools?: { tar: boolean; gzip: boolean; npm: boolean; git: boolean; cxxRuntime: boolean };
  /** Docker: false when the container has no network (`--network none`). */
  network?: boolean;
  /** Docker or WSL: the installed build carries its own Node.js (a bundle install). */
  bundled?: boolean;
  /** A live Hub there whose frame schema overlaps ours (GH-619): a start bridges through it, nothing is installed. */
  hub?: { version: string };
  /** tmux on the Side (version line, e.g. "tmux 3.4"); absent when missing. */
  tmux?: string;
  /** Supported CLIs found on the Side, by CLI id, with their version line; a missing CLI is absent. */
  clis?: Partial<Record<CliName, string>>;
};
/** Reply of `ssh.add`: the new SSH Side (`ssh:<alias>`), already in the list. */
export type SshAddResult = { side: string };
/** Reply of `side.check`. `message`: the user's next step in plain words (blocked, install, update). `key`: this agent-deck build. */
export type SideCheck = { verdict: SideCheckVerdict; reason?: SideCheckReason; message?: string; key: string; facts: SideCheckFacts; phase?: SidePhase };
export const LOCAL_SIDE = "local";
/** `lastActivity`: ms of its newest session. */
export type RecentProject = { cwd: string; sessionCount: number; lastActivity: number };
/** `cwd`: the canonical path of the opened project. */
export type ProjectOpenResult = { cwd: string };
export type FsListResult = { entries: FsEntry[] };
/** Paths relative to the searched cwd, best first; folders end with `/`. */
export type FsSearchResult = { paths: string[] };
/** One line of a file: a match line has `ranges` ([start, end) UTF-16 offsets in `text`, possibly empty), a context line has none. A gap in `n` is a break between groups. */
export type GrepLine = { n: number; text: string; ranges?: [number, number][] };
export type GrepFile = { path: string; lines: GrepLine[] };
/** `path`: relative to the cwd, "/"-separated. `stopped`: why results are partial. `cut`: a line was shortened around its match. `includeIgnored`: the value used; `git`: the cwd is in a git work tree. */
export type FsGrepResult = { files: GrepFile[]; matches: number; ms: number; includeIgnored: boolean; git: boolean; stopped?: "matches" | "files" | "bytes" | "time" | "canceled"; cut?: true };
export const REPLACE_SKIPS = ["changed", "unsaved", "path_not_allowed", "too_large", "not_utf8", "not_found", "fs_error"] as const;
export type ReplaceSkip = (typeof REPLACE_SKIPS)[number];
/** `after`: the new line, cut like GrepLine (`ranges`: inserted text); `none`: the JS regex finds nothing on this line. */
export type ReplaceLine = { n: number; after?: string; ranges?: [number, number][]; none?: true };
export type ReplaceFile = { path: string; mtime?: number; size?: number; lines?: ReplaceLine[]; skipped?: ReplaceSkip; message?: string };
/** Dry run: `files` with `lines`. Apply/undo: `changed` files and lines, `files` holds only skipped ones; `undoId` absent: cannot be undone. */
export type FsReplaceResult = { files: ReplaceFile[]; changedFiles: number; changedLines: number; undoId?: string; cut?: true };
export type FsOutsideResult = { path: string; kind: "file" | "dir"; state: "inside" | "granted" | "ask" };
export type FsReadResult = { content: string; mtime: number };
/** `url`: same-origin path, valid while this connection is open and used within 10 min. */
/** `unavailable`: published paths of supporting files named in the call that this preview does not serve (absent when none; GH-335). */
/** `title`: the publish's title (GH-400), else the file's base name: names an artifact tab whose part a paged snapshot did not load. */
/** `assets`: side to hub only, how many supporting files are served (the hub turns it into the page's asset base and strips it). */
export type ArtifactPreviewResult = { url: string; size: number; mtime: number; unavailable?: string[]; title?: string; assets?: number };
/** `outside`: the page is outside the project folder, so it has no supporting files. `assets`: side to hub only (1 when supporting files are served; the hub turns it into the page's asset base and strips it). */
export type HtmlPreviewResult = { url: string; size: number; mtime: number; outside?: true; assets?: number };
export type FsMediaResult = { url: string; mime: string; size: number; mtime: number };
/** `data`: base64 of the bytes at the offset (shorter at the end of the file); `size` of the whole file; `mtime` 0 for a file at a commit. */
export type MediaReadResult = { data: string; size: number; mtime: number; mime: string };
export type FsWriteResult = { mtime: number };
/** The path an fs.create / fs.rename / fs.duplicate made (parent as fs.list gives it, plus the name). */
export type FsPathResult = { path: string };
/** `rel`: path below the walked path with `/` ("" = the path itself); folders come before their content. `target`: the text of a link. */
export type FsWalkEntry = { rel: string; kind: "file" | "dir" | "link"; size: number; mode: number; target?: string };
export type FsWalkResult = { entries: FsWalkEntry[]; bytes: number };
/** `data`: base64; `size`: of the whole file. */
export type FsChunkResult = { data: string; size: number };
/** Limits of one paste or drop (GH-555), checked before anything is written. */
export const TRANSFER_MAX_BYTES = 512 * 1024 * 1024;
export const TRANSFER_MAX_ENTRIES = 10_000;
/** Largest piece of fs.readChunk / fs.writeChunk. */
export const CHUNK_BYTES = 1024 * 1024;
/** Entries below the folder (none for a file or link); `more`: the count stopped at 10 000 entries or 2 s. */
export type FsDeleteResult = { files: number; folders: number; more?: boolean };
/** `title`: "Terminal N", the smallest N free in its cwd (a login terminal uses its CLI's title, e.g. "Codex login"). */
/** `login`: runs a CLI's dedicated login terminal, not a shell; kept by `terminal.list`. `side`: the Side that owns it (stamped by the Hub on a forwarded Side reply, ADR-0048); absent on the Hub's own. */
export type TerminalInfo = { id: string; title: string; login?: true; side?: string };
export type TerminalCreateResult = { terminal: TerminalInfo };
export type TerminalListResult = { terminals: TerminalInfo[] };
/** `buffer`: the last output (capped), to replay into a fresh view. */
export type TerminalAttachResult = { buffer: string };
/** `machine.terminal.attach`: the last output (capped) to replay, and the grid size the buffer is laid out at. */
export type MachineTerminalAttachResult = { buffer: string; cols: number; rows: number };

/** tui.create: the session as created (SessionInfo); `terminalId` is `tui:<sessionId>`.
 * Errors: `claude_missing`, `tmux_missing`, `port_in_use`, `cwd_not_allowed`, `bad_request`, `tmux_failed` (see the
 * tui.create comment). */
export type TuiCreateResult = { session: SessionInfo };
/** `workflow.action`: the created or reused Session and its current run summary. `reused`: an active run for the target already existed, so no new Session was created (a same-session chain continuation may still deliver its prompt). */
export type WorkflowActionResult = { session: SessionInfo; run: WorkflowRunSummary; reused: boolean };
/** tui.restart: the restarted session (the same shape as TuiCreateResult; the same Session ID, `state` running).
 * `resumed: false` only when the request passed `fresh`, which starts a new conversation on purpose (API-only; no web UI
 * action sends it). A Resume that finds no transcript is refused with `no_transcript` and the row stays exited.
 * Errors: `session_not_found`, `not_exited`, `no_transcript`, `session_running`, `bad_request`, `tmux_missing`,
 * `claude_missing`, `cwd_not_allowed`, `tmux_failed` (see the tui.restart comment). */
export type TuiRestartResult = { session: SessionInfo; resumed: boolean };
/** tui.close: the closed session (the same shape as TuiCreateResult; the same Session ID; its state is `exited`).
 * Errors: `session_not_found`, `not_running`, `tmux_failed` (see the tui.close comment). */
export type TuiCloseResult = { session: SessionInfo };
/** tui.attach: `sessionId` as sent, `terminalId` for input/resize, `scrollback`: base64 screen snapshot laid out at
 * `cols` x `rows` (see the tui.attach.result comment). Errors: `session_not_found`. */
export type TuiAttachResult = { sessionId: string; terminalId: string; scrollback: string; cols: number; rows: number };
/** tui.transcript: `parts` whole converted parts, oldest first; `older`: the id of the oldest part in this page, absent at
 *  the start (the next request's `before`); `title`: the title derived from the first human prompt, absent when none or
 *  unreadable; `transcriptId`: the Claude Session ID of the file read (a `/clear` changes it, so the panel resets instead of
 *  merging two conversations); `branchKey`: an opaque key for a non-linear active branch (Pi `/tree` leaf), absent for
 *  linear transcripts; when it changes, the part set was replaced, so the panel resets instead of merging branches. Errors:
 *  `session_not_found`, `bad_request` (see the tui.transcript comment). */
export type TuiTranscriptResult = { parts: Part[]; older?: string; /** Opaque cursor for the page immediately newer than this page (`after`); absent when this page reaches the newest part. */ newer?: string; title?: string; transcriptId?: string; branchKey?: string; /** The newest context window usage of the conversation (a CLI that reports it, e.g. Codex token_count). */ contextUsage?: ContextUsage };
/** One user prompt shown in the Turn navigator: previews only (the full Part stays in the Transcript). */
export type PromptAnchor = { id: string; question: string; answer?: string; images: number };
/** Prefix cursor a client sends with `tui.transcriptPrompts` after its last applied reply. */
export type PromptIndexCursor = { transcriptId?: string; branchKey?: string; epoch: string; count: number; lastId: string };
/** tui.transcriptPrompts reply: `reset` carries the full `prompts`; otherwise `updated` replaces the tail anchor and
 *  `added` appends new prompts. `epoch` changes whenever the reader rebuilt the transcript (branch/rewrite). */
export type TuiTranscriptPromptsResult = { transcriptId?: string; branchKey?: string; epoch: string; reset?: true; prompts?: PromptAnchor[]; updated?: PromptAnchor[]; added?: PromptAnchor[] };
/** tui.context: the newest `ContextUsage` of the conversation, absent when the CLI reports none (or the reader has no usage source).
 *  Additive query: an older daemon answers `unknown_type`, and the UI hides the header meter. */
export type TuiContextResult = { contextUsage?: ContextUsage };
/** tui.image: the image's `/media` URL, mime type, byte size and mtime (the shape of FsMediaResult). Errors: see tui.image. */
export type TuiImageResult = FsMediaResult;
/** tui.transcriptMedia: the image's `/media` URL, mime type, byte size and mtime (the shape of FsMediaResult). Errors: see tui.transcriptMedia. */
export type TuiTranscriptMediaResult = FsMediaResult;
/** tui.transcript's default page size, and its clamp. */
export const TUI_TRANSCRIPT_PARTS = 100;
export const TUI_TRANSCRIPT_PARTS_MAX = 300;

/** One permission request as the TUI permission flow presents it (DESIGN section 10.1). M2 fills the hook-derived fields;
 * shown read-only while the TUI handles the dialog itself (the web never answers). */
export type PermissionCard = {
  /** Card id (matches `permission.resolved.cardId`); generated per PermissionRequest (the hook carries no tool_use_id). */
  cardId: string;
  /** The tool asking permission, e.g. "Bash". */
  tool: string;
  /** Human summary of the request (the tool input as one line, capped). */
  summary: string;
  /** Epoch ms the request arrived. */
  requestedAt?: number;
  /** The raw tool input (already visible in the TUI). */
  input?: unknown;
};

/** TUI limits (DESIGN section 4.2 and ADR-0007): one `terminal.output`-style frame holds at most this many base64 bytes; one
 * `terminal.input` frame at most MAX_TERMINAL_INPUT_BYTES; the RingBuffer replay window is TUI_RING_BUFFER_BYTES. */
export const MAX_TUI_FRAME_BYTES = 256 * 1024;
export const TUI_RING_BUFFER_BYTES = 1024 * 1024;

/** TUI transcript media (GH-7 plan §2.5): one `user_text.images` data URL is inlined up to this many characters, and a
 *  page inlines at most TUI_TRANSCRIPT_IMAGE_BUDGET of them; beyond either the existing omitted marker is sent. */
export const TUI_TRANSCRIPT_IMAGE_INLINE_MAX = 1024 * 1024;
export const TUI_TRANSCRIPT_IMAGE_BUDGET = 4 * 1024 * 1024;

/** Larger `terminal.input` data (UTF-8 bytes) is refused (`too_large`); the panel sends a big paste in parts. */
export const MAX_TERMINAL_INPUT_BYTES = 64 * 1024;
/** Largest `tui.create` initial prompt (characters); delivered after CLI readiness, never as a launch argument. */
export const MAX_TUI_PROMPT_CHARS = 16_000;
/** Validation rule and message shared by `tui.create`'s and same-session follow-up prompts. */
export const TUI_PROMPT_RULE = `prompt must be a non-empty string of at most ${MAX_TUI_PROMPT_CHARS} characters`;
export const isValidTuiPrompt = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_TUI_PROMPT_CHARS && !v.includes("\0");
/**
 * `branch`: short commit hash on a detached HEAD. `added`/`removed`: lines changed in tracked files against HEAD.
 * `refs`: opaque stamp of the repository's refs (file stats of HEAD, packed-refs, refs folders, worktree HEADs); changes when a branch, tag, HEAD or packed refs change. Compare for equality only.
 * `files`: tracked files changed against HEAD (binary and moved submodules included; a submodule with only uncommitted changes is not counted). `added`/`removed` leave submodules out.
 */
export type GitStatus = { branch: string; added: number; removed: number; files?: number; refs?: string };
/** `refs` null outside a git work tree. */
/** A repository of `git.repos`. */
export type GitRepo = {
  /** Canonical top. */
  path: string;
  /** `path` relative to the request's canonical cwd, `/` separated; "" = the cwd itself, ".." segments above it. */
  rel: string;
  /** main: the cwd's own repository; submodule: listed in its parent's `.gitmodules` and checked out; nested: any other repository found by the scan, `scanRepositories` or an open file. */
  kind: "main" | "submodule" | "nested";
  /** The listed repository that contains it (the superproject for a submodule). */
  parent?: string;
  /** Branch name, or 7 hex characters of a detached HEAD; read from files. */
  branch?: string;
  /** Its git dir, alternates or top lie outside the allowed roots: listed, never read or used. */
  outsideRoots?: true;
};
export type GitReposResult = { repos: GitRepo[]; truncated?: { scan?: "entries" | "time" | "count"; submodules?: { repo: string; count: number }[] } };
export type GitRefsResult = { refs: string | null };
/** `status` null outside a git work tree. */
export type GitStatusResult = { status: GitStatus | null };
/** Why an entry exists: a write is about to replace the stored content. `save`: editor save; `agent`: Edit/Write of the agent; `rollback`, `checkout`, `reset`, `stash-drop`: a git write; `restore`: a restore from the Timeline; `named`: made by the user. `paste`: a paste replaced the file (GH-555). */
export const HISTORY_REASONS = ["save", "agent", "rollback", "checkout", "reset", "stash-drop", "abort", "restore", "named", "paste", "replace"] as const;
export type HistoryReason = (typeof HISTORY_REASONS)[number];
/** `time`: ms since epoch; `label`: set by `named` entries and renames; `size`: bytes. */
export type HistoryEntry = { id: string; time: number; reason: HistoryReason; label?: string; size: number };
export type HistoryListResult = { entries: HistoryEntry[] };
/** `refs`: full ref names pointing here ("HEAD" first when HEAD points here). `time`: author time, unix seconds. */
export type GitCommit = { hash: string; parents: string[]; author: string; email: string; time: number; subject: string; refs: string[] };
/**
 * First page only (skip 0): `branches`: full ref names of local and remote branches. `refs`: the refs stamp (as `GitStatus.refs`).
 * `head`: the full ref HEAD points to (`refs/heads/main`); absent when detached or unknown.
 */
export type GitLog = { commits: GitCommit[]; more: boolean; branches?: string[]; refs?: string; head?: string };
/** `log` null outside a git work tree. */
export type GitLogResult = { log: GitLog | null };
/** `author` / `time` (author time, unix s) / `summary` of one blamed commit. */
export type GitBlameCommit = { author: string; time: number; summary: string };
/** `lines[i]`: full hash of the commit of line i+1, `null` = not committed. `untracked`: the file is not in HEAD (or no commit yet): `lines` empty, every line not committed. */
export type GitBlame = { commits: Record<string, GitBlameCommit>; lines: (string | null)[]; untracked?: true };
/** `blame` null outside a git work tree. */
export type GitBlameResult = { blame: GitBlame | null };
/** `added`/`removed` undefined for a binary file. `oldPath`: renamed from. `untracked`: not in the index (status A; git.diff only). `submodule`: a gitlink (mode 160000) row; `from`/`to`: full commit recorded on the before/after side (absent: not a gitlink there, or unknown: the working-tree side). Such rows have no `added`/`removed`. */
export type GitFileChange = { status: "A" | "D" | "M" | "R"; path: string; oldPath?: string; added?: number; removed?: number; untracked?: boolean; submodule?: { from?: string; to?: string } };
/** `message`: full message. `refs`: always `[]` from `git.commit` (no decoration: slow with thousands of refs); the client shows the refs of the commit from `git.log`. `truncated`: more than 3000 files changed, list cut. */
export type GitCommitDetail = GitCommit & { message: string; committer: string; committerTime: number; files: GitFileChange[]; truncated?: boolean };
export type GitCommitResult = { commit: GitCommitDetail };
/**
 * `prefix`: the request cwd relative to the repository top ("/"-separated, "" or ending with "/"); `files[].path` are relative to the top.
 * `base`: the full hash of the before side; absent before the first commit (every file A, before side empty). `ref`: the branch compared (branch mode).
 * `branches`: local and remote branches for the picker (branch mode only). `truncated`: list cut at 3000 files.
 */
export type GitDiff = { prefix: string; base?: string; ref?: string; files: GitFileChange[]; branches?: string[]; truncated?: boolean; /** The unfinished merge, rebase, cherry-pick, revert, am or unmerged state of the repository (the conflict banner). */ operation?: GitOperation };
/** `conflict`: unmerged entries and no state file (stash pop, `checkout -m`). */
export type GitOperationKind = "merge" | "rebase" | "cherry-pick" | "revert" | "am" | "conflict";
/** `conflicted`: unmerged paths relative to the repository top, at most 3000. */
export type GitOperation = { kind: GitOperationKind; conflicted: string[] };
/** `operation` null: nothing unfinished, or outside a work tree. */
export type GitOperationResult = { operation: GitOperation | null };
/** A merge, rebase, continue or abort: git's output and the refs stamp; `operation` is set when it stopped on conflicts. `written` null outside a work tree. */
export type GitWriteResult = { written: { output: string; refs: string | null; operation?: GitOperation } | null };
/** A tag as `git.tag` read it: `hash` the ref value (tag object or commit), `commit` the peeled commit, `remotes` the configured remote names (at most 20). */
export type GitTagInfo = { name: string; hash: string; commit: string; annotated: boolean; remotes: string[] };
export type GitTagResult = { tag: GitTagInfo | null };
/** What `git tag` would sign with: `gpgSign` is `tag.gpgSign`, `format` `gpg.format` (unknown values read as openpgp), `key` `user.signingKey` when set. */
export type GitTagSigning = { gpgSign: boolean; format: "openpgp" | "ssh" | "x509"; key?: string };
export type GitTagSigningResult = { signing: GitTagSigning | null };
/** `remoteTag.hash` absent: the remote has no such tag. `null` outside a work tree. */
export type GitTagRemoteResult = { remoteTag: { remote: string; hash?: string } | null };
/** One stash entry: `message` is the reflog subject ("On main: wip"), `time` seconds like \`GitCommit.time\`. */
export type GitStash = { index: number; hash: string; message: string; time: number };
/** `stashes` null outside a git work tree. */
export type GitStashListResult = { stashes: GitStash[] | null };
/** `diff` null outside a git work tree. */
export type GitDiffResult = { diff: GitDiff | null };
/** A remote operation's git output (redacted, at most 8000 chars) and the refs stamp after it. */
export type GitRemote = { output: string; refs: string | null };
/** `remote` null outside a git work tree. */
export type GitCommitted = { hash: string; output: string; refs: string | null; /** `push` was asked: `git.branch` data of HEAD's branch (the push dialog). */ push?: GitBranchInfo };
/** `committed` is null outside a git work tree. */
/** `truncated`: the diff in the prompt was cut (the file list was complete). */
export type GitCommitMessageResult = { message: string; truncated?: true };
export type GitCommitFilesResult = { committed: GitCommitted | null };
/** A file a rollback acts on: `A` added or untracked, `D` deleted, `R` renamed (`path` the new name), `M` the rest. */
export type GitRollbackFile = { path: string; kind: "M" | "D" | "R" | "A"; oldPath?: string };
export type GitRollbackPreview = { files: GitRollbackFile[]; token: string };
/** `preview` is null outside a git work tree. */
export type GitRollbackPreviewResult = { preview: GitRollbackPreview | null };
/** `rolledBack` is null outside a git work tree. */
export type GitRollbackResult = { rolledBack: { output: string } | null };
export type GitRemoteResult = { remote: GitRemote | null };
/** What the branch menu shows for a local branch (a remote-tracking branch: only merge/rebase) and the exact git argv (without "git") of each action; an absent argv is unavailable and `why` says why. */
export type GitBranchInfo = {
  ref: string;
  local: string;
  /** "here": HEAD of the session's worktree; a path: checked out in that other worktree; absent: nowhere. */
  checkedOut?: string;
  remote?: string;
  remoteRef?: string;
  tracking?: string;
  trackingHash?: string;
  upstream?: string;
  /** Hash of the upstream's remote-tracking ref (pull's stale check). */
  upstreamHash?: string;
  ahead?: number;
  behind?: number;
  isDefault?: boolean;
  push?: string[];
  forcePush?: string[];
  pull?: string[];
  /** Pull with rebase (`git pull --rebase`), for a diverged branch and upstream; absent if unavailable, `why.pullRebase` says why. */
  pullRebase?: string[];
  /** Pull with merge (`git pull --no-rebase --no-edit`); absent if unavailable, `why.pullMerge` says why. */
  pullMerge?: string[];
  /** HEAD's branch (`refs/heads/x`) and commit: what Merge and Rebase were computed against. Absent when HEAD is detached or unborn. */
  headRef?: string;
  headHash?: string;
  merge?: string[];
  rebase?: string[];
  /** The PR entry: opens the host's create page (`url`) for this branch; `why` when unavailable; `kind` picks the label (merge request on GitLab). */
  pullRequest?: { kind: "pull" | "merge"; url?: string; why?: string };
  why?: { push?: string; forcePush?: string; pull?: string; pullRebase?: string; pullMerge?: string; merge?: string; rebase?: string };
};
/** `branch` null outside a git work tree. */
export type GitBranchResult = { branch: GitBranchInfo | null };
/** What the commit menu shows for one commit and the exact git argv (without "git") of each action; an absent argv is unavailable and `why` says why. */
export type GitCommitMenu = {
  hash: string;
  parents: number;
  headRef?: string;
  headHash?: string;
  undo?: string[];
  revert?: string[];
  cherryPick?: string[];
  reset?: { soft: string[]; mixed: string[]; hard: string[] };
  /** Only with `hard`: the files a hard reset overwrites or deletes (at most 50), their count, and the fingerprint `git.reset` must send back. */
  lose?: string[];
  loseCount?: number;
  dirty?: string;
  /** First parent, full hash; absent on a root commit. */
  parent?: string;
  /** Edit Commit Message: `amend` (HEAD's commit) or `rebase` (an older commit of the current branch). Absent: unavailable, `why.reword` says why. */
  reword?: "amend" | "rebase";
  /** `commit.gpgSign` is on: Edit Commit Message signs, and may wait for a passphrase. */
  signs?: boolean;
  why?: { undo?: string; revert?: string; cherryPick?: string; reset?: string; reword?: string };
};
/** `commitMenu` null outside a git work tree. */
export type GitCommitMenuResult = { commitMenu: GitCommitMenu | null };
export const GIT_LOG_MAX_LIMIT = 500;

/** Where an MCP server (or plugin setting) is saved; Claude Code's term. local: this project, private; user: all projects; project: `.mcp.json`. */
export type ConfigScope = "local" | "user" | "project";
/** App-wide settings (settings.json in the daemon config dir). A later setting is one more field here, in the daemon's `DEFAULTS` and `CHECKS`. TUI-only (ADR-0011): SDK sessions, engines, orchestration, usage, back marks and discussions are gone; old fields are ignored on read and dropped on the next save. */
/** `git.autoRepositoryDetection` values (VS Code's git extension). */
export const AUTO_REPOSITORY_DETECTION = [true, false, "subFolders", "openEditors"] as const;
/** Custom name and icon of a project or a side (GH-515). `icon`: emoji text, or a png/webp/jpeg data URL (no svg). */
export type Label = { name?: string; icon?: string };
export const LABEL_NAME_MAX = 60;
/** UTF-16 units. */
export const LABEL_EMOJI_MAX = 16;
/** Data URL characters. */
export const LABEL_ICON_MAX = 32_000;
/** Entries per map. */
export const LABEL_ENTRIES_MAX = 200;
/** Longest commit message instruction, global or per project (GH-559). */
export const COMMIT_INSTRUCTION_MAX = 4000;
/** What Claude is asked when no instruction is set (the Settings › Git placeholder shows it). */
export const DEFAULT_COMMIT_INSTRUCTION = "Write a conventional commit message: a subject line of at most 72 characters in the imperative mood (type(scope): summary), a blank line, then a short body that explains what changed and why. Plain text.";
/** Side of the saved square image icon, in pixels. */
export const LABEL_ICON_PX = 64;
/** Side of the saved square app icon, in pixels (the PWA icon size). */
export const APP_ICON_PX = 512;
/** Data URL characters of the app icon. */
export const APP_ICON_MAX = 300_000;
/** The app name when `Settings.app.name` is "". */
export const APP_NAME_DEFAULT = "Agent Deck";

/** Overrides of global settings for one Project (ADR 0026); an absent field inherits the global value. TUI-only: no Engine, model, effort, permission mode or inline-task overrides. */
export type ProjectOverrides = {
  /** The CLI for new Sessions in this Project (`sessions.defaultCli` otherwise). */
  cli?: CliName;
  /** `""` = Default, `"cli"` (Claude only), or an account id of the Project's CLI (Claude token account or Codex API key account). Hub-local: never sent to a Side. */
  account?: string;
  /** Commit message generator and hook of the Project; a field not set inherits the global `git.commitMessage*` setting. */
  commitMessage?: { model?: string; format?: CommitMessageFormat };
  history?: { enabled?: boolean };
  jira?: { url?: string; email?: string; jql?: string; template?: string };
  /** Per-action Workflow action CLIs of the Project; an absent field inherits the global `workflow` setting. */
  workflow?: Partial<WorkflowActionClis>;
};
/** A Project as `projects.overrides` keys it: its Side id and its own folder (never a Worktree path). */
export type ProjectRef = { side: string; cwd: string };
/** Most Side ids in `projects.overrides`. */
export const PROJECT_OVERRIDES_SIDES_MAX = 20;
export type Settings = {
  notifications: { desktop: boolean };
  /** Keep computer awake (GH-523): the Hub holds an OS sleep inhibitor while a session runs. */
  power: { keepAwake: boolean };
  /** Performance monitor (GH-272): measures the daemon; off stops every observer and the sampling. */
  performance: { monitor: boolean };
  /** Claude account (GH-615): `""` = Default (the Daemon's environment), `"cli"` = the CLI login (no CLAUDE_CODE_OAUTH_TOKEN), else the id of a token account. Hub-local. Injected into the environment of a newly started TUI Session. */
  claude: { account: string };
  /** Codex account: `""` = Default (the Codex CLI's own login and environment), else the id of a saved API key account. Hub-local. Injected as CODEX_API_KEY into the environment of a newly started Codex Session. */
  codex: { account: string };
  /** Local history (GH-565): `exclude` globs (matched on the absolute path with / separators) are never stored. */
  history: { enabled: boolean; exclude: string[] };
  /** Ticket tab of the Create worktree modal (GH-447): one Jira connection; `email` for Cloud only; the token is in secrets.json, never here. */
  jira: { url: string; email: string; template: string; /** Ticket filter: the JQL of the Ticket tab's list and text search; "" = my open tickets. */ jql: string };
  /** Settings › Files & Git (VS Code's git extension settings, same names and values). */
  git: {
    autoRepositoryDetection: boolean | "subFolders" | "openEditors";
    repositoryScanIgnoredFolders: string[];
    /** Relative to the project cwd. */
    scanRepositories: string[];
    /** Absolute, or relative to the project cwd. */
    ignoredRepositories: string[];
    detectSubmodules: boolean;
    ignoreSubmodules: boolean;
    /** GH-559: what Claude is asked for when it writes a commit message; "" = the built-in instruction. At most COMMIT_INSTRUCTION_MAX chars. */
    commitMessageInstruction: string;
    /** Per project (key: project cwd) instruction; wins over `commitMessageInstruction`. Value 1..COMMIT_INSTRUCTION_MAX chars. A patch replaces the whole map. */
    commitMessageInstructions: Record<string, string>;
    /** Claude alias or id for Generate (one-shot `claude -p`). 1..200 chars. Default `haiku`. */
    commitMessageModel: string;
    /** Commit message hook of the Changes tab: `off` accepts any non-empty message; `conventional` enforces Conventional Commits (merge commits skipped) and adds the rule to the generator prompt. */
    commitMessageFormat: CommitMessageFormat;
    /** Default PR/MR description when the repository has no `.github/pull_request_template.md`; empty falls back to the built-in template. At most PULL_REQUEST_TEMPLATE_MAX chars. */
    pullRequestTemplate: string;
  };
  /** Custom names and icons (GH-515), shared by every browser. Key: project cwd, or side id (`local`, `wsl:<distro>`, `docker:<name>`). A patch replaces the whole map. */
  labels: { projects: Record<string, Label>; sides: Record<string, Label> };
  /** Default CLI for new TUI Sessions (a Project `cli` override wins); old Projects and Sessions stay on `claude`. */
  sessions: { defaultCli: CliName };
  /** Defaults of the configurable Workflow action CLIs (a Project `workflow` override wins). grill-with-docs is fixed Claude; to-spec follows its Session. */
  workflow: WorkflowActionClis;
  /** Settings › Launcher (GH-553): start options of agent-deck on the Hub's machine; apply on the next start, a flag or env var wins. */
  launcher: {
    /** Web UI port. */
    port: number;
    /** [] = home directory. */
    roots: string[];
    tailscale: boolean;
    lan: boolean;
    updateCheck: boolean;
    osNotify: boolean;
    /** Open the browser at start. */
    open: boolean;
  };
  /** GH-646: the user's own editor for "Open in <name>". `command`: one line, program then arguments, `"..."` groups; `{path}` and `{root}` are replaced, else the paths are appended. `name`: menu label, "" = the program name. Only a browser on the daemon machine may change it. */
  editor: { command: string; name: string };
  /** Overrides per Project, keyed by Side id (`local` = the daemon that stores it, `wsl:<distro>`, `ssh:<alias>`, `docker:<name>`), then Project cwd. A Side receives only its own entries as `local`, without `account`. `settings.set` replaces the whole map, `settings.project` sets one Project's entry. */
  projects: { overrides: Record<string, Record<string, ProjectOverrides>> };
  app: { /** "" = the built-in icon; else an emoji (≤ LABEL_EMOJI_MAX) or a data:image/(png|webp|jpeg);base64 URL of a square APP_ICON_PX image (≤ APP_ICON_MAX). */ icon: string; /** "" = "Agent Deck"; else 1..LABEL_NAME_MAX chars, no control characters, not only whitespace. */ name: string };
};
export type SettingsPatch = { [S in keyof Settings]?: Partial<Settings[S]> };
/** `daemon`: where the daemon runs (the desktop notification row names it) and whether it was started without desktop notifications (`--no-os-notify`). Absent from an older daemon. */
export type ClaudeAccountInfo = { id: string; name: string };
export type CodexAccountInfo = { id: string; name: string };
/** An editor the hub can open a path in. */
export type EditorId = "code" | "cursor" | "idea" | "openidea" | "winc";
/** The editors whose CLI opens a remote path over SSH: the ones an SSH Side offers. */
export type RemoteEditorId = "code" | "cursor" | "openidea" | "winc";
export const isRemoteEditor = (w: unknown): w is RemoteEditorId => w === "code" || w === "cursor" || w === "openidea" || w === "winc";
/** The editors a Remote browser can open through a URI scheme: Winc has no remote URI. */
export type RemoteUriEditorId = "code" | "cursor" | "openidea";
export const isRemoteUriEditor = (w: unknown): w is RemoteUriEditorId => w === "code" || w === "cursor" || w === "openidea";
export type SettingsResult = { settings: Settings; daemon?: { host: string; version?: string; desktopForcedOff?: true; /** The daemon's own environment has CLAUDE_CODE_OAUTH_TOKEN: the Default Claude account is that token. */ claudeEnvToken?: true; /** An external tool (AI Toolbox, CC Switch, …) wrote a CLI's own provider config: that CLI's account selector is disabled and no account token is injected (ADR-0043). Absent from a Side or an older daemon. */ externalProvider?: { claude: boolean; codex: boolean }; /** This daemon can hold a sleep inhibitor (`supported`) and the last failure (`error`, kept until the setting is turned off); absent from a side or an older daemon. */ keepAwake?: { supported: boolean; error?: string }; /** The OS launcher shortcut exists; absent: this daemon cannot make one (side, older daemon, other OS). */ shortcut?: { installed: boolean }; /** Editors found on the hub (fs.openExternal `with`); absent from a side or an older daemon. */ editors?: { id: EditorId | "custom"; label: string }[] }; /** A Jira token is saved for the global Jira URL (the token itself is write-only). */ jiraToken?: boolean; /** The daemon takes `settings.project` (a per-Project overrides patch); absent from an older daemon, which only takes the whole map. */ projectPatch?: true; /** The Jira origins (scheme + host + port; not secret) that have a saved token: the global URL's and the Project overrides'. Absent from an older daemon, which has no Jira per Project. */ jiraTokens?: string[]; /** The saved Claude token accounts, without tokens. */ claudeAccounts?: ClaudeAccountInfo[]; /** The saved Codex API key accounts, without keys. */ codexAccounts?: CodexAccountInfo[]; /** An old-format token was cleared by a security update and none is saved since (GH-487). */ jiraTokenReset?: true };
/** Spans of the daemon the monitor times (code constants; never a user value). */
/** First-send marks a browser reports (`perf.client`), ms since send pressed; a closed list. */
export const PERF_CLIENT_MARKS = ["firstSend.sent", "firstSend.info", "firstSend.taken", "firstSend.tab"] as const;
export type PerfClientMark = (typeof PERF_CLIENT_MARKS)[number];
export type PerfSpanName = "session.open" | "session.start" | "session.start.timeout" | "side.start" | "side.install" | "side.spawn" | "side.firstFrame" | "worktree.list" | "session.scan" | "session.scanAll" | "transcript.sync";
/** An event-loop block of at least 50 ms while spans were open; `spans` = the ones open then. */
export type PerfStall = { kind: "stall"; at: number; ms: number; spans: { name: PerfSpanName; id: number }[] };
/** A child process: `cmd` and `sub` come from closed lists; `request` = the request type it served ("background" = none in flight). */
export type PerfChild = { kind: "child"; at: number; cmd: string; sub?: string; ms: number; heldMs?: number; thread: "main" | "worker"; request: string; exit: number | "error" | "signal" };
export type PerfSpan = { kind: "span"; at: number; name: PerfSpanName; id: number; parent?: number; ms: number; elu?: number };
export type PerfHandler = { kind: "handler"; at: number; request: string; ms: number };
export type PerfWorst = PerfStall | PerfChild | PerfSpan | PerfHandler;
export type PerfDaemon = {
  pid: number;
  version?: string;
  /** Epoch ms of the last Clear or the start. */
  since: number;
  monitor: boolean;
  /** Event-loop delay over the idle floor (ms) per 10 s window; resolution of the timer in ms. */
  eld: { excessP95?: number; excessMax?: number; idleP50?: number; resolutionMs: number };
  /** Event-loop utilization (0-1) of the last 10 s window. */
  elu: number;
  handlers: Record<string, HistSummary>;
  spans: Partial<Record<PerfSpanName, HistSummary>>;
  /** Key "git log", "git status", "claude", ... */
  children: Record<string, HistSummary>;
  /** Last 60 samples, one per 10 s. `cpu`: process CPU over the window, worker threads included (% of one core; absent from an older daemon). */
  memory: { at: number; rss: number; heapUsed: number; cpu?: number }[];
  /** The 50 slowest events, slowest first. */
  worst: PerfWorst[];
  /** ms from the socket message to the handler start, per request type; absent from an older daemon. */
  queue?: Record<string, HistSummary>;
  /** First-send marks reported by browsers (`perf.client`); absent from an older daemon. */
  client?: Partial<Record<PerfClientMark, HistSummary>>;
  /** Bytes of parsed transcript entries the daemon retains for live mirrors at the last sync (the bounded window); absent from an older daemon. */
  retainedBytes?: number;
  /** The monitor's own JS time since `since` (ms) and the time it was on. */
  cost: { ownMs: number; wallMs: number };
};
export type PerfReport = { daemon: PerfDaemon };
export type ConfigKind = "mcp" | "plugins" | "skills" | "addons";
/** `McpServerStatus.status` of the SDK. */
export type McpStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled";
/**
 * `McpServerStatus` without secrets: `config` has no headers or env, `tools` only names and annotations.
 * `scope`: project, local, user, claudeai, managed, enterprise, dynamic, ... (open set). `error`: the CLI's text.
 */
export type McpServerInfo = {
  name: string;
  status: McpStatus | (string & {});
  scope?: string;
  source?: string;
  error?: string;
  serverInfo?: { name: string; version: string };
  config?: { type: string; command?: string; url?: string };
  tools?: { name: string; readOnly?: boolean; destructive?: boolean }[];
};
/** One scope the MCP add form offers. `label` and `description` override the dialog's localized defaults when present. */
export type McpScopeOption = { value: ConfigScope; label?: string; description?: string };
/**
 * `fixedScope`: the only config scope this CLI writes MCP servers to (user for Codex CLI); absent for Claude, whose add form offers local, user and project.
 * `scopes`: the scopes the add form offers, in order, for a CLI with its own set (Pi: user and project); absent: local, user and project. `fixedScope` takes precedence.
 * `scopeNotes`: note text per scope, shown in the add form and on servers of that scope instead of the default project warning (Pi: project trust); absent: Claude's project warning.
 */
export type McpListResult = { servers: McpServerInfo[]; fixedScope?: ConfigScope; scopes?: McpScopeOption[]; scopeNotes?: Partial<Record<ConfigScope, string>> };
/** `requiresUserAction`: the user signs in at `authUrl`; the server connects once the CLI got the redirect. */
export type McpAuthResult = { authUrl?: string; requiresUserAction: boolean };
/** Add form values as `claude mcp add` takes them: `env` "KEY=value", `headers` "Header-Name: value". */
export type McpAddConfig =
  | { transport: "stdio"; command: string; args: string[]; env: string[] }
  | { transport: "http" | "sse"; url: string; headers: string[] };

/** Claude Code's `skillOverrides` values; the dialog labels them On / Name only / User only / Off. OpenCode's `permission.skill` actions: `allow` = On, `ask` = Ask, `deny` = Off. */
export type SkillState = "on" | "name-only" | "user-invocable-only" | "off";
/** `get_skills_dialog` `handles` as the CLI sends it (snake_case), passed back unchanged to `edit-skill-overrides`. */
export type SkillHandles = { unqualified_name?: string; aliases?: string[]; bare_name_reserved?: boolean };
/**
 * One skill of the "Slash commands" dialog (`get_skills_dialog`). `source`: user, project, plugin, built-in, claude.ai sync, ... (open set).
 * `lockedBy`: why the state cannot be changed: plugin, author, policy, flag, reserved-name (open set). `advertised`: listed as a command.
 */
export type SkillRow = {
  name: string;
  displayName: string;
  description: string;
  source: string;
  /** Absent when the Engine reports no token count (`ConfigGap` `skillTokens`). */
  tokens?: number;
  state: SkillState | (string & {});
  lockedBy?: string;
  advertised: boolean;
  handles?: SkillHandles;
  /** A CLI-managed entry whose dialog row shows its description next to its source: a SKILL.md skill or a custom prompt file. Absent for Claude rows. */
  kind?: "skill" | "prompt";
};
/** session.shellOutput: `truncated` when the file holds more than `output`. */
export type ShellOutputResult = { output: string; truncated: boolean };
export type SkillsResult = { skills: SkillRow[] };
/** `confirmed` false: saved, but the session's dialog still shows the previous state after 5 reads. */
export type SkillsSetStateResult = SkillsResult & { confirmed: boolean };
/** Scope of an installed plugin as `claude plugin list --json` reports it; `managed` and `synced` are not install targets. */
export type PluginScope = ConfigScope | "managed" | "synced" | (string & {});
/**
 * An installed plugin of this project (user, managed, synced, or project/local scope of `cwd`). `id`: `name@marketplace`.
 * `description`, `mcpServers`: from its `.claude-plugin/plugin.json` and `.mcp.json`. `updatable`: the VS Code extension's rule.
 */
export type InstalledPlugin = { id: string; /** Readable package name when the CLI can resolve a manifest (Pi packages); `id` stays the source/settings string. */ name?: string; version?: string; scope: PluginScope; enabled: boolean; projectPath?: string; description?: string; mcpServers?: string[]; updatable: boolean; /** false: the CLI cannot enable or disable this plugin from the app; the dialog hides the switch. */ toggleable?: boolean };
/** A marketplace plugin not installed in this project. `official`: from `anthropics/claude-plugins-official`. */
export type AvailablePlugin = { pluginId: string; name: string; description?: string; marketplaceName: string; official: boolean; sourceUrl?: string; installCount: number };
/** `claude plugin marketplace list --json` row. `source`: github (repo), git / url (url), directory / file (path), npm (package). */
export type MarketplaceInfo = { name: string; source: string; repo?: string; url?: string; path?: string; package?: string; official: boolean };
/** `fixedScope`: the CLI stores every plugin in this scope (e.g. user-wide for Codex); the dialog hides the scope picker and shows the user-level note. */
/** `sourceInstall`: the CLI installs plugins from a plain source string (Pi packages: npm:, git: or a path) instead of a marketplace catalogue. */
/** `marketplacesSupported`: false when the CLI has no marketplace catalogues (Pi); the dialog hides the Marketplaces tab and marketplace-only controls. Absent = true (Claude, Codex, older daemons). */
/** `scopes`: the scopes a source install offers, in order (Pi: user and project); absent: the dialog's default user and project scopes. `scopeNotes`: note text per scope, shown when that scope is selected or for installed packages of that scope (Pi: project trust); absent: no note. */
export type PluginsListResult = { installed: InstalledPlugin[]; available: AvailablePlugin[]; marketplaces: MarketplaceInfo[]; fixedScope?: ConfigScope; sourceInstall?: true; marketplacesSupported?: boolean; scopes?: McpScopeOption[]; scopeNotes?: Partial<Record<ConfigScope, string>> };
export type MarketplacesResult = { marketplaces: MarketplaceInfo[] };
/** `failed`: sessions whose `reloadPlugins()` threw (restart them); `errorCount`: plugin load errors summed. */
export type ReloadResult = { reloaded: number; failed: string[]; errorCount: number };
export type PluginWriteResult = { reload: ReloadResult };
export type PluginUpdateFailure = "timeout" | "policy" | "disabled" | "needs_consent" | "not_installed" | "not_found" | "network" | "other";
/** ok: `message` = the CLI's result line (e.g. already at the latest version); `reload` when the update needs one; `marketplace` = the marketplace that was upgraded (Codex) instead of a single plugin. */
export type PluginUpdateResult = { outcome: "ok"; message?: string; reload?: ReloadResult; marketplace?: string } | { outcome: "failed"; kind: PluginUpdateFailure; message: string };

// Addons (ADR 0022).
/** git `path`: repo-relative folder of the addon, no leading slash; absent = repo root. */
export type AddonSource = { kind: "git"; url: string; ref?: string; path?: string } | { kind: "local"; path: string };
/** An `addon.json` found in a repository by `addons.discover`; `path` "" = repo root; `error`: the file does not read. */
export type AddonCandidate = { path: string; name: string; version: string; description: string; error?: string };
export type AddonView = { id: string; title: string; entry: string; kind: "pane" | "band"; phone?: boolean };
export type AddonCommand = { name: string; description: string; argumentHint?: string };
export type AddonRenderer = ({ fence: string } | { tool: string }) & { entry: string };
/** `when` of an effect: every key must match. `focus-within` / `hover`: booleans; `attr:<data-name>`: `true` present, `false` absent, a string equal. */
export type AddonEffectWhen = Record<string, boolean | string>;
/** An effect (capability `ui.effect`): a sandboxed canvas frame the host places over a part or the window. */
export type AddonEffect = {
  id: string;
  /** A part name of `EFFECT_TARGETS` or `"window"`; any other name is never mounted (lint `effect-target`). */
  target: string;
  entry: string;
  /** `below`: only with target `window`. */
  layer: "above" | "below";
  /** Pixels beyond the target on each side, 0-64. */
  bleed: number;
  when?: AddonEffectWhen;
  /** `data-*` attributes whose values are sent in `effect.state` (besides the ones `when` uses). */
  watch?: string[];
  /** A boolean theme option of this addon that toggles the effect. */
  option?: string;
};
/** Colours per palette key (themes.ts KEYS); `graph`: 8 colours for the Git graph lanes (`--graph-1..8`, the first 6 also `--context-1..6`). A mode may be partial: the web drops incomplete modes. */
export type AddonPalette = Record<string, string | string[]>;
/** Custom properties an addon theme sets per mode (`--name` -> value, protocol addon-theme.ts rules); written into the theme's colour rule. */
export type AddonThemeVars = { light?: Record<string, string>; dark?: Record<string, string> };
/** A user control of a theme (Settings > Appearance) exposed on <html> while the theme is current: `--opt-<id>` (boolean `0`/`1`, select the value, range the number, color the hex) and `data-opt-<id>` (boolean `on`/`off`, select the value). `type` absent = boolean (`default` absent = on). Rules: protocol addon-theme.ts. */
export type AddonThemeOption =
  | { id: string; label: string; type?: "boolean"; default?: boolean }
  | { id: string; label: string; type: "select"; choices: { value: string; label: string }[]; default?: string }
  | { id: string; label: string; type: "range"; min: number; max: number; step: number; default: number }
  | { id: string; label: string; type: "color"; default: string };
/** A file of the addon the manifest names by id (`assets`): the file may be missing (the user fills it), so the repository ships no art. */
export type AddonAsset = { path: string; label?: string };
/** `image` / `mobile`: ids of `assets`. */
export type AddonBackgroundImage = { image: string; mobile?: string };
/** Background of a theme: an image per mode (`mobile`: below the md breakpoint), `veil` = opacity (0..1) of the page background over the image, `panelAlpha` = opacity (0..1) of the main panels (`--panel-alpha`). Shown only while the asset file exists. */
export type AddonBackground = { light?: AddonBackgroundImage; dark?: AddonBackgroundImage; veil?: number; panelAlpha?: number };
/** Slots of a theme (> Slots): `loader`, `done-icon`, `send-icon` = ids of image `assets` shown instead of the built-in mark while the file exists; `thinking-phrases` = per language (`en`, `vi`, `pt-BR`, at most 4) 1..12 phrases of 1..60 characters that replace the "Thinking" label. */
export type AddonThemeSlots = { loader?: string; "done-icon"?: string; "send-icon"?: string; "thinking-phrases"?: Record<string, string[]> };
export type AddonTheme = { id: string; name: string; light?: AddonPalette; dark?: AddonPalette; vars?: AddonThemeVars; background?: AddonBackground; options?: AddonThemeOption[]; slots?: AddonThemeSlots; /** `<theme>` (same addon) or `<addon>:<theme>`: that theme's css, vars, background, slots and options apply under this theme's own (protocol addon-theme.ts `extendsChain`). */ extends?: string; /** A `.css` file of the addon that applies only while this theme is picked: the daemon scopes it when it serves it (`?theme=<id>`). */ css?: string };
export type AddonManifest = {
  name: string;
  version: string;
  description: string;
  capabilities: string[];
  themes: AddonTheme[];
  assets?: Record<string, AddonAsset>;
  /** Agent Deck versions the addon works with (`*`, `x.y.z`, `>=x.y[.z]`, `^x.y[.z]`, `~x.y[.z]`; protocol addon-compat.ts). Absent = any. Outside it the addon state is `error`. */
  agentDeck?: string;
  css?: string;
  views: AddonView[];
  commands: AddonCommand[];
  commandsEntry?: string;
  renderers: AddonRenderer[];
  /** Absent when the manifest declares none. */
  effects?: AddonEffect[];
};
/** needs_approval: declared capabilities not all approved (never enabled). error: the manifest does not load. */
export type AddonState = "enabled" | "disabled" | "needs_approval" | "error";
/** One finding of the addon lint. Warnings only: a finding never blocks an install or an enable. `text` is built by the client from `code` and the fields. */
export type AddonLintCode = "selects-testid" | "unknown-part" | "unprefixed-name" | "top-level-css" | "css-broken" | "css-too-large" | "css-large" | "deprecated-part" | "low-contrast" | "asset-missing" | "asset-large" | "extends-missing" | "effect-target" | "effect-attr";
export type AddonLint = {
  level: "warning";
  code: AddonLintCode;
  /** Addon-relative path of the CSS file. */
  file?: string;
  line?: number;
  /** The part name (`unknown-part` with `^=` `$=` `*=` `|=`: the value as a glob such as `side*`), `@keyframes` / `@font-face` family / `@property` name. `asset-missing` / `asset-large`: the asset id (file in `file`). `extends-missing`: `<theme>` (`suggest` = its `extends` value). `low-contrast`: `<theme>: fg on bg 3.2:1 (dark)`. */
  name?: string;
  /** The prefixed form of `name`; for `unknown-part` the nearest part name (at most 2 edits away). */
  suggest?: string;
  /** `deprecated-part`: the release that removes the part. */
  until?: string;
  /** `selects-testid`: how many selectors. `asset-large`: size in KB. */
  count?: number;
};
/** Per asset id: whether its file exists now (read on every list) and its size in bytes. */
export type AddonAssetState = { present: boolean; size?: number };
export type AddonInfo = { name: string; source: AddonSource; sha?: string; manifest?: AddonManifest; /** Per `manifest.assets` id: the file is there or not. */ assets?: Record<string, AddonAssetState>; /** Lint findings of the manifest and its CSS; absent when there are none. */ lint?: AddonLint[]; approved: string[]; state: AddonState; error?: string; /** Dev mode is on (local folders only). With `error` and a `manifest`: the manifest is the last good one. */ dev?: boolean; /** Dev mode only: changes at every edit of the folder; the client appends it to file URLs (`?v=`). */ rev?: number; /** `/addon/<nonce>/<name>/`: only when enabled. */ base?: string };
export type AddonsListResult = { addons: AddonInfo[]; picks: Record<string, string> };
export type AddonUpdateCheck = { name: string; current: string; latest: string; added: string[]; removed: string[]; error?: string };
