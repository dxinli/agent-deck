// Editor keys shared by the Files pane and the Filesystem Tool view, plus recognition of removed main-area tab ids
// (Pane / addon pane / Session file / artifact / machine page / Databases; ADR-0040) for safe storage cleanup and hash degradation.
import { isWinPath, normalizePath } from "./paths.ts";

const LEGACY_FILE_REF = /^file:([0-9a-f-]{36}):([\s\S]+)$/;
const LEGACY_ARTIFACT_REF = /^artifact:([0-9a-f-]{36}):([\s\S]+)$/;
// Removed main-area fixed pane / addon pane tabs: `plan:<uuid>`, `files:<uuid>`, `addon:<name>:<view>:<uuid>`, ...
const LEGACY_PANE_REF = /^(?:plan|tickets|files|graph|terminal|artifacts|addon:[a-z0-9]+(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*):([0-9a-f-]{36})$/;
// Removed standalone machine pages and file tabs: `filesystem:@<side>`, `home-terminal:@<side>` and `file:@<side>:<path>`.
const LEGACY_MACHINE_REF = /^(?:file:@[^:]+:[\s\S]+|(?:filesystem|home-terminal):@[^\s]+)$/;
const LEGACY_DATABASES_REF = "databases";

/** The removed standalone Databases tab id (ADR-0040): cleaned from old tab / active storage, never a tab again. */
export const isLegacyDatabasesRef = (id: string | undefined): boolean => id === LEGACY_DATABASES_REF;
/** The removed Filesystem / HOME Terminal / standalone machine file tab ids; old records are cleaned and ignored. */
export const isLegacyMachineRef = (id: string | undefined): boolean => typeof id === "string" && LEGACY_MACHINE_REF.test(id);
/** The owner Session of a removed main-area Pane / addon / Session file / artifact tab id, else undefined. */
export function legacyTabOwner(id: string | undefined): string | undefined {
  const m = id === undefined ? null : (LEGACY_FILE_REF.exec(id) ?? LEGACY_ARTIFACT_REF.exec(id) ?? LEGACY_PANE_REF.exec(id));
  return m ? m[1] : undefined;
}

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
