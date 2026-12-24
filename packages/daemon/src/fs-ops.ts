import { closeSync, type Stats, constants, fstatSync, lstatSync, mkdirSync, openSync, read, readlinkSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, write } from "node:fs";
import { opendir, open, rm, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, posix, resolve as resolvePath, sep } from "node:path";
import { CHUNK_BYTES, copyName, fileNameError, TRANSFER_MAX_BYTES, TRANSFER_MAX_ENTRIES, type FsChunkResult, type FsDeleteResult, type FsPathResult, type FsWalkEntry, type FsWalkResult } from "@agent-deck/protocol";
import { openChecked, OPEN_READ, OPEN_WRITE, readdirChecked, real } from "./fd-check.ts";

export { copyName };

/** What the file tree operations need from the daemon (no WebSocket: tests call the operations directly). */
export type FsOpsContext = {
  /** The canonical path when it is an existing path inside a root. */
  allowed: (p: unknown) => string | undefined;
  /** A UNC / device path that may not reach the file system (GH-282). */
  refused: (p: string) => boolean;
  /** A missing path whose nearest existing ancestor is allowed. */
  missingInRoots: (p: unknown) => boolean;
  /** Canonical roots. */
  roots: string[];
  /** A live session's cwd (or a worktree being removed) is this path or below it. */
  busy: (target: string) => boolean;
  /** Filesystem tab / HOME Terminal view (ADR 0015). Absent: the Session tree's roots-only view. */
  machine?: {
    /** Host-local whole-machine access; false: only `roots`. */
    wholeMachine: boolean;
    /** Canonical paths this view may touch. */
    inside: (canonical: string) => boolean;
    /** Read-only machine subtrees (`/proc`, `/sys`, `/dev`). */
    readOnly: (canonical: string) => boolean;
    /** `/`, mount points, their ancestors and (remote) the roots: rename/move/delete refused. */
    protectedPath: (canonical: string) => boolean;
    /** Whether a canonical directory is itself a mount point; recursive walks stop before nested mounts. */
    isMount?: (canonical: string) => boolean;
    /** Whether the mount table is known; false makes every recursive walk / delete fail closed. */
    mountsKnown?: () => boolean;
  };
};
export type Failure = { code: string; message: string };
export type FsOpResult<T> = T | Failure;

/** Largest file fs.duplicate copies. */
export const DUPLICATE_MAX = 512 * 1024 * 1024;
const CHUNK = CHUNK_BYTES;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export const fail = (code: string, message: string): Failure => ({ code, message });
export const isFailure = (x: unknown): x is Failure => typeof (x as Failure | undefined)?.code === "string" && typeof (x as Failure).message === "string";
const win = () => process.platform === "win32";

/** An fs error as a refusal. */
export function fsFailure(err: unknown, path: string): Failure {
  const code = (err as { code?: string }).code;
  switch (code) {
    case "EEXIST":
      return fail("exists", `already exists: ${path}`);
    case "ENOENT":
      return fail("not_found", `no such file or folder: ${path}`);
    case "ECHANGED":
    case "ELOOP":
      return fail("path_not_allowed", `changed during the request: ${path}`);
    case "EISDIR":
      return fail("not_a_file", `not a file: ${path}`);
    case "EXDEV":
      return fail("cross_device", `cannot move across file systems; copy and delete instead: ${path}`);
    default:
      return fail("fs_error", String(err instanceof Error ? err.message : err));
  }
}

/** Whether a missing path could be reached inside the machine view (walks up to the nearest ancestor still inside). */
function reachable(ctx: FsOpsContext, p: string): boolean {
  if (!ctx.machine) return false;
  if (ctx.machine.wholeMachine) return true;
  let cur = resolvePath(p);
  for (;;) {
    if (ctx.machine.inside(cur)) return true;
    const up = dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}
const machineReadOnly = (ctx: FsOpsContext, p: string) => !!ctx.machine?.readOnly(p);
const machineProtected = (ctx: FsOpsContext, p: string) => !!ctx.machine?.protectedPath(p);

/** Whether a link at `abs` with raw target `raw` stays inside a Remote machine boundary (whole-machine: always true). The
 * lexical check comes first: an out-of-bound link is refused without probing whether its target exists. */
function linkInBoundary(ctx: FsOpsContext, abs: string, raw: string): boolean {
  const m = ctx.machine;
  if (!m || m.wholeMachine) return true;
  const lexical = posix.isAbsolute(raw) ? posix.resolve(raw) : posix.resolve(posix.dirname(abs), raw);
  if (!m.inside(lexical)) return false;
  const resolved = real(abs);
  return resolved === undefined || m.inside(resolved);
}

/** Steps 1-3 of the security rules: the canonical parent and the target (the last component is never resolved), or the refusal. */
function resolve(ctx: FsOpsContext, path: unknown): { parent: string; target: string; name: string } | Failure {
  if (typeof path !== "string" || path === "") return fail("path_not_allowed", "outside the allowlisted roots");
  const name = basename(path);
  const bad = fileNameError(name, win());
  if (bad) return fail("bad_name", bad);
  if (ctx.refused(path) || !isAbsolute(path)) return fail("path_not_allowed", `outside the allowlisted roots: ${path}`);
  if (ctx.machine) {
    const rawParent = dirname(path);
    const parent = real(rawParent);
    if (!parent) return reachable(ctx, rawParent) ? fail("not_found", `no such folder: ${rawParent}`) : fail("path_not_allowed", `outside the permitted files: ${path}`);
    if (!ctx.machine.inside(parent)) return fail("path_not_allowed", `outside the permitted files: ${path}`);
    try {
      if (!statSync(parent).isDirectory()) return fail("not_a_dir", `not a folder: ${parent}`);
    } catch (err) {
      return fsFailure(err, parent);
    }
    return { parent, target: join(parent, name), name };
  }
  const parent = ctx.allowed(dirname(path));
  if (!parent) {
    return ctx.missingInRoots(dirname(path)) ? fail("not_found", `no such folder: ${dirname(path)}`) : fail("path_not_allowed", `outside the allowlisted roots: ${path}`);
  }
  try {
    if (!statSync(parent).isDirectory()) return fail("not_a_dir", `not a folder: ${parent}`);
  } catch (err) {
    return fsFailure(err, parent);
  }
  return { parent, target: join(parent, name), name };
}

/** A project root given as its canonical path (its parent is outside the roots, so the parent check would say "outside"). In the
 * whole-machine view `/` is a root too. This is only about where a recursive walk may start, not permission to destroy it. */
const isRoot = (ctx: FsOpsContext, path: unknown) =>
  typeof path === "string" && (ctx.roots.includes(path) || (!!ctx.machine?.wholeMachine && path === "/"));
/** A path whose rename, move or delete is refused. In the machine view the policy decides: `/`, mount points, their ancestors and
 * (remote) the roots. The Session tree keeps its historic allowlisted-root protection. */
const isProtected = (ctx: FsOpsContext, path: unknown) =>
  typeof path === "string" && (ctx.machine ? machineProtected(ctx, path) : ctx.roots.includes(path));

/** The parent swapped for a link (or moved) since the check: refused before anything changes. */
const parentChanged = (parent: string) => real(parent) !== parent;
const changed = (path: string) => fail("path_not_allowed", `changed during the request: ${path}`);

const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** New empty file, or one-level folder. */
export function createEntry(ctx: FsOpsContext, path: string, dir: boolean): FsOpResult<FsPathResult> {
  const r = resolve(ctx, path);
  if (isFailure(r)) return r;
  if (machineReadOnly(ctx, r.parent)) return fail("read_only", `this folder is read-only: ${r.parent}`);
  if (exists(r.target)) return fail("exists", `already exists: ${r.target}`);
  if (parentChanged(r.parent)) return changed(path);
  try {
    if (dir) mkdirSync(r.target);
    else closeSync(openSync(r.target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o666));
    return { path: r.target };
  } catch (err) {
    return fsFailure(err, r.target);
  }
}

/** A new name in the same folder, or (`dir`) in another folder; `replace` replaces an existing target. `history`: called with a file about to be replaced. */
export async function renameEntry(ctx: FsOpsContext, path: string, name: string, dir?: string, replace = false, history?: (file: string) => void): Promise<FsOpResult<FsPathResult>> {
  if (typeof name !== "string") return fail("bad_name", "A name is required.");
  const bad = fileNameError(name, win());
  if (bad) return fail("bad_name", bad);
  if (!ctx.machine && isProtected(ctx, path)) return fail("root_protected", `this path cannot be renamed or moved: ${path}`);
  const r = resolve(ctx, path);
  if (isFailure(r)) return r;
  if (ctx.machine && isProtected(ctx, r.target)) return fail("root_protected", `this path cannot be renamed or moved: ${r.target}`);
  if (machineReadOnly(ctx, r.parent) || machineReadOnly(ctx, r.target)) return fail("read_only", `this path is read-only: ${r.target}`);
  let from;
  try {
    from = lstatSync(r.target, { bigint: true });
  } catch (err) {
    return fsFailure(err, r.target);
  }
  if (ctx.busy(r.target)) return fail("in_use", `a session works in ${r.target}`);
  let folder = r.parent;
  if (dir !== undefined) {
    let d: string | undefined;
    if (ctx.machine) {
      const canon = typeof dir === "string" && isAbsolute(dir) && !ctx.refused(dir) ? real(dir) : undefined;
      if (!canon) return reachable(ctx, String(dir)) ? fail("not_found", `no such folder: ${dir}`) : fail("path_not_allowed", `outside the permitted files: ${dir}`);
      if (!ctx.machine.inside(canon)) return fail("path_not_allowed", `outside the permitted files: ${dir}`);
      d = canon;
    } else {
      d = typeof dir === "string" ? ctx.allowed(dir) : undefined;
      if (!d) return ctx.missingInRoots(dir) ? fail("not_found", `no such folder: ${dir}`) : fail("path_not_allowed", `outside the allowlisted roots: ${dir}`);
    }
    try {
      if (!statSync(d).isDirectory()) return fail("not_a_dir", `not a folder: ${d}`);
    } catch (err) {
      return fsFailure(err, d);
    }
    if (d === r.target || d.startsWith(r.target + sep)) return fail("into_itself", `a folder cannot go into itself: ${r.target}`);
    if (machineReadOnly(ctx, d)) return fail("read_only", `this folder is read-only: ${d}`);
    folder = d;
  }
  const to = join(folder, name);
  if (isProtected(ctx, to)) return fail("root_protected", `this path cannot be renamed or moved: ${to}`);
  let old;
  try {
    const other = lstatSync(to, { bigint: true });
    // Same device and inode and the same name up to case: a case-only rename on a case-insensitive file system.
    // Another name with the same inode is a hard link: the rename would do nothing.
    const same = other.dev === from.dev && other.ino === from.ino;
    if (!same || folder !== r.parent || name.toLowerCase() !== r.name.toLowerCase()) {
      if (!replace || same) return fail("exists", `already exists: ${to}`);
      if (ctx.busy(to)) return fail("in_use", `a session works in ${to}`);
      old = other;
    }
  } catch {
    // free
  }
  if (parentChanged(r.parent) || parentChanged(folder)) return changed(path);
  try {
    if (old && !(old.isFile() && !from.isDirectory())) {
      // The old folder (or a kind change) goes aside first; a failed rename puts it back.
      const aside = join(folder, `.${name}.replaced-${randomBytes(3).toString("hex")}`);
      renameSync(to, aside);
      try {
        renameSync(r.target, to);
      } catch (err) {
        renameSync(aside, to);
        throw err;
      }
      await rm(aside, { recursive: true, force: true, maxRetries: 3 });
    } else {
      if (old) history?.(to);
      renameSync(r.target, to);
    }
    return { path: to };
  } catch (err) {
    return fsFailure(err, to);
  }
}

/** Entries below the folder: links count as files and are never entered. Stops at `limit` entries or `ms` milliseconds. */
export async function countEntries(dir: string, limit = 10_000, ms = 2000): Promise<FsDeleteResult> {
  const end = Date.now() + ms;
  let files = 0;
  let folders = 0;
  let more = false;
  const queue = [dir];
  while (queue.length && !more) {
    const d = queue.pop()!;
    let handle;
    try {
      handle = await opendir(d);
    } catch {
      continue;
    }
    try {
      for await (const e of handle) {
        if (files + folders >= limit || Date.now() > end) {
          more = true;
          break;
        }
        if (e.isDirectory()) (folders++, queue.push(join(d, e.name)));
        else files++;
      }
    } catch {
      // unreadable: counted as far as it goes
    }
  }
  return more ? { files, folders, more: true } : { files, folders };
}

/** Removes a directory in the Filesystem view without following links: entries are emptied one by one, never through a
 * nested mount point or a read-only subtree. A real delete checks the whole subtree first (never capped) so a refused
 * entry leaves nothing removed, then walks again re-checking each type; links are removed as entries. `dryRun` only
 * counts up to 10 000 entries or 2 s. The selected folder itself is not counted (as in `countEntries`). */
async function deleteMachine(ctx: FsOpsContext, target: string, dryRun: boolean, limit = 10_000, ms = 2000): Promise<FsOpResult<FsDeleteResult>> {
  // Without a mount table a recursive delete could reach an unmounted-but-mounted directory: fail closed (ADR 0015).
  if (ctx.machine?.mountsKnown && !ctx.machine.mountsKnown()) return fail("root_protected", `the mount table is unavailable: ${target}`);
  const end = Date.now() + ms;
  let files = 0;
  let folders = 0;
  let more = false;
  type Phase = "check" | "remove";
  const over = () => dryRun && (files + folders >= limit || Date.now() > end);
  const step = async (p: string, top: boolean, phase: Phase): Promise<Failure | undefined> => {
    if (phase === "check" && over()) return (more = true), undefined;
    const st = lstatSync(p);
    if (!st.isDirectory()) {
      if (phase === "check") files++;
      else unlinkSync(p);
      return undefined;
    }
    if (!top) {
      if (ctx.machine?.isMount?.(p)) return fail("root_protected", `this folder contains a mount point: ${p}`);
      if (machineReadOnly(ctx, p)) return fail("read_only", `this path is read-only: ${p}`);
      if (phase === "check") folders++;
    }
    for (const e of readdirChecked(p)) {
      const f = await step(join(p, e.name), false, phase);
      if (f) return f;
      if (more) return undefined;
    }
    if (phase === "remove") rmdirSync(p);
    return undefined;
  };
  try {
    const check = await step(target, true, "check");
    if (check) return check;
    if (!dryRun) {
      const removed = await step(target, true, "remove");
      if (removed) return removed;
    }
    return more ? { files, folders, more: true } : { files, folders };
  } catch (err) {
    return fsFailure(err, target);
  }
}

/** Deletes for good; `dryRun` only counts. */
export async function deleteEntry(ctx: FsOpsContext, path: string, dryRun: boolean): Promise<FsOpResult<FsDeleteResult>> {
  if (!ctx.machine && isProtected(ctx, path)) return fail("root_protected", `this path cannot be deleted: ${path}`);
  const r = resolve(ctx, path);
  if (isFailure(r)) return r;
  if (ctx.machine && isProtected(ctx, r.target)) return fail("root_protected", `this path cannot be deleted: ${r.target}`);
  if (machineReadOnly(ctx, r.parent) || machineReadOnly(ctx, r.target)) return fail("read_only", `this path is read-only: ${r.target}`);
  let st;
  try {
    st = lstatSync(r.target);
  } catch (err) {
    return fsFailure(err, r.target);
  }
  if (ctx.busy(r.target)) return fail("in_use", `a session works in ${r.target}`);
  if (ctx.machine) {
    if (dryRun) return st.isDirectory() ? deleteMachine(ctx, r.target, true) : { files: 0, folders: 0 };
    if (parentChanged(r.parent)) return changed(path);
    try {
      if (st.isDirectory()) return await deleteMachine(ctx, r.target, false);
      await unlink(r.target);
      return { files: 0, folders: 0 };
    } catch (err) {
      return fsFailure(err, r.target);
    }
  }
  const count = st.isDirectory() ? await countEntries(r.target) : { files: 0, folders: 0 };
  if (dryRun) return count;
  if (parentChanged(r.parent)) return changed(path);
  try {
    if (st.isDirectory()) await rm(r.target, { recursive: true, force: false, maxRetries: 3 });
    else await unlink(r.target);
    return count;
  } catch (err) {
    return fsFailure(err, r.target);
  }
}

/** A copy of a file next to it. */
export async function duplicateFile(ctx: FsOpsContext, path: string): Promise<FsOpResult<FsPathResult>> {
  const r = ctx.machine ? openTarget(ctx, path, true) : resolve(ctx, path);
  if (isFailure(r)) return r;
  if (machineReadOnly(ctx, r.parent)) return fail("read_only", `this folder is read-only: ${r.parent}`);
  let src: number | undefined;
  let dest: Awaited<ReturnType<typeof open>> | undefined;
  let made: string | undefined;
  try {
    if (!ctx.machine && lstatSync(r.target).isSymbolicLink()) return fail("not_a_file", "Cannot duplicate a link.");
    src = openChecked(r.target, OPEN_READ);
    const st = fstatSync(src);
    if (!st.isFile()) return fail("not_a_file", `not a file: ${r.target}`);
    if (st.size > DUPLICATE_MAX) return fail("too_large", `too large to duplicate: ${r.target}`);
    if (parentChanged(r.parent)) return changed(path);
    for (let n = 1; n <= 1000 && !dest; n++) {
      const to = join(r.parent, copyName(r.name, n));
      if (exists(to)) continue;
      try {
        dest = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, st.mode & 0o777);
        made = to;
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
      }
    }
    if (!dest || !made) return fail("exists", `no free copy name for ${r.name}`);
    await pump(src, dest);
    await dest.close();
    dest = undefined;
    return { path: made };
  } catch (err) {
    if (made) {
      await dest?.close().catch(() => {});
      dest = undefined;
      try {
        unlinkSync(made);
      } catch {
        // already gone
      }
    }
    return fsFailure(err, r.target);
  } finally {
    if (src !== undefined) closeSync(src);
    await dest?.close().catch(() => {});
  }
}

/**
 * The canonical existing file to open. The machine view follows links inside its boundary (outside links are refused without
 * revealing the target); the Session tree keeps its existing allowed-parent + no-link-last-component rule.
 */
export function openTarget(ctx: FsOpsContext, path: string, write: boolean): { parent: string; target: string; name: string } | Failure {
  const r = resolve(ctx, path);
  if (isFailure(r)) return r;
  if (!ctx.machine) return r;
  // Remote: never probe a link whose lexical target already leaves the boundary. An out-of-bound link to a missing path
  // would otherwise answer `not_found`, revealing that its target is absent (ADR 0015: roots 外不返回存在性信息).
  if (!ctx.machine.wholeMachine) {
    let raw: string | undefined;
    try {
      raw = readlinkSync(r.target);
    } catch {
      // not a link (or gone): the realpath below decides
    }
    if (raw !== undefined && !linkInBoundary(ctx, r.target, raw)) return fail("path_not_allowed", `outside the permitted files: ${path}`);
  }
  let canonical: string | undefined;
  try {
    canonical = real(r.target);
  } catch {
    // handled below
  }
  if (!canonical) {
    try {
      lstatSync(r.target);
    } catch (err) {
      return fsFailure(err, r.target);
    }
    try {
      statSync(r.target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") return fail("path_not_allowed", `link loop: ${r.target}`);
      if (code === "ENOENT") return fail("not_found", `no such file or folder: ${r.target}`);
      return fsFailure(err, r.target);
    }
    return changed(r.target);
  }
  if (!ctx.machine.inside(canonical)) return fail("path_not_allowed", `outside the permitted files: ${path}`);
  if (write && (machineReadOnly(ctx, canonical) || machineReadOnly(ctx, r.parent))) return fail("read_only", `this file is read-only: ${canonical}`);
  return { ...r, target: canonical };
}

const readAt = (fd: number, buf: Buffer, position: number, length = buf.length) =>
  new Promise<number>((res, rej) => read(fd, buf, 0, length, position, (e, n) => (e ? rej(e) : res(n))));
const writeAt = (fd: number, buf: Buffer, position: number) =>
  new Promise<void>((res, rej) => write(fd, buf, 0, buf.length, position, (e) => (e ? rej(e) : res())));

/** The whole open file `src` into `dest`. */
async function pump(src: number, dest: Awaited<ReturnType<typeof open>>) {
  const buf = Buffer.allocUnsafe(CHUNK);
  for (let at = 0; ; ) {
    const n = await readAt(src, buf, at);
    if (n === 0) break;
    await dest.write(buf, 0, n);
    at += n;
  }
}

/** Every file, folder and link below `path` (GH-555), `path` first. Links are never entered. Over the limits: `too_many` / `too_large`, before anything is read further. */
export async function walkEntry(ctx: FsOpsContext, path: string, maxEntries = TRANSFER_MAX_ENTRIES, maxBytes = TRANSFER_MAX_BYTES): Promise<FsOpResult<FsWalkResult>> {
  let top: string;
  if (isRoot(ctx, path)) top = path;
  else {
    const r = resolve(ctx, path);
    if (isFailure(r)) return r;
    top = r.target;
  }
  if (ctx.machine?.mountsKnown && !ctx.machine.mountsKnown()) return fail("root_protected", "the mount table is unavailable");
  const entries: FsWalkEntry[] = [];
  let bytes = 0;
  const add = (rel: string, st: Stats, abs: string): Failure | undefined => {
    const kind = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "file";
    // Sockets, FIFOs and devices cannot be copied: left out in the Session tree, refused in the Filesystem view.
    if (!st.isDirectory() && !st.isSymbolicLink() && !st.isFile()) {
      if (ctx.machine) return fail("not_a_file", `not a file: ${abs}`);
      return;
    }
    if (entries.length >= maxEntries) return fail("too_many", `more than ${maxEntries} entries`);
    if (kind === "file") bytes += st.size;
    if (bytes > maxBytes) return fail("too_large", `more than ${maxBytes} bytes`);
    let target: string | undefined;
    if (kind === "link") {
      const raw = readlinkSync(abs);
      if (!ctx.machine || ctx.machine.wholeMachine) target = raw;
      else {
        if (!linkInBoundary(ctx, abs, raw)) return fail("path_not_allowed", `this folder contains a link outside the permitted folders`);
        target = raw;
      }
    }
    entries.push({ rel, kind, size: kind === "file" ? st.size : 0, mode: st.mode & 0o777, ...(target !== undefined && { target }) });
  };
  try {
    const st = lstatSync(top);
    if (ctx.machine?.readOnly(top)) return fail("read_only", `this folder is read-only: ${top}`);
    const first = add("", st, top);
    if (first) return first;
    if (!st.isDirectory()) return { entries, bytes };
    if (parentChanged(dirname(top)) && !isRoot(ctx, top)) return changed(path);
    const queue = [""];
    while (queue.length) {
      const rel = queue.shift()!;
      const abs = rel === "" ? top : join(top, ...rel.split("/"));
      const handle = await opendir(abs);
      for await (const e of handle) {
        const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
        const childAbs = join(abs, e.name);
        const cst = lstatSync(childAbs);
        const f = add(childRel, cst, childAbs);
        if (f) return f; // leaving the loop closes the handle
        // Never enter a nested mount point while recursively walking the selected folder. The user may search or copy
        // the mount itself by selecting it as the top folder (then its direct children are inside that selected mount).
        const stop = !!ctx.machine && (ctx.machine.isMount?.(childAbs) === true || ctx.machine.readOnly(childAbs));
        if (cst.isDirectory() && !stop) queue.push(childRel);
      }
    }
    return { entries, bytes };
  } catch (err) {
    return fsFailure(err, top);
  }
}

/** Copies a folder tree of the Filesystem view (the Session tree copies only files and links). Links stay links; a remote
 * link outside the boundary is refused; sockets, FIFOs and devices are refused; read-only subtrees and nested mount points
 * are skipped. On a failure, everything this call created is removed (never anything that was already there). */
async function copyMachineTree(ctx: FsOpsContext, from: string, to: string, maxEntries: number, maxBytes: number): Promise<FsOpResult<FsPathResult>> {
  if (ctx.machine?.mountsKnown && !ctx.machine.mountsKnown()) return fail("root_protected", "the mount table is unavailable");
  const created: { path: string; dir: boolean }[] = [];
  let entries = 0;
  let bytes = 0;
  const cleanup = () => {
    for (const c of created.reverse()) {
      try {
        if (c.dir) rmdirSync(c.path);
        else unlinkSync(c.path);
      } catch {
        // best effort
      }
    }
  };
  try {
    const copyOne = async (src: string, dest: string): Promise<Failure | undefined> => {
      const st = lstatSync(src);
      if (st.isSymbolicLink()) {
        const raw = readlinkSync(src);
        if (!linkInBoundary(ctx, src, raw)) return fail("path_not_allowed", `the link points outside the permitted folders: ${src}`);
        if (entries++ >= maxEntries) return fail("too_many", `more than ${maxEntries} entries`);
        symlinkSync(raw, dest);
        created.push({ path: dest, dir: false });
        return undefined;
      }
      if (!st.isFile()) return fail("not_a_file", `not a file: ${src}`);
      if (entries++ >= maxEntries) return fail("too_many", `more than ${maxEntries} entries`);
      bytes += st.size;
      if (bytes > maxBytes) return fail("too_large", `more than ${maxBytes} bytes`);
      const fd = openChecked(src, OPEN_READ);
      let out: Awaited<ReturnType<typeof open>> | undefined;
      try {
        if (!fstatSync(fd).isFile()) return fail("not_a_file", `not a file: ${src}`);
        out = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, st.mode & 0o777);
        created.push({ path: dest, dir: false });
        const buf = Buffer.allocUnsafe(CHUNK);
        for (let at = 0; ; ) {
          const n = await readAt(fd, buf, at);
          if (n === 0) break;
          await out.write(buf, 0, n);
          at += n;
        }
        await out.close();
        out = undefined;
        return undefined;
      } finally {
        closeSync(fd);
        await out?.close().catch(() => {});
      }
    };
    const queue: [string, string][] = [[from, to]];
    while (queue.length) {
      const [src, dest] = queue.shift()!;
      if (src !== from && (ctx.machine?.isMount?.(src) || ctx.machine?.readOnly(src))) continue;
      const st = lstatSync(src);
      if (st.isDirectory()) {
        if (entries++ >= maxEntries) return fail("too_many", `more than ${maxEntries} entries`);
        mkdirSync(dest, st.mode & 0o777);
        created.push({ path: dest, dir: true });
        for (const e of readdirChecked(src)) {
          const child = join(src, e.name);
          if (ctx.machine?.isMount?.(child) || ctx.machine?.readOnly(child)) continue;
          queue.push([child, join(dest, e.name)]);
        }
      } else {
        const f = await copyOne(src, dest);
        if (f) {
          cleanup();
          return f;
        }
      }
    }
    return { path: to };
  } catch (err) {
    cleanup();
    return fsFailure(err, to);
  }
}

/** One file or link to a name that does not exist yet, in the same Daemon (GH-555); in the Filesystem view a folder is copied
 * recursively. The partial file (or folder) is removed on an error. */
export async function copyEntry(ctx: FsOpsContext, from: string, to: string): Promise<FsOpResult<FsPathResult>> {
  const a = resolve(ctx, from);
  if (isFailure(a)) return a;
  const b = resolve(ctx, to);
  if (isFailure(b)) return b;
  if (machineReadOnly(ctx, b.parent)) return fail("read_only", `this folder is read-only: ${b.parent}`);
  let src: number | undefined;
  let dest: Awaited<ReturnType<typeof open>> | undefined;
  let made = false;
  try {
    const lst = lstatSync(a.target);
    if (exists(b.target)) return fail("exists", `already exists: ${b.target}`);
    if (parentChanged(b.parent)) return changed(to);
    if (ctx.machine && lst.isDirectory()) {
      if (machineReadOnly(ctx, a.target)) return fail("read_only", `this folder is read-only: ${a.target}`);
      return await copyMachineTree(ctx, a.target, b.target, TRANSFER_MAX_ENTRIES, TRANSFER_MAX_BYTES);
    }
    if (lst.isSymbolicLink()) {
      const raw = readlinkSync(a.target);
      if (ctx.machine && !linkInBoundary(ctx, a.target, raw)) return fail("path_not_allowed", `the link points outside the permitted folders: ${from}`);
      symlinkSync(raw, b.target);
      return { path: b.target };
    }
    if (!lst.isFile()) return fail("not_a_file", `not a file: ${a.target}`);
    src = openChecked(a.target, OPEN_READ);
    const st = fstatSync(src);
    if (!st.isFile()) return fail("not_a_file", `not a file: ${a.target}`);
    dest = await open(b.target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, st.mode & 0o777);
    made = true;
    await pump(src, dest);
    await dest.close();
    dest = undefined;
    return { path: b.target };
  } catch (err) {
    await dest?.close().catch(() => {});
    dest = undefined;
    if (made) {
      try {
        unlinkSync(b.target);
      } catch {
        // already gone
      }
    }
    return fsFailure(err, b.target);
  } finally {
    if (src !== undefined) closeSync(src);
    await dest?.close().catch(() => {});
  }
}

/** Rejects a non-regular file before opening it: a FIFO open would block, a device must not be opened. */
function regularTarget(target: string): Failure | undefined {
  try {
    return statSync(target).isFile() ? undefined : fail("not_a_file", `not a file: ${target}`);
  } catch (err) {
    return fsFailure(err, target);
  }
}

/** Up to `length` bytes of a file from `offset` (GH-555). */
export function readFileChunk(ctx: FsOpsContext, path: string, offset: number, length: number): Promise<FsOpResult<FsChunkResult>> {
  return (async () => {
    const r = openTarget(ctx, path, false);
    if (isFailure(r)) return r;
    const notFile = regularTarget(r.target);
    if (notFile) return notFile;
    let fd: number | undefined;
    try {
      fd = openChecked(r.target, OPEN_READ);
      const st = fstatSync(fd);
      if (!st.isFile()) return fail("not_a_file", `not a file: ${r.target}`);
      const buf = Buffer.allocUnsafe(length);
      const n = await readAt(fd, buf, offset, length);
      return { data: buf.subarray(0, n).toString("base64"), size: st.size };
    } catch (err) {
      return fsFailure(err, r.target);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  })();
}

/** `data` at `offset` (GH-555): offset 0 creates the file (it must not exist), a later piece needs a file of exactly `offset` bytes. */
export async function writeFileChunk(ctx: FsOpsContext, path: string, offset: number, data: Buffer, mode = 0o666): Promise<FsOpResult<{ size: number }>> {
  const r = offset === 0 ? resolve(ctx, path) : openTarget(ctx, path, true);
  if (isFailure(r)) return r;
  let fd: number | undefined;
  try {
    if (offset === 0) {
      if (machineReadOnly(ctx, r.parent)) return fail("read_only", `this folder is read-only: ${r.parent}`);
      if (exists(r.target)) return fail("exists", `already exists: ${r.target}`);
      if (parentChanged(r.parent)) return changed(path);
      fd = openSync(r.target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode & 0o777);
    } else {
      const notFile = regularTarget(r.target);
      if (notFile) return notFile;
      fd = openChecked(r.target, OPEN_WRITE);
      if (!fstatSync(fd).isFile()) return fail("not_a_file", `not a file: ${r.target}`);
      if (fstatSync(fd).size !== offset) return fail("conflict", `the file is not ${offset} bytes long: ${r.target}`);
    }
    await writeAt(fd, data, offset);
    return { size: offset + data.length };
  } catch (err) {
    return fsFailure(err, r.target);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
