// Pure, UI-agnostic model for the whole-machine Filesystem page (ADR 0015).
// It knows nothing about Svelte, sockets or daemon calls: every request is returned as an explicit effect.
import type { FsReplaceResult, MachineEntry, MachineInfoResult } from "@agent-deck/protocol";

/** How a Side's Filesystem view is rooted. */
export type MachineViewKind = "whole-machine" | "single-root" | "roots-list";
/** A root shown by the Filesystem view. `label` is the full path so two roots with the same basename stay distinct. */
export type MachineRoot = { path: string; label: string };
/** Why the HOME shortcut is unavailable. `read_only` is the legacy-daemon fallback when `reason` is absent. */
export type MachineHomeUnavailableReason = "no_home" | "home_outside_roots" | "windows_unsupported" | "read_only";
export type MachineHomeAvailability =
  | { usable: true; path: string }
  | { usable: false; reason: MachineHomeUnavailableReason };
/** The top-level presentation facts for a freshly opened Filesystem page. */
export type MachineRootsPresentation = {
  view: MachineViewKind;
  roots: MachineRoot[];
  initialPath: string | null;
  syntheticRoots: boolean;
  home: MachineHomeAvailability;
};
/** One breadcrumb. `path: null` targets the synthetic Roots list; the first crumb is the view boundary. */
export type MachineBreadcrumb = {
  id: string;
  label: string;
  path: string | null;
  current: boolean;
  disabled: boolean;
  boundary: boolean;
};
/** Why a tree entry cannot be opened or expanded. */
export type MachineEntryBlockReason = "special" | "outside-link" | "loop-link" | "not-expandable";
export type MachineEntryAvailability = {
  expandable: boolean;
  openable: boolean;
  readOnly: boolean;
  reason?: MachineEntryBlockReason;
};
export type MachineMutationOperation = "create" | "write" | "rename" | "move" | "delete";
export type MachineMutationDenyReason =
  | "invalid-path"
  | "unsupported"
  | "outside-view"
  | "root-protected"
  | "mounts-unknown"
  | "mount-protected"
  | "read-only"
  | "in-use";
/** Input for checking one path mutation. `isMount` mirrors `MachineEntry.mount`. */
export type MachineMutationInput = {
  info: MachineInfoResult;
  path: string;
  operation: MachineMutationOperation;
  mounts?: readonly string[];
  mountsKnown?: boolean;
  readOnly?: boolean;
  inUse?: readonly string[];
  isMount?: boolean;
};
export type MachineMutationCheck = { allowed: true } | { allowed: false; reason: MachineMutationDenyReason };
export type MachinePathAccessReason = "invalid-path" | "unsupported" | "outside-view" | "trust-lost" | "read-only";
/** Access state for a retained path. It never contains a redirect: trust loss keeps the original context and fails closed. */
export type MachinePathAccess = {
  path: string;
  state: "accessible" | "read-only" | "denied";
  reason?: MachinePathAccessReason;
  canBrowse: boolean;
  canWrite: boolean;
  canSave: boolean;
  canRetry: boolean;
};

/** One file selection in a Replace draft. Paths are relative to `cwd`, matching `machine.replace`. */
export type ReplaceFileSelection = { path: string; lines: number[] };
export type ReplaceDraft = {
  cwd: string;
  query: string;
  replace: string;
  regex: boolean;
  files: ReplaceFileSelection[];
};
export type ReplaceRequestFile = { path: string; lines: number[]; mtime?: number; size?: number };
export type MachineReplaceRequest = {
  type: "machine.replace";
  cwd: string;
  query: string;
  replace: string;
  regex: boolean;
  dryRun: boolean;
  files: ReplaceRequestFile[];
};
export type ReplacePhase = "editing" | "previewing" | "preview-ready" | "applying" | "applied" | "error";
export type ReplacePreview = { result: FsReplaceResult; applyFiles: ReplaceRequestFile[] };
/** A model-level issue string or a request failure (code + message) so the shell can localize it from the state alone. */
export type ReplaceFailure = string | { code?: string; message: string };
export type ReplaceState = {
  draft: ReplaceDraft;
  key: string;
  phase: ReplacePhase;
  preview?: ReplacePreview;
  applyResult?: FsReplaceResult;
  error?: ReplaceFailure;
  undoError?: ReplaceFailure;
};
export type ReplaceEffect =
  | { type: "preview"; key: string; request: MachineReplaceRequest }
  | { type: "apply"; key: string; request: MachineReplaceRequest };
export type ReplaceTransition = { state: ReplaceState; effect?: ReplaceEffect };
export type ReplaceIssue =
  | "empty-query"
  | "empty-selection"
  | "invalid-cwd"
  | "search-at-root-disabled"
  | "read-only-directory"
  | "invalid-file-path"
  | "bad-regex"
  | "bad-replacement";

export type EditorTabInput = { key: string; side: string; path: string };
export type EditorTabLabel = {
  key: string;
  title: string;
  side: string;
  path: string;
  tooltip: string;
  suffixed: boolean;
};

const READ_ONLY_ROOTS = ["/proc", "/sys", "/dev"] as const;
const READ_ONLY_SET = new Set<string>(READ_ONLY_ROOTS);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";

/** Canonicalize a POSIX display path. Relative paths, empty input and NUL are rejected; `.`/`..` collapse and cannot escape `/`. */
export function normalizeMachinePath(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0") || !raw.startsWith("/")) return undefined;
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length ? `/${parts.join("/")}` : "/";
}

/** True only when `raw` is already the canonical display form this model would send to the daemon. */
export function isCanonicalMachinePath(raw: string): boolean {
  return normalizeMachinePath(raw) === raw;
}

/** Boundary-safe POSIX containment (root `/` contains every absolute path). */
export function isPathInside(root: string, path: string): boolean {
  const r = normalizeMachinePath(root);
  const p = normalizeMachinePath(path);
  if (!r || !p) return false;
  if (r === "/") return p.startsWith("/");
  return p === r || p.startsWith(`${r}/`);
}

const normalizedRoots = (info: MachineInfoResult): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of info.roots ?? []) {
    const p = normalizeMachinePath(raw);
    if (p && p !== "/" && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
};

/** Host-local browsers get `/`; a Remote Side shows one root directly or a synthetic Roots list for several. */
export function machineView(info: MachineInfoResult): MachineViewKind {
  if (info.wholeMachine) return "whole-machine";
  const roots = normalizedRoots(info);
  if (!info.syntheticRoots && roots.length === 1) return "single-root";
  return "roots-list";
}

/** Canonical roots in protocol order, without duplicates. */
export function machineRoots(info: MachineInfoResult): MachineRoot[] {
  return normalizedRoots(info).map((path) => ({ path, label: path }));
}

/** The initial directory for a new page: `/`, the only Remote root, or `null` for the synthetic Roots list. */
export function machineInitialPath(info: MachineInfoResult): string | null {
  const view = machineView(info);
  if (view === "whole-machine") return "/";
  if (view === "single-root") return normalizedRoots(info)[0] ?? null;
  return null;
}

/** HOME availability and the UI-facing reason mapped from `MachineInfoResult`. */
export function machineHomeAvailability(info: MachineInfoResult): MachineHomeAvailability {
  const home = info.home ? normalizeMachinePath(info.home) : undefined;
  if (info.reason === "windows_unsupported") return { usable: false, reason: "windows_unsupported" };
  if (!home) return { usable: false, reason: "no_home" };
  if (!info.homeUsable) {
    if (!info.wholeMachine && !isInsideMachineView(info, home)) return { usable: false, reason: "home_outside_roots" };
    return { usable: false, reason: info.reason ?? "read_only" };
  }
  if (!isInsideMachineView(info, home)) return { usable: false, reason: "home_outside_roots" };
  return { usable: true, path: home };
}

/** The HOME navigation target, or undefined when the shortcut is unavailable. */
export function homeTarget(info: MachineInfoResult): string | undefined {
  const home = machineHomeAvailability(info);
  return home.usable ? home.path : undefined;
}

/** Everything a freshly opened page needs to render its top level. */
export function initialMachinePresentation(info: MachineInfoResult): MachineRootsPresentation {
  const view = machineView(info);
  const roots = machineRoots(info);
  return {
    view,
    roots,
    initialPath: machineInitialPath(info),
    syntheticRoots: view === "roots-list",
    home: machineHomeAvailability(info),
  };
}

/** Whether `path` is inside the view's boundary. `null` is never itself a path. */
export function isInsideMachineView(info: MachineInfoResult, path: string | null | undefined): boolean {
  if (path === null || path === undefined) return false;
  const p = normalizeMachinePath(path);
  if (!p) return false;
  if (info.wholeMachine) return true;
  return normalizedRoots(info).some((root) => isPathInside(root, p));
}

/** The most specific root containing `path`; on a whole-machine view the root is `/`. */
export function rootForMachinePath(info: MachineInfoResult, path: string | null | undefined): string | undefined {
  if (path === null || path === undefined) return undefined;
  const p = normalizeMachinePath(path);
  if (!p) return undefined;
  if (info.wholeMachine) return "/";
  let best: string | undefined;
  for (const root of normalizedRoots(info)) {
    if (isPathInside(root, p) && (!best || root.length > best.length)) best = root;
  }
  return best;
}

const parentDir = (path: string): string | undefined => {
  const p = normalizeMachinePath(path);
  if (!p || p === "/") return undefined;
  const at = p.lastIndexOf("/");
  return at <= 0 ? "/" : p.slice(0, at);
};

const relativeSegments = (root: string, path: string): string[] => {
  if (path === root) return [];
  return path.slice(root === "/" ? 1 : root.length + 1).split("/").filter(Boolean);
};

/**
 * Breadcrumbs bounded by the view's top. A Remote view never emits a crumb above its root; a multi-root view
 * starts at the synthetic `Roots` crumb. The current crumb is marked disabled.
 */
export function machineBreadcrumbs(info: MachineInfoResult, path: string | null): MachineBreadcrumb[] {
  const view = machineView(info);
  let target: string | null;
  if (path === null) {
    target = view === "roots-list" ? null : machineInitialPath(info);
  } else {
    target = normalizeMachinePath(path) ?? null;
    if (!target) return [];
  }
  if (target === null) {
    if (view !== "roots-list") return [];
    return [{ id: "roots", label: "Roots", path: null, current: true, disabled: true, boundary: true }];
  }

  const crumbs: MachineBreadcrumb[] = [];
  const push = (id: string, label: string, crumbPath: string | null, boundary: boolean) => {
    crumbs.push({ id, label, path: crumbPath, current: false, disabled: false, boundary });
  };

  if (view === "roots-list") {
    push("roots", "Roots", null, true);
  }

  if (view === "whole-machine") {
    const root = "/";
    const segments = relativeSegments(root, target);
    // No separate `/` root crumb when inside the machine: `/home` itself is already the current level.
    if (!segments.length) push("root:/", "/", root, true);
    for (let i = 0; i < segments.length; i++) {
      const p = `/${segments.slice(0, i + 1).join("/")}`;
      push(`path:${p}`, segments[i]!, p, false);
    }
  } else {
    const root = rootForMachinePath(info, target);
    if (!root) return [];
    push(`root:${root}`, root, root, view === "single-root");
    const segments = relativeSegments(root, target);
    for (let i = 0; i < segments.length; i++) {
      const p = `${root === "/" ? "" : root}/${segments.slice(0, i + 1).join("/")}`;
      push(`path:${p}`, segments[i]!, p, false);
    }
  }

  const last = crumbs.at(-1);
  if (last) {
    last.current = true;
    last.disabled = true;
  }
  return crumbs;
}

/**
 * The Up target. `undefined` means there is no parent in this view; `null` means the synthetic Roots list.
 * At a Remote root Up never crosses above the root, and a multi-root view returns to Roots instead.
 */
export function machineParentTarget(info: MachineInfoResult, path: string | null): string | null | undefined {
  if (path === null) return undefined;
  const p = normalizeMachinePath(path);
  if (!p) return undefined;
  const view = machineView(info);
  if (view === "whole-machine") return p === "/" ? undefined : parentDir(p);
  const root = rootForMachinePath(info, p);
  if (!root) return undefined;
  if (p === root) return view === "roots-list" ? null : undefined;
  return parentDir(p);
}

/** `/proc`, `/sys` and `/dev` (including descendants) are read-only machine subtrees. */
export function isMachineReadOnlyPath(path: string): boolean {
  const p = normalizeMachinePath(path);
  if (!p) return false;
  for (const root of READ_ONLY_SET) {
    if (p === root || p.startsWith(`${root}/`)) return true;
  }
  return false;
}

/** Tree-entry treatment: special entries and unsafe links never open; only real directories expand. */
export function machineEntryAvailability(entry: MachineEntry, parentReadOnly = false): MachineEntryAvailability {
  const readOnly = parentReadOnly || entry.readOnly === true || isMachineReadOnlyPath(entry.path);
  if (entry.kind === "special") {
    return { expandable: false, openable: false, readOnly, reason: "special" };
  }
  if (entry.kind === "link" && entry.outside) {
    return { expandable: false, openable: false, readOnly, reason: "outside-link" };
  }
  if (entry.kind === "link" && entry.loop) {
    return { expandable: false, openable: false, readOnly, reason: "loop-link" };
  }
  if (entry.kind === "dir") {
    return {
      expandable: entry.expandable,
      openable: false,
      readOnly,
      ...(entry.expandable ? {} : { reason: "not-expandable" as const }),
    };
  }
  return { expandable: false, openable: true, readOnly };
}

/** Search is disabled at `/`, in read-only subtrees and outside the view. */
export function isSearchAllowed(info: MachineInfoResult, cwd: string | null | undefined): boolean {
  if (info.reason === "windows_unsupported") return false;
  if (cwd === null || cwd === undefined) return false;
  const p = normalizeMachinePath(cwd);
  if (!p || p === "/") return false;
  if (!isInsideMachineView(info, p) || isMachineReadOnlyPath(p)) return false;
  return true;
}

/** Replace is disabled at `/`, in read-only subtrees and outside the view. */
export function isReplaceAllowed(info: MachineInfoResult, cwd: string | null | undefined): boolean {
  return isSearchAllowed(info, cwd);
}

/**
 * Whether a recursive search rooted at `cwd` may visit `candidate`. It never leaves `cwd`, enters a nested
 * mount point, or enters a read-only subtree. `cwd` itself may be a mount point the user explicitly entered.
 */
export function searchTraversalAllowed(cwd: string, candidate: string, mounts: readonly string[] = []): boolean {
  const root = normalizeMachinePath(cwd);
  const p = normalizeMachinePath(candidate);
  if (!root || !p || root === "/" || !isPathInside(root, p)) return false;
  if (isMachineReadOnlyPath(p)) return false;
  const normalizedMounts = mounts.map((m) => normalizeMachinePath(m)).filter((m): m is string => !!m);
  for (const mount of normalizedMounts) {
    if (mount === root) continue;
    if (isPathInside(root, mount) && isPathInside(mount, p)) return false;
  }
  return true;
}

/** Every directory whose recursive removal could reach a mount point: `/`, each mount point and all ancestors. */
export function mountProtectedPaths(mounts: readonly string[]): Set<string> {
  const out = new Set<string>(["/"]);
  for (const raw of mounts) {
    const mount = normalizeMachinePath(raw);
    if (!mount) continue;
    let cur: string | undefined = mount;
    while (cur) {
      out.add(cur);
      cur = parentDir(cur);
    }
  }
  return out;
}

/** True when `path` is a mount point or an ancestor of one. */
export function isMountProtected(path: string, mounts: readonly string[]): boolean {
  const p = normalizeMachinePath(path);
  return !!p && mountProtectedPaths(mounts).has(p);
}

/** True when `path` is an in-use path or contains one (an ancestor of a busy cwd/worktree). */
export function isInUseProtected(path: string, inUse: readonly string[]): boolean {
  const p = normalizeMachinePath(path);
  if (!p) return false;
  for (const raw of inUse) {
    const busy = normalizeMachinePath(raw);
    if (busy && isPathInside(p, busy)) return true;
  }
  return false;
}

/**
 * Fail-closed safety check for a Filesystem mutation. `/`, Remote roots, mount points and their ancestors
 * cannot be deleted, renamed or moved; `/proc`, `/sys`, `/dev` and explicit read-only flags block writes.
 */
export function checkMachineMutation(input: MachineMutationInput): MachineMutationCheck {
  const { info, operation } = input;
  if (info.reason === "windows_unsupported") return { allowed: false, reason: "unsupported" };
  const p = normalizeMachinePath(input.path);
  if (!p) return { allowed: false, reason: "invalid-path" };
  if (!isInsideMachineView(info, p)) return { allowed: false, reason: "outside-view" };
  if (input.readOnly || isMachineReadOnlyPath(p)) return { allowed: false, reason: "read-only" };

  const destructive = operation === "delete" || operation === "rename" || operation === "move";
  if (!destructive) return { allowed: true };

  if (p === "/") return { allowed: false, reason: "root-protected" };
  if (!info.wholeMachine && rootForMachinePath(info, p) === p) return { allowed: false, reason: "root-protected" };
  if (input.mountsKnown === false) return { allowed: false, reason: "mounts-unknown" };
  if (input.isMount || isMountProtected(p, input.mounts ?? [])) return { allowed: false, reason: "mount-protected" };
  if (input.inUse?.length && isInUseProtected(p, input.inUse)) return { allowed: false, reason: "in-use" };
  return { allowed: true };
}

/**
 * Access state of a retained path. Losing whole-machine trust or roots shrinks to a denied, retryable state
 * without changing or redirecting the path; read-only subtrees preserve browsing but disable save.
 */
export function machinePathAccess(
  info: MachineInfoResult,
  rawPath: string,
  opts: { readOnly?: boolean; trustLost?: boolean } = {},
): MachinePathAccess {
  if (info.reason === "windows_unsupported") {
    return { path: rawPath, state: "denied", reason: "unsupported", canBrowse: false, canWrite: false, canSave: false, canRetry: false };
  }
  const p = normalizeMachinePath(rawPath);
  if (!p) {
    return { path: rawPath, state: "denied", reason: "invalid-path", canBrowse: false, canWrite: false, canSave: false, canRetry: false };
  }
  if (opts.trustLost || !isInsideMachineView(info, p)) {
    return {
      path: p,
      state: "denied",
      reason: opts.trustLost ? "trust-lost" : "outside-view",
      canBrowse: false,
      canWrite: false,
      canSave: false,
      canRetry: true,
    };
  }
  if (isMachineReadOnlyPath(p) || opts.readOnly) {
    return {
      path: p,
      state: "read-only",
      reason: "read-only",
      canBrowse: true,
      canWrite: false,
      canSave: false,
      canRetry: opts.readOnly === true && !isMachineReadOnlyPath(p),
    };
  }
  return { path: p, state: "accessible", canBrowse: true, canWrite: true, canSave: true, canRetry: false };
}

/** Validate a `machine.replace` relative file path (same lexical rule as the daemon's `safeRel`). */
export function normalizeReplaceFilePath(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0") || raw.includes("\\")) return undefined;
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.startsWith("//")) return undefined;
  const parts = raw.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  return parts.join("/");
}

const normalizedReplaceDraft = (draft: ReplaceDraft) => ({
  cwd: normalizeMachinePath(draft.cwd) ?? draft.cwd,
  query: draft.query,
  replace: draft.replace,
  regex: draft.regex,
  files: [...draft.files]
    .map((file) => ({ path: normalizeReplaceFilePath(file.path) ?? file.path, lines: [...new Set(file.lines)].sort((a, b) => a - b) }))
    .sort((a, b) => a.path.localeCompare(b.path)),
});

/** Stable identity of the replace inputs. Any change to cwd, query, flags, replacement or selected lines changes it. */
export function replaceDraftKey(draft: ReplaceDraft): string {
  return JSON.stringify(normalizedReplaceDraft(draft));
}

/** Start a fresh Replace state. Nothing is previewed or applied until explicit transitions. */
export function createReplaceState(draft: ReplaceDraft): ReplaceState {
  return { draft, key: replaceDraftKey(draft), phase: "editing" };
}

/** Update inputs. An applying request is not disturbed; any other change invalidates its old preview and confirmation. */
export function updateReplaceDraft(state: ReplaceState, draft: ReplaceDraft): ReplaceState {
  if (state.phase === "applying") return state;
  const key = replaceDraftKey(draft);
  if (key === state.key) return state;
  return { draft, key, phase: "editing" };
}

/**
 * Validate a Replace draft against the current machine view. `/` and read-only directories are rejected before
 * any preview request, and selections must be safe relative paths with at least one line.
 */
export function validateReplaceDraft(draft: ReplaceDraft, info: MachineInfoResult): ReplaceIssue | undefined {
  if (!draft.query) return "empty-query";
  if (!Array.isArray(draft.files) || draft.files.length === 0) return "empty-selection";
  if (draft.files.some((f) => !Array.isArray(f.lines) || f.lines.length === 0 || f.lines.some((n) => !Number.isSafeInteger(n) || n < 1))) {
    return "empty-selection";
  }
  const cwd = normalizeMachinePath(draft.cwd);
  if (!cwd) return "invalid-cwd";
  if (cwd === "/") return "search-at-root-disabled";
  if (!isInsideMachineView(info, cwd)) return "invalid-cwd";
  if (!isReplaceAllowed(info, cwd)) return "read-only-directory";
  for (const file of draft.files) {
    if (!normalizeReplaceFilePath(file.path)) return "invalid-file-path";
  }
  if (draft.regex) {
    try {
      new RegExp(draft.query);
    } catch {
      return "bad-regex";
    }
  }
  if (/[\r\n]/.test(draft.replace)) return "bad-replacement";
  return undefined;
}

const previewApplyFiles = (result: FsReplaceResult, draft: ReplaceDraft): { files: ReplaceRequestFile[]; issue?: "incomplete-preview" } => {
  const byPath = new Map(result.files.map((file) => [file.path, file]));
  const files: ReplaceRequestFile[] = [];
  let incomplete = false;
  for (const selection of draft.files) {
    const rel = normalizeReplaceFilePath(selection.path);
    const found = byPath.get(rel ?? selection.path);
    if (!found || found.skipped) continue;
    const wanted = new Set(selection.lines);
    const lines = (found.lines ?? [])
      .filter((line) => wanted.has(line.n) && line.after !== undefined && !line.none)
      .map((line) => line.n)
      .sort((a, b) => a - b);
    if (!lines.length) continue;
    if (found.mtime === undefined || found.size === undefined) {
      incomplete = true;
      continue;
    }
    files.push({ path: rel ?? found.path, lines, mtime: found.mtime, size: found.size });
  }
  return { files, ...(incomplete ? { issue: "incomplete-preview" as const } : {}) };
};

/** True only after the latest dry run produced applyable lines and no input changed since. */
export function canConfirmReplace(state: ReplaceState, info?: MachineInfoResult): boolean {
  if (state.phase !== "preview-ready" || !state.preview) return false;
  if (state.key !== replaceDraftKey(state.draft)) return false;
  if (state.preview.applyFiles.length === 0) return false;
  if (info && validateReplaceDraft(state.draft, info) !== undefined) return false;
  if (info && !isReplaceAllowed(info, state.draft.cwd)) return false;
  return true;
}

/** Start a dry run. It returns an effect but never applies anything; a stale confirmation is always cleared. */
export function startReplacePreview(state: ReplaceState, info: MachineInfoResult): ReplaceTransition {
  if (state.phase === "applying") return { state };
  const issue = validateReplaceDraft(state.draft, info);
  if (issue) return { state: { ...state, phase: "error", preview: undefined, error: issue } };
  const key = state.key;
  const cwd = normalizeMachinePath(state.draft.cwd)!;
  const request: MachineReplaceRequest = {
    type: "machine.replace",
    cwd,
    query: state.draft.query,
    replace: state.draft.replace,
    regex: state.draft.regex,
    dryRun: true,
    files: state.draft.files.map((file) => ({
      path: normalizeReplaceFilePath(file.path)!,
      lines: [...new Set(file.lines)].sort((a, b) => a - b),
    })),
  };
  return {
    state: { draft: state.draft, key, phase: "previewing" },
    effect: { type: "preview", key, request },
  };
}

/** Accept a dry-run response only when it belongs to the current draft; stale responses are ignored. */
export function completeReplacePreview(
  state: ReplaceState,
  key: string,
  result: FsReplaceResult,
  info: MachineInfoResult,
): ReplaceState {
  if (state.phase !== "previewing" || key !== state.key || replaceDraftKey(state.draft) !== state.key) return state;
  const issue = validateReplaceDraft(state.draft, info);
  if (issue) return { ...state, phase: "error", preview: undefined, error: issue };
  const prepared = previewApplyFiles(result, state.draft);
  if (prepared.issue) return { ...state, phase: "error", preview: undefined, error: prepared.issue };
  return {
    draft: state.draft,
    key: state.key,
    phase: "preview-ready",
    preview: { result, applyFiles: prepared.files },
  };
}

/** Explicit confirmation of the latest dry run. The returned effect carries the preview's `mtime`/`size`. */
export function confirmReplace(state: ReplaceState, info: MachineInfoResult): ReplaceTransition {
  if (state.phase === "applying") return { state };
  if (!canConfirmReplace(state, info) || !state.preview) {
    if (state.phase === "preview-ready" && state.preview && validateReplaceDraft(state.draft, info)) {
      return { state: { ...state, phase: "error", preview: undefined, error: validateReplaceDraft(state.draft, info) } };
    }
    return { state };
  }
  const preview = state.preview;
  const request: MachineReplaceRequest = {
    type: "machine.replace",
    cwd: normalizeMachinePath(state.draft.cwd)!,
    query: state.draft.query,
    replace: state.draft.replace,
    regex: state.draft.regex,
    dryRun: false,
    files: preview.applyFiles.map((file) => ({ ...file, lines: [...file.lines] })),
  };
  return { state: { ...state, phase: "applying" }, effect: { type: "apply", key: state.key, request } };
}

/** Finish an apply only when its response matches the in-flight draft; duplicate/stale responses do nothing. */
export function completeReplaceApply(state: ReplaceState, key: string, result: FsReplaceResult): ReplaceState {
  if (state.phase !== "applying" || key !== state.key) return state;
  return { draft: state.draft, key: state.key, phase: "applied", applyResult: result };
}

/** Clear a preview and return to editing without touching the draft. */
export function cancelReplacePreview(state: ReplaceState): ReplaceState {
  if (state.phase === "applying") return state;
  return { draft: state.draft, key: state.key, phase: "editing" };
}

/** Fail a current request; stale failures cannot overwrite a new preview. */
export function failReplace(state: ReplaceState, error: ReplaceFailure, key?: string): ReplaceState {
  if (key !== undefined && key !== state.key) return state;
  if (state.phase === "applied" || state.phase === "editing") return state;
  return { draft: state.draft, key: state.key, phase: "error", error };
}

/** Record an undo failure for the current draft only; stale undo callbacks are ignored. */
export function failReplaceUndo(state: ReplaceState, error: ReplaceFailure, key?: string): ReplaceState {
  if (key !== undefined && key !== state.key) return state;
  return { ...state, undoError: error };
}

/** Clear a recorded undo failure (for example when retrying Undo); no-op when there is none. */
export function clearReplaceUndoError(state: ReplaceState): ReplaceState {
  if (state.undoError === undefined) return state;
  return { ...state, undoError: undefined };
}

/** Build the apply request from a confirmed, still-current preview. Returns undefined after any invalidation. */
export function replaceApplyRequest(state: ReplaceState, info: MachineInfoResult): MachineReplaceRequest | undefined {
  if (!canConfirmReplace(state, info) || !state.preview) return undefined;
  return {
    type: "machine.replace",
    cwd: normalizeMachinePath(state.draft.cwd)!,
    query: state.draft.query,
    replace: state.draft.replace,
    regex: state.draft.regex,
    dryRun: false,
    files: state.preview.applyFiles.map((file) => ({ ...file, lines: [...file.lines] })),
  };
}

const basenameOf = (path: string): string => {
  const p = normalizeMachinePath(path);
  if (p) return p === "/" ? "/" : p.slice(p.lastIndexOf("/") + 1);
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || path || "/";
};

/**
 * Editor-tab labels across Sides. A file shows its basename by default; when different Sides share a basename
 * (including the same path), every colliding label gets ` · <side>`. Tooltips always include path and Side.
 */
export function editorTabLabels(entries: readonly EditorTabInput[]): EditorTabLabel[] {
  const rows = entries.map((entry) => {
    const normalized = normalizeMachinePath(entry.path);
    const path = normalized ?? entry.path;
    return {
      ...entry,
      path,
      name: basenameOf(entry.path),
      normalizedPath: normalized ?? entry.path,
    };
  });
  const sidesByName = new Map<string, Set<string>>();
  const sidesByPath = new Map<string, Set<string>>();
  for (const row of rows) {
    const n = sidesByName.get(row.name) ?? new Set<string>();
    n.add(row.side);
    sidesByName.set(row.name, n);
    const p = sidesByPath.get(row.normalizedPath) ?? new Set<string>();
    p.add(row.side);
    sidesByPath.set(row.normalizedPath, p);
  }
  return rows.map((row) => {
    const nameConflict = (sidesByName.get(row.name)?.size ?? 0) > 1;
    const pathConflict = (sidesByPath.get(row.normalizedPath)?.size ?? 0) > 1;
    const suffixed = nameConflict || pathConflict;
    return {
      key: row.key,
      side: row.side,
      path: row.path,
      title: suffixed ? `${row.name} · ${row.side}` : row.name,
      tooltip: `${row.path} · ${row.side}`,
      suffixed,
    };
  });
}
