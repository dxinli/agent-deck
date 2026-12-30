// GH-612: "Reveal in file manager / Open in editor / Open with default app" entries of the file context menus, as data.
import { editorLabel, isRemoteEditor, LOCAL_SIDE, type EditorId, type RemoteUriEditorId } from "@agent-deck/protocol";
import { t } from "./i18n.ts";
import { dirName } from "./paths.ts";

export type ExternalHow = "reveal" | "default" | EditorId | "custom";
export type ExternalId = `ext:${ExternalHow}`;
export type ExternalEntry = { id: ExternalId; how: ExternalHow; label: string; /** The full label, for a name the menu row truncates. */ title?: string; disabled?: boolean; testId: string };
export type EditorInfo = { id: EditorId | "custom"; label: string };
/** The menu entry of Settings › Open in app (GH-646): its name, else the program of the command; none when no command is set. The daemon builds the same label for settings.get. */
export const customEditor = (e?: { command: string; name: string }): EditorInfo[] => {
  const label = e ? editorLabel(e) : "";
  return e?.command.trim() && label ? [{ id: "custom", label }] : [];
};
export type OpenExternalOptions = { isDir?: boolean };
/** `run` asks the daemon to open `path` (a session folder `cwd` holds it), except on a Remote browser: there it opens the client's VS Code / Cursor / OpenIDEA via URI. `runOnSide` opens a Filesystem Tool view path on an explicit Side (`machine.openExternal` locally, URI remotely); absent from the context: no Open in app menu. */
export type OpenExternal = {
  editors: EditorInfo[];
  /** This browser is not on the daemon machine: only URI-capable editors (VS Code / Cursor / OpenIDEA) via Remote-SSH, opened on the browser's device (ADR 0032). */
  remoteBrowser?: boolean;
  run: (path: string, how: ExternalHow, cwd: string, opts?: OpenExternalOptions) => void;
  /** Filesystem Tool view: opens `path` on `side` under that connection's machine policy (whole machine for a Host-local browser, else its roots). */
  runOnSide: (side: string, path: string, how: ExternalHow, opts?: OpenExternalOptions) => void;
  /** The session folder is on this machine, in a WSL side (the app starts there), or an SSH side (Remote-SSH); a Docker side cannot open it. */
  canOpen: (cwd: string) => boolean;
  /** The folder is on this machine, not in a Side: only then the custom editor (a hub setting) is offered. */
  isLocal: (cwd: string) => boolean;
  /** The folder is on an SSH side (or this is a Remote browser): only editors that open a remote workspace over SSH; no reveal, default app or custom editor. */
  isRemote: (cwd: string) => boolean;
};
/** The side id of a path: this machine, a WSL distro (its daemon starts the app on the same Windows desktop for a Host-local browser), or an SSH host (Remote-SSH; a Remote browser opens it on its own device via URI). */
export const canOpenSide = (side: string) => side === LOCAL_SIDE || side.startsWith("wsl:") || side.startsWith("ssh:");
export const isSshSide = (side: string) => side.startsWith("ssh:");

/** The browser runs on the daemon machine (a LAN or Tailscale address of it counts as remote). Gates daemon-side Open in app, editor command and MCP login (the daemon also checks by peer address). */
export const onDaemonMachine = () => ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);

/** Android browsers have no desktop editor to launch from a URI: no Open in app entries at all. */
export const isAndroidBrowser = (ua = typeof navigator === "undefined" ? "" : navigator.userAgent) => /Android/i.test(ua);

/** The editors a Remote browser can launch on its own device through Remote-SSH. Winc has no remote URI. */
export const REMOTE_EDITORS: EditorInfo[] = [
  { id: "code", label: "VS Code" },
  { id: "cursor", label: "Cursor" },
  { id: "openidea", label: "OpenIDEA" },
];

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const SSH_HOST_KEY = "agent-deck.openInSshHost";
/** The SSH host configured on this browser device for Remote-SSH (Settings › Files & Git › Open in app on this device). */
export const loadRemoteSshHost = (s?: StorageLike): string => {
  try {
    return ((s ?? localStorage).getItem(SSH_HOST_KEY) ?? "").trim();
  } catch {
    return "";
  }
};
export const saveRemoteSshHost = (host: string, s?: StorageLike): void => {
  try {
    const st = s ?? localStorage;
    const v = host.trim();
    if (v) st.setItem(SSH_HOST_KEY, v);
    else st.removeItem(SSH_HOST_KEY);
  } catch {
    // Storage blocked: the host lasts until the page reloads.
  }
};

/** The folder target for a remote open: folders as themselves; files open their project root when known, else their parent folder (remote URIs open a folder). */
export const remoteOpenFolder = (path: string, isDir: boolean | undefined, root?: string): string => (isDir === false ? (root ?? dirName(path)) : path);
/** SSH host alias for a remote open: an SSH Side's own alias (`ssh:<alias>`), else this browser's configured Hub host. */
export const remoteOpenHost = (side: string, hubHost: string): string => (side.startsWith("ssh:") ? side.slice(4) : hubHost).trim();

/** Browser URI that opens `path` on SSH host `alias` in the client's editor via Remote-SSH. VS Code / Cursor remote URIs open a folder, OpenIDEA's `openidea://open` takes a remote project folder; callers pass the folder to open (a file's project root). */
export const remoteEditorUri = (editor: RemoteUriEditorId, host: string, path: string): string => {
  const p = path.startsWith("/") ? path : `/${path}`;
  const alias = host.trim();
  if (editor === "openidea") return `openidea://open?ssh=${encodeURIComponent(alias)}&project=${encodeURIComponent(p)}`;
  const scheme = editor === "cursor" ? "cursor" : "vscode";
  const encodedPath = p.split("/").map(encodeURIComponent).join("/");
  return `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(alias)}${encodedPath}`;
};

export const isExternalId = (id: string): id is ExternalId => id.startsWith("ext:");
export const externalHow = (id: ExternalId) => id.slice(4) as ExternalHow;

/** On the daemon machine the browser's OS names the file manager; any other browser does not know the daemon's OS, so it gets the neutral name. */
const os = () => (typeof navigator === "undefined" ? "" : typeof location !== "undefined" && !onDaemonMachine() ? "other" : /Mac|iPhone|iPad/.test(navigator.platform) ? "mac" : /Win/.test(navigator.platform) ? "win" : "other");

/** The section for one file or folder: reveal, the detected editors, and for a file the default app. `disabled`: the file is deleted. `remote`: an SSH Side or a Remote browser, where only editors that open a remote workspace over SSH are offered (no reveal, default app or custom editor). */
export function externalEntries(o: { isDir: boolean; editors: EditorInfo[]; /** false: the path is in a Side, which has no custom editor. */ local?: boolean; /** true: the path is on an SSH Side or the browser is Remote; only editors that open a remote workspace over SSH. */ remote?: boolean; disabled?: boolean; platform?: string }): ExternalEntry[] {
  const p = o.platform ?? os();
  const e = (how: ExternalHow, label: string): ExternalEntry => ({ id: `ext:${how}`, how, label, title: label, disabled: o.disabled, testId: `ext-menu-${how}` });
  if (o.remote) {
    return o.editors.flatMap((x) => (isRemoteEditor(x.id) ? [{ ...e(x.id, t("files.menu.openIn", { app: x.label })), title: t("files.menu.openInRemote", { app: x.label }) }] : []));
  }
  return [
    e("reveal", t(p === "mac" ? "files.menu.revealMac" : p === "win" ? "files.menu.revealWin" : "files.menu.revealOther")),
    ...o.editors.filter((x) => x.id !== "custom" || o.local !== false).map((x) => e(x.id, t("files.menu.openIn", { app: x.label }))),
    ...(o.isDir ? [] : [e("default", t("files.menu.openDefault"))]),
  ];
}
