// The Filesystem tab's file operations on one Side (ADR 0015): whole-machine for a Host-local browser, else that Side's
// roots only. `fs-ops.ts` owns the shared tree operations; this module adds the machine listing (real entries, symlink
// targets, loops and mounts), text read/write, and bounded search / grep / replace that never need git.
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, readlinkSync, statSync, type Dirent } from "node:fs";
import { posix } from "node:path";
import { join } from "node:path";
import type {
  FsGrepResult,
  FsReplaceResult,
  FsSearchResult,
  GrepFile,
  GrepLine,
  MachineEntry,
  MachineInfoResult,
  MachineListResult,
  MachineReadResult,
} from "@agent-deck/protocol";
import { MAX_SEARCH_CHARS } from "@agent-deck/protocol";
import { decodeText, MAX_FILE_BYTES } from "./text-file.ts";
import { isFailure, openTarget, type Failure, type FsOpResult, type FsOpsContext, fsFailure, fail } from "./fs-ops.ts";
import { openChecked, OPEN_READ, OPEN_WRITE, readAll, readdirChecked, real, writeAll } from "./fd-check.ts";
import { cutLine, GREP_LIMITS, GrepError, highlights, matcher, type GrepLimits } from "./grep.ts";
import { replaceInFiles, ReplaceError, undoReplace, type ReplaceLimits, type ReplaceUndo } from "./replace.ts";
import { fuzzyRank, searchLimits } from "./search.ts";
import type { MachinePolicy } from "./machine-policy.ts";

/** Per-connection machine view: the local FsOpsContext (roots = this Side's roots, machine = this connection's policy) plus the
 *  daemon services that must stay roots-scoped (Local history, replace undo, and the Side key for undo isolation). */
export type MachineFsDeps = {
  ops: FsOpsContext;
  policy: MachinePolicy;
  history: { before(file: string, reason: "save" | "replace" | "restore"): void };
  replaceUndo: ReplaceUndo;
  side: string;
};

const SKIP_DIRS = new Set([".git", "node_modules"]);
const SEARCH_LIMIT = 50;

/** A Remote browser's view must not reveal whether an out-of-bound path exists: check the boundary lexically before asking. */
function reachable(policy: MachinePolicy, p: string): boolean {
  if (policy.wholeMachine) return true;
  let cur = posix.normalize(p);
  for (;;) {
    if (policy.inside(cur)) return true;
    const up = posix.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

/** Whether the mount table is usable for a recursive operation; without it a walk could enter a mount unseen. */
function mountsKnown(policy: MachinePolicy): boolean {
  return !policy.mountsKnown || policy.mountsKnown();
}

const topLevel = (policy: MachinePolicy, path: string): string | undefined => {
  if (policy.wholeMachine && path === "/") return "/";
  return !policy.wholeMachine && policy.roots.includes(path) ? path : undefined;
};

/** The canonical directory of a machine view path. The view's top (`/` on a whole-machine view, a Side root remotely) has a
 *  parent outside the boundary, so it is accepted directly after the lexical checks. */
function machineDir(ops: FsOpsContext, policy: MachinePolicy, path: string): { dir: string } | Failure {
  if (typeof path !== "string" || path === "") return fail("path_not_allowed", "outside the permitted files");
  if (ops.refused(path) || !posix.isAbsolute(path)) {
    return reachable(policy, path) ? fail("not_found", `no such folder: ${path}`) : fail("path_not_allowed", `outside the permitted files: ${path}`);
  }
  const norm = posix.normalize(path);
  const top = topLevel(policy, norm);
  if (top !== undefined) {
    try {
      if (!statSync(top).isDirectory()) return fail("not_a_dir", `not a folder: ${top}`);
    } catch (err) {
      return fsFailure(err, top);
    }
    return { dir: top };
  }
  const r = openTarget(ops, path, false);
  if (isFailure(r)) return r;
  try {
    if (!statSync(r.target).isDirectory()) return fail("not_a_dir", `not a folder: ${r.target}`);
  } catch (err) {
    return fsFailure(err, r.target);
  }
  return { dir: r.target };
}

/** A directory the find-in-files / batch replace may start from: inside the boundary, not `/`, not read-only, mount table known. */
function searchDir(ops: FsOpsContext, policy: MachinePolicy, path: string): { dir: string } | Failure {
  const d = machineDir(ops, policy, path);
  if (isFailure(d)) return d;
  if (d.dir === "/") return fail("cwd_not_allowed", "choose a folder below / first");
  if (policy.readOnly(d.dir)) return fail("read_only", `this folder is read-only: ${d.dir}`);
  if (!mountsKnown(policy)) return fail("root_protected", "the mount table is unavailable");
  return d;
}

/** One symlink entry: its raw target while the target stays inside the boundary, an outside mark (no target, no existence
 *  probe) otherwise, and a loop mark when following it repeats. */
function linkInfo(policy: MachinePolicy, abs: string): Pick<MachineEntry, "target" | "outside" | "loop"> {
  let raw: string;
  try {
    raw = readlinkSync(abs);
  } catch {
    return {};
  }
  if (!policy.wholeMachine) {
    const lexical = posix.isAbsolute(raw) ? posix.resolve(raw) : posix.resolve(posix.dirname(abs), raw);
    if (!policy.inside(lexical)) return { outside: true };
  }
  const resolved = real(abs);
  if (resolved === undefined) {
    let loop = false;
    try {
      statSync(abs);
    } catch (err) {
      loop = (err as NodeJS.ErrnoException).code === "ELOOP";
    }
    return loop ? { target: raw, loop: true } : { target: raw };
  }
  if (!policy.inside(resolved)) return { outside: true };
  return { target: raw };
}

function entryOf(policy: MachinePolicy, dir: string, e: Dirent): MachineEntry | undefined {
  const abs = join(dir, e.name);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    return undefined;
  }
  const kind: MachineEntry["kind"] = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : st.isFile() ? "file" : "special";
  const entry: MachineEntry = { name: e.name, path: abs, kind, expandable: kind === "dir", size: st.size, mtime: Math.round(st.mtimeMs) };
  if (policy.readOnly(abs)) entry.readOnly = true;
  if (kind === "dir" && policy.isMount(abs)) entry.mount = true;
  if (kind === "link") Object.assign(entry, linkInfo(policy, abs));
  return entry;
}

function listDir(policy: MachinePolicy, dir: string): FsOpResult<MachineListResult> {
  let entries: Dirent[];
  try {
    entries = readdirChecked(dir);
  } catch (err) {
    return fsFailure(err, dir);
  }
  const out: MachineEntry[] = [];
  for (const e of entries) {
    const entry = entryOf(policy, dir, e);
    if (entry) out.push(entry);
  }
  out.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));
  return { path: dir, entries: out, ...(policy.readOnly(dir) ? { readOnly: true as const } : {}) };
}

function syntheticRoots(policy: MachinePolicy): MachineEntry[] {
  return policy.roots
    .map(
      (r): MachineEntry => ({
        name: r,
        path: r,
        kind: "dir",
        expandable: true,
        ...(policy.readOnly(r) ? { readOnly: true as const } : {}),
        ...(policy.isMount(r) ? { mount: true as const } : {}),
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The view's facts: re-resolved HOME (existence, directory, boundary, read-only) on every call (ADR 0015). */
export function machineInfo(ops: FsOpsContext, policy: MachinePolicy, side: string): MachineInfoResult {
  const roots = policy.roots;
  const synthetic = !policy.wholeMachine && roots.length > 1;
  const base = { side, platform: policy.machine.platform, roots, wholeMachine: policy.wholeMachine, syntheticRoots: synthetic };
  const unavailable = (reason: NonNullable<MachineInfoResult["reason"]>, home?: string): MachineInfoResult => ({
    ...base,
    ...(home ? { home } : {}),
    homeUsable: false,
    terminalUsable: false,
    reason,
  });
  if (!policy.supported) return unavailable("windows_unsupported", policy.home);
  const rawHome = policy.home;
  if (!rawHome) return unavailable("no_home");
  const lexical = posix.normalize(rawHome);
  if (!policy.wholeMachine && !policy.inside(lexical)) return unavailable("home_outside_roots", rawHome);
  let canonical: string;
  // The view's top itself (whole-machine `/` or a Remote root) has a parent outside the boundary: accept it directly.
  if ((lexical === "/" && policy.wholeMachine) || (!policy.wholeMachine && policy.roots.includes(lexical))) canonical = lexical;
  else {
    const r = openTarget(ops, rawHome, false);
    if (isFailure(r)) return unavailable(r.code === "path_not_allowed" ? "home_outside_roots" : "no_home", rawHome);
    canonical = r.target;
  }
  try {
    if (!statSync(canonical).isDirectory()) return unavailable("no_home", canonical);
  } catch {
    return unavailable("no_home", canonical);
  }
  const homeUsable = !policy.readOnly(canonical);
  return { ...base, home: canonical, homeUsable, terminalUsable: homeUsable };
}

/** `path` null: the whole-machine `/` or (remotely) the synthetic Roots list / the single root. */
export function machineList(ops: FsOpsContext, policy: MachinePolicy, path: string | null | undefined): FsOpResult<MachineListResult> {
  if (path === undefined || path === null) {
    if (policy.wholeMachine) return listDir(policy, "/");
    if (policy.roots.length === 1) return listDir(policy, policy.roots[0]!);
    return { path: null, entries: syntheticRoots(policy) };
  }
  const d = machineDir(ops, policy, path);
  if (isFailure(d)) return d;
  return listDir(policy, d.dir);
}

/** Rejects anything that is not a regular file before it is opened: a FIFO open blocks the daemon and a device
 *  node must never be opened through the Filesystem editor (ADR 0015: special entries are display-only). */
function regularFile(target: string): Failure | undefined {
  try {
    return statSync(target).isFile() ? undefined : fail("not_a_file", `not a file: ${target}`);
  } catch (err) {
    return fsFailure(err, target);
  }
}

/** An existing file read as editor text; `writable` follows the view's boundary and read-only subtrees. */
export function machineRead(ops: FsOpsContext, policy: MachinePolicy, path: string): FsOpResult<MachineReadResult> {
  const r = openTarget(ops, path, false);
  if (isFailure(r)) return r;
  const notFile = regularFile(r.target);
  if (notFile) return notFile;
  let fd: number | undefined;
  try {
    fd = openChecked(r.target, OPEN_READ);
    const st = fstatSync(fd);
    if (!st.isFile()) return fail("not_a_file", `not a file: ${path}`);
    if (st.size > MAX_FILE_BYTES) return fail("too_large", `larger than ${MAX_FILE_BYTES} bytes: ${path}`);
    const t = decodeText(readAll(fd, st.size));
    if ("code" in t) return fail(t.code, `${t.code === "binary" ? "binary file" : "not UTF-8 text"}: ${path}`);
    const readOnly = policy.readOnly(r.target);
    const writable = policy.inside(r.target) && !readOnly;
    return { content: t.content, mtime: st.mtimeMs, writable, ...(readOnly ? { readOnly: true as const } : {}) };
  } catch (err) {
    return fsFailure(err, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The canonical file or folder of a machine view path (its top `/` or roots included), for opening it in an app. Special entries are refused. */
export function machineTarget(ops: FsOpsContext, policy: MachinePolicy, path: string): FsOpResult<{ path: string; isDir: boolean }> {
  if (typeof path !== "string" || path === "") return fail("path_not_allowed", `outside the permitted files: ${String(path)}`);
  if (!posix.isAbsolute(path)) return fail("path_not_allowed", `outside the permitted files: ${path}`);
  const top = topLevel(policy, posix.normalize(path));
  let target: string;
  if (top !== undefined) target = top;
  else {
    const r = openTarget(ops, path, false);
    if (isFailure(r)) return r;
    target = r.target;
  }
  let st;
  try {
    st = statSync(target);
  } catch (err) {
    return fsFailure(err, target);
  }
  const isDir = st.isDirectory();
  if (!isDir && !st.isFile()) return fail("not_a_file", `not a file or folder: ${target}`);
  return { path: target, isDir };
}

/** Existing file only. Validates the open fd and the base mtime before truncating; Local history only inside the Side's roots. */
export function machineWrite(
  ops: FsOpsContext,
  policy: MachinePolicy,
  path: string,
  content: string,
  baseMtime: number | undefined,
  history: { before(file: string, reason: "save"): void },
): FsOpResult<{ mtime: number }> {
  const r = openTarget(ops, path, true);
  if (isFailure(r)) return r;
  const notFile = regularFile(r.target);
  if (notFile) return notFile;
  let fd: number | undefined;
  try {
    fd = openChecked(r.target, OPEN_WRITE);
    const st = fstatSync(fd);
    if (!st.isFile()) return fail("not_a_file", `not a file: ${path}`);
    if (baseMtime !== undefined && st.mtimeMs !== baseMtime) return fail("conflict", `changed on disk since it was read: ${path}`);
    if (ops.allowed(r.target)) history.before(r.target, "save");
    const data = Buffer.from(content);
    ftruncateSync(fd, 0);
    writeAll(fd, data);
    closeSync(fd);
    fd = undefined;
    return { mtime: statSync(r.target).mtimeMs };
  } catch (err) {
    return fsFailure(err, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A bounded name search under an explicitly selected directory: no `/`, no links, no special entries, no nested mounts. */
export function machineSearch(ops: FsOpsContext, policy: MachinePolicy, cwd: string, query: string): FsOpResult<FsSearchResult> {
  if (typeof query !== "string") return fail("bad_query", "query must be a string");
  if (query.length > MAX_SEARCH_CHARS) return fail("bad_query", `query longer than ${MAX_SEARCH_CHARS} characters`);
  const d = searchDir(ops, policy, cwd);
  if (isFailure(d)) return d;
  const out: string[] = [];
  const queue = [""];
  while (queue.length && out.length < searchLimits.entries) {
    const rel = queue.shift()!;
    const abs = rel === "" ? d.dir : join(d.dir, rel);
    let entries: Dirent[];
    try {
      entries = readdirChecked(abs);
    } catch (err) {
      // The explicitly selected folder must be readable; an unreadable nested folder is skipped.
      if (rel === "") return fsFailure(err, abs);
      continue;
    }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      const childAbs = join(abs, e.name);
      let st;
      try {
        st = lstatSync(childAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) continue;
      if (policy.readOnly(childAbs)) continue;
      if (st.isDirectory()) {
        if (policy.isMount(childAbs)) continue;
        out.push(`${childRel}/`);
        queue.push(childRel);
      } else out.push(childRel);
      if (out.length >= searchLimits.entries) break;
    }
  }
  return { paths: fuzzyRank(out.slice(0, searchLimits.entries), query).slice(0, SEARCH_LIMIT) };
}

/** A comma-separated file pattern list for the machine grep (no git pathspec magic): `*`, `**`, `?` only. */
export function parseMachineGlobs(s: string | undefined): string[] | string {
  if (!s || !s.trim()) return [];
  if (s.length > 500) return "Invalid file patterns: longer than 500 characters";
  const list = s
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);
  if (list.length > 20) return "Invalid file patterns: more than 20";
  const bad = list.find((g) => g.startsWith(":") || g.startsWith("/") || g.includes("\0") || g.includes("\\") || g.split("/").includes(".."));
  return bad === undefined ? list : `Invalid file pattern: ${bad}`;
}

/** `*` and `?` stay within a path segment and a leading `**` matches any number of segments. Everything else is literal. */
function globRegExp(glob: string): RegExp {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:[^/]+/)*";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`);
}

function globMatcher(globs: string[]): (rel: string) => boolean {
  if (!globs.length) return () => true;
  const tests = globs.map((g) => ({ slash: g.includes("/"), re: globRegExp(g) }));
  return (rel) => {
    const base = posix.basename(rel);
    const slash = rel;
    return tests.some((t) => t.re.test(t.slash ? slash : base));
  };
}

/** Bounded find-in-files for the machine view: a JS walk + line scan instead of git grep, never across links or nested
 *  mounts, never into `/proc` `/sys` `/dev`, skipping binary / non-UTF-8 files. Returns `git: false`. */
export async function machineGrep(
  deps: MachineFsDeps,
  cwd: string,
  q: { query: string; regex: boolean; globs: string[]; includeIgnored?: boolean },
  opts: { signal: AbortSignal; limits?: Partial<GrepLimits> },
): Promise<FsOpResult<FsGrepResult>> {
  const limits = { ...GREP_LIMITS, ...opts.limits };
  const { signal } = opts;
  const t0 = Date.now();
  const deadline = t0 + limits.ms;
  const includeIgnored = q.includeIgnored ?? true;
  const d = searchDir(deps.ops, deps.policy, cwd);
  if (isFailure(d)) return d;
  if (signal.aborted) return { files: [], matches: 0, ms: 0, includeIgnored, git: false, stopped: "canceled" };
  const match = globMatcher(q.globs);
  const re = matcher(q.query, q.regex);
  const files: GrepFile[] = [];
  let matches = 0;
  let total = 0;
  let capped: "matches" | "files" | undefined;
  const hit = { bytes: false, time: false, canceled: false, entries: false };
  const queue = [""];
  let visited = 0;
  outer: while (queue.length) {
    if (signal.aborted) {
      hit.canceled = true;
      break;
    }
    if (Date.now() >= deadline) {
      hit.time = true;
      break;
    }
    const rel = queue.shift()!;
    const abs = rel === "" ? d.dir : join(d.dir, rel);
    let entries: Dirent[];
    try {
      entries = readdirChecked(abs);
    } catch (err) {
      // The explicitly selected folder must be readable; an unreadable nested folder is skipped.
      if (rel === "") return fsFailure(err, abs);
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (signal.aborted) {
        hit.canceled = true;
        break outer;
      }
      if (Date.now() >= deadline) {
        hit.time = true;
        break outer;
      }
      if (++visited > searchLimits.entries) {
        hit.entries = true;
        break outer;
      }
      if (SKIP_DIRS.has(e.name)) continue;
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      const childAbs = join(abs, e.name);
      let st;
      try {
        st = lstatSync(childAbs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (deps.policy.isMount(childAbs) || deps.policy.readOnly(childAbs)) continue;
        queue.push(childRel);
        continue;
      }
      if (!st.isFile() || deps.policy.readOnly(childAbs) || !match(childRel)) continue;
      if (st.size > limits.runBytes || total + st.size > limits.bytes) {
        hit.bytes = true;
        continue;
      }
      let text: string | undefined;
      let fd: number | undefined;
      try {
        fd = openChecked(childAbs, OPEN_READ);
        const fst = fstatSync(fd);
        if (!fst.isFile() || fst.size > limits.runBytes) continue;
        total += fst.size;
        const t = decodeText(readAll(fd, fst.size));
        if (!("code" in t)) text = t.content;
      } catch {
        continue;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      if (text === undefined) continue;
      const lines = text.split(/\r?\n/);
      const picks: number[] = [];
      const room = limits.matches - matches;
      for (let i = 0; i < lines.length && picks.length < room; i++) {
        re.lastIndex = 0;
        const m = re.exec(lines[i]!);
        if (m && m[0] !== "") picks.push(i + 1);
      }
      if (!picks.length) continue;
      if (files.length >= limits.files) {
        capped = "files";
        break outer;
      }
      const keep = new Set<number>();
      for (const n of picks)
        for (let k = Math.max(1, n - limits.context); k <= Math.min(lines.length, n + limits.context); k++) keep.add(k);
      const picked = new Set(picks);
      const rows: GrepLine[] = [...keep]
        .sort((a, b) => a - b)
        .map((n): GrepLine => ({ n, text: lines[n - 1]!, ...(picked.has(n) ? { ranges: [] } : {}) }));
      files.push({ path: childRel, lines: rows });
      matches += picks.length;
      if (matches >= limits.matches) {
        capped = "matches";
        break outer;
      }
    }
  }
  if (capped === "matches") {
    const last = files[files.length - 1];
    const lastMatch = last?.lines.filter((l) => l.ranges).pop();
    if (last) {
      last.lines = lastMatch ? last.lines.filter((l) => l.n <= lastMatch.n + limits.context) : [];
      if (!last.lines.length) files.pop();
    }
  }
  const hits = files.flatMap((f) => f.lines.filter((l) => l.ranges));
  const found = await highlights(
    q.query,
    q.regex,
    hits.map((l) => l.text),
    Math.max(0, Math.min(limits.highlightMs, deadline - Date.now())),
    signal,
  );
  hits.forEach((l, i) => (l.ranges = found?.[i] ?? []));
  let cut = false;
  for (const f of files)
    f.lines = f.lines.map((l) => {
      const c = cutLine(l.text, l.ranges, limits.lineChars);
      cut ||= c.cut;
      return { n: l.n, text: c.text, ...(l.ranges ? { ranges: c.ranges ?? [] } : {}) };
    });
  const stopped = capped ?? (hit.bytes || hit.entries ? "bytes" : hit.time ? "time" : hit.canceled || signal.aborted ? "canceled" : undefined);
  return { files, matches, ms: Date.now() - t0, includeIgnored, git: false, ...(stopped ? { stopped } : {}), ...(cut ? { cut: true as const } : {}) };
}

/** The replacement target callback: canonical, inside the boundary, not read-only, no nested mount, inside the selected dir. */
function replacePath(deps: MachineFsDeps, dir: string, p: string): string | undefined {
  const canon = real(p);
  if (!canon || !deps.policy.inside(canon)) return undefined;
  if (deps.policy.readOnly(canon)) return undefined;
  if (!mountsKnown(deps.policy)) return undefined;
  const prefix = dir === "/" ? "/" : `${dir}/`;
  if (canon !== dir && !canon.startsWith(prefix)) return undefined;
  for (let cur = canon; cur !== dir; ) {
    if (deps.policy.isMount(cur)) return undefined;
    const up = posix.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return canon;
}

const sideUndo = (deps: MachineFsDeps): ReplaceUndo => ({
  put: (cwd, files) => deps.replaceUndo.put(`${deps.side}\0${cwd}`, files),
  take: (id, cwd) => deps.replaceUndo.take(id, `${deps.side}\0${cwd}`),
});

function replaceOpts(deps: MachineFsDeps, dir: string, afterWrite: () => void, signal?: AbortSignal) {
  return {
    allowed: (p: string) => replacePath(deps, dir, p),
    snapshot: (file: string, why: "replace" | "restore") => {
      if (deps.ops.allowed(file)) deps.history.before(file, why);
    },
    undo: sideUndo(deps),
    ...(signal ? { signal } : {}),
    afterWrite,
  };
}

/** Dry run / apply of a batch replace in an explicitly selected directory (never `/`, never a nested mount). */
export async function machineReplace(
  deps: MachineFsDeps,
  cwd: string,
  q: { query: string; regex: boolean; replace: string; dryRun: boolean; files: { path: string; lines: number[]; mtime?: number; size?: number }[] },
  opts: { signal?: AbortSignal; afterWrite: () => void; limits?: Partial<ReplaceLimits> },
): Promise<FsOpResult<FsReplaceResult>> {
  const d = searchDir(deps.ops, deps.policy, cwd);
  if (isFailure(d)) return d;
  return replaceInFiles(d.dir, q, { ...replaceOpts(deps, d.dir, opts.afterWrite, opts.signal), ...(opts.limits ? { limits: opts.limits } : {}) });
}

/** Undo of one applied machine replace, isolated by Side. */
export async function machineReplaceUndo(
  deps: MachineFsDeps,
  cwd: string,
  id: string,
  unsaved: string[],
  opts: { afterWrite: () => void },
): Promise<FsOpResult<FsReplaceResult>> {
  const d = searchDir(deps.ops, deps.policy, cwd);
  if (isFailure(d)) return d;
  try {
    return await undoReplace(d.dir, id, unsaved, replaceOpts(deps, d.dir, opts.afterWrite));
  } catch (err) {
    if (err instanceof ReplaceError) throw err;
    throw err;
  }
}

export { GrepError };
