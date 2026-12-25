// Area: the whole-machine Filesystem and HOME Terminal (`machine.*`; ADR 0015).
// Per-connection state: the running machine grep / replace dry run, the replace write flag and the attached HOME
// terminals; `close` stops the requests and detaches the terminals (the shells keep running).
import { existsSync } from "node:fs";
import { posix } from "node:path";
import type { MachineTypes } from "./areas.ts";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Connection, Handlers, Msg, Respond } from "./dispatch.ts";
import { CHUNK_BYTES, LOCAL_SIDE, MAX_SEARCH_CHARS, MAX_TERMINAL_INPUT_BYTES, parseEditorCommand, type FsGrepResult, type MachineOpenExternalTargetResult } from "@agent-deck/protocol";
import { copyEntry, createEntry, deleteEntry, duplicateFile, type FsOpsContext, readFileChunk, renameEntry, walkEntry, writeFileChunk, isFailure } from "./fs-ops.ts";
import { dropShares } from "./git-share.ts";
import { GREP_LIMITS, matcher } from "./grep.ts";
import { machineGrep, machineInfo, machineList, machineRead, machineReplace, machineReplaceUndo, machineSearch, machineTarget, machineWrite, parseMachineGlobs, GrepError } from "./machine-fs.ts";
import { findOnPath, isOpenWith, openTarget } from "./open-external.ts";
import { createMachinePolicy } from "./machine-policy.ts";
import { ReplaceError } from "./replace.ts";
import { clearSearchCache as clearSearch } from "./search.ts";

export type MachineAreaContext = Pick<DaemonContext, "machine" | "fsOps" | "localHistory" | "replaceUndo" | "terminals" | "tui" | "appSettings"> & { opts: Pick<DaemonContext["opts"], "openExternal"> };

const isSize = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
const isStringArray = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string");

/** File mutations invalidate bounded search results and git reads that started before the write. */
const clearSearchCache = () => {
  clearSearch();
  dropShares();
};

export function createMachineArea(ctx: MachineAreaContext, conn: Connection): Area<MachineTypes> {
  const { machine, fsOps, localHistory, replaceUndo, terminals, tui, appSettings, opts } = ctx;
  const policy = createMachinePolicy({ machineTrust: conn.machineTrust === true, machine });
  const ops: FsOpsContext = {
    ...fsOps,
    roots: policy.roots,
    machine: {
      wholeMachine: policy.wholeMachine,
      inside: policy.inside,
      readOnly: policy.readOnly,
      protectedPath: policy.protectedPath,
      isMount: policy.isMount,
      mountsKnown: policy.mountsKnown,
    },
  };

  /** The running `machine.grep` of this connection: stopped by a newer one and the close. */
  let grepping: AbortController | undefined;
  /** The running `machine.replace` dry run of this connection, and whether an apply or undo is running. */
  let replacing: AbortController | undefined;
  let writingReplace = false;
  /** Attached HOME terminals: terminal ID → detach. */
  const attached = new Map<string, () => void>();

  const sideOf = (msg: { side?: unknown }): string => (typeof msg.side === "string" && msg.side !== "" ? msg.side : LOCAL_SIDE);
  const depsFor = (msg: { side?: unknown }) => ({
    ops,
    policy,
    history: localHistory,
    replaceUndo,
    side: sideOf(msg),
  });
  const replyResult = <T extends object>(r: T | { code: string; message: string }, res: Respond): void => {
    if (isFailure(r)) res.fail(r.code, r.message);
    else res.reply(r);
  };
  const badString = (v: unknown): boolean => typeof v !== "string";

  /** The HOME facts are re-resolved per request: HOME may disappear, move or leave the roots between requests. */
  const usableHome = (msg: { side?: unknown }, res: Respond): string | undefined => {
    const info = machineInfo(ops, policy, sideOf(msg));
    if (info.terminalUsable && info.home) return info.home;
    const code = info.reason ?? "read_only";
    res.fail(
      code,
      code === "windows_unsupported"
        ? "the HOME Terminal is not supported on Windows Sides"
        : code === "home_outside_roots"
          ? "HOME is outside this Side's allowlisted roots"
          : code === "no_home"
            ? "the daemon user's HOME could not be resolved"
            : "the HOME folder is read-only",
    );
    return undefined;
  };

  const info = (msg: Msg<"machine.info">, res: Respond) => {
    res.reply(machineInfo(ops, policy, sideOf(msg)));
  };

  const list = (msg: Msg<"machine.list">, res: Respond) => {
    if (msg.path !== undefined && msg.path !== null && typeof msg.path !== "string") return res.fail("bad_request", "path must be a string or null");
    replyResult(machineList(ops, policy, msg.path), res);
  };

  const read = (msg: Msg<"machine.read">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    replyResult(machineRead(ops, policy, msg.path), res);
  };

  const write = (msg: Msg<"machine.write">, res: Respond) => {
    if (badString(msg.path) || typeof msg.content !== "string") return res.fail("bad_content", "path and content must be strings");
    if (msg.baseMtime !== undefined && typeof msg.baseMtime !== "number") return res.fail("bad_request", "baseMtime must be a number");
    const r = machineWrite(ops, policy, msg.path, msg.content, msg.baseMtime, localHistory);
    if (!isFailure(r)) clearSearchCache();
    replyResult(r, res);
  };

  const create = (msg: Msg<"machine.create">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    if (msg.dir !== undefined && typeof msg.dir !== "boolean") return res.fail("bad_request", "dir must be a boolean");
    const r = createEntry(ops, msg.path, msg.dir === true);
    if (!isFailure(r)) clearSearchCache();
    replyResult(r, res);
  };

  const rename = async (msg: Msg<"machine.rename">, res: Respond) => {
    if (badString(msg.path) || badString(msg.name)) return res.fail("bad_request", "path and name must be strings");
    if (msg.dir !== undefined && typeof msg.dir !== "string") return res.fail("bad_request", "dir must be a string");
    if (msg.replace !== undefined && typeof msg.replace !== "boolean") return res.fail("bad_request", "replace must be a boolean");
    const r = await renameEntry(ops, msg.path, msg.name, msg.dir, msg.replace === true, (f) => localHistory.before(f, "paste"));
    if (!isFailure(r)) clearSearchCache();
    replyResult(r, res);
  };

  const copy = async (msg: Msg<"machine.copy">, res: Respond) => {
    if (badString(msg.from) || badString(msg.to)) return res.fail("bad_request", "from and to must be strings");
    const r = await copyEntry(ops, msg.from, msg.to);
    if (!isFailure(r)) clearSearchCache();
    replyResult(r, res);
  };

  const walk = async (msg: Msg<"machine.walk">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    replyResult(await walkEntry(ops, msg.path), res);
  };

  const readChunk = async (msg: Msg<"machine.readChunk">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    if (!Number.isSafeInteger(msg.offset) || msg.offset < 0 || !Number.isSafeInteger(msg.length) || msg.length < 1 || msg.length > CHUNK_BYTES)
      return res.fail("bad_request", "offset and length must be integers, length 1..CHUNK_BYTES");
    replyResult(await readFileChunk(ops, msg.path, msg.offset, msg.length), res);
  };

  const writeChunk = async (msg: Msg<"machine.writeChunk">, res: Respond) => {
    if (badString(msg.path) || !Number.isSafeInteger(msg.offset) || msg.offset < 0 || typeof msg.data !== "string" || msg.data.length > Math.ceil(CHUNK_BYTES / 3) * 4 + 4)
      return res.fail("bad_request", "offset must be an integer, data a base64 string of at most CHUNK_BYTES");
    if (msg.mode !== undefined && !Number.isSafeInteger(msg.mode)) return res.fail("bad_request", "mode must be an integer");
    const r = await writeFileChunk(ops, msg.path, msg.offset, Buffer.from(msg.data, "base64"), msg.mode);
    if (!isFailure(r)) clearSearchCache();
    replyResult(r, res);
  };

  const remove = async (msg: Msg<"machine.delete">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    if (msg.dryRun !== undefined && typeof msg.dryRun !== "boolean") return res.fail("bad_request", "dryRun must be a boolean");
    const dry = msg.dryRun === true;
    const r = await deleteEntry(ops, msg.path, dry);
    if (!isFailure(r) && !dry) clearSearchCache();
    replyResult(r, res);
  };

  const duplicate = async (msg: Msg<"machine.duplicate">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    const r = await duplicateFile(ops, msg.path);
    if (!isFailure(r)) clearSearchCache();
    replyResult(r, res);
  };

  /** Hub to Side only: resolves a `machine.openExternal` target under the connection's machine policy. */
  const openExternalTarget = (msg: Msg<"machine.openExternalTarget">, res: Respond) => {
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    const r = machineTarget(ops, policy, msg.path);
    if (isFailure(r)) return res.fail(r.code, r.message);
    return res.reply({ path: r.path, isDir: r.isDir } satisfies MachineOpenExternalTargetResult);
  };

  const openExternal = async (msg: Msg<"machine.openExternal">, res: Respond) => {
    if (!opts.openExternal) return res.fail("unknown_type", "machine.openExternal is not available here");
    // Only a Host-local browser may launch an app on this machine (ADR 0032); a remote browser opens its own editor.
    if (conn.machineTrust !== true) return res.fail("not_local", "Open in app is only available from a browser on the daemon machine");
    if (badString(msg.path)) return res.fail("bad_request", "path must be a string");
    if (!isOpenWith(msg.with)) return res.fail("bad_request", `unknown with: ${String(msg.with)}`);
    const r = machineTarget(ops, policy, msg.path);
    if (isFailure(r)) return res.fail(r.code, r.message);
    if (msg.with === "default" && r.isDir) return res.fail("bad_request", "a folder has no default app");
    try {
      const env = process.env;
      await openTarget({
        service: opts.openExternal,
        platform: process.platform,
        how: msg.with,
        target: r.path,
        root: r.isDir ? r.path : posix.dirname(r.path),
        isDir: r.isDir,
        ...(msg.with === "custom" && { custom: { argv: parseEditorCommand(appSettings.get().editor.command), find: (n: string) => findOnPath({ platform: process.platform, env, exists: existsSync }, n) } }),
      });
      return res.reply({});
    } catch (err) {
      return res.fail((err as { code?: string }).code === "editor_missing" ? "editor_missing" : "open_failed", (err as Error).message);
    }
  };

  const search = (msg: Msg<"machine.search">, res: Respond) => {
    if (badString(msg.cwd)) return res.fail("bad_request", "cwd must be a string");
    if (typeof msg.query !== "string") return res.fail("bad_query", "query must be a string");
    replyResult(machineSearch(ops, policy, msg.cwd, msg.query), res);
  };

  const grep = async (msg: Msg<"machine.grep">, res: Respond) => {
    grepping?.abort();
    grepping = undefined;
    if (badString(msg.cwd)) return res.fail("bad_request", "cwd must be a string");
    if (typeof msg.query !== "string" || (msg.globs !== undefined && typeof msg.globs !== "string") || [msg.regex, msg.includeIgnored].some((b) => b !== undefined && typeof b !== "boolean"))
      return res.fail("bad_query", "query and globs must be strings, regex and includeIgnored booleans");
    if (!msg.query.trim()) return res.reply({ files: [], matches: 0, ms: 0, includeIgnored: false, git: false } satisfies FsGrepResult);
    if (msg.query.length > MAX_SEARCH_CHARS) return res.fail("bad_query", `query longer than ${MAX_SEARCH_CHARS} characters`);
    const globs = parseMachineGlobs(msg.globs);
    if (typeof globs === "string") return res.fail("bad_glob", globs);
    const ctl = (grepping = new AbortController());
    try {
      const r = await machineGrep(depsFor(msg), msg.cwd, { query: msg.query, regex: !!msg.regex, globs, includeIgnored: msg.includeIgnored }, { signal: ctl.signal });
      if (isFailure(r)) return replyResult(r, res);
      // Counts only: the query may hold a secret.
      console.log(`machine.grep: ${r.files.length} files, ${r.matches} matches, ${r.ms} ms${r.stopped ? `, stopped: ${r.stopped}` : ""}`);
      return res.reply(r);
    } catch (e) {
      if (e instanceof GrepError) return res.fail(e.code, e.message);
      if (e instanceof SyntaxError) return res.fail("bad_regex", e.message);
      return res.fail("fs_error", (e as Error).message);
    } finally {
      if (grepping === ctl) grepping = undefined;
    }
  };

  const replace = async (msg: Msg<"machine.replace" | "machine.replaceUndo">, res: Respond) => {
    const isUndo = msg.type === "machine.replaceUndo";
    const dry = !isUndo && msg.dryRun === true;
    if (dry) {
      replacing?.abort();
      replacing = undefined;
    }
    if (badString(msg.cwd)) return res.fail("bad_request", "cwd must be a string");
    if (isUndo) {
      if (typeof msg.id !== "string" || msg.id.length > 100 || (msg.unsaved !== undefined && !isStringArray(msg.unsaved, 200)))
        return res.fail("bad_request", "id must be a string and unsaved at most 200 strings");
    } else {
      if (typeof msg.query !== "string" || !msg.query.trim() || msg.query.length > MAX_SEARCH_CHARS)
        return res.fail("bad_request", `query must be a non-blank string of at most ${MAX_SEARCH_CHARS} characters`);
      if (typeof msg.replace !== "string" || [msg.regex, msg.dryRun].some((b) => b !== undefined && typeof b !== "boolean"))
        return res.fail("bad_request", "replace must be a string, regex and dryRun booleans");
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
    const deps = depsFor(msg);
    try {
      const r =
        msg.type === "machine.replaceUndo"
          ? await machineReplaceUndo(deps, msg.cwd, msg.id, msg.unsaved ?? [], { afterWrite: clearSearchCache })
          : await machineReplace(
              deps,
              msg.cwd,
              { query: msg.query!, regex: !!msg.regex, replace: msg.replace!, dryRun: dry, files: msg.files! },
              { ...(ctl && { signal: ctl.signal }), afterWrite: clearSearchCache },
            );
      if (isFailure(r)) return replyResult(r, res);
      // Counts only: the query and the replacement may hold a secret.
      console.log(`${msg.type}${dry ? " (dry run)" : ""}: ${r.files.length} files listed, ${r.changedFiles} changed, ${r.changedLines} lines`);
      return res.reply(r);
    } catch (e) {
      if (e instanceof ReplaceError || e instanceof GrepError) return res.fail(e.code, e.message);
      if (e instanceof SyntaxError) return res.fail("bad_regex", e.message);
      return res.fail("fs_error", (e as Error).message);
    } finally {
      if (!dry) writingReplace = false;
      if (ctl && replacing === ctl) replacing = undefined;
    }
  };

  const terminalList = (_msg: Msg<"machine.terminal.list">, res: Respond) => {
    const home = usableHome(_msg, res);
    if (!home) return;
    res.reply({ terminals: terminals.listHome(home) });
  };

  const terminalCreate = (msg: Msg<"machine.terminal.create">, res: Respond) => {
    const home = usableHome(msg, res);
    if (!home) return;
    if (!isSize(msg.cols) || !isSize(msg.rows)) return res.fail("bad_size", "cols and rows must be integers from 1 to 1000");
    const full = terminals.limit(conn.ws);
    if (full) return res.fail("too_many_terminals", full);
    try {
      res.reply({ terminal: terminals.createHome(home, msg.cols, msg.rows, conn.ws) });
    } catch (err) {
      res.fail("spawn_failed", String(err));
    }
  };

  const terminalAction = (
    msg: Msg<"machine.terminal.attach" | "machine.terminal.detach" | "machine.terminal.input" | "machine.terminal.resize" | "machine.terminal.close">,
    res: Respond,
  ) => {
    const home = usableHome(msg, res);
    if (!home) return;
    if (badString(msg.terminalId) || msg.terminalId === "") return res.fail("bad_request", "terminalId must be a string");
    if (tui.terminal(msg.terminalId)) return res.fail("bad_request", "a HOME Terminal cannot address a TUI Session terminal");
    const t = terminals.getHome(msg.terminalId);
    if (!t || t.cwd !== home) return res.fail("unknown_terminal", `no HOME terminal ${msg.terminalId}`);
    if (msg.type === "machine.terminal.detach") {
      attached.get(t.id)?.();
      attached.delete(t.id);
      return res.reply({});
    }
    if (msg.type === "machine.terminal.attach") {
      const { buffer, cols, rows, detach } = terminals.attach(t, {
        output: (data) => conn.send({ type: "machine.terminal.output", terminalId: t.id, data }),
        backlog: () => conn.ws.bufferedAmount,
        geometry: (cols, rows) => conn.send({ type: "machine.terminal.geometry", terminalId: t.id, cols, rows }),
        exit: (exitCode) => {
          attached.delete(t.id);
          conn.send({ type: "machine.terminal.exit", terminalId: t.id, exitCode });
        },
      });
      attached.get(t.id)?.();
      attached.set(t.id, detach);
      return res.reply({ buffer, cols, rows });
    }
    if (msg.type === "machine.terminal.input") {
      if (typeof msg.data !== "string") return res.fail("bad_input", "data must be a string");
      if (Buffer.byteLength(msg.data) > MAX_TERMINAL_INPUT_BYTES) return res.fail("too_large", `terminal input larger than ${MAX_TERMINAL_INPUT_BYTES} bytes`);
      const err = terminals.write(t, msg.data);
      if (err)
        return res.fail(
          err,
          { input_backlog: "the shell has not read the earlier input yet; send again later", unknown_terminal: "the terminal is closed", write_failed: "writing to the terminal failed" }[err],
        );
      return res.reply({});
    }
    if (msg.type === "machine.terminal.resize") {
      if (!isSize(msg.cols) || !isSize(msg.rows)) return res.fail("bad_size", "cols and rows must be integers from 1 to 1000");
      terminals.resize(t, msg.cols, msg.rows);
      return res.reply({});
    }
    terminals.close(t);
    return res.reply({});
  };

  const handlers: Handlers<MachineTypes> = {
    "machine.info": info,
    "machine.list": list,
    "machine.read": read,
    "machine.write": write,
    "machine.create": create,
    "machine.rename": rename,
    "machine.copy": copy,
    "machine.walk": walk,
    "machine.readChunk": readChunk,
    "machine.writeChunk": writeChunk,
    "machine.delete": remove,
    "machine.duplicate": duplicate,
    "machine.openExternal": openExternal,
    "machine.openExternalTarget": openExternalTarget,
    "machine.search": search,
    "machine.grep": grep,
    "machine.replace": replace,
    "machine.replaceUndo": replace,
    "machine.terminal.list": terminalList,
    "machine.terminal.create": terminalCreate,
    "machine.terminal.attach": terminalAction,
    "machine.terminal.detach": terminalAction,
    "machine.terminal.input": terminalAction,
    "machine.terminal.resize": terminalAction,
    "machine.terminal.close": terminalAction,
  };

  return {
    handlers,
    close() {
      grepping?.abort();
      replacing?.abort();
      attached.forEach((detach) => detach());
      attached.clear();
    },
  };
}
