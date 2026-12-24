# Claude Code Web UI

A browser UI that drives real Claude Code TUI sessions (tmux + PTY) in a local daemon, with the upstream files/git/worktree shell. Full fork docs: `docs/terminal-first/`.

> **Fork scope（2026-12-16，ADR-0011；2026-12-18，ADR-0012）**：本 fork 已删除上游的 SDK 会话、OpenCode Engine、composer/聊天时间线、orchestration、inline task、aside、discussion、back marks、fork 子代理、usage ring 等；**TUI Session 是唯一的 Session 形态**。不再有 Session kind、Driver 二态、Handoff、Composer 或 Engine 区分。TUI Session 可跑在多个 TUI **CLI** 上（Claude Code CLI / Codex CLI / Pi CLI，ADR-0012、ADR-0014）；CLI 不是已删除的 Engine。
>
> 上游 `docs/spec.md`、`docs/site/`、`docs/adr/` 保留为上游参考文档（其中 SDK/OpenCode/composer 等章节已不适用）；与 fork 不一致处以本文、`docs/terminal-first/` 与 `docs/terminal-first/adr/0011-tui-only-remove-sdk.md`、`docs/terminal-first/adr/0012-multi-cli-tui-sessions.md` 为准。

## Language

**Daemon**:
The local process that owns all TUI sessions (tmux + PTY), owns project/files/git state, and serves browsers over WebSocket. Single source of truth.
_Avoid_: server, backend

**Hub**:
The Daemon the browser connects to. It routes each request to itself or to the Side that owns the session, terminal or path.
_Avoid_: main daemon, host daemon

**Host-local browser**:
A browser on the Hub's own machine, connected to the Hub over loopback. Only a Host-local browser gets whole-machine **Filesystem tab** and **HOME Terminal** access to any Side; the Hub decides that trust from the real browser connection and carries it to the Side.
_Avoid_: local browser (ambiguous with the local Side), same-machine browser

**Remote browser**:
Any browser that is not a Host-local browser (Tailscale, Relay, another network host, or a browser on a Side's machine that reaches the Hub remotely). It is limited to each Side's allowlisted roots, even when the browser runs on that Side's machine.
_Avoid_: external browser, untrusted browser

**Routing class**:
How the Hub finds the destination of one client message type: `hub` (the Hub only), `session`, `sessionOrPath`, `path`, `terminal`, `named` (a Side by its `side` field), `explicit` (a required `side` that is never inferred: the Filesystem tab and HOME Terminal), `request` (the Side that raised the request) or `fanOut` (every ready Side, answers merged). Every message type has exactly one, declared in `packages/daemon/src/side-routes.ts`; a class reads only its own field.
_Avoid_: route type, target kind

**Side**:
A role: the Hub of a WSL distro, a Docker container or a machine reached over SSH (an **SSH Side**) while another Hub is attached to it and routes sessions, terminals and paths there. One Hub runs per machine; when none runs, the attaching Hub starts one. Never the side panel.
_Avoid_: remote, node, peer Hub, upstream, side panel (different thing)

**SSH host**:
A `Host` entry of the user's ssh config, listed as an SSH Side under its alias. Adding one adds a `Host` entry to the ssh config.
_Avoid_: server, remote, machine

**Grace period**:
How long a Hub that an attach started keeps running with no Hub attached, no browser connected and no turn running (30 min by default, per Side). A Hub the user started never ends by it.
_Avoid_: timeout, keep-alive (the heartbeat that detects a dropped pipe)

**Claude account**:
The Claude credential the Daemon's CLI processes use: Default (the Daemon's environment), the CLI login, or a named token from `claude setup-token`. Local to the Hub; picked in Settings or Project settings. For a TUI Session it is injected into the CLI's environment when tmux starts the session.
_Avoid_: profile, user

**Label**:
The name and icon a user chose for a Project or a Side, stored in the Daemon settings and shared by all browsers. It replaces the folder name or machine label in the UI only; the folder name still finds the project.
_Avoid_: alias, nickname

**Relay**:
A self-hosted server that forwards traffic between browsers and the Hubs of its users, one hostname per Hub. Session content crosses it end-to-end encrypted only.
_Avoid_: proxy, tunnel service, gateway

**Client command**:
A `agent-deck <command>` (status, open, sessions, projects) that asks the running Daemon from a terminal and exits. It never starts a Daemon and never creates the token. It finds the Daemon through `daemon.json` in the config dir.
_Avoid_: CLI session, remote control

**CLI**:
An interactive command-line agent a Session runs on: **Claude Code CLI** (`claude`), **Codex CLI** (`codex`) or **Pi CLI** (`pi`). Fixed per Session; a Session never switches CLI. Not an Engine (the removed SDK/OpenCode abstraction, ADR-0011); see ADR-0012 and ADR-0014.
_Avoid_: engine, agent, harness

**Session**:
One conversation on one CLI (Claude Code, Codex or Pi) in one working directory. In this fork it is either a **TUI Session** (owned by agent-deck, with a record) or an **External terminal conversation** (only a Transcript). Its CLI is fixed when the Session is created (`cli`: `claude`, `codex` or `pi`), and that CLI's transcript is its durable history.
_Avoid_: chat, conversation, thread

**TUI Session**:
A Session run by the Daemon in tmux and driven through the web: one Attach PTY for input/size, `pipe-pane` FIFO + RingBuffer for Live Output/Replay, xterm in the browser, Transcript + Hooks as the read-only semantic side channel. Identified by a Session ID (`adeck_<id>` tmux session), its CLI (`cli`) and its CLI Session ID (`cliSessionId`). TUI is the only Session kind.
_Avoid_: SDK session, composer session, TUI mode

**External terminal conversation**:
A Transcript with no agent-deck TUI record (including transcripts produced before the SDK removal or by a user's own terminal `claude`, `codex` or `pi`). Listed as a read-only row: its transcript/images are readable; while no CLI holds it, Continue in TUI can adopt it as a TUI Session (Codex uses its writer locks; Pi on Linux uses a read-only `/proc` probe that fails closed while any unmarked `pi` process may hold a conversation, and without `/proc` Pi external rows stay read-only). Never renamed, deleted, restarted or closed from the UI; its transcript is never written (C5).
_Avoid_: external TUI, orphan session

**Driver**:
The CLI process (Claude Code, Codex or Pi) that runs a Session at a given moment: inside tmux for a TUI Session, or in the user's own terminal for an external conversation. A Session has at most one live driver. Managers and the UI dispatch through the CLI adapter selected by the record's `cli`; they never branch on a CLI name.
_Avoid_: mode, renderer, view

**CLI adapter**:
The implementation behind `CliAdapter` for one CLI (`claude`, `codex`, `pi`): binary resolution and version preflight, launch command (interactive TUI only; no `codex exec --json`, app-server, ACP, or `pi --mode rpc`), hooks, transcript location/readers, live holders, image lookup/pasted-image attachment and the capability table. A missing or unsupported Codex binary fails only Codex session creation (`codex_missing`, `codex_version_unsupported`, `codex_hooks_unsupported`), and a missing or unsupported Pi binary fails only Pi session creation (`pi_missing`, `pi_version_unsupported`), never Claude or Codex.

**Default CLI**:
The CLI a new TUI Session starts with when `tui.create` sends none: the Project's `cli` override, else global `sessions.defaultCli` (default `claude`), else `claude`. The launch block offers a CLI choice preselected with this value; Settings has a Default CLI row and Project settings has a Session CLI override. Existing rows and old records keep `claude`.

**Transcript**:
The JSONL history a CLI writes: Claude under `~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`; Codex under `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` (or the compressed `.jsonl.zst`, read transparently with bounded decompression); Pi under `<agent-dir>/sessions/--<encoded-cwd>--/<ts>_<id>.jsonl` (or flat under a configured `sessionDir`), as a v3 `id`/`parentId` tree. Read-only in this fork, parsed by its own reader (list/info/messages/subagents/images); never renamed, deleted, decompressed in place or rewritten. Codex rollout discovery reads `session_meta` and excludes subagent child rollouts; `/clear` or `/new` can change the CLI Session ID. Pi discovery reads the `session` header, renders the active branch by default from the last entry's `parentId` chain, follows Pi's `/tree` leaf through an in-process, file-stamp-checked `session_tree` leaf hint (new entries invalidate it; a daemon restart falls back to the last entry; external Pi conversations without the per-session extension also fall back), and `/new`, `/fork` and `/clone` change the CLI Session ID (adopted from `session_start`). Claude titles come from `custom-title` (user-set) > `ai-title` (CLI-generated) > legacy `summary` > the first human prompt (its first line, capped) > the folder name; `last-prompt` is never a title. Codex titles come from `$CODEX_HOME/session_index.jsonl` (`thread_name`), falling back to the first human prompt (first line, capped) and then the folder name. Pi titles come from a `session_info` name (`/name` or `--name`), falling back to the first human prompt (first line, capped) and then the folder name. A TUI Session's `userTitle` is set only by an explicit rename; otherwise its title tracks the current conversation's transcript, and `/clear` or `/new` re-derives it. Codex rollouts carry no permission requests (live hooks only); user prompt images (`local_image` / `input_image`) and `view_image` results replay read-only through the shared media seam, and a truncated or partial rollout degrades to its complete lines. Pi sessions store pasted images inline as base64 content blocks. In a browser Pi Session, a pasted or dropped image is uploaded into that Session's upload folder and the per-session extension's scoped `input` transform turns only that uploaded image path into a Pi image content block; typed paths stay plain text.
_Avoid_: session store, chat log

**Hook Event**:
A lifecycle callback a CLI emits (Claude Code: SessionStart, PreToolUse, PermissionRequest, UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop, SubagentStop, SessionEnd, Notification, …; Codex: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, Stop, SubagentStop, SessionEnd, Notification, PreCompact, PostCompact, SubagentStart, Interrupt; no PostToolUseFailure). Injected per TUI Session by its CLI adapter (Claude via `--settings`, Codex via its env-guarded `hooks.json` entry per ADR-0012 §8) and delivered to the loopback endpoint. Best-effort; never blocks the TUI or session creation. Pi has no hook config: its adapter loads a per-session `--extension <file>` whose events (`session_start`, `session_shutdown`, `before_agent_start`, `tool_call`, `tool_execution_end`, `agent_settled`, `ui_prompt_start`/`ui_prompt_end`, `session_info_changed`, `session_tree`, compact events, `project_trust`) are posted to the same loopback endpoint, and whose single scoped `input` transform attaches this Session's uploaded images (ADR-0014).
_Avoid_: SDK event, stream event

**Activity**:
The state derived from Hook Events and process state: running, needs_input, idle, error; drives the sidebar and tab badges.

**Permission request**:
A pending tool permission prompt shown by the TUI itself. The Daemon receives a `PermissionRequest` hook and shows a read-only **Permission Card** in the browser; the browser never answers it. Pi has no built-in permission prompt (its `permissionCard` capability is a gap); Pi extension UI prompts and the project-trust prompt only mark Needs input.
_Avoid_: approval, prompt (prompt = user turn text)

**Needs input**:
Session condition where a permission prompt (or question) is pending. Triggers a push notification.
_Avoid_: waiting for user

**Shell Terminal**:
A plain shell terminal entity (not a Session) with its own PTY, Replay, input and close, parallel to and distinct from TUI Sessions. The Side's Daemon keeps it in memory only while its shell runs; it is not a tmux session and does not survive a Daemon restart. It runs as the Side daemon's user without a roots sandbox, like a Session terminal.
_Avoid_: terminal session

**Interactive Command**:
A slash command provided only by the real Claude Code TUI, e.g. `/ship`, `/steward`; visible and usable in agent-deck TUI Sessions.
_Avoid_: SDK command

**Project**:
A working directory the user added in agent-deck: opened with "Open project" (also by picking a recent project), the cwd of a TUI Session created in the web app, or a project reached by a link or notification click to one of its sessions (not by a reconnect or a page load). Cwds that only have terminal CLI transcripts are recent projects, not projects, until added. New TUI sessions start in a project. Removing one hides it from the list; files and transcripts stay.
_Avoid_: workspace, folder (folder = any directory in the folder browser)

**Project settings**:
Values that apply to one Project only: its Label, commit message instruction and Claude model, overrides of some global settings (default CLI, Claude account, local history, Jira URL/email/ticket filter/branch template). An unset value inherits the global setting; overrides apply when a Session is created or a request is made. The Jira token is kept per Jira site (scheme, host, port) and shared by the global settings and every Project on that site. Keyed by Side and cwd. Its Worktrees use the Project's values; a Project on a Side keeps them on that Side (the Claude account stays on the Hub). Private to the machine and never committed; kept when the Project is removed. Engine/model/effort/permission-mode/inline-task overrides were removed with the SDK sessions. Browser view state (selected repository, selected terminal) is not Project settings.
_Avoid_: workspace settings, repo settings, local settings (Claude Code's settings.local.json is a different thing)

**Repository**:
The Projects whose main checkouts have the same `origin` (normalized: host and path, no scheme, user, port or `.git`), on any Side. The sidebar shows one group per Repository. A Project without `origin` is its own Repository. Not the git repository selector of the Graph tab, which picks among a Project's own and Nested repositories.
_Avoid_: repo group, remote

**Worktree**:
A linked git worktree of a project's repository, identified by its directory. The repository's own checkout is the main worktree. Its sessions show under the project without adding it.
_Avoid_: workspace, sandbox

**Nested repository**:
A git repository below a project's folder that is not the project's own repository: a submodule (listed in its parent's `.gitmodules` and checked out) or an independent repository with its own `.git`. Found as VS Code finds them (Settings › Files & Git › Git repositories); shown in the repository selector and the file tree marks. Not a Project, not a Worktree.
_Avoid_: subrepo, child repo, workspace repo

**Selected repository**:
The one repository of a project that the Changes and Git graph panes show, picked in the repository selector (a tree: own repository > submodules > nested repositories); remembered per project in the browser. Default: the project's own repository.
_Avoid_: active repository, current repo

**Branch source**:
Where a new worktree's branch comes from: a Jira ticket (new branch named from it), an existing Branch (local or remote, checked out as is) or a free Name (new branch). The three tabs of the Create worktree modal.
_Avoid_: worktree type, origin

**Jira ticket**:
A Jira work item a new worktree's branch is named from. A Jira ticket in the Create worktree modal is not a skill **Ticket**.
_Avoid_: issue, work item, story

**Spec**:
The requirements document of one feature, written by Matt Pocock's `grill-with-docs` → `to-spec` skills as `.scratch/<feature-slug>/spec.md` in the Project's checkout. It is CLI-agnostic: the Daemon reads the file, never a CLI's private plan mode or transcript. The **Spec** pane (internal pane id `plan`) is this document, not the CLI's plan mode; the terms `plan mode` and `ExitPlanMode` keep their CLI meaning. Scoped to the Project cwd, not to a Session and not merged across worktrees.
_Avoid_: Plan pane, PRD, design doc, CLI plan mode

**Ticket**:
One vertical work unit from Matt Pocock's `to-tickets` skill, implemented by `implement-spec`. Storage follows the Project's issue tracker (`docs/agents/issue-tracker.md`): GitHub issues via `gh` when available, otherwise `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, one file per ticket. A `.scratch` ticket has `Status:`, `Blocked by:` and acceptance `- [ ]` checkboxes; comments are appended under `## Comments`. The tracker is configuration, not code: the GitHub repository is resolved from `origin` at runtime. A **frontier** ticket is open, unblocked and unclaimed. Scoped to the Project cwd; a worktree sees its own checkout.
_Avoid_: issue (for a skill Ticket), task, backlog item, work item

**Artifact**:
An HTML deliverable published alongside a Spec. Claude Artifacts and local `.scratch/**/*.html` pages coexist in the **Artifacts** pane and are labelled with their source. Local pages are previewed through the existing `fs.htmlPreview` sandbox (allowlist and symlink checks, 16 MiB cap); there is no cloud store and no separate preview request. Scoped to the Project cwd.
_Avoid_: preview, mockup, dashboard (when it means an HTML page)

**Created branch**:
A branch agent-deck created for a new worktree, marked `branch.<name>.agentDeckCreated = true` in git config (ADR 0005). Deleting the worktree deletes it; any other branch stays unless the user asks.
_Avoid_: owned branch, temp branch

**Conflict banner**:
The strip at the top of the Changes tab while the repository has an unfinished merge, rebase, cherry-pick, revert or am, or unmerged files alone. It lists the conflicted files and offers Continue (Mark resolved) and Abort; the commit box is hidden meanwhile. (The old SDK "Resolve with Claude" action is removed.)
_Avoid_: merge bar, conflict panel

**Turn**:
One user prompt and the work the TUI's CLI does until it returns to idle; hooks and transcript entries group messages by turn.
_Avoid_: exchange, round

**Subagent run**:
One Agent/Task call: a child agent with its own timeline, inside one turn of the parent session. Stored in the parent's transcript; the read-only Transcript panel renders it as a run card.
_Avoid_: child session, subtask

**Part**:
One unit of the read-only normalized transcript model (`assistant_text`, `tool_call`, `permission_request`, ...) rendered by the TUI Transcript panel. The UI renders only parts.
_Avoid_: block, chunk

**Tool card**:
The UI rendering of a `tool_call` merged with its `tool_result`, grouped by `toolUseId` in the read-only Transcript panel.

**Permission mode**:
Claude Code CLI's tool-approval mode (default, acceptEdits, plan, auto, bypass). It belongs to the CLI and is changed in the TUI; the Daemon has no permission-mode setting.
_Avoid_: approval mode, auto-approve

**Files tab**:
The pane with the file tree and the editor tabs, rooted at the owner's folder (side panel by default, or a main-area tab "Files · <project>").
_Avoid_: explorer

**Filesystem tab**:
The pane that shows one Linux/POSIX machine's files outside any Project. Its owner is a Side, not a session; one tab per Side, and its main-area tab label includes the Side (e.g. `Filesystem · hub`). A Host-local browser gets a tree rooted at `/`, opens at that Side's HOME, and gets every file operation a Files tab has (subject to the daemon's OS permissions), without the Project parts (Changes, Git graph, git marks, Timeline). A Remote browser sees only that Side's allowlisted roots: several roots appear as a synthetic Roots list (a single root is entered directly), the breadcrumb starts at the top-level root, Up stops there, and the HOME shortcut is available only when HOME is inside a root. Nothing outside the roots is probed or reported: a symlink whose target resolves outside them is shown as an out-of-bounds entry without following it or revealing the target. The tree lists all real entries: only directories expand, ordinary files and symlinks inside the permitted boundary can be opened by target (operations act on the link entry itself), and sockets, FIFOs and device nodes are display-only. `/`, each mount point, and any directory whose subtree contains a mount point cannot be renamed, deleted or moved; `/proc`, `/sys` and `/dev` are read-only and excluded from search. Rename, delete and move keep the Files tab's in-use protection: a path that is or contains a recorded TUI Session's cwd, a worktree being removed, or an open Shell Terminal's start cwd is refused. Moving to another mount point (EXDEV) is refused in v1 with a copy-then-delete hint. find-in-files and batch Replace act only on the explicitly selected directory, do not descend into nested mount points, and are disabled at `/`; Replace keeps a preview and confirmation. Directories load lazily and re-read on the reload button with no background watch; a directory that cannot be read gets an inline error row with retry while the rest stays usable. There is no browser-style back/forward history in v1. Saves inside the allowlisted roots keep Local history, while whole-machine edits outside them do not create Local history snapshots. If a browser loses whole-machine trust or the Side's roots shrink while the tab is at a now-forbidden path, the tab keeps its path, shows a no-access state with retry, and keeps any draft read-only instead of silently rewriting the path. Native Windows Sides are unsupported.
_Avoid_: explorer, global files, local files

**Changes tab**:
The side-panel pane that reviews file changes as diffs, in one of three modes: Uncommitted (working tree against HEAD) or Branch (working tree against a branch); the old SDK session-owned diff mode was removed.
_Avoid_: review panel

**Rollback**:
Discarding the uncommitted changes of a file or a hunk, back to HEAD; an added file is deleted. IntelliJ's term.
_Avoid_: revert (a commit that undoes another commit), discard, reset

**Smart checkout**:
Checkout of a branch when local changes conflict with it: stash the tracked changes, check out, re-apply them (staged state is not kept). IntelliJ's term.

**Branch switcher**:
The Git graph's branch popup. Its All branches and HEAD rows set the graph's display range; clicking a Local or Remote branch checks it out (a remote branch with an existing local branch of the same name checks out that local branch; otherwise a new local branch tracking it). Switching keeps the display range. IntelliJ's branch widget.
_Avoid_: branch filter, branch list

**Pull request entry**:
The Git graph action "Create pull request…" (GitLab: "Create merge request…"): it opens the hosted repository's create page for a local branch in a new browser tab and never creates the request itself. Offered for a local branch pushed to its remote that is not that remote's default branch and in the same repository; otherwise disabled with the reason. Shown in the Fetch dropdown for the current branch and in a local branch's context menu, for GitHub, GitLab, Bitbucket Cloud and Bitbucket Server/Data Center remotes.
_Avoid_: PR dialog, forge integration

**Local history**:
Snapshots of a file's content kept by agent-deck outside git (ADR 0010): on a Files-tab save, on an agent Edit/Write, and before a agent-deck git write that loses content. It is kept only for files inside a Side's allowlisted roots; whole-machine Filesystem edits outside those roots do not create Local history snapshots. Restorable from the Timeline on Files tabs. VS Code's term.

**Timeline**:
The section under the file tree listing the selected file's Local history entries and git commits, newest first.
_Avoid_: file history (only its git half)

**Editor state**:
The open editor tab, draft, cursor/undo history and disk-conflict state of one file, identified by its Side and canonical path. A Session's Files tab, the file dialog, a Filesystem tab and a standalone file tab share it for the same Side and path; the same absolute path on different Sides is separate. A Filesystem tab shows all open editor tabs of its Side regardless of the directory being browsed; a Session Files tab keeps its folder filter. Tabs are kept in the browser's `localStorage` and unsaved drafts in `sessionStorage` (this browser tab only), keyed by Side and canonical path — including whole-machine paths — and never in the Daemon or Local history. Editor tab labels show the filename and add the Side only when different Sides would otherwise show the same path or filename.
_Avoid_: editor session, document

**File dialog**:
The large modal that shows the Files tab (tree, tabs, editor) over the same editor state. Pop out opens it; file references in the Transcript panel open it at a line. Not the popup viewer (the dialog for a diff or a file).
_Avoid_: popup viewer, file popup

**Split view**:
The session area showing a session and one more pane (another session, or one of its panes) at once, side by side or stacked; each region is a **split**. One split is active and shows the active tab (the current session for the side panel, terminal and commands). Not a tab group (the project chip). A split always contains at least one session; a standalone pane can be in a split only beside a session, never with another standalone pane as its partner. Git graph is never in one.
_Avoid_: group, editor group

**In-app notification**:
A notice card in the open page about another session that needs input or finished. Per browser, on by default (Settings › General › Notifications).
_Avoid_: toast (the component), alert, banner

**Signal only**:
A browser-wide timeline setting (Settings > General > Timeline, palette, Ctrl+Alt+S; one value for every session) that folds each run of tool cards into one line ("4 tool calls · Read 3 · Grep 1"); prompts, text, errors and pending requests stay expanded. Applies to the read-only TUI Transcript panel.
_Avoid_: compact mode

**Focus**:
The app-level page (sidebar row, pinned tab, `#focus`) that lists sessions that need a look (needs input, error, finished unread) across all projects.
_Avoid_: inbox, queue page

**Side panel**:
The dock area on the right or left of the session view; its tabs are panes (Changes, Files, Git graph, Terminal).
_Avoid_: sidebar (the project and session list), side (a Side is a Daemon)

**Pane**:
Something the user can show and place: a kind and an owner (a session, or a Side for a standalone pane). Files, Git graph and Terminal can also be main-area tabs (`files:<session>`, `graph:<session>`, `terminal:<session>`). An addon pane is a view an Addon declares; its identity is the addon, the view and the owner session.
_Avoid_: view, panel (a panel is a dock area), widget, document

**Owner session**:
The session a pane belongs to; a session pane owns itself. It is fixed. Closing the owner's tab does not close its other panes. A standalone pane has none.

**Standalone pane**:
A pane with no owner session, owned by a Side: a Filesystem tab, a HOME Terminal page, or a standalone file tab. It exists only in the main area and is never in a dock; while one is active, the dock is hidden and the panel toggle is disabled, and returning to a session restores the previous dock state. It can share a split only with a session, never with another standalone pane. Its tab and active-tab hash are remembered in the browser's workspace layout, not shared between browsers or stored in the Daemon. A HOME Terminal page holds one or more Shell Terminals for its Side's HOME: it lists only the Shell Terminals created from the HOME Terminal entry (home-owned for that Side), shared by browsers on that Side; a Session's terminal panel does not list that group even when the Session cwd is HOME. Closing the page only detaches from them, and only closing a shell ends it. After the last shell exits the page stays open with an empty state. Standalone main-area tab labels always include the Side (`Filesystem · hub`, `Terminal · docker`). Choosing another Side from the page opens or focuses that Side's existing tab instead of changing this tab's Side; a tab whose Side is temporarily unavailable stays open with its status and retry, and only removing that Side from the configuration closes its standalone tabs. The standalone file tab is an item opened by absolute path (`file:@<side>:<path>`); outside the allowlisted roots it is read-only and only a Host-local browser can open it.
_Avoid_: sessionless pane, global pane

**Kind home**:
Where a pane kind shows in this browser: side panel, bottom panel or main area (`agent-deck.layout`). Files, Git graph and Terminal can be main; Changes never.

**Pane identity**:
What "already open" compares: the owner's folder for Files, Git graph and Terminal (one tab per project folder), the owner session for addon panes, the Side for a Filesystem tab, the Side and its HOME for a HOME Terminal page.
_Avoid_: instance

**HOME**:
The home directory of the process user running the Daemon on a Side (`$HOME` / `os.homedir()`). It is resolved separately on each Side and is the initial directory of that Side's Filesystem tab and HOME Terminal; it is not a Project root or the TUI Session Working Directory.
_Avoid_: project home, session home

**Main area**:
The tab strip and the area under it (one tab, or two splits).

**Current session**:
The owner of the active main tab. The dock areas, Changes, Files, Terminal and the commands follow it; the New session tab and Focus keep the rule they had. An active standalone pane has no current session, so the dock is hidden.

**Item**:
A single file shown as its own tab ("Open in tab"): a file tab `file:<session>:<path>` exists; an item has no kind home in a dock and is never in Files.

**Workspace layout**:
The tabs of this browser window with their order, pins, split, Docked sessions, closed-tab stack and active tab, and the rules between them (`workspace-layout.ts`).
_Avoid_: layout alone (Layout = kind homes, `agent-deck.layout`)

**Docked session**:
A session tab shown in the side or bottom panel instead of the tabs bar (wide screens). It keeps its place in the stored tab list but is never the current session.

**View cache**:
The browser's IndexedDB copy of the last session list and read-only transcript views, drawn at page load before the socket opens. A cache only, never a source of truth; dropped when the Daemon identity or token changes; SDK session/event entries from older versions are discarded.
_Avoid_: offline mode, local history (that is the Daemon's file store)

**Config scope**:
Where an MCP server (or plugin setting) is saved: local = this project, private to you (`~/.claude.json` project entry); user = all your projects; project = shared in the repo (`.mcp.json`). Claude Code's own term. The config dialogs in agent-deck edit Claude Code's own configuration for TUI sessions. A Pi project has no local scope: Pi MCP servers use user (`<agent-dir>/mcp.json`) or project (`<project>/.pi/mcp.json` / `.pi/settings.json`), and Pi ignores project files until the project is trusted in Pi (agent-deck never approves trust).
_Avoid_: permission rule scope (different thing)

**Skill state**:
How much of a skill Claude sees: On (listed with its description, and yours to invoke), Name only (listed by name), User only (yours to invoke, Claude does not see it), Off (hidden from both). Claude Code's `skillOverrides` values `on`, `name-only`, `user-invocable-only`, `off`; set in the "Slash commands" dialog.

**Plugin**:
A Claude Code plugin, `name@marketplace`: commands, skills, agents, hooks and MCP servers in one package; installed from a marketplace and enabled per config scope (`enabledPlugins` in the user, project or local settings file). Pi instead installs packages from a local path, npm or git source into user/project settings (presence means enabled; the Plugins dialog hides marketplaces for Pi and lists package names/description/version plus any bundled skills and prompts read-only).
_Avoid_: extension, addon (different thing)

**Addon**:
A agent-deck customization that runs in the browser: a theme, panes, slash commands or renderers for messages. Installed by the owner from a git repository or a local folder, on the Hub only, and active in every browser that connects. It acts only through the capabilities it declares, and never submits a prompt by itself.
_Avoid_: plugin, extension, mod, UI mod

**Claude Code mod**:
A Claude Code plugin with a hooks module that hooks engine events and draws on Claude Code's own surfaces. Its engine hooks run in agent-deck sessions; its drawings do not.
_Avoid_: mod (alone), addon

**Marketplace**:
A plugin catalog known to the Claude Code CLI (a GitHub repo, git or URL source, a local directory or file, an npm package).
_Avoid_: plugin store, registry

**Guided tour**:
The first-use walkthrough: a dimmed page, a spotlight on one real control and a popover with Back, Next and Skip, in two chapters (Basics, Your session). Per browser; restarted from Settings › Help & diagnostics › Guide or the palette ("Show guide").
_Avoid_: onboarding, walkthrough, wizard
