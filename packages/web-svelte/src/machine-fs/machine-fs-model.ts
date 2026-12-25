import { fileNameProblem, type FsDeleteResult, type MachineEntry, type MachineInfoResult } from "@agent-deck/protocol";
import { baseName, dirName, inDir, joinPath, normalizePath } from "@web/paths.ts";
import type { Tab } from "@web/files.ts";

export type Location = string | null;
export type ErrorInfo = { key: `app.filesystem.err.${string}`; vars?: Record<string, string | number> };
export type StorageLike = Pick<Storage, "getItem" | "setItem">;
export type Crumb = { path: Location; label: string };
export type DestinationProblem = "into_itself" | "same_folder" | "target_exists";

export const MAX_RECENT = 10;
export const MAX_EXPANDED = 500;
export const recentStorageKey = (side: string) => `agent-deck.filesystem.recent.${encodeURIComponent(side)}`;
export const expandedStorageKey = (side: string) => `agent-deck.filesystem.expanded.${encodeURIComponent(side)}`;

const storage = (): StorageLike | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

function readStrings(key: string, s: StorageLike | undefined): string[] {
  if (!s) return [];
  try {
    const raw: unknown = JSON.parse(s.getItem(key) ?? "[]");
    return Array.isArray(raw) ? [...new Set(raw.filter((v): v is string => typeof v === "string" && v.length > 0))] : [];
  } catch {
    return [];
  }
}

function writeStrings(key: string, values: string[], s: StorageLike | undefined) {
  if (!s) return;
  try {
    s.setItem(key, JSON.stringify(values));
  } catch {
    // Storage blocked: the in-memory state still works for this page.
  }
}

export const loadRecent = (side: string, s: StorageLike | undefined = storage()): string[] => readStrings(recentStorageKey(side), s).slice(0, MAX_RECENT);
export const saveRecent = (side: string, values: readonly string[], s: StorageLike | undefined = storage()) =>
  writeStrings(recentStorageKey(side), [...new Set(values)].slice(0, MAX_RECENT), s);
export const pushRecent = (values: readonly string[], path: string): string[] => [path, ...values.filter((p) => p !== path)].slice(0, MAX_RECENT);
export const loadExpanded = (side: string, s: StorageLike | undefined = storage()): string[] => readStrings(expandedStorageKey(side), s).slice(0, MAX_EXPANDED);
export const saveExpanded = (side: string, values: readonly string[], s: StorageLike | undefined = storage()) =>
  writeStrings(expandedStorageKey(side), [...new Set(values)].slice(0, MAX_EXPANDED), s);

export function rootFor(path: string, info: Pick<MachineInfoResult, "wholeMachine" | "roots">): string | undefined {
  const p = normalizePath(path);
  if (info.wholeMachine) return "/";
  return [...info.roots].map(normalizePath).filter((r) => inDir(p, r)).sort((a, b) => b.length - a.length)[0];
}

export function topPath(info: MachineInfoResult, listedPath: string | null): string | null {
  if (listedPath !== null) return listedPath;
  if (info.wholeMachine) return "/";
  return info.roots.length === 1 ? normalizePath(info.roots[0]!) : null;
}

/** Folders to expand in the tree to reveal `target` under the current view (top-down: from the first tree row to its parent). */
export function treeAncestors(info: Pick<MachineInfoResult, "wholeMachine" | "roots">, top: string | null, target: string): string[] {
  const p = normalizePath(target);
  if (!p || p === "/") return [];
  let boundary: string | undefined;
  let includeBoundary = false;
  if (top !== null) {
    boundary = normalizePath(top);
    if (!boundary || !inDir(p, boundary)) return [];
  } else {
    // A synthetic Roots list shows the roots themselves as top-level rows, so a root below the target is an ancestor too.
    const root = rootFor(p, info);
    if (!root) return [];
    boundary = normalizePath(root);
    includeBoundary = true;
  }
  if (!boundary || p === boundary) return [];
  const base = boundary === "/" ? "" : boundary.replace(/\/+$/, "");
  const rel = p.slice(base.length).split("/").filter(Boolean);
  const out: string[] = [];
  let cur = base;
  for (const seg of rel.slice(0, -1)) {
    cur = `${cur}/${seg}`;
    out.push(cur);
  }
  if (includeBoundary && boundary !== "/") out.unshift(boundary);
  return out;
}

export function initialLocation(info: MachineInfoResult, listedPath: string | null): Location {
  if (listedPath === null && !info.wholeMachine && info.roots.length > 1) return null;
  if (info.wholeMachine && info.homeUsable && info.home) return normalizePath(info.home);
  return topPath(info, listedPath);
}

export function parentLocation(loc: Location, info: Pick<MachineInfoResult, "wholeMachine" | "roots" | "syntheticRoots">): Location | undefined {
  if (loc === null) return undefined;
  const p = normalizePath(loc);
  if (info.wholeMachine) {
    if (p === "/") return undefined;
    return dirName(p) || "/";
  }
  const root = rootFor(p, info);
  if (!root) return info.syntheticRoots ? null : undefined;
  if (p === normalizePath(root)) return info.syntheticRoots ? null : undefined;
  return dirName(p);
}

export function breadcrumbs(loc: Location, info: Pick<MachineInfoResult, "wholeMachine" | "roots">): Crumb[] {
  if (loc === null) return [{ path: null, label: "" }];
  const p = normalizePath(loc);
  if (!info.wholeMachine) {
    const root = rootFor(p, info);
    if (!root) {
      // The retained path lies outside the current view (whole-machine trust lost or roots shrank): show its own trail
      // and never re-anchor it under a surviving root.
      const out: Crumb[] = [];
      let cur = "/";
      for (const seg of p.split("/").filter(Boolean)) {
        cur = joinPath(cur, seg);
        out.push({ path: cur, label: seg });
      }
      return out.length ? out : [{ path: "/", label: "/" }];
    }
    const out: Crumb[] = [{ path: root, label: root }];
    let cur = root;
    const rel = root === "/" ? p.slice(1) : p.slice(root.length).replace(/^\/+/, "");
    for (const seg of rel.split("/").filter(Boolean)) {
      cur = joinPath(cur, seg);
      out.push({ path: cur, label: seg });
    }
    return out;
  }
  // The whole-machine view has no separate `/` root crumb: `/home` is shown as the first level (`home`), not `/` > `home`.
  if (p === "/") return [{ path: "/", label: "/" }];
  const out: Crumb[] = [];
  let cur = "/";
  for (const seg of p.split("/").filter(Boolean)) {
    cur = joinPath(cur, seg);
    out.push({ path: cur, label: seg });
  }
  return out;
}

export function canSearchLocation(loc: Location): loc is string {
  return loc !== null && normalizePath(loc) !== "/";
}

export function ancestorsWithin(path: string, info: Pick<MachineInfoResult, "wholeMachine" | "roots">): string[] {
  const n = normalizePath(path);
  const root = rootFor(n, info);
  if (!root) return [n];
  const out = [n];
  let cur = n;
  while (cur !== normalizePath(root)) {
    const next = dirName(cur);
    if (!next || next === cur) break;
    cur = next;
    out.push(cur);
  }
  return out;
}

/** `/`, Remote roots and every observed mount point plus its ancestors cannot be renamed/moved/deleted. */
export function protectedPaths(info: MachineInfoResult, mounts: Iterable<string>): Set<string> {
  const out = new Set<string>(info.wholeMachine ? ["/"] : info.roots.map(normalizePath));
  for (const mount of mounts) for (const p of ancestorsWithin(mount, info)) out.add(normalizePath(p));
  return out;
}

export const mountsOf = (entries: readonly MachineEntry[]): string[] => entries.filter((e) => e.mount).map((e) => normalizePath(e.path));

export function destinationPath(destDir: string, source: MachineEntry): string {
  return joinPath(destDir, baseName(source.path));
}

export function destinationProblem(
  source: Pick<MachineEntry, "path" | "kind" | "name">,
  destDir: string,
  mode: "copy" | "move",
  entries: readonly MachineEntry[] = [],
  /** False for a cross-Side copy: the same absolute path string is a different machine's folder. */
  sameSide = true,
): DestinationProblem | undefined {
  const dest = normalizePath(destDir);
  const p = normalizePath(source.path);
  // Copying or moving into the entry's own folder (same Side) would collide with the source itself; Copy in place
  // must use Duplicate, never delete-then-copy the source.
  if (sameSide && normalizePath(dirName(p)) === dest) return "same_folder";
  if (source.kind === "dir" && inDir(dest, p)) return "into_itself";
  if (entries.some((e) => e.name === baseName(p))) return "target_exists";
  return undefined;
}

export function validName(name: string): boolean {
  return !!name && !fileNameProblem(name, false);
}

export function rewritePath(path: string, from: string, to: string): string {
  const f = normalizePath(from);
  const p = normalizePath(path);
  return p === f || inDir(p, f) ? joinPath(to, p === f ? "" : p.slice(f.length).replace(/^\/+/, "")) : path;
}

export function pathsAfterMove(paths: Iterable<string>, from: string, to: string): string[] {
  return [...new Set([...paths].map((p) => rewritePath(p, from, to)))];
}

export function pathsAfterDelete(paths: Iterable<string>, removed: string): string[] {
  return [...paths].filter((p) => !inDir(normalizePath(p), normalizePath(removed)));
}

export function needsSideSuffix(tabs: Record<string, Tab>, side: string, path: string): boolean {
  const name = baseName(path);
  return Object.values(tabs).some((t) => t.side !== side && baseName(t.path) === name);
}

export function deleteDescription(count: FsDeleteResult | undefined, error: string | undefined, t: (key: any, vars?: Record<string, string | number>) => string): string {
  const tail = t("files.tree.deleteTail");
  if (error !== undefined) return t("files.tree.deleteCountError", { error, tail });
  if (!count) return t("files.tree.counting");
  if (count.more) return t("files.tree.deleteMore", { tail });
  if (count.files + count.folders === 0) return t("files.tree.deleteEmpty", { tail });
  return t("files.tree.deleteFolder", {
    files: t("files.tree.nFiles", { count: count.files }),
    folders: t("files.tree.nFolders", { count: count.folders }),
    tail,
  });
}

export const ERROR_KEYS: Record<string, ErrorInfo["key"]> = {
  no_home: "app.filesystem.err.no_home",
  home_outside_roots: "app.filesystem.err.home_outside_roots",
  windows_unsupported: "app.filesystem.err.windows_unsupported",
  not_local: "app.filesystem.err.not_local",
  side_unsupported: "app.filesystem.err.side_unsupported",
  read_only: "app.filesystem.err.read_only",
  in_use: "app.filesystem.err.in_use",
  root_protected: "app.filesystem.err.root_protected",
  cross_device: "app.filesystem.err.cross_device",
  not_a_file: "app.filesystem.err.not_a_file",
  not_a_dir: "app.filesystem.err.not_a_dir",
  path_not_allowed: "app.filesystem.err.path_not_allowed",
  exists: "app.filesystem.err.exists",
  bad_name: "app.filesystem.err.bad_name",
  into_itself: "app.filesystem.err.into_itself",
  not_found: "app.filesystem.err.not_found",
  too_large: "app.filesystem.err.too_large",
  too_many: "app.filesystem.err.too_many",
  busy: "app.filesystem.err.busy",
  conflict: "app.filesystem.err.conflict",
  cwd_not_allowed: "app.filesystem.err.cwd_not_allowed",
  bad_query: "app.filesystem.err.bad_query",
  bad_glob: "app.filesystem.err.bad_glob",
  bad_regex: "app.filesystem.err.bad_regex",
  bad_replacement: "app.filesystem.err.bad_replacement",
  regex_timeout: "app.filesystem.err.regex_timeout",
  undo_gone: "app.filesystem.err.undo_gone",
};

export function errorInfo(e: unknown): ErrorInfo {
  const err = e as { code?: string; message?: string } | undefined;
  const code = typeof err?.code === "string" ? err.code : undefined;
  const message = typeof err?.message === "string" ? err.message : typeof e === "string" ? e : "";
  const key = code ? ERROR_KEYS[code] : undefined;
  return key ? { key } : { key: "app.filesystem.err.unknown_code", vars: { code: code ?? "unknown", message } };
}

export function reasonKey(reason: MachineInfoResult["reason"]): ErrorInfo["key"] {
  return reason ? (ERROR_KEYS[reason] ?? "app.filesystem.err.unknown_code") : "app.filesystem.err.unknown_code";
}

export function nameFromPath(path: string): string {
  return baseName(path);
}
