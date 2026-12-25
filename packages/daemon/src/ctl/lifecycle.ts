// Lifecycle commands (`agent-deck start|stop|restart`): a detached launcher start with daemon.log + readiness wait,
// a graceful stop over the daemon's WebSocket, and a restart (WS `daemon.restart`; the daemon exits 75 and its launcher
// starts it again). No daemon is created here: no token creation, sides, browser or update check.
import { spawn as nodeSpawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { PHONE_HINT, type LifecycleCli } from "../cli.ts";
import { pairingUrl } from "../token.ts";
import { CtlError, pidAlive as defaultPidAlive, probe as defaultProbe, readToken, request as defaultRequest, tokenPath } from "./connect.ts";
import { daemonFile, readDaemonFile, removeDaemonFile, type DaemonInfo } from "./daemon-file.ts";

export const START_TIMEOUT_MS = 15_000;
export const STOP_TIMEOUT_MS = 10_000;
export const RESTART_TIMEOUT_MS = 30_000;
export const POLL_MS = 100;
/** `daemon.log` rotates to `daemon.log.1` above this size. */
export const LOG_ROTATE_BYTES = 10 * 1024 * 1024;
/** How much of `daemon.log` an error prints. */
export const LOG_TAIL_CHARS = 4_000;

/** The JSON result of a successful lifecycle command (`--json`; field order as here). */
export type LifecycleResult =
  | { state: "started"; pid: number; port: number; version: string; log: string }
  | { state: "already_running"; pid: number; port: number; version: string }
  | { state: "stopped"; pid: number }
  | { state: "not_running" }
  | { state: "restarted"; pid: number; port: number; version: string };

/** The detached child the launcher start spawns; tests return an EventEmitter with these. */
export type LifecycleChild = {
  pid?: number;
  unref: () => void;
  once: (event: "exit" | "error", listener: (...args: any[]) => void) => unknown;
};
export type LifecycleSpawnOptions = { detached: true; stdio: ["ignore", number, number]; windowsHide: true; env: NodeJS.ProcessEnv };
export type LifecycleSpawn = (command: string, args: string[], options: LifecycleSpawnOptions) => LifecycleChild;

/** File operations of the lifecycle commands; tests may override any of them. */
export type LifecycleFs = {
  readFile: (path: string) => string;
  readDaemon: (dir: string) => DaemonInfo | undefined;
  removeDaemon: (dir: string, pid: number) => void;
  size: (path: string) => number;
  mkdir: (dir: string) => void;
  openAppend: (path: string) => number;
  chmod600: (path: string) => void;
  remove: (path: string) => void;
  rename: (from: string, to: string) => void;
  close: (fd: number) => void;
};

export const defaultLifecycleFs: LifecycleFs = {
  readFile: (path) => readFileSync(path, "utf8"),
  readDaemon: (dir) => readDaemonFile(dir),
  removeDaemon: (dir, pid) => removeDaemonFile(dir, pid),
  size: (path) => {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  },
  mkdir: (dir) => void mkdirSync(dir, { recursive: true, mode: 0o700 }),
  openAppend: (path) => openSync(path, "a", 0o600),
  chmod600: (path) => chmodSync(path, 0o600),
  remove: (path) => rmSync(path, { force: true }),
  rename: (from, to) => renameSync(from, to),
  close: (fd) => closeSync(fd),
};

export type LifecycleIo = {
  env: NodeJS.ProcessEnv;
  /** The config dir: daemon.json, token and daemon.log. */
  dir: string;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** Whether the command's stdout is an interactive terminal: pairing URL/QR go to it only then (never logs, pipes or --json). */
  isTTY?: boolean;
  /** `import.meta.url` of main.ts: the launcher path resolves beside it (installed) or in the source checkout. */
  moduleUrl?: string | URL;
  /** The launcher script (tests); defaults to `resolveLauncherPath`. */
  launcherPath?: string;
  spawn?: LifecycleSpawn;
  probe?: (port: number, token: string) => Promise<void>;
  request?: <T>(port: number, token: string, msg: { type: string } & Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  pidAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  fs?: Partial<LifecycleFs>;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

type StopCli = Extract<LifecycleCli, { cmd: "stop" | "restart" }>;

type Ctx = {
  io: LifecycleIo;
  files: LifecycleFs;
  alive: (pid: number) => boolean;
  probe: (port: number, token: string) => Promise<void>;
  request: <T>(port: number, token: string, msg: { type: string } & Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  spawn: LifecycleSpawn;
  logPath: string;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `--force` on Windows has no SIGKILL name; Node maps it to a hard terminate. ESRCH means the process is already gone. */
function killPid(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw new CtlError(1, "kill_failed", `cannot kill pid ${pid}: ${(e as Error).message}`);
  }
}

/**
 * Where the launcher script is: `AGENT_DECK_LAUNCHER_PATH`, else `../dist/launcher.js` beside the running bundle, else a source
 * checkout's `packages/agent-deck/dist/launcher.js`. Throws a clear error when none exists.
 */
export function resolveLauncherPath(env: NodeJS.ProcessEnv, moduleUrl: string | URL = import.meta.url, exists: (path: string) => boolean = existsSync): string {
  if (env.AGENT_DECK_LAUNCHER_PATH) return env.AGENT_DECK_LAUNCHER_PATH;
  const candidates = [fileURLToPath(new URL("../dist/launcher.js", moduleUrl)), fileURLToPath(new URL("../../agent-deck/dist/launcher.js", moduleUrl))];
  const found = candidates.find(exists);
  if (!found) throw new CtlError(1, "launcher_missing", `cannot find the agent-deck launcher (looked in ${candidates.join(" and ")}); set AGENT_DECK_LAUNCHER_PATH`);
  return found;
}

const logFileOf = (dir: string) => join(dir, "daemon.log");

function contextOf(io: LifecycleIo): Ctx {
  return {
    io,
    files: { ...defaultLifecycleFs, ...io.fs },
    alive: io.pidAlive ?? defaultPidAlive,
    probe: io.probe ?? defaultProbe,
    request: io.request ?? defaultRequest,
    kill: io.kill ?? killPid,
    clock: io.clock ?? Date.now,
    sleep: io.sleep ?? defaultSleep,
    spawn: io.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts)),
    logPath: logFileOf(io.dir),
  };
}

/** The token of the daemon in `dir` when it can be read; undefined before the daemon wrote it. */
function softToken(c: Ctx): string | undefined {
  try {
    return c.files.readFile(join(c.io.dir, "token")).split(/\r?\n/).map((l) => l.trim()).find(Boolean) || undefined;
  } catch {
    return undefined;
  }
}

/** The daemon token for a client request: `--token-file`, `AGENT_DECK_TOKEN_FILE` or the config dir's (exit 3 when absent). */
function requestToken(cli: StopCli, c: Ctx): string {
  const tp = tokenPath({ tokenFile: cli.tokenFile, env: c.io.env, dir: c.io.dir });
  return readToken(tp.file, tp.explicit);
}

function logTail(c: Ctx): string {
  try {
    const text = c.files.readFile(c.logPath);
    return text.length > LOG_TAIL_CHARS ? text.slice(-LOG_TAIL_CHARS) : text;
  } catch {
    return "";
  }
}

const managedBySystemd = (verb: "stop" | "restart") => new CtlError(1, "managed_by_systemd", `this Agent Deck is managed by systemd; use "systemctl --user ${verb} agent-deck.service"`);

/** The daemon a start or restart waits for: a daemon.json of a live pid other than `previousPid`, with `/auth` answering. */
async function readyDaemon(c: Ctx, previousPid: number | undefined): Promise<DaemonInfo | undefined> {
  if (previousPid !== undefined && c.alive(previousPid)) return undefined;
  const info = c.files.readDaemon(c.io.dir);
  if (!info || (previousPid !== undefined && info.pid === previousPid) || !c.alive(info.pid)) return undefined;
  const token = softToken(c);
  if (!token) return undefined;
  try {
    await c.probe(info.port, token);
  } catch {
    return undefined;
  }
  return info;
}

async function waitForExit(c: Ctx, pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = c.clock() + timeoutMs;
  for (;;) {
    if (!c.alive(pid)) return true;
    if (c.clock() >= deadline) return false;
    await c.sleep(POLL_MS);
  }
}

function startupFailure(c: Ctx, exit: { code: number | null; signal: NodeJS.Signals | null }): CtlError {
  const tail = logTail(c).trim();
  const how = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code ?? "unknown"}`;
  return new CtlError(1, "start_failed", `the daemon exited during startup (${how})${tail ? `:\n${tail}` : ""}\nLog: ${c.logPath}`);
}

/** `start`: already running (live pid + probe) is idempotent; a stale daemon.json is cleared; then spawn the detached launcher and wait for readiness. */
async function startDaemon(c: Ctx, daemonArgs: string[]): Promise<LifecycleResult> {
  const prev = c.files.readDaemon(c.io.dir);
  if (prev && c.alive(prev.pid)) {
    const token = softToken(c);
    if (!token) throw new CtlError(1, "conflict", `pid ${prev.pid} in ${daemonFile(c.io.dir)} is alive but cannot be verified (no token at ${join(c.io.dir, "token")}); not starting a second daemon`);
    try {
      await c.probe(prev.port, token);
    } catch (e) {
      throw new CtlError(1, "conflict", `pid ${prev.pid} in ${daemonFile(c.io.dir)} is alive but is not answering as an agent-deck daemon on port ${prev.port} (${(e as Error).message}); not starting a second daemon`);
    }
    return { state: "already_running", pid: prev.pid, port: prev.port, version: prev.version };
  }
  // A dead daemon's file: clear it so readiness waits for the new pid, not the stale one.
  if (prev) c.files.removeDaemon(c.io.dir, prev.pid);
  let launcher: string;
  let fd: number;
  try {
    c.files.mkdir(c.io.dir);
    if (c.files.size(c.logPath) > LOG_ROTATE_BYTES) {
      c.files.remove(c.logPath + ".1");
      c.files.rename(c.logPath, c.logPath + ".1");
    }
    launcher = c.io.launcherPath ?? resolveLauncherPath(c.io.env, c.io.moduleUrl ?? import.meta.url);
    fd = c.files.openAppend(c.logPath);
  } catch (e) {
    if (e instanceof CtlError) throw e;
    throw new CtlError(1, "log_failed", `cannot prepare ${c.logPath}: ${(e as Error).message}`);
  }
  try {
    c.files.chmod600(c.logPath);
  } catch {}
  let child: LifecycleChild;
  try {
    // A `start` from a systemd unit or an attach context is still a user-started daemon: do not inherit the systemd/attach marks.
    const childEnv = { ...c.io.env };
    delete childEnv.INVOCATION_ID;
    delete childEnv.AGENT_DECK_STARTED_BY;
    child = c.spawn(process.execPath, [launcher, ...daemonArgs], { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, env: childEnv });
    child.unref();
  } catch (e) {
    throw new CtlError(1, "spawn_failed", `cannot start the launcher: ${(e as Error).message}`);
  } finally {
    c.files.close(fd);
  }
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;
  child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => void (exited = { code, signal }));
  child.once("error", (err: Error) => void (spawnError = err));
  const deadline = c.clock() + START_TIMEOUT_MS;
  for (;;) {
    if (spawnError) throw new CtlError(1, "spawn_failed", `cannot start the launcher: ${spawnError.message}`);
    if (exited) throw startupFailure(c, exited);
    const info = await readyDaemon(c, prev?.pid);
    if (info) return { state: "started", pid: info.pid, port: info.port, version: info.version, log: c.logPath };
    if (c.clock() >= deadline) throw new CtlError(1, "start_timeout", `the daemon did not become ready within ${START_TIMEOUT_MS / 1000} s; see ${c.logPath}`);
    await c.sleep(POLL_MS);
  }
}

/** `stop` budget error: one 10 s budget covers the WS reply and the exit wait. */
const stopTimeout = (c: Ctx, pid: number, what: string) =>
  new CtlError(1, "stop_timeout", `the daemon (pid ${pid}) ${what} within ${STOP_TIMEOUT_MS / 1000} s; use --force to kill it, or check ${c.logPath}`);

/** `--force`: SIGKILL the pid and wait for it to exit; the same in `stop` and `restart`. */
async function killAndWait(c: Ctx, pid: number): Promise<void> {
  c.kill(pid, "SIGKILL");
  if (!(await waitForExit(c, pid, STOP_TIMEOUT_MS))) throw new CtlError(1, "stop_timeout", `the daemon (pid ${pid}) did not exit after SIGKILL; check ${c.logPath}`);
}

/** `stop`: not running is 0; systemd refuses; `--force` SIGKILLs; else WS `daemon.stop` and one overall 10 s budget for the reply and the pid exit. */
async function stopDaemon(c: Ctx, cli: StopCli): Promise<LifecycleResult> {
  const info = c.files.readDaemon(c.io.dir);
  if (!info || !c.alive(info.pid)) return { state: "not_running" };
  if (info.managedBy === "systemd") throw managedBySystemd("stop");
  const pid = info.pid;
  if (cli.force) {
    await killAndWait(c, pid);
    return { state: "stopped", pid };
  }
  const port = cli.port ?? info.port;
  const token = requestToken(cli, c);
  const deadline = c.clock() + STOP_TIMEOUT_MS;
  try {
    await c.request(port, token, { type: "daemon.stop" }, STOP_TIMEOUT_MS);
  } catch (e) {
    if (!(e instanceof CtlError)) throw e;
    // The daemon may close the socket right before its reply; if the pid is already gone that is a successful stop.
    if (c.alive(pid)) {
      // No reply within the budget: the same hint as a daemon that did not exit (no_token is thrown before the request).
      if (e.code === "timeout") throw stopTimeout(c, pid, "did not answer the stop request");
      throw e;
    }
  }
  if (!(await waitForExit(c, pid, Math.max(0, deadline - c.clock())))) throw stopTimeout(c, pid, "did not exit");
  return { state: "stopped", pid };
}

/** `restart`: not running starts; systemd and non-launcher daemons refuse; `--force` kills and starts; else WS `daemon.restart` and a new pid. */
async function restartDaemon(c: Ctx, cli: StopCli): Promise<LifecycleResult> {
  const info = c.files.readDaemon(c.io.dir);
  if (!info || !c.alive(info.pid)) return startDaemon(c, ["--no-open"]);
  if (info.managedBy === "systemd") throw managedBySystemd("restart");
  if (info.launcher !== true || info.startedBy === "attach")
    throw new CtlError(
      1,
      "restart_unavailable",
      `this Agent Deck (pid ${info.pid}) was not started by the agent-deck launcher${info.startedBy === "attach" ? " (another computer's attach started it)" : ""}; stop it with "agent-deck stop" and start it again with "agent-deck start"`,
    );
  const oldPid = info.pid;
  if (cli.force) {
    await killAndWait(c, oldPid);
    return startDaemon(c, ["--no-open"]);
  }
  const port = cli.port ?? info.port;
  const token = requestToken(cli, c);
  try {
    await c.request(port, token, { type: "daemon.restart" }, STOP_TIMEOUT_MS);
  } catch (e) {
    if (!(e instanceof CtlError)) throw e;
    if (c.alive(oldPid)) throw e;
  }
  const deadline = c.clock() + RESTART_TIMEOUT_MS;
  for (;;) {
    const next = await readyDaemon(c, oldPid);
    if (next) return { state: "restarted", pid: next.pid, port: next.port, version: next.version };
    if (c.clock() >= deadline) throw new CtlError(1, "restart_timeout", `the daemon did not come back within ${RESTART_TIMEOUT_MS / 1000} s; check ${c.logPath} or start it with "agent-deck start"`);
    await c.sleep(POLL_MS);
  }
}

function describe(r: LifecycleResult): string {
  switch (r.state) {
    case "started":
      return `agent-deck started (pid ${r.pid}, port ${r.port}, version ${r.version}).\nLog: ${r.log}`;
    case "already_running":
      return `agent-deck is already running (pid ${r.pid}, port ${r.port}, version ${r.version}).`;
    case "stopped":
      return `agent-deck stopped (pid ${r.pid}).`;
    case "not_running":
      return "agent-deck is not running.";
    case "restarted":
      return `agent-deck restarted (pid ${r.pid}, port ${r.port}, version ${r.version}).`;
  }
}

/** Pairing output for the interactive `start`/`restart` console: URLs with token, phone hint for HTTPS and the terminal QR of the first URL. */
async function pairingConsole(origins: string[], token: string | undefined): Promise<string | undefined> {
  if (!token || origins.length === 0) return undefined;
  const urls = origins.map((origin) => pairingUrl(origin, token));
  const phone = origins[0]!.startsWith("https://") ? `\n${PHONE_HINT}` : "";
  const qr = await QRCode.toString(urls[0]!, { type: "terminal", small: true });
  return `Pair a browser: open ${urls.join("\n  or ")}${phone}\n${qr}`;
}

/** Runs a Lifecycle command; resolves with the process exit code (0 ok, 1 daemon error, 3 no token/unreachable). */
export async function runLifecycle(cli: LifecycleCli, io: LifecycleIo): Promise<number> {
  const out = (s: string) => io.stdout(s.endsWith("\n") ? s : s + "\n");
  try {
    const c = contextOf(io);
    const result = cli.cmd === "start" ? await startDaemon(c, cli.daemonArgs) : cli.cmd === "stop" ? await stopDaemon(c, cli) : await restartDaemon(c, cli);
    let text = cli.json ? JSON.stringify(result, null, 2) : describe(result);
    if (!cli.json && io.isTTY === true && (result.state === "started" || result.state === "already_running" || result.state === "restarted")) {
      const info = c.files.readDaemon(c.io.dir);
      const origins = info && info.pid === result.pid && info.port === result.port && Array.isArray(info.origins) ? info.origins.filter((o) => typeof o === "string" && o) : undefined;
      const pair = await pairingConsole(origins?.length ? origins : [`http://127.0.0.1:${result.port}`], softToken(c));
      if (pair) text += `\n${pair}`;
    }
    out(text);
    return 0;
  } catch (e) {
    if (!(e instanceof CtlError)) throw e;
    io.stderr((cli.json ? JSON.stringify({ error: { code: e.code, message: e.message } }) : `agent-deck: ${e.message}`) + "\n");
    return e.exit;
  }
}
