// The Hub's routing table (CONTEXT.md "Routing class"): the one place that says where each client message goes.
// A new ClientMessage type without a row here is a typecheck error (and fails side-routes.test.ts).
import type { ClientMessage } from "@agent-deck/protocol";

/** What the router does when the destination is a Side (the Hub's own daemon always runs the message as is). */
export type OnSide = "forward" | "unsupported" | "media" | "page" | "openApp";

/**
 * `by` = how the destination is found; each class reads only its own field(s):
 * - `hub`: the Hub; never forwarded, `side`, `sessionId`, `cwd`, `path` and `terminalId` are ignored.
 * - `session`: the owner of `sessionId` (an unlisted ID is looked up on every Side; contested = `side_conflict`).
 * - `sessionOrPath`: `sessionId` when it is a string, else the folder of `cwd`/`path`.
 * - `path`: the Side that owns `cwd ?? path`, else the Hub.
 * - `terminal`: the Side that owns `terminalId`, else the Hub (`tui:<sessionId>` resolves by session ownership, ADR 0048).
 * - `named`: only `side`; absent or `"local"` = the Hub (`session.list` pulls one target, ADR 0048).
 * - `explicit`: a required `side` that names the Hub or an existing, ready Side (ADR 0015); absent or unknown is
 *   refused and never inferred from a path.
 * - `request`: the Side that raised `requestId`, else the Hub.
 * - `fanOut`: the router splits the message over the Hub and every ready Side (`push.focus`, `fs.watch`).
 * The forwardable classes (`session` … `explicit`) honour an explicit `side` first (unknown/offline side = error, never a fallback); `hub`, `request` and `fanOut` never do, except `fs.watch` whose explicit `side` sends its paths to that Side only.
 */
export type Route = { readonly by: "hub" | "request" | "fanOut" | "explicit" } | { readonly by: "session" | "sessionOrPath" | "path" | "terminal" | "named"; readonly onSide?: OnSide };
export type RouteClass = Route["by"];

const HUB: Route = { by: "hub" };
const REQUEST: Route = { by: "request" };
const FAN_OUT: Route = { by: "fanOut" };
const SESSION: Route = { by: "session" };
const SESSION_OR_PATH: Route = { by: "sessionOrPath" };
/** `tui.image` / `tui.transcriptMedia`: the side finds the image and issues its own URL; the hub re-signs a URL and proxies the bytes via `media.read` (opts.media). */
const SESSION_OR_PATH_MEDIA: Route = { by: "sessionOrPath", onSide: "media" };
const PATH: Route = { by: "path" };
/** `fs.htmlPreview`: the side builds the preview, the hub issues its own URL and streams the bytes (`opts.page`). */
const PATH_PAGE: Route = { by: "path", onSide: "page" };
/** `fs.media`: a file on a Side is proxied in pieces (`opts.media`). */
const PATH_MEDIA: Route = { by: "path", onSide: "media" };
/** `fs.openExternal`: only a Host-local browser may ask (ADR 0032): a WSL Side opens the app there, an SSH Side is validated there and opened by the Hub machine's editor (Remote-SSH), and the custom editor command is the Hub's own. A Remote browser is refused with `not_local` and opens its own VS Code, Cursor or OpenIDEA. */
const PATH_OPEN_APP: Route = { by: "path", onSide: "openApp" };
const TERMINAL: Route = { by: "terminal" };
const NAMED: Route = { by: "named" };
/** Whole-machine Filesystem / HOME Terminal (ADR 0015): `side` is required and must name the local daemon or an existing, ready Side; never inferred, never implicitly started. */
const EXPLICIT: Route = { by: "explicit" };

export const ROUTES: { readonly [T in ClientMessage["type"]]: Route } = {
  // Per-target list (ADR 0048): no `side` or "local" is this Hub's list; `side` is forwarded to that Side only.
  "session.list": NAMED,
  "session.ids": HUB,
  "sessions.search": PATH,
  "project.open": PATH,
  "project.remove": PATH,
  "project.create": PATH,
  "project.clone": PATH,
  "project.cloneCancel": PATH,
  "settings.get": NAMED,
  "settings.set": HUB,
  "settings.project": HUB,
  // Provider apply (ADR-0049): only the Hub's own CLI user-level config is written; never forwarded to a Side.
  "provider.preview": HUB,
  "provider.apply": HUB,
  "jira.token": HUB,
  "claude.account.add": HUB,
  "claude.account.remove": HUB,
  "claude.account.test": HUB,
  "codex.account.add": HUB,
  "codex.account.remove": HUB,
  "codex.account.test": HUB,
  "jira.test": HUB,
  "jira.search": HUB,
  "perf.report": HUB,
  "perf.client": HUB,
  "perf.clear": HUB,
  "fs.list": PATH,
  // A session image belongs to the machine that owns the session (a Side's `tui.imagePaste` accepts only its own upload folder); a draft
  // upload routes by its project cwd. This Hub's own uploads stay local as before.
  "fs.upload": SESSION_OR_PATH,
  "side.start": HUB,
  "side.updateRemote": HUB,
  "side.check": HUB,
  "side.list": HUB,
  "side.remove": HUB,
  "side.discover": HUB,
  "ssh.add": HUB,
  "side.prefs": HUB,
  "fs.search": PATH,
  "fs.grep": PATH,
  "fs.replace": PATH,
  "fs.replaceUndo": PATH,
  "ping": HUB,
  "push.key": HUB,
  "push.subscribe": HUB,
  "push.focus": FAN_OUT,
  "fs.openExternal": PATH_OPEN_APP,
  "fs.openExternalTarget": HUB,
  "fs.read": PATH,
  "fs.outside": HUB,
  "fs.media": PATH_MEDIA,
  "fs.htmlPreview": PATH_PAGE,
  "spec.list": PATH,
  "spec.read": PATH,
  "spec.close": PATH,
  "tickets.list": PATH,
  "tickets.read": PATH,
  "tickets.update": PATH,
  "artifact.list": PATH,
  "work.list": PATH,
  // Workflow actions create/reuse Hub TUI Sessions and live on the Hub's tmux (ADR-0046, ADR-0002); Side projects are out of scope.
  "workflow.action": HUB,
  "media.read": PATH,
  "preview.read": HUB,
  "fs.write": PATH,
  "history.list": PATH,
  "history.read": PATH,
  "history.restore": PATH,
  "history.rename": PATH,
  "history.delete": PATH,
  "history.create": PATH,
  "fs.create": PATH,
  "fs.rename": PATH,
  "fs.walk": PATH,
  "fs.copy": NAMED,
  "fs.readChunk": PATH,
  "fs.writeChunk": PATH,
  "fs.delete": PATH,
  "fs.duplicate": PATH,
  "fs.watch": FAN_OUT,
  "terminal.create": PATH,
  "terminal.list": PATH,
  "terminal.attach": TERMINAL,
  "terminal.detach": TERMINAL,
  "terminal.input": TERMINAL,
  "terminal.resize": TERMINAL,
  "terminal.close": TERMINAL,
  "machine.info": EXPLICIT,
  "machine.list": EXPLICIT,
  "machine.read": EXPLICIT,
  "machine.write": EXPLICIT,
  "machine.create": EXPLICIT,
  "machine.rename": EXPLICIT,
  "machine.copy": EXPLICIT,
  "machine.walk": EXPLICIT,
  "machine.readChunk": EXPLICIT,
  "machine.writeChunk": EXPLICIT,
  "machine.delete": EXPLICIT,
  "machine.duplicate": EXPLICIT,
  "machine.openExternal": EXPLICIT,
  "machine.openExternalTarget": HUB,
  // Databases follow the target (ADR-0048): absent / "local" is this Hub's own sources; `side` asks that Side's sources while
  // the Hub still allocates/listens the Data endpoint and relays bytes through the Side pipe.
  "databases.list": NAMED,
  "databases.connection": NAMED,
  "databases.forget": NAMED,
  "machine.search": EXPLICIT,
  "machine.grep": EXPLICIT,
  "machine.replace": EXPLICIT,
  "machine.replaceUndo": EXPLICIT,
  "machine.terminal.list": EXPLICIT,
  "machine.terminal.create": EXPLICIT,
  "machine.terminal.attach": EXPLICIT,
  "machine.terminal.detach": EXPLICIT,
  "machine.terminal.input": EXPLICIT,
  "machine.terminal.resize": EXPLICIT,
  "machine.terminal.close": EXPLICIT,
  // TUI Sessions follow their owning Side (ADR 0048): `tui.create` routes by its cwd/path; session-scoped lifecycle and
  // terminal actions by the session's owner; transcript/context/image reads by session or an external conversation's cwd.
  "tui.create": PATH,
  "tui.attach": SESSION,
  "tui.detach": SESSION,
  "tui.restart": SESSION,
  "tui.close": SESSION,
  "tui.rename": SESSION,
  // Handoff runs entirely on the source Session's owning Daemon (same machine .scratch/handoff path; ADR-0055).
  "tui.handoff": SESSION,
  "tui.handoffs": SESSION,
  "tui.handoffDeliver": SESSION,
    "tui.handoffRetry": SESSION,
  "tui.handoffDismiss": SESSION,
  "tui.delete": SESSION,
  "tui.transcript": SESSION_OR_PATH,
  "tui.transcriptPrompts": SESSION_OR_PATH,
  "tui.context": SESSION_OR_PATH,
  "tui.image": SESSION_OR_PATH_MEDIA,
  "tui.imagePaste": SESSION,
  "tui.transcriptMedia": SESSION_OR_PATH_MEDIA,
  "git.status": PATH,
  "git.refs": PATH,
  "git.repos": PATH,
  "git.log": PATH,
  "git.commit": PATH,
  "git.fileAt": PATH,
  "git.blame": PATH,
  "git.diff": PATH,
  "git.fetch": PATH,
  "git.branch": PATH,
  "git.push": PATH,
  "git.commitFiles": PATH,
  "git.rollbackPreview": PATH,
  "git.rollback": PATH,
  "git.rollbackHunk": PATH,
  "git.merge": PATH,
  "git.rebase": PATH,
  "git.continue": PATH,
  "git.abort": PATH,
  "git.branchCreate": PATH,
  "git.tagCreate": PATH,
  "git.tagSigning": PATH,
  "git.tagCancel": PATH,
  "git.tag": PATH,
  "git.tagRemote": PATH,
  "git.tagDelete": PATH,
  "git.checkout": PATH,
  "git.commitMenu": PATH,
  "git.undoCommit": PATH,
  "git.revert": PATH,
  "git.cherryPick": PATH,
  "git.reword": PATH,
  "git.rewordCancel": PATH,
  "git.reset": PATH,
  "git.operation": PATH,
  "git.stashList": PATH,
  "git.stashPush": PATH,
  "git.stashApply": PATH,
  "git.stashPop": PATH,
  "git.stashDrop": PATH,
  "git.commitMessage": PATH,
  "git.commitMessageCancel": PATH,
  "git.pull": PATH,
  "worktree.create": PATH,
  "worktree.branches": PATH,
  "worktree.pr": PATH,
  "worktree.status": PATH,
  "worktree.cached": PATH,
  "worktree.cancel": PATH,
  "worktree.remove": PATH,
  "mcp.list": PATH,
  "mcp.toggle": PATH,
  "mcp.reconnect": PATH,
  "mcp.authenticate": PATH,
  "mcp.oauthCallback": PATH,
  "mcp.clearAuth": PATH,
  "mcp.cancelAuth": PATH,
  "mcp.add": PATH,
  "mcp.remove": PATH,
  "skills.list": PATH,
  "skills.setState": PATH,
  "plugins.list": PATH,
  "plugins.install": PATH,
  "plugins.uninstall": PATH,
  "plugins.setEnabled": PATH,
  "plugins.update": PATH,
  "plugins.reload": PATH,
  "marketplace.list": PATH,
  "marketplace.add": PATH,
  "marketplace.remove": PATH,
  "marketplace.update": PATH,
  "addons.list": HUB,
  "addons.install": HUB,
  "addons.discover": HUB,
  "addons.checkUpdate": HUB,
  "addons.update": HUB,
  "addons.approve": HUB,
  "addons.setEnabled": HUB,
  "addons.setDev": HUB,
  "addons.uninstall": HUB,
  "addons.pickRenderer": HUB,
  "update.check": HUB,
  "update.install": HUB,
  "update.restart": HUB,
  "daemon.stop": HUB,
  "daemon.restart": HUB,
  "launcher.shortcut": HUB,
};

/**
 * The route of a message type. An unknown or malformed type is `named`: with an explicit `side` it reaches that Side (a newer Side may know
 * a type this Hub does not), without it the Hub answers `unknown_type`. No other field routes it.
 */
export function routeOf(type: unknown): Route {
  if (typeof type === "string" && Object.hasOwn(ROUTES, type)) return ROUTES[type as ClientMessage["type"]];
  // An unknown `machine.*` message must fail closed: never fall back to `named` (a default local or implicit Side).
  if (typeof type === "string" && type.startsWith("machine.")) return EXPLICIT;
  return NAMED;
}
