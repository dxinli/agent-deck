// Area: the file tree, the editor and file history (`fs.*` except `fs.upload`, `history.*`, `media.read`).
// Per-connection state: the watched paths, the running grep and replace dry run, the replace write flag and the cache of files at a commit;
// `close` stops them.
import { closeSync, existsSync, fstatSync, statSync, unwatchFile, watchFile, type Stats } from "node:fs";
import { open, stat as statAsync, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pageKeyOf, pageUrl, publishedKey } from "./artifact-preview.ts";
import { CHUNK_BYTES, MAX_SEARCH_CHARS, parseEditorCommand, type FsEntry, type FsGrepResult, type FsOpenExternalTargetResult, type MediaReadResult } from "@agent-deck/protocol";
import type { FilesTypes } from "./areas.ts";
import type { DaemonContext, MediaRead } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";
import { openChecked, OPEN_READ, OPEN_WRITE, readAll, readdirChecked, real, sameFile } from "./fd-check.ts";
import { copyEntry, createEntry, deleteEntry, duplicateFile, readFileChunk, renameEntry, walkEntry, writeFileChunk } from "./fs-ops.ts";
import { gitBlobRead, gitBlobRef } from "./git.ts";
import { GitRequestError, gitRequest, read as gitRead } from "./git-request.ts";
import { findInFiles, GREP_LIMITS, GrepError, matcher, parseGlobs } from "./grep.ts";
import { HistoryError, MAX_BYTES as LOCAL_HISTORY_MAX_BYTES } from "./local-history.ts";
import { MEDIA_BLOB_CACHE_MAX, MEDIA_BLOB_MAX, MEDIA_CHUNK, MEDIA_TTL_MS, mediaType } from "./media.ts";
import { findOnPath, isOpenWith, openTarget } from "./open-external.ts";
import { replaceInFiles, ReplaceError, undoReplace } from "./replace.ts";
import { clearSearchCache as clearSearch, searchFiles } from "./search.ts";
import { dropShares } from "./git-share.ts";
import { invalidateWorkCachePath } from "./work-cache.ts";

/** A file of the work tree changed: the search cache, shared git reads and the Work list cache may be outdated. */
const invalidateFileCaches = (path?: string) => {
  clearSearch();
  dropShares();
  if (path) invalidateWorkCachePath(path);
};

/** Drops Work cache entries affected by each listed file path (used after a replace/undo write). */
const invalidateWorkPaths = (files: unknown) => {
  if (!Array.isArray(files)) return;
  for (const f of files as { path?: unknown }[]) if (typeof f?.path === "string") invalidateWorkCachePath(f.path);
};
import { MAX_FILE_BYTES, decodeText } from "./text-file.ts";

// ponytail: stat polling, robust to atomic rename-writes and WSL; fs.watch per directory if many tabs make polling costly.
export const WATCH_INTERVAL_MS = 1000;
/** Largest accepted fs.write content (UTF-8 bytes); bigger writes fail with the existing too_large error. */
export const FS_WRITE_MAX_BYTES = 32 * 1024 * 1024;

/** Writes `data` at the start of an async file handle. */
const writeAllFh = async (fh: FileHandle, data: Buffer): Promise<void> => {
  let at = 0;
  while (at < data.length) {
    const { bytesWritten } = await fh.write(data, at, data.length - at, at);
    if (bytesWritten <= 0) throw new Error("short write");
    at += bytesWritten;
  }
};

/** Reads up to `size` bytes from the start of an async file handle. */
const readAllFh = async (fh: FileHandle, size: number): Promise<Buffer> => {
  const buf = Buffer.alloc(size);
  let got = 0;
  while (got < size) {
    const { bytesRead } = await fh.read(buf, got, size - got, got);
    if (bytesRead <= 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
};

/** Async openChecked: opens the canonical path and proves the fd is still that file (same no-follow/inode check). */
const openCheckedFh = async (canonical: string, flags: number): Promise<FileHandle> => {
  const fh = await open(canonical, flags);
  if (!sameFile(fh.fd, canonical)) {
    await fh.close().catch(() => {});
    throw Object.assign(new Error("changed during the request"), { code: "ECHANGED" });
  }
  return fh;
};

/** Current content for Local history, read asynchronously up to its byte cap (undefined when unreadable/too large). */
const readBackupText = async (file: string): Promise<string | undefined> => {
  let fh: FileHandle | undefined;
  try {
    fh = await openCheckedFh(file, OPEN_READ);
    const st = await fh.stat();
    if (!st.isFile() || st.size > LOCAL_HISTORY_MAX_BYTES) return undefined;
    return (await readAllFh(fh, st.size)).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
};

export type FilesAreaContext = Pick<DaemonContext, "git" | "allowed" | "outsideGrants" | "inside" | "roots" | "missingInRoots" | "localHistory" | "replaceUndo" | "reposOf" | "lastOpen" | "appSettings" | "media" | "fsOps" | "uploads" | "checkArtifact" | "within" | "sessionMediaFile" | "workflow"> & { opts: Pick<DaemonContext["opts"], "openExternal"> };

export function createFilesArea(ctx: FilesAreaContext, conn: Connection): Area<FilesTypes> {
  const { git, allowed, outsideGrants, inside, roots, missingInRoots, localHistory, replaceUndo, reposOf, lastOpen, appSettings, media, fsOps, uploads, checkArtifact, within, sessionMediaFile, workflow, opts } = ctx;
  /** Invalidates caches for a written path and wakes the Workflow monitor so active runs re-check local `.scratch` changes. */
  const touched = (path?: string) => {
    invalidateFileCaches(path);
    if (path) workflow?.onFileChanged(path);
  };
  // fs.watch: watched path as the client gave it → canonical path and its stat listener.
  const watched = new Map<string, { real: string; listener: (curr: Stats, prev: Stats) => void }>();
  /** The running `fs.grep` of this connection: stopped by a newer one and the close. */
  let grepping: AbortController | undefined;
  /** The running `fs.replace` dry run of this connection (a newer one and the close stop it), and whether an apply or undo is running. */
  let replacing: AbortController | undefined;
  let writingReplace = false;
  const unwatchAll = () => {
    watched.forEach((w) => unwatchFile(w.real, w.listener));
    watched.clear();
  };
  /** Files at a commit that media.read read (a commit's file never changes): least recently used first, at most MEDIA_BLOB_CACHE_MAX bytes per connection. */
  const blobs = new Map<string, Buffer>();
  let blobBytes = 0;
  const blobCached = (key: string) => {
    const b = blobs.get(key);
    if (b) (blobs.delete(key), blobs.set(key, b));
    return b;
  };
  const blobKeep = (key: string, buf: Buffer) => {
    const prev = blobs.get(key);
    if (prev) (blobs.delete(key), (blobBytes -= prev.length));
    blobs.set(key, buf);
    blobBytes += buf.length;
    for (const [k, b] of blobs) {
      if (blobBytes <= MEDIA_BLOB_CACHE_MAX || k === key) break;
      blobs.delete(k);
      blobBytes -= b.length;
    }
  };
  type MediaFail = { code: string; message: string; size?: number };
  /** One piece of a checked media file: extension check, no-follow open and the same-file/dev check as GET /media. */
  const readFilePiece = async (file: string, offset: number, length: number, displayPath: string): Promise<MediaReadResult | MediaFail> => {
    const fileMime = mediaType(file);
    if (!fileMime) return { code: "unsupported_type", message: `not an image, video or audio file: ${displayPath}` };
    let fh;
    try {
      // Same open as GET /media (no-follow, non-blocking: see the ponytail there).
      fh = await open(file, OPEN_READ);
    } catch (err) {
      return { code: "fs_error", message: String(err) };
    }
    try {
      if (!sameFile(fh.fd, file)) return { code: "path_not_allowed", message: `changed during the request: ${displayPath}` };
      const st = await fh.stat();
      if (!st.isFile()) return { code: "not_a_file", message: `not a file: ${displayPath}` };
      const n = Math.max(0, Math.min(length, st.size - offset));
      const buf = Buffer.alloc(n);
      const got = n ? (await fh.read(buf, 0, n, offset)).bytesRead : 0;
      return { data: buf.subarray(0, got).toString("base64"), size: st.size, mtime: st.mtimeMs, mime: fileMime };
    } finally {
      await fh.close();
    }
  };
  /** media.read and fs.media {hash}: a piece of a media file or of a file at a commit, with the roots and extension checks. */
  const readMedia = async (m: { path?: unknown; cwd?: unknown; hash?: unknown; exact?: unknown; sessionId?: unknown; offset: number; length: number }): Promise<MediaReadResult | MediaFail> => {
    if (typeof m.path !== "string") return { code: "bad_request", message: "path must be a string" };
    const path = m.path;
    const mime = mediaType(path);
    if (m.hash !== undefined) {
      const o = await gitRequest(git, m, gitRead(async (cwd, inside) => {
        if (!mime) throw new GitRequestError("unsupported_type", `not an image, video or audio file: ${path}`);
        const key = `${cwd}\0${String(m.hash)}\0${path}`;
        let buf = blobCached(key);
        // Size only (the first read of every GET): git cat-file -s, no blob read.
        if (!buf && m.length === 0) return { data: "", size: (await gitBlobRef(cwd, m.hash as string, path, inside, MEDIA_BLOB_MAX)).size, mtime: 0, mime };
        if (!buf) {
          buf = await gitBlobRead(await gitBlobRef(cwd, m.hash as string, path, inside, MEDIA_BLOB_MAX));
          blobKeep(key, buf);
        }
        return { data: buf.subarray(m.offset, m.offset + m.length).toString("base64"), size: buf.length, mtime: 0, mime };
      }));
      return "error" in o ? o.error : (o.result as MediaReadResult);
    }
    const file = allowed(m.path) ?? sessionMediaFile(m.path, m.sessionId)?.path;
    if (!file) return missingInRoots(m.path) ? { code: "not_found", message: `no such file: ${m.path}` } : { code: "path_not_allowed", message: `outside the allowlisted roots: ${m.path}` };
    return readFilePiece(file, m.offset, m.length, String(m.path));
  };
  const isPiece = (o: unknown, l: unknown) => Number.isSafeInteger(o) && (o as number) >= 0 && Number.isSafeInteger(l) && (l as number) >= 0 && (l as number) <= MEDIA_CHUNK;
  /** An fs.read/fs.write failure: a path that changed during the request is refused; a directory is not a file. */
  const fsFail = (r: Respond, err: unknown, path: string) => {
    const code = (err as { code?: string }).code;
    if (code === "ECHANGED") return r.fail("path_not_allowed", `changed during the request: ${path}`);
    if (code === "EISDIR") return r.fail("not_a_file", `not a file: ${path}`);
    return r.fail("fs_error", String(err));
  };
  /** fs.write and history.restore: the size and conflict checks, the async history backup of the replaced content, then the async fd write. */
  const writeChecked = async (r: Respond, file: string, path: string, content: string, baseMtime: number | undefined, reason: "save" | "restore" = "save") => {
    if (Buffer.byteLength(content, "utf8") > FS_WRITE_MAX_BYTES) return r.fail("too_large", `larger than ${FS_WRITE_MAX_BYTES} bytes: ${path}`);
    let fh: FileHandle | undefined;
    try {
      fh = await openCheckedFh(file, OPEN_WRITE);
      const st = await fh.stat();
      if (!st.isFile()) return r.fail("not_a_file", `not a file: ${path}`);
      if (baseMtime !== undefined && st.mtimeMs !== baseMtime) return r.fail("conflict", `changed on disk since it was read: ${path}`);
      const before = await readBackupText(file);
      if (before !== undefined) localHistory.before(file, reason, before);
      const data = Buffer.from(content);
      await fh.truncate(0);
      await writeAllFh(fh, data);
      // Closed first: NTFS may set the write time when the handle closes, and the editor keeps this value as its next baseMtime.
      await fh.close();
      fh = undefined;
      touched(file);
      return r.reply({ mtime: (await statAsync(file)).mtimeMs });
    } catch (err) {
      return fsFail(r, err, path);
    } finally {
      if (fh !== undefined) await fh.close().catch(() => {});
    }
  };

  const list = async (msg: Msg<"fs.list">, res: Respond) => {
    if (msg.path === undefined)
      return res.reply({ entries: roots.map((r): FsEntry => ({ name: r, path: r, isDir: true })) });
    const dir = allowed(msg.path);
    if (!dir) return res.fail("cwd_not_allowed", `outside the allowlisted roots: ${msg.path}`);
    try {
      const entries = readdirChecked(dir).map(
        (e): FsEntry => ({ name: e.name, path: join(dir, e.name), isDir: e.isDirectory() }),
      );
      return res.reply({ entries: entries.sort((a, b) => a.name.localeCompare(b.name)) });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ECHANGED") return res.fail("path_not_allowed", "changed during the request");
      return res.fail("fs_error", String(err));
    }
  };

  const search = async (msg: Msg<"fs.search">, res: Respond) => {
    const cwd = allowed(msg.cwd);
    if (!cwd) return res.fail("cwd_not_allowed", `outside the allowlisted roots: ${msg.cwd}`);
    if (typeof msg.query !== "string") return res.fail("bad_query", "query must be a string");
    // A symlink pointing outside the roots is not offered: the SDK would read its target (like fs.read refuses it).
    return res.reply({ paths: (await searchFiles(cwd, msg.query, 50, (await reposOf(cwd, lastOpen.get(cwd) ?? []).then((r) => r.repos, () => [])), inside)).filter((p) => allowed(join(cwd, p))) });
  };

  const grep = async (msg: Msg<"fs.grep">, res: Respond) => {
    grepping?.abort();
    grepping = undefined;
    const cwd = allowed(msg.cwd);
    if (!cwd) return res.fail("cwd_not_allowed", `outside the allowlisted roots: ${msg.cwd}`);
    if (typeof msg.query !== "string" || (msg.globs !== undefined && typeof msg.globs !== "string") || [msg.regex, msg.includeIgnored].some((b) => b !== undefined && typeof b !== "boolean")) return res.fail("bad_query", "query and globs must be strings, regex and includeIgnored booleans");
    if (!msg.query.trim()) return res.reply({ files: [], matches: 0, ms: 0, includeIgnored: false, git: false } satisfies FsGrepResult);
    if (msg.query.length > MAX_SEARCH_CHARS) return res.fail("bad_query", `query longer than ${MAX_SEARCH_CHARS} characters`);
    const globs = parseGlobs(msg.globs);
    if (typeof globs === "string") return res.fail("bad_glob", globs);
    const ctl = (grepping = new AbortController());
    try {
      const repos = await reposOf(cwd, lastOpen.get(cwd) ?? []).then((r) => r.repos, () => []);
      const r = await findInFiles(cwd, { query: msg.query, regex: !!msg.regex, globs, includeIgnored: msg.includeIgnored }, { signal: ctl.signal, allowed: (p) => !!allowed(p), repoAllowed: inside, repos });
      // No query text in the log (it may hold a secret).
      console.log(`fs.grep: ${r.files.length} files, ${r.matches} matches, ${r.ms} ms${r.stopped ? `, stopped: ${r.stopped}` : ""}`);
      return res.reply(r);
    } catch (e) {
      return res.fail(e instanceof GrepError ? e.code : "fs_error", (e as Error).message);
    } finally {
      if (grepping === ctl) grepping = undefined;
    }
  };

  const replace = async (msg: Msg<"fs.replace" | "fs.replaceUndo">, res: Respond) => {
    const isUndo = msg.type === "fs.replaceUndo";
    const dry = !isUndo && msg.dryRun === true;
    if (dry) {
      replacing?.abort();
      replacing = undefined;
    }
    const cwd = allowed(msg.cwd);
    if (!cwd) return res.fail("cwd_not_allowed", `outside the allowlisted roots: ${msg.cwd}`);
    const strs = (v: unknown, max: number) => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string");
    if (isUndo) {
      if (typeof msg.id !== "string" || msg.id.length > 100 || (msg.unsaved !== undefined && !strs(msg.unsaved, 200))) return res.fail("bad_request", "id must be a string and unsaved at most 200 strings");
    } else {
      if (typeof msg.query !== "string" || !msg.query.trim() || msg.query.length > MAX_SEARCH_CHARS) return res.fail("bad_request", `query must be a non-blank string of at most ${MAX_SEARCH_CHARS} characters`);
      if (typeof msg.replace !== "string" || [msg.regex, msg.dryRun].some((b) => b !== undefined && typeof b !== "boolean")) return res.fail("bad_request", "replace must be a string, regex and dryRun booleans");
      const files: unknown = msg.files;
      const lineCount = Array.isArray(files) ? files.reduce((n: number, f: { lines?: unknown[] }) => n + (Array.isArray(f?.lines) ? f.lines.length : Infinity), 0) : Infinity;
      if (!Array.isArray(files) || files.length < 1 || files.length > GREP_LIMITS.files || lineCount > GREP_LIMITS.matches)
        return res.fail("bad_request", `files must list 1 to ${GREP_LIMITS.files} files and at most ${GREP_LIMITS.matches} lines`);
      const okFile = (f: { path?: unknown; lines?: unknown; mtime?: unknown; size?: unknown }) =>
        typeof f?.path === "string" && Array.isArray(f.lines) && f.lines.every((n) => Number.isSafeInteger(n) && (n as number) >= 1) && [f.mtime, f.size].every((v) => v === undefined || typeof v === "number");
      if (!files.every(okFile)) return res.fail("bad_request", "each file needs a path, line numbers from 1, and numeric mtime and size");
      try {
        matcher(msg.query, !!msg.regex);
      } catch (e) {
        return res.fail("bad_regex", (e as Error).message);
      }
    }
    if (!dry) {
      if (writingReplace) return res.fail("busy", "Another replace or undo is running");
      writingReplace = true;
    }
    const ctl = dry ? (replacing = new AbortController()) : undefined;
    const o = { allowed, snapshot: (f: string, why: "replace" | "restore") => localHistory.before(f, why), undo: replaceUndo, afterWrite: invalidateFileCaches };
    try {
      const r = isUndo ? await undoReplace(cwd, msg.id, msg.unsaved ?? [], o) : await replaceInFiles(cwd, { query: msg.query, regex: !!msg.regex, replace: msg.replace, dryRun: dry, files: msg.files }, { ...o, signal: ctl?.signal });
      // Counts only: the query and the replacement may hold a secret.
      console.log(`${msg.type}${dry ? " (dry run)" : ""}: ${r.files.length} files listed, ${r.changedFiles} changed, ${r.changedLines} lines`);
      if (!dry && msg.type === "fs.replace") invalidateWorkPaths(msg.files);
      return res.reply(r);
    } catch (e) {
      return res.fail(e instanceof ReplaceError ? e.code : "fs_error", (e as Error).message);
    } finally {
      if (!dry) writingReplace = false;
      if (ctl && replacing === ctl) replacing = undefined;
    }
  };

  const outside = async (msg: Msg<"fs.outside">, r: Respond) => {
    const x = msg.grant ? outsideGrants.grant(msg.path, conn.sameBrowser) : outsideGrants.check(msg.path, conn.sameBrowser);
    return "code" in x ? r.fail(x.code, x.message) : r.reply(x);
  };

  const read = async (msg: Msg<"fs.read">, r: Respond) => {
    const file = allowed(msg.path) ?? (conn.sameBrowser ? outsideGrants.readable(msg.path) : undefined);
    // A missing file whose nearest existing ancestor is allowed (deleted after an Edit, also with its directory): the changes tab shows it deleted.
    if (!file && missingInRoots(msg.path)) return r.fail("not_found", `no such file: ${msg.path}`);
    if (!file) return r.fail("path_not_allowed", `outside the allowlisted roots: ${msg.path}`);
    let fd: number | undefined;
    try {
      fd = openChecked(file, OPEN_READ);
      const st = fstatSync(fd);
      if (!st.isFile()) return r.fail("not_a_file", `not a file: ${msg.path}`);
      if (st.size > MAX_FILE_BYTES) return r.fail("too_large", `larger than ${MAX_FILE_BYTES} bytes: ${msg.path}`, st.size);
      const t = decodeText(readAll(fd, st.size));
      if ("code" in t) return r.fail(t.code, `${t.code === "binary" ? "binary file" : "not UTF-8 text"}: ${msg.path}`, st.size);
      const content = t.content;
      return r.reply({ content, mtime: st.mtimeMs });
    } catch (err) {
      return fsFail(r, err, msg.path);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };

  const mediaRead = async (msg: Msg<"media.read">, res: Respond) => {
    if (!isPiece(msg.offset, msg.length)) return res.fail("bad_request", `offset and length must be integers, length at most ${MEDIA_CHUNK}`);
    if (msg.nonce !== undefined) {
      // A Hub reading a media URL this connection issued (tui.image / tui.transcriptMedia proxy): never a browser request.
      if (!conn.fromHub) return res.fail("bad_request", "nonce reads are for the hub only");
      if (typeof msg.nonce !== "string" || !msg.nonce) return res.fail("bad_request", "nonce must be a non-empty string");
      const e = media.get(msg.nonce);
      if (!e || e.ws !== conn.ws || (e.src.kind !== "file" && e.src.kind !== "bytes") || Date.now() - e.used >= MEDIA_TTL_MS) return res.fail("unknown_nonce", "no such media");
      e.used = Date.now();
      if (e.src.kind === "bytes") {
        const piece = await e.src.read(msg.offset, msg.length);
        return piece ? res.reply(piece) : res.fail("not_found", "no such media");
      }
      const path = e.src.path;
      const root = e.src.root;
      const ok = allowed(path) === path || !!(root && real(path) === path && within(path, root));
      if (!ok) return res.fail("not_found", "no such media");
      const r = await readFilePiece(path, msg.offset, msg.length, path);
      return "code" in r ? res.fail(r.code, r.message, r.size) : res.reply(r);
    }
    const r = await readMedia(msg);
    return "code" in r ? res.fail(r.code, r.message, r.size) : res.reply(r);
  };

  const fsMedia = async (msg: Msg<"fs.media">, res: Respond) => {
    if (msg.hash !== undefined) {
      const r = await readMedia({ ...msg, offset: 0, length: 0 });
      if ("code" in r) return res.fail(r.code, r.message, r.size);
      const nonce = conn.nonceFor(`blob\0${allowed(msg.cwd)}\0${msg.hash}\0${msg.path}`);
      const args = { path: msg.path, cwd: msg.cwd, hash: msg.hash };
      const read: MediaRead = (offset, length) => readMedia({ ...args, offset, length }).then((x) => ("code" in x ? undefined : x));
      const name = msg.path.split(/[\\/]/).pop() ?? "";
      media.set(nonce, { src: { kind: "bytes", read, mime: r.mime, name }, ws: conn.ws, used: Date.now() });
      return res.reply({ url: `/media/${nonce}/${encodeURIComponent(name)}?v=${msg.hash}`, mime: r.mime, size: r.size, mtime: 0 });
    }
    const own = allowed(msg.path) ? undefined : sessionMediaFile(msg.path, msg.sessionId);
    const file = own?.path ?? allowed(msg.path);
    if (!file && missingInRoots(msg.path)) return res.fail("not_found", `no such file: ${msg.path}`);
    if (!file) return res.fail("path_not_allowed", `outside the allowlisted roots: ${msg.path}`);
    try {
      const st = statSync(file);
      if (!st.isFile()) return res.fail("not_a_file", `not a file: ${msg.path}`);
      const mime = mediaType(file);
      if (!mime) return res.fail("unsupported_type", `not an image, video or audio file: ${msg.path}`);
      const nonce = conn.nonceFor(file);
      media.set(nonce, { src: { kind: "file", path: file, ...(own && { root: own.root }) }, ws: conn.ws, used: Date.now() });
      return res.reply({ url: `/media/${nonce}/${encodeURIComponent(basename(file))}?v=${st.mtimeMs}`, mime, size: st.size, mtime: st.mtimeMs });
    } catch (err) {
      return res.fail("fs_error", String(err));
    }
  };

  /** fs.htmlPreview (GH-1020): the page of a file tab. Supporting files are looked up per request below the project folder (`cwd`), never from a list; a page outside it is served alone. */
  const htmlPreview = async (msg: Msg<"fs.htmlPreview">, r: Respond) => {
    const str = (v: unknown) => typeof v === "string" && v !== "" && v.length <= 4096 && !v.includes("\0");
    if (!str(msg.path) || !str(msg.cwd)) return r.fail("bad_request", "path and cwd must be strings of at most 4096 characters");
    const root = allowed(msg.cwd);
    if (!root) return r.fail("path_not_allowed", `outside the allowlisted roots: ${msg.cwd}`);
    const file = allowed(msg.path);
    if (!file && missingInRoots(msg.path)) return r.fail("not_found", `file is gone: ${msg.path}`);
    if (!file) return r.fail("path_not_allowed", `outside the allowlisted roots: ${msg.path}`);
    const c = checkArtifact(file);
    if ("code" in c) return r.fail(c.code, c.message);
    const rel = pageKeyOf(c.path, root);
    if (!rel && within(c.path, root)) return r.fail("path_not_allowed", `the path cannot be served: ${msg.path}`);
    const key = rel ?? publishedKey(basename(c.path));
    if (!key) return r.fail("path_not_allowed", `the name cannot be served: ${msg.path}`);
    const dir = rel ? root : undefined;
    const nonce = conn.nonceFor(`page\0${dir ?? ""}\0${c.path}`);
    media.set(nonce, { src: { kind: "page", named: file, path: c.path, key, ...(dir && { root: dir }) }, ws: conn.ws, used: Date.now() });
    return r.reply({ url: pageUrl(nonce, key, c.mtime), size: c.size, mtime: c.mtime, ...(!rel && { outside: true }), ...(conn.fromHub && { assets: dir ? 1 : 0 }) });
  };

  const str = (v: unknown) => typeof v === "string" && v !== "" && v.length <= 4096 && !v.includes("\0");
  /** The canonical target and session root of an open request, after the roots check. */
  const openPath = (msg: { path: unknown; cwd: unknown }): { target: string; root: string } | { code: string; message: string } => {
    if (!str(msg.path) || !str(msg.cwd)) return { code: "bad_request", message: "path and cwd must be strings of at most 4096 characters" };
    const root = allowed(msg.cwd);
    if (!root) return { code: "cwd_not_allowed", message: `outside the allowlisted roots: ${String(msg.cwd)}` };
    const target = allowed(msg.path);
    if (!target) return missingInRoots(msg.path) ? { code: "not_found", message: `no such file: ${msg.path}` } : { code: "path_not_allowed", message: `outside the allowlisted roots: ${String(msg.path)}` };
    return { target, root };
  };
  const openExternal = async (msg: Msg<"fs.openExternal">, r: Respond) => {
    if (!opts.openExternal) return r.fail("unknown_type", "fs.openExternal is not available here");
    // Only a Host-local browser may launch an app on this machine (ADR 0032); a remote browser opens its own editor.
    if (conn.machineTrust !== true) return r.fail("not_local", "Open in app is only available from a browser on the daemon machine");
    if (!isOpenWith(msg.with)) return r.fail("bad_request", `unknown with: ${String(msg.with)}`);
    const p = openPath(msg);
    if ("code" in p) return r.fail(p.code, p.message);
    try {
      const isDir = statSync(p.target).isDirectory();
      if (msg.with === "default" && isDir) return r.fail("bad_request", "a folder has no default app");
      const env = process.env;
      await openTarget({
        service: opts.openExternal,
        platform: process.platform,
        how: msg.with,
        target: p.target,
        root: p.root,
        isDir,
        ...(msg.with === "custom" && { custom: { argv: parseEditorCommand(appSettings.get().editor.command), find: (n: string) => findOnPath({ platform: process.platform, env, exists: existsSync }, n) } }),
      });
      return r.reply({});
    } catch (err) {
      return r.fail((err as { code?: string }).code === "editor_missing" ? "editor_missing" : "open_failed", (err as Error).message);
    }
  };
  /** Hub to Side only: resolves an `fs.openExternal` target for an SSH Side (its editor runs on the Hub machine). */
  const openExternalTarget = (msg: Msg<"fs.openExternalTarget">, r: Respond) => {
    const p = openPath(msg);
    if ("code" in p) return r.fail(p.code, p.message);
    try {
      return r.reply({ path: p.target, root: p.root, isDir: statSync(p.target).isDirectory() } satisfies FsOpenExternalTargetResult);
    } catch (err) {
      return r.fail("open_failed", (err as Error).message);
    }
  };

  const write = async (msg: Msg<"fs.write">, r: Respond) => {
    // Existing files only: the editor edits what the tree shows.
    const file = allowed(msg.path);
    if (!file) return r.fail("path_not_allowed", `outside the allowlisted roots: ${msg.path}`);
    if (typeof msg.content !== "string") return r.fail("bad_content", "content must be a string");
    return writeChecked(r, file, msg.path, msg.content, msg.baseMtime);
  };

  const historyRequest = async (msg: Msg<"history.list" | "history.read" | "history.restore" | "history.rename" | "history.delete" | "history.create">, r: Respond) => {
    try {
      if (msg.type === "history.list") return r.reply({ entries: await localHistory.list(msg.path) });
      if (msg.type === "history.create") return r.reply({ entry: await localHistory.create(msg.path, msg.label) });
      if (typeof msg.id !== "string") return r.fail("bad_request", "id must be a string");
      if (msg.type === "history.read") return r.reply({ content: await localHistory.read(msg.path, msg.id) });
      if (msg.type === "history.rename") return await localHistory.rename(msg.path, msg.id, msg.label), r.reply({});
      if (msg.type === "history.delete") return await localHistory.remove(msg.path, msg.id), r.reply({});
      const content = await localHistory.read(msg.path, msg.id);
      const file = allowed(msg.path)!;
      // The conflict check comes first inside writeChecked; the current content is snapshotted there, with reason restore.
      return writeChecked(r, file, msg.path, content, msg.baseMtime, "restore");
    } catch (e) {
      if (e instanceof HistoryError) return r.fail(e.code, e.message);
      throw e;
    }
  };

  const create = async (msg: Msg<"fs.create">, res: Respond) => {
    const r = createEntry(fsOps, msg.path, msg.dir === true);
    if (!("code" in r)) touched(msg.path);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const rename = async (msg: Msg<"fs.rename">, res: Respond) => {
    if (msg.dir !== undefined && typeof msg.dir !== "string") return res.fail("bad_request", "dir must be a string");
    const r = await renameEntry(fsOps, msg.path, msg.name, msg.dir, msg.replace === true, (f) => localHistory.before(f, "paste"));
    if (!("code" in r)) touched(msg.path);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const remove = async (msg: Msg<"fs.delete">, res: Respond) => {
    const r = await deleteEntry(fsOps, msg.path, msg.dryRun === true);
    if (!("code" in r)) touched(msg.path);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const walk = async (msg: Msg<"fs.walk">, res: Respond) => {
    const r = await walkEntry(fsOps, msg.path);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const copy = async (msg: Msg<"fs.copy">, res: Respond) => {
    const r = await copyEntry(fsOps, msg.from, msg.to);
    if (!("code" in r)) touched(msg.to);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const readChunk = async (msg: Msg<"fs.readChunk">, res: Respond) => {
    if (!Number.isSafeInteger(msg.offset) || msg.offset < 0 || !Number.isSafeInteger(msg.length) || msg.length < 1 || msg.length > CHUNK_BYTES) return res.fail("bad_request", "offset and length must be integers, length 1..CHUNK_BYTES");
    const r = await readFileChunk(fsOps, msg.path, msg.offset, msg.length);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const writeChunk = async (msg: Msg<"fs.writeChunk">, res: Respond) => {
    if (!Number.isSafeInteger(msg.offset) || msg.offset < 0 || typeof msg.data !== "string" || msg.data.length > Math.ceil(CHUNK_BYTES / 3) * 4 + 4) return res.fail("bad_request", "offset must be an integer, data a base64 string of at most CHUNK_BYTES");
    if (msg.mode !== undefined && !Number.isSafeInteger(msg.mode)) return res.fail("bad_request", "mode must be an integer");
    const r = await writeFileChunk(fsOps, msg.path, msg.offset, Buffer.from(msg.data, "base64"), msg.mode);
    if (!("code" in r)) touched(msg.path);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const duplicate = async (msg: Msg<"fs.duplicate">, res: Respond) => {
    const r = await duplicateFile(fsOps, msg.path);
    if (!("code" in r)) touched(msg.path);
    return "code" in r ? res.fail(r.code, r.message) : res.reply(r);
  };

  const watch = async (msg: Msg<"fs.watch">, res: Respond) => {
    if (!Array.isArray(msg.paths)) return res.fail("bad_paths", "paths must be an array");
    // Only the diff: re-arming a kept path would take a new stat baseline and drop a change made since the last poll.
    for (const [path, w] of watched)
      if (!msg.paths.includes(path)) {
        unwatchFile(w.real, w.listener);
        watched.delete(path);
      }
    for (const path of msg.paths) {
      const canon = allowed(path) ?? (conn.sameBrowser ? outsideGrants.readable(path) : undefined);
      if (!canon || watched.has(path)) continue;
      // Parent folder dev/ino (not the file's: an atomic rename-write changes the file's inode).
      const dir = dirname(canon);
      let id;
      try {
        id = statSync(dir, { bigint: true });
      } catch {
        continue;
      }
      // GH-323: a link or swapped folder ends the watch, nothing is sent. A deleted file (real undefined) still reports.
      const listener = (curr: Stats, prev: Stats) => {
        const r = real(canon);
        const now = statSync(dir, { bigint: true, throwIfNoEntry: false });
        if ((r !== undefined && r !== canon) || !now || now.dev !== id.dev || now.ino !== id.ino) {
          unwatchFile(canon, listener);
          watched.delete(path);
        } else if (curr.mtimeMs !== prev.mtimeMs) {
          // The editor and the Changes panel read git again on this event: they must not join a read that started before the change.
          dropShares();
          invalidateWorkCachePath(canon);
          workflow?.onFileChanged(canon);
          conn.send({ type: "fs.changed", path, mtime: curr.mtimeMs });
        }
      };
      watchFile(canon, { interval: WATCH_INTERVAL_MS }, listener);
      watched.set(path, { real: canon, listener });
    }
    return res.reply({ watching: [...watched.keys()] });
  };

  const handlers: Handlers<FilesTypes> = {
    "fs.list": list,
    "fs.search": search,
    "fs.grep": grep,
    "fs.replace": replace,
    "fs.replaceUndo": replace,
    "fs.read": read,
    "fs.outside": outside,
    "media.read": mediaRead,
    "fs.media": fsMedia,
    "fs.htmlPreview": htmlPreview,
    "fs.openExternal": openExternal,
    "fs.openExternalTarget": openExternalTarget,
    "fs.write": write,
    "history.list": historyRequest,
    "history.read": historyRequest,
    "history.restore": historyRequest,
    "history.rename": historyRequest,
    "history.delete": historyRequest,
    "history.create": historyRequest,
    "fs.create": create,
    "fs.rename": rename,
    "fs.delete": remove,
    "fs.walk": walk,
    "fs.copy": copy,
    "fs.readChunk": readChunk,
    "fs.writeChunk": writeChunk,
    "fs.duplicate": duplicate,
    "fs.watch": watch,
  };
  return {
    handlers,
    close() {
      blobs.clear();
      blobBytes = 0;
      unwatchAll();
      grepping?.abort();
      replacing?.abort();
    },
  };
}
