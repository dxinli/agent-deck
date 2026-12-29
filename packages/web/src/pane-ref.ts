// Pane refs (GH-395/396): legacy fixed-pane tab ids (`plan:<session uuid>`, `artifacts:<session uuid>`, `files:<session uuid>`, `graph:<session uuid>`, `terminal:<session uuid>`) and addon pane refs. Sessions stay bare uuids.
// Removed main-area Session file / artifact tabs (GH-399/GH-400) and removed standalone machine tabs (Filesystem, HOME Terminal, `file:@<side>:<path>`; ADR-0040) are not pane refs:
// old ids are recognized only for cleanup / degradation (`legacyItemOwner`, `isLegacyDatabasesRef`, `isLegacyMachineRef`).
// Fixed panes live in their panels and the machine pages are whole-page Tool views (`/tools/*`).
import { t } from "./i18n.ts";
import { type AddonPaneId, isAddonPane, paneLabel } from "./layout.ts";
import { isWinPath, normalizePath } from "./paths.ts";
export type BuiltinKind = "plan" | "tickets" | "files" | "graph" | "terminal" | "artifacts";
/** An addon pane (GH-516): the kind is its pane id, `addon:<name>:<view>`; the ref is `addon:<name>:<view>:<session uuid>`. */
export type PaneKind = BuiltinKind | AddonPaneId;
export type PaneRef = { kind: PaneKind; owner: string };

// Lowercase only, like the session ids the daemon makes: tabs compare ids as exact strings, so one session has one ref.
const REF = /^(plan|tickets|files|graph|terminal|artifacts|addon:[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*):([0-9a-f-]{36})$/;
// Removed main-area item tabs (GH-399 Session file, GH-400 artifact): old hashes and stored tab records fall back to their owner Session.
const LEGACY_FILE_REF = /^file:([0-9a-f-]{36}):([\s\S]+)$/;
const LEGACY_ARTIFACT_REF = /^artifact:([0-9a-f-]{36}):([\s\S]+)$/;
// Removed standalone machine pages and file tabs (ADR-0040): `filesystem:@<side>`, `home-terminal:@<side>` and `file:@<side>:<path>`.
const LEGACY_MACHINE_REF = /^(?:file:@[^:]+:[\s\S]+|(?:filesystem|home-terminal):@[^\s]+)$/;
// Removed main-area fixed pane / addon pane tabs: `plan:<uuid>`, `files:<uuid>`, `addon:<name>:<view>:<uuid>`, ...
const LEGACY_PANE_REF = /^(?:plan|tickets|files|graph|terminal|artifacts|addon:[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*):([0-9a-f-]{36})$/;
/** The removed standalone Databases tab id (ADR-0040): cleaned from old tab / active storage, never a tab again. */
export const LEGACY_DATABASES_REF = "databases";
export const isLegacyDatabasesRef = (id: string | undefined): boolean => id === LEGACY_DATABASES_REF;
/** The removed Filesystem / HOME Terminal / standalone machine file tab ids; old records are cleaned and ignored. */
export const isLegacyMachineRef = (id: string | undefined): boolean => typeof id === "string" && LEGACY_MACHINE_REF.test(id);

/** The owner Session of a removed Session file or artifact tab id, else undefined. */
export function legacyItemOwner(id: string | undefined): string | undefined {
  const m = id === undefined ? null : (LEGACY_FILE_REF.exec(id) ?? LEGACY_ARTIFACT_REF.exec(id));
  return m ? m[1] : undefined;
}

/** The owner Session of any removed main-area pane / addon / Session file / artifact tab id, else undefined. */
export function legacyTabOwner(id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  const m = LEGACY_FILE_REF.exec(id) ?? LEGACY_ARTIFACT_REF.exec(id) ?? LEGACY_PANE_REF.exec(id);
  return m ? m[1] : undefined;
}

/** undefined for sessions, removed standalone / item tabs, the new-session and focus tabs, and junk. */
export function parseRef(id: string | undefined): PaneRef | undefined {
  const m = id === undefined ? null : REF.exec(id);
  return m ? { kind: m[1] as PaneKind, owner: m[2]! } : undefined;
}
export const refOf = (r: PaneRef): string => `${r.kind}:${r.owner}`;
/** A legacy main-area Pane tab ref (built-in pane or addon pane): those panes have fixed panels and never live in the tab strip. */
export const isFixedPaneRef = (id: string | undefined): boolean => {
  const k = kindOf(id ?? "");
  return k !== undefined && (FIXED_PANE_KINDS.has(k) || isAddonPane(k));
};
const FIXED_PANE_KINDS: ReadonlySet<string> = new Set(["plan", "tickets", "files", "graph", "terminal", "artifacts"]);
export const isPaneRef = (id: unknown): id is string => typeof id === "string" && parseRef(id) !== undefined;
/** The owner session of a ref or removed item tab; the id itself for anything else. */
export const ownerOf = (id: string): string => parseRef(id)?.owner ?? legacyItemOwner(id) ?? id;
export const kindOf = (id: string): PaneKind | undefined => parseRef(id)?.kind;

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
  get artifacts() {
    return t("app.layout.pane.artifacts");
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
/** What "already open" compares: `<kind>@<cwd>` for per-folder kinds with a known cwd, else the ref. */
export function identityOf(ref: string, cwdOf: (owner: string) => string | undefined): string {
  const r = parseRef(ref);
  const cwd = r && PER_CWD.includes(r.kind) ? cwdOf(r.owner) : undefined;
  return r && cwd !== undefined ? `${r.kind}@${cwd}` : ref;
}
/** The open tab of the same identity as `refOf({kind, owner})`, else that new ref. */
export function paneTabFor(tabs: readonly string[], kind: PaneKind, owner: string, cwdOf: (owner: string) => string | undefined): string {
  const ref = refOf({ kind, owner });
  const id = identityOf(ref, cwdOf);
  return tabs.find((t) => kindOf(t) === kind && identityOf(t, cwdOf) === id) ?? ref;
}
/** "Plan · <title>", "Files · <project>", etc. */
export const kindLabel = (kind: PaneKind): string => (isAddonPane(kind) ? paneLabel(kind) : KIND_LABEL[kind]);
export const paneTabTitle = (kind: PaneKind, ownerTitle: string): string => `${kindLabel(kind)} · ${ownerTitle}`;
