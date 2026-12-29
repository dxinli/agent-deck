// Pane refs (GH-395/396): strip/tab ids of non-session panes, `plan:<session uuid>`, `artifacts:<session uuid>` (GH-176), `files:<session uuid>`, `graph:<session uuid>`, `terminal:<session uuid>` (GH-397). Sessions stay bare uuids.
// Standalone tabs (ADR 0015): `file:@<encoded side>:<path>` (GH-1112), `filesystem:@<encoded side>` and `home-terminal:@<encoded side>`.
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { t } from "./i18n.ts";
import { type AddonPaneId, isAddonPane, paneLabel } from "./layout.ts";
import { isWinPath, normalizePath } from "./paths.ts";
export type BuiltinKind = "plan" | "tickets" | "files" | "graph" | "terminal" | "file" | "artifact" | "artifacts" | "filesystem" | "home-terminal" | "databases";
/** An addon pane (GH-516): the kind is its pane id, `addon:<name>:<view>`; the ref is `addon:<name>:<view>:<session uuid>`. */
export type PaneKind = BuiltinKind | AddonPaneId; // "file" (GH-399): one file as a tab, `file:<uuid>:<absolute path>`; "artifact" (GH-400): `artifact:<uuid>:<part id>`
export type PaneRef = { kind: PaneKind; owner: string; /** Kind "file". */ path?: string; /** Kind "artifact": the Artifact publish part. */ part?: string };

// Lowercase only, like the session ids the daemon makes: tabs compare ids as exact strings, so one session has one ref.
const REF = /^(plan|tickets|files|graph|terminal|artifacts|addon:[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*):([0-9a-f-]{36})$/;
// The path may hold colons (`C:\\a`), so it is everything after the owner.
const FILE_REF = /^file:([0-9a-f-]{36}|@[^:]+):([\s\S]+)$/;
const ARTIFACT_REF = /^artifact:([0-9a-f-]{36}):([\s\S]+)$/;
// The whole-machine Filesystem and HOME Terminal pages: one per Side, no session behind them.
const SIDE_REF = /^(filesystem|home-terminal):(@[^:]+)$/;
// The Databases page: one per browser, no Side or session behind it.
export const DATABASES_REF = "databases";

/** undefined for sessions, the new-session and focus tabs, and junk. */
export function parseRef(id: string | undefined): PaneRef | undefined {
  if (id === DATABASES_REF) return { kind: "databases", owner: "" };
  const m = id === undefined ? null : REF.exec(id);
  if (m) return { kind: m[1] as PaneKind, owner: m[2]! };
  const f = id === undefined ? null : FILE_REF.exec(id);
  if (f) return { kind: "file", owner: f[1]!, path: f[2]! };
  const a = id === undefined ? null : ARTIFACT_REF.exec(id);
  if (a) return { kind: "artifact", owner: a[1]!, part: a[2]! };
  const s = id === undefined ? null : SIDE_REF.exec(id);
  return s ? { kind: s[1] as PaneKind, owner: s[2]! } : undefined;
}
export const refOf = (r: PaneRef): string => (r.kind === "databases" ? DATABASES_REF : r.kind === "file" ? fileRef(r.owner, r.path ?? "") : r.kind === "artifact" ? artifactRef(r.owner, r.part ?? "") : `${r.kind}:${r.owner}`);
export const artifactRef = (owner: string, part: string): string => `artifact:${owner}:${part}`;
export const partIdOf = (id: string): string | undefined => parseRef(id)?.part;
/** A standalone tab (GH-1112, ADR 0015): no session behind it, keyed by side; `@<encoded side>`. */
export const standaloneOwner = (side: string): string => `@${encodeURIComponent(side)}`;
export const isStandaloneOwner = (owner: string): boolean => owner.startsWith("@");
const decodeStandaloneOwner = (owner: string): string => decodeURIComponent(owner.slice(1));
export const sideOfOwner = decodeStandaloneOwner;
export const fileRef = (owner: string, path: string): string => `file:${owner}:${path}`;
/** The whole-machine Filesystem page of a Side. */
export const filesystemRef = (side: string): string => `filesystem:${standaloneOwner(side)}`;
/** The HOME Terminal page of a Side. */
export const homeTerminalRef = (side: string): string => `home-terminal:${standaloneOwner(side)}`;
export const pathOf = (id: string): string | undefined => parseRef(id)?.path;
/** The Side of a standalone ref (file, Filesystem, HOME Terminal); undefined for a Session-owned ref or junk. */
export function sideOfRef(id: string): string | undefined {
  const r = parseRef(id);
  return r && isStandaloneOwner(r.owner) ? decodeStandaloneOwner(r.owner) : undefined;
}
const FIXED_PANE_KINDS: ReadonlySet<string> = new Set(["plan", "tickets", "files", "graph", "terminal", "artifacts"]);
/** A legacy main-area Pane tab ref (built-in pane or addon pane): those panes now have fixed panels and never live in the tab strip. */
export const isFixedPaneRef = (id: string | undefined): boolean => {
  const k = kindOf(id ?? "");
  return k !== undefined && (FIXED_PANE_KINDS.has(k) || isAddonPane(k));
};
/** An item: a tab of its own that has no kind home in a dock (a file, an artifact). */
export const isItem = (id: string | undefined): boolean => kindOf(id ?? "") === "file" || kindOf(id ?? "") === "artifact";
export const isPaneRef = (id: unknown): id is string => typeof id === "string" && parseRef(id) !== undefined;
/** The owner session of a ref; the id itself for anything else. */
export const ownerOf = (id: string): string => parseRef(id)?.owner ?? id;
export const kindOf = (id: string): PaneKind | undefined => parseRef(id)?.kind;
/** A standalone page or file tab: no session behind it (GH-1112, ADR 0015). */
export const isStandalone = (id: string): boolean => {
  const k = kindOf(id);
  return (k === "file" && isStandaloneOwner(ownerOf(id))) || k === "filesystem" || k === "home-terminal" || k === "databases";
};

/** Narrow-screen pane tab value: file tabs and standalone pages live in the session pane, not a dock pane. */
export function narrowPaneFor(pane: string, activeId: string | undefined, isGit: boolean): string {
  if (pane !== "session") return pane === "graph" && !isGit ? "files" : pane;
  const ref = parseRef(activeId);
  if (!ref) return pane;
  return ref.kind === "file" || isStandalone(activeId ?? "") ? "session" : ref.kind;
}
export const KIND_LABEL: Record<BuiltinKind, string> = {
  get plan() {
    return t("app.layout.pane.plan");
  },
  get tickets() {
    return t("app.layout.pane.tickets");
  },
  get files() {
    return t("app.layout.pane.files");
  },
  get graph() {
    return t("app.layout.pane.graph");
  },
  get terminal() {
    return t("app.layout.pane.terminal");
  },
  get file() {
    return t("app.paneKind.file");
  },
  get artifact() {
    return t("app.paneKind.artifact");
  },
  get artifacts() {
    return t("app.layout.pane.artifacts");
  },
  get filesystem() {
    return t("app.layout.pane.filesystem");
  },
  get "home-terminal"() {
    return t("app.layout.pane.homeTerminal");
  },
  get databases() {
    return t("app.layout.pane.databases");
  },
};
/** Kinds whose identity is the owner's folder (design §1.3): one tab per project folder. */
export const PER_CWD: readonly PaneKind[] = ["files", "graph", "terminal", "plan", "tickets", "artifacts"];
/** The path as an editor key compares it: normalized, and Windows paths without case (NTFS). */
export const editorPathKey = (path: string): string => {
  const n = normalizePath(path);
  return isWinPath(n) ? n.toLowerCase() : n;
};
/** The editor identity of one file: a Side and a normalized path. The same absolute path on two Sides is two entries. */
export const editorKey = (side: string, path: string): string => `file@${encodeURIComponent(side)}:${editorPathKey(path)}`;
/** The Side and path of an editor key; undefined for anything else. */
export function editorKeyParts(key: string): { side: string; path: string } | undefined {
  const m = /^file@([^:]+):([\s\S]+)$/.exec(key);
  if (!m) return undefined;
  try {
    return { side: decodeURIComponent(m[1]!), path: m[2]! };
  } catch {
    return undefined;
  }
}
/**
 * What "already open" compares: `<kind>@<cwd>` for per-folder kinds with a known cwd, else the ref.
 * A file is one editor identity per Side + normalized path (ADR 0015): the same path on two Sides is two tabs.
 * `sideOfOwner`: the Side of a Session file tab's owner session; standalone file refs carry their Side in the owner.
 */
export function identityOf(ref: string, cwdOf: (owner: string) => string | undefined, sideOfSession?: (owner: string) => string | undefined): string {
  const r = parseRef(ref);
  if (r?.kind === "file") {
    const side = isStandaloneOwner(r.owner) ? decodeStandaloneOwner(r.owner) : (sideOfSession?.(r.owner) ?? LOCAL_SIDE);
    return editorKey(side, r.path ?? "");
  }
  if (r?.kind === "filesystem" || r?.kind === "home-terminal") return `${r.kind}:${r.owner}`;
  const cwd = r && PER_CWD.includes(r.kind) ? cwdOf(r.owner) : undefined;
  return r && cwd !== undefined ? `${r.kind}@${cwd}` : ref;
}
/** The open tab of the same identity as `refOf({kind, owner})`, else that new ref. */
export function paneTabFor(tabs: readonly string[], kind: PaneKind, owner: string, cwdOf: (owner: string) => string | undefined, path?: string, part?: string, sideOfSession?: (owner: string) => string | undefined): string {
  const ref = refOf({ kind, owner, path, part });
  const id = identityOf(ref, cwdOf, sideOfSession);
  return tabs.find((t) => kindOf(t) === kind && identityOf(t, cwdOf, sideOfSession) === id) ?? ref;
}
/** Split view (R7): every pane kind but Git graph, which needs the whole area. */
export const splittable = (id: string): boolean => {
  const k = kindOf(id);
  return k !== undefined && k !== "graph";
};
/** "Plan · <title>", "Files · <project>", "Filesystem · <side>", "Terminal · <side>". */
export const kindLabel = (kind: PaneKind): string => (isAddonPane(kind) ? paneLabel(kind) : KIND_LABEL[kind]);
export const paneTabTitle = (kind: PaneKind, ownerTitle: string): string => (kind === "databases" ? kindLabel(kind) : `${kindLabel(kind)} · ${ownerTitle}`);
