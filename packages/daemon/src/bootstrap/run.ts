// `agent-deck bootstrap install|status|uninstall`: the Windows + WSL startup chain.
// install reconciles the declared desired state (bootstrap.json): takes over a manually started daemon, writes the systemd
// user unit and its Tailscale wait helper, enables/disables tailscaled and ssh, ensures linger, generates the Windows logon
// script and registers the per-user logon task, toggles Docker Desktop AutoStart, then waits on the health checks.
// status is an instant snapshot of the same checks; uninstall removes only what bootstrap created.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { homedir, release, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createSettings } from "../settings.ts";
import type { Settings } from "@agent-deck/protocol";
import { parseCli, type BootstrapCli, type Cli } from "../cli.ts";
import { CtlError, pidAlive, probe, readToken as readTokenFile, request as defaultRequest, tokenPath } from "../ctl/connect.ts";
import { readDaemonFile, type DaemonInfo } from "../ctl/daemon-file.ts";
import { resolveLauncherPath } from "../ctl/lifecycle.ts";
import { BOOTSTRAP_FILE, BootstrapConfigError, UNIT_MARKER, daemonArgsFromLauncher, readBootstrapConfig, validateBootstrapConfig, writeBootstrapConfig, type BootstrapConfig } from "./config.ts";
import { TASK_NAME, UNIT_NAME, WAIT_SCRIPT_NAME, renderLogonScript, renderSystemdUnit, renderWaitTailscaleScript } from "./artifacts.ts";
import { defaultExec, execError, type Exec } from "./exec.ts";
import { collectChecks, checksOk, failedChecks, formatChecks, type Check, type ProbeDeps } from "./probes.ts";
import { detectWindowsHost, logonScriptPaths, queryTask, registerTask, removeTask, setDockerAutoStart, writeLogonScript, type WindowsHost } from "./windows.ts";

export const TAKEOVER_TIMEOUT_MS = 10_000;
export const TAKEOVER_POLL_MS = 100;
export const INSTALL_WAIT_MS = 30_000;
export const DOCKER_WAIT_MS = 60_000;
export const POLL_MS = 1_000;

const UNTOUCHED = ["Windows auto-login", "Docker Desktop AutoStart", "tailscaled.service / ssh.service", "bootstrap.json", "sessions and tmux"];

export type BootstrapIo = {
  env: NodeJS.ProcessEnv;
  dir: string;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  platform?: NodeJS.Platform;
  isWsl?: boolean;
  user?: string;
  home?: string;
  /** `import.meta.url` of main.ts, for resolving the launcher beside the bundle. */
  moduleUrl?: string | URL;
  exec?: Exec;
  /** Absolute node and launcher paths for ExecStart (tests; default: process.execPath and the installed launcher). */
  launcherPath?: string;
  nodePath?: string;
  readDaemon?: (dir: string) => DaemonInfo | undefined;
  pidAlive?: (pid: number) => boolean;
  /** Tests: whether this process is a descendant of `pid` (default: walks the /proc parent chain). */
  isDescendantOf?: (pid: number) => boolean;
  /** Tests: argv/env of a running daemon (default: /proc/<pid>/cmdline and environ). */
  readProcess?: (info: DaemonInfo) => { argv: string[]; env?: NodeJS.ProcessEnv } | undefined;
  readToken?: () => string | undefined;
  request?: (port: number, token: string, msg: { type: string } & Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  probeHttp?: (port: number, token: string) => Promise<void>;
  tcpConnect?: (host: string, port: number) => Promise<boolean>;
  detectWindows?: (exec: Exec, env: NodeJS.ProcessEnv) => Promise<WindowsHost>;
  /** Tests: a Windows host (or null = interop unavailable). Default: detected through PowerShell. */
  windowsHost?: WindowsHost | null;
  readSettings?: () => Settings["launcher"];
  exists?: (path: string) => boolean;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  installWaitMs?: number;
  dockerWaitMs?: number;
  pollMs?: number;
};

type Ctx = {
  io: BootstrapIo;
  env: NodeJS.ProcessEnv;
  dir: string;
  platform: NodeJS.Platform;
  isWsl: boolean;
  user: string;
  home: string;
  exec: Exec;
  exists: (path: string) => boolean;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether this process runs under `pid` (Linux /proc; node-pty terminals are direct children of the daemon). */
function processIsDescendantOf(pid: number): boolean {
  let current = process.ppid;
  for (let depth = 0; current > 0 && depth < 64; depth++) {
    if (current === pid) return true;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${current}/stat`, "utf8");
    } catch {
      return false;
    }
    const close = stat.lastIndexOf(")");
    if (close < 0) return false;
    const parent = Number(stat.slice(close + 2).split(" ")[1]);
    if (!Number.isInteger(parent) || parent <= 0) return false;
    current = parent;
  }
  return false;
}

/** Refuses daemon takeover/stop from a terminal the daemon owns: stopping it would kill this command mid-way. */
function assertNotInsideDaemonTerminal(c: Ctx, action: string) {
  const info = (c.io.readDaemon ?? readDaemonFile)(c.dir);
  if (!info || !(c.io.pidAlive ?? pidAlive)(info.pid)) return;
  if (!(c.io.isDescendantOf ?? processIsDescendantOf)(info.pid)) return;
  throw new CtlError(
    1,
    "inside_daemon_terminal",
    `this command is running in a terminal owned by the Agent Deck daemon (pid ${info.pid}); ${action} would close that terminal and stop this command before it finishes. Run it from a terminal outside Agent Deck (a Windows Terminal WSL shell or an SSH session).`,
  );
}

const defaultTcpConnect = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const s = netConnect({ host, port });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(1_500, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });

function contextOf(io: BootstrapIo): Ctx {
  const platform = io.platform ?? process.platform;
  const isWsl = io.isWsl ?? (platform === "linux" && /microsoft/i.test(release()));
  return {
    io,
    env: io.env,
    dir: io.dir,
    platform,
    isWsl,
    user: io.user ?? userInfo().username,
    home: io.home ?? homedir(),
    exec: io.exec ?? defaultExec,
    exists: io.exists ?? existsSync,
    clock: io.clock ?? Date.now,
    sleep: io.sleep ?? defaultSleep,
  };
}

function assertSupported(c: Ctx) {
  if (c.platform === "win32")
    throw new CtlError(1, "unsupported_platform", "agent-deck bootstrap runs inside WSL (or a Linux host with systemd), not native Windows; run it from the WSL distro, e.g. wsl -d Ubuntu-24.04 -- agent-deck bootstrap status");
  if (c.platform !== "linux") throw new CtlError(1, "unsupported_platform", `agent-deck bootstrap needs WSL or Linux with systemd (this is ${c.platform})`);
  if (!c.isWsl && !c.exists("/run/systemd/system")) throw new CtlError(1, "unsupported_platform", "agent-deck bootstrap needs systemd (no /run/systemd/system found)");
}

const unitDirOf = (c: Ctx) => join(c.env.XDG_CONFIG_HOME || join(c.home, ".config"), "systemd", "user");
const unitPathOf = (c: Ctx) => join(unitDirOf(c), UNIT_NAME);
const waitScriptPathOf = (c: Ctx) => join(c.dir, "bootstrap", WAIT_SCRIPT_NAME);

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function readLauncher(io: BootstrapIo): Settings["launcher"] {
  if (io.readSettings) return io.readSettings();
  return createSettings({ file: join(io.dir, "settings.json") }).get().launcher;
}

function readDaemonProcess(info: DaemonInfo): { argv: string[]; env?: NodeJS.ProcessEnv } | undefined {
  let argv: string[];
  try {
    argv = readFileSync(`/proc/${info.pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return undefined;
  }
  let env: NodeJS.ProcessEnv | undefined;
  try {
    env = {};
    for (const item of readFileSync(`/proc/${info.pid}/environ`, "utf8").split("\0")) {
      const eq = item.indexOf("=");
      if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
    }
  } catch {
    env = undefined;
  }
  return { argv, ...(env && { env }) };
}

/** The daemon flags after the node/script prefix (`daemon.json`'s `exec` when it matches, else the cli/main script). */
function daemonFlagsOf(info: DaemonInfo, argv: string[]): string[] {
  if (info.exec?.length && info.exec.every((v, i) => argv[i] === v)) return argv.slice(info.exec.length);
  const script = argv.findIndex((a, i) => i > 0 && /(?:^|[\\/])(?:cli|main)\.(?:js|ts)$/.test(a));
  return script >= 0 ? argv.slice(script + 1) : argv.slice(1);
}

/** Effective flags of a parsed daemon run, equivalent to `daemonArgsFromLauncher` but keeping `--hostname` and not pinning default roots. */
function daemonArgsOfRun(cli: Extract<Cli, { kind: "run" }>, home: string): string[] {
  const args: string[] = [];
  if (cli.port !== 4280) args.push("--port", String(cli.port));
  const defaultRoots = home.split(delimiter).filter(Boolean);
  const rootsDefault = cli.roots.length === defaultRoots.length && cli.roots.every((r, i) => r === defaultRoots[i]);
  if (cli.roots.length && !rootsDefault) args.push("--roots", cli.roots.join(delimiter));
  if (cli.hostname) args.push("--hostname", cli.hostname);
  if (cli.tailscale) args.push("--tailscale");
  if (cli.lan) args.push("--lan");
  if (cli.updateCheck === false) args.push("--no-update-check");
  if (cli.osNotify === false) args.push("--no-os-notify");
  args.push("--no-open");
  return args;
}

/**
 * Unit flags: a manual daemon being taken over keeps its effective runtime flags (a CLI flag or env of that start, e.g.
 * `--tailscale`, over the saved Settings › Launcher values), so the handover never drops how it was actually reachable.
 * A systemd-managed daemon (or no daemon) uses Settings › Launcher as the desired state for the next start.
 */
function daemonArgsOfCurrent(c: Ctx, saved: Settings["launcher"]): string[] {
  const info = (c.io.readDaemon ?? readDaemonFile)(c.dir);
  const alive = c.io.pidAlive ?? pidAlive;
  if (!info || !alive(info.pid) || info.managedBy === "systemd" || info.startedBy === "attach") return daemonArgsFromLauncher(saved);
  const proc = (c.io.readProcess ?? readDaemonProcess)(info);
  if (!proc) return daemonArgsFromLauncher(saved);
  const cli = parseCli(daemonFlagsOf(info, proc.argv), proc.env ?? c.env, c.home, saved);
  return cli.kind === "run" ? daemonArgsOfRun(cli, c.home) : daemonArgsFromLauncher(saved);
}

function loadConfig(dir: string): { config: BootstrapConfig; exists: boolean } {
  try {
    return readBootstrapConfig(dir);
  } catch (e) {
    if (e instanceof BootstrapConfigError) throw new CtlError(2, "invalid_config", e.message);
    throw e;
  }
}

function validate(config: BootstrapConfig, daemonArgs: string[]) {
  try {
    validateBootstrapConfig(config, daemonArgs);
  } catch (e) {
    if (e instanceof BootstrapConfigError) throw new CtlError(2, "invalid_config", e.message);
    throw e;
  }
}

async function resolveWindows(c: Ctx): Promise<{ host?: WindowsHost; error?: string }> {
  if (c.io.windowsHost !== undefined) return c.io.windowsHost ? { host: c.io.windowsHost } : { error: "Windows interop is unavailable" };
  try {
    const host = c.io.detectWindows ? await c.io.detectWindows(c.exec, c.env) : await detectWindowsHost(c.exec, { env: c.env });
    return { host };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** `\\wsl.localhost\Ubuntu-24.04\` or `\\wsl$\Ubuntu-24.04\` -> the distro name. */
export function distroFromWslUnc(output: string): string | undefined {
  const line = output.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)/i.exec(line)?.[1];
}

/** `windows.distro`, else `WSL_DISTRO_NAME` (not set in SSH sessions), else `wslpath -w /` through Windows interop. */
async function detectWslDistro(c: Ctx, stored: BootstrapConfig): Promise<string | undefined> {
  const configured = stored.windows.distro ?? c.io.env.WSL_DISTRO_NAME;
  if (configured || !c.isWsl) return configured;
  const r = await c.exec("wslpath", ["-w", "/"], { timeoutMs: 5_000 });
  return r.code === 0 ? distroFromWslUnc(r.stdout) : undefined;
}

function probeDepsOf(c: Ctx, config: BootstrapConfig, win: { host?: WindowsHost; error?: string }): ProbeDeps {
  const readDaemon = () => (c.io.readDaemon ?? readDaemonFile)(c.dir);
  const readToken = () =>
    c.io.readToken
      ? c.io.readToken()
      : (() => {
          try {
            return readTokenFile(tokenPath({ env: c.env, dir: c.dir }).file).trim() || undefined;
          } catch {
            return undefined;
          }
        })();
  return {
    exec: c.exec,
    dir: c.dir,
    config,
    platform: c.platform,
    isWsl: c.isWsl,
    user: c.user,
    ...(win.host && { windowsHost: win.host }),
    ...(win.error && { windowsError: win.error }),
    daemonUnitPath: unitPathOf(c),
    readDaemon,
    readToken,
    probeHttp: c.io.probeHttp ?? probe,
    tcpConnect: c.io.tcpConnect ?? defaultTcpConnect,
    exists: c.exists,
  };
}

/** Stops a non-systemd daemon gracefully (WS daemon.stop, ≤10 s, tmux untouched); aborts the install when it does not exit. */
async function takeoverManualDaemon(c: Ctx): Promise<string | undefined> {
  const alive = c.io.pidAlive ?? pidAlive;
  const info = (c.io.readDaemon ?? readDaemonFile)(c.dir);
  if (!info || !alive(info.pid) || info.managedBy === "systemd") return undefined;
  const token = c.io.readToken
    ? c.io.readToken()
    : (() => {
        try {
          return readTokenFile(tokenPath({ env: c.env, dir: c.dir }).file).trim() || undefined;
        } catch {
          return undefined;
        }
      })();
  if (!token)
    throw new CtlError(1, "takeover_failed", `an Agent Deck daemon (pid ${info.pid}) is running but its token is unreadable; stop it with "agent-deck stop" and rerun "agent-deck bootstrap install"`);
  const request = c.io.request ?? defaultRequest;
  try {
    await request(info.port, token, { type: "daemon.stop" }, TAKEOVER_TIMEOUT_MS);
  } catch (e) {
    if (alive(info.pid)) throw new CtlError(1, "takeover_failed", `could not stop the running Agent Deck daemon (pid ${info.pid}): ${(e as Error).message}; nothing was changed`);
  }
  const deadline = c.clock() + TAKEOVER_TIMEOUT_MS;
  while (alive(info.pid)) {
    if (c.clock() >= deadline) throw new CtlError(1, "takeover_failed", `the running Agent Deck daemon (pid ${info.pid}) did not exit within ${TAKEOVER_TIMEOUT_MS / 1000} s; nothing was changed`);
    await c.sleep(TAKEOVER_POLL_MS);
  }
  return `handed over the manual Agent Deck daemon (pid ${info.pid} stopped gracefully; tmux sessions keep running)`;
}

async function privileged(c: Ctx, args: string[], what: string) {
  const first = await c.exec("sudo", ["-n", ...args], { timeoutMs: 30_000 });
  if (first.code === 0) return;
  // An interactive sudo asks for the password on this terminal.
  const second = await c.exec("sudo", args, { timeoutMs: 120_000, inherit: true });
  if (second.code !== 0) throw new CtlError(1, "privilege_failed", `${what} failed; run it yourself: sudo ${args.join(" ")}`);
}

async function reconcileSystemService(c: Ctx, unit: string, enabled: boolean, steps: string[]) {
  const isEnabled = (await c.exec("systemctl", ["is-enabled", unit])).stdout.trim() === "enabled";
  const isActive = (await c.exec("systemctl", ["is-active", unit])).stdout.trim() === "active";
  if (enabled) {
    if (isEnabled && isActive) return;
    await privileged(c, ["systemctl", "enable", "--now", unit], `enabling ${unit}`);
    steps.push(`systemd service ${unit}: enabled and started`);
  } else {
    if (!isEnabled && !isActive) return;
    await privileged(c, ["systemctl", "disable", "--now", unit], `disabling ${unit}`);
    steps.push(`systemd service ${unit}: disabled and stopped`);
  }
}

async function ensureLinger(c: Ctx, steps: string[]) {
  const r = await c.exec("loginctl", ["show-user", c.user, "-p", "Linger", "--value"]);
  if (r.code === 0 && r.stdout.trim() === "yes") return;
  const direct = await c.exec("loginctl", ["enable-linger", c.user]);
  if (direct.code !== 0) await privileged(c, ["loginctl", "enable-linger", c.user], "enabling linger");
  steps.push(`linger enabled for ${c.user}`);
}

async function must(exec: Exec, cmd: string, args: string[], what: string) {
  const r = await exec(cmd, args, { timeoutMs: 30_000 });
  if (r.code !== 0) throw new CtlError(1, "systemd_failed", `${what} failed (${cmd} ${args.join(" ")}: ${execError(r)})`);
  return r;
}

async function reconcileUnit(c: Ctx, config: BootstrapConfig, daemonArgs: string[], existingUnit: string | undefined, launcherPath: string | undefined, steps: string[]) {
  const unitPath = unitPathOf(c);
  const waitScriptPath = waitScriptPathOf(c);
  if (!config.components.agentDeck) {
    if (existingUnit !== undefined) {
      await c.exec("systemctl", ["--user", "disable", "--now", UNIT_NAME]);
      rmSync(unitPath, { force: true });
      await c.exec("systemctl", ["--user", "daemon-reload"]);
      steps.push(`removed ${unitPath} (agentDeck disabled)`);
    }
    rmSync(waitScriptPath, { force: true });
    return;
  }
  if (!launcherPath) throw new CtlError(1, "launcher_missing", "cannot resolve the agent-deck launcher for the systemd unit; set AGENT_DECK_LAUNCHER_PATH");
  const nodePath = c.io.nodePath ?? process.execPath;
  const newUnit = renderSystemdUnit({ nodePath, launcherPath, daemonArgs, envPath: c.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", waitScriptPath });
  const unitChanged = existingUnit !== newUnit;
  const wasActive = (await c.exec("systemctl", ["--user", "is-active", UNIT_NAME])).stdout.trim() === "active";

  if (daemonArgs.includes("--tailscale")) {
    mkdirSync(dirname(waitScriptPath), { recursive: true, mode: 0o700 });
    writeFileSync(waitScriptPath, renderWaitTailscaleScript(), { mode: 0o700 });
    chmodSync(waitScriptPath, 0o700);
  } else {
    rmSync(waitScriptPath, { force: true });
  }

  if (unitChanged) {
    mkdirSync(unitDirOf(c), { recursive: true });
    writeFileSync(unitPath, newUnit, { mode: 0o644 });
    await must(c.exec, "systemctl", ["--user", "daemon-reload"], "systemctl --user daemon-reload");
    steps.push(`wrote ${unitPath}`);
  }
  await must(c.exec, "systemctl", ["--user", "enable", UNIT_NAME], `enabling ${UNIT_NAME}`);
  if (!wasActive) {
    await must(c.exec, "systemctl", ["--user", "start", UNIT_NAME], `starting ${UNIT_NAME}`);
    steps.push(`started ${UNIT_NAME}`);
  } else if (unitChanged) {
    await must(c.exec, "systemctl", ["--user", "restart", UNIT_NAME], `restarting ${UNIT_NAME}`);
    steps.push(`restarted ${UNIT_NAME} (unit changed)`);
  }
}

async function reconcileWindows(c: Ctx, config: BootstrapConfig, win: { host?: WindowsHost }, distro: string | undefined, wslUser: string, windowsUser: string | undefined, steps: string[]) {
  if (!c.isWsl || !win.host) return;
  const host = win.host;
  const needTask = config.components.wsl || config.components.dockerDesktop;
  if (needTask) {
    const script = renderLogonScript({
      distro: distro ?? "",
      wslUser,
      wsl: config.components.wsl,
      dockerDesktop: config.components.dockerDesktop,
      dockerExe: host.dockerExe,
    });
    const scriptWinPath = await writeLogonScript(host, script);
    try {
      await registerTask(c.exec, host, { taskName: TASK_NAME, scriptWinPath, windowsUser: windowsUser ?? host.user });
    } catch (e) {
      throw new CtlError(1, "windows_task_failed", (e as Error).message);
    }
    steps.push(`registered Windows logon task ${TASK_NAME} (${scriptWinPath})`);
  } else {
    try {
      const removed = await removeTask(c.exec, host, TASK_NAME);
      if (removed) steps.push(`removed Windows logon task ${TASK_NAME}`);
    } catch (e) {
      throw new CtlError(1, "windows_task_failed", (e as Error).message);
    }
    const p = logonScriptPaths(host);
    if (existsSync(p.wsl)) {
      rmSync(p.wsl, { force: true });
      steps.push(`removed ${p.win}`);
    }
  }
  if (config.components.dockerDesktop) {
    const result = setDockerAutoStart(host, config.dockerAutoStart);
    if (result === "changed") steps.push(`Docker Desktop AutoStart set to ${config.dockerAutoStart}`);
    else if (result === "invalid") steps.push("Docker Desktop settings-store.json is not valid JSON; AutoStart was left unchanged");
  }
}

/** Polls the health checks until every required one passes, or until the (Docker-extended) deadline. */
async function waitForChecks(c: Ctx, deps: ProbeDeps, o: { timeoutMs: number; dockerTimeoutMs: number; pollMs: number }): Promise<Check[]> {
  const start = c.clock();
  let checks = await collectChecks(deps);
  for (;;) {
    const failing = failedChecks(checks);
    if (!failing.length) return checks;
    const onlyDocker = failing.every((f) => f.id === "docker");
    const deadline = start + (onlyDocker ? o.dockerTimeoutMs : o.timeoutMs);
    if (c.clock() >= deadline) return checks;
    await c.sleep(o.pollMs);
    checks = await collectChecks(deps);
  }
}

function emit(io: BootstrapIo, cli: BootstrapCli, text: string, json: unknown) {
  io.stdout((cli.json ? JSON.stringify(json, null, 2) : text.replace(/\n+$/, "")) + "\n");
}

async function runInstall(cli: BootstrapCli, io: BootstrapIo): Promise<number> {
  const c = contextOf(io);
  assertSupported(c);
  const { config: stored, exists: configExists } = loadConfig(io.dir);
  const daemonArgs = daemonArgsOfCurrent(c, readLauncher(io));
  validate(stored, daemonArgs);
  const unitPath = unitPathOf(c);
  const existingUnit = readText(unitPath);
  if (existingUnit !== undefined && !existingUnit.includes(UNIT_MARKER))
    throw new CtlError(1, "unit_conflict", `${unitPath} was not created by agent-deck bootstrap; move it away or remove it, then rerun`);
  assertNotInsideDaemonTerminal(c, "taking over the daemon or restarting it");

  const win = c.isWsl ? await resolveWindows(c) : {};
  const needTask = c.isWsl && (stored.components.wsl || stored.components.dockerDesktop);
  const distro = await detectWslDistro(c, stored);
  const wslUser = stored.windows.wslUser ?? c.user;
  const windowsUser = stored.windows.user ?? win.host?.user;
  if (c.isWsl && stored.components.wsl && !distro) throw new CtlError(2, "invalid_config", "cannot detect the WSL distro (WSL_DISTRO_NAME is empty and wslpath gives no distro); set windows.distro in bootstrap.json");
  if (needTask && !win.host)
    throw new CtlError(1, "windows_unavailable", `cannot reach Windows from WSL${win.error ? `: ${win.error}` : ""}; bootstrap install needs Windows interop to register the logon task`);
  if (needTask && !windowsUser) throw new CtlError(2, "invalid_config", "cannot detect the Windows user; set windows.user in bootstrap.json");
  // Resolve the launcher before stopping a running daemon, so a missing launcher leaves everything untouched.
  const launcherPath = stored.components.agentDeck ? (c.io.launcherPath ?? resolveLauncherPath(c.env, c.io.moduleUrl ?? import.meta.url)) : undefined;

  const steps: string[] = [];
  const takeover = await takeoverManualDaemon(c);
  if (takeover) steps.push(takeover);

  if (!configExists) {
    writeBootstrapConfig(io.dir, {
      version: 1,
      components: stored.components,
      dockerAutoStart: stored.dockerAutoStart,
      windows: { ...(distro && { distro }), ...(wslUser && { wslUser }), ...(windowsUser && { user: windowsUser }) },
    });
    steps.push(`wrote ${join(io.dir, BOOTSTRAP_FILE)}`);
  }

  await reconcileSystemService(c, "tailscaled.service", stored.components.tailscale, steps);
  await reconcileSystemService(c, "ssh.service", stored.components.sshd, steps);
  const needLinger = c.isWsl ? stored.components.wsl || stored.components.agentDeck : stored.components.agentDeck;
  if (needLinger) await ensureLinger(c, steps);
  await reconcileUnit(c, stored, daemonArgs, existingUnit, launcherPath, steps);
  await reconcileWindows(c, stored, win, distro, wslUser, windowsUser, steps);

  const deps = probeDepsOf(c, stored, win);
  const checks = await waitForChecks(c, deps, {
    timeoutMs: io.installWaitMs ?? INSTALL_WAIT_MS,
    dockerTimeoutMs: io.dockerWaitMs ?? DOCKER_WAIT_MS,
    pollMs: io.pollMs ?? POLL_MS,
  });
  const ok = checksOk(checks);
  const text = [steps.length ? steps.join("\n") : "", formatChecks(checks), ok ? "Startup chain is healthy." : `Startup chain has ${failedChecks(checks).length} failing check(s).`]
    .filter(Boolean)
    .join("\n");
  emit(io, cli, text, { ok, steps, checks });
  return ok ? 0 : 1;
}

async function runStatus(cli: BootstrapCli, io: BootstrapIo): Promise<number> {
  const c = contextOf(io);
  assertSupported(c);
  const { config } = loadConfig(io.dir);
  const daemonArgs = daemonArgsOfCurrent(c, readLauncher(io));
  validate(config, daemonArgs);
  const win = c.isWsl ? await resolveWindows(c) : {};
  const checks = await collectChecks(probeDepsOf(c, config, win));
  const ok = checksOk(checks);
  const text = [formatChecks(checks), ok ? "Startup chain is healthy." : `Startup chain has ${failedChecks(checks).length} failing check(s).`].join("\n");
  emit(io, cli, text, { ok, checks });
  return ok ? 0 : 1;
}

async function runUninstall(cli: BootstrapCli, io: BootstrapIo): Promise<number> {
  const c = contextOf(io);
  assertSupported(c);
  const steps: string[] = [];
  const unitPath = unitPathOf(c);
  const existingUnit = readText(unitPath);
  if (existingUnit?.includes(UNIT_MARKER)) assertNotInsideDaemonTerminal(c, "stopping the daemon");
  // Detect Windows first so an unreachable Windows fails before anything on the WSL side is removed.
  let win: { host?: WindowsHost; error?: string } = {};
  if (c.isWsl) {
    win = await resolveWindows(c);
    if (!win.host) throw new CtlError(1, "windows_unavailable", `cannot reach Windows from WSL${win.error ? `: ${win.error}` : ""}; the logon task was not removed`);
  }
  if (win.host) {
    const host = win.host;
    try {
      if (await removeTask(c.exec, host, TASK_NAME)) steps.push(`removed Windows logon task ${TASK_NAME}`);
    } catch (e) {
      throw new CtlError(1, "windows_task_failed", (e as Error).message);
    }
    const p = logonScriptPaths(host);
    if (existsSync(p.wsl)) {
      rmSync(p.wsl, { force: true });
      steps.push(`removed ${p.win}`);
    }
  }
  if (existingUnit !== undefined) {
    if (!existingUnit.includes(UNIT_MARKER)) steps.push(`left ${unitPath} alone (not created by agent-deck bootstrap)`);
    else {
      await c.exec("systemctl", ["--user", "disable", "--now", UNIT_NAME]);
      rmSync(unitPath, { force: true });
      await c.exec("systemctl", ["--user", "daemon-reload"]);
      steps.push(`stopped and removed ${unitPath}`);
    }
  }
  const waitScript = waitScriptPathOf(c);
  if (existsSync(waitScript)) {
    rmSync(waitScript, { force: true });
    steps.push(`removed ${waitScript}`);
  }
  const text = [...(steps.length ? steps : ["Nothing to remove."]), "", `Not changed: ${UNTOUCHED.join(", ")}.`].join("\n");
  emit(io, cli, text, { ok: true, steps, untouched: UNTOUCHED });
  return 0;
}

/** Runs a bootstrap command; resolves with the process exit code (0 ok, 1 failed, 2 bad config or usage). */
export async function runBootstrapCommand(cli: BootstrapCli, io: BootstrapIo): Promise<number> {
  try {
    return cli.cmd === "install" ? await runInstall(cli, io) : cli.cmd === "status" ? await runStatus(cli, io) : await runUninstall(cli, io);
  } catch (e) {
    if (!(e instanceof CtlError)) throw e;
    io.stderr((cli.json ? JSON.stringify({ error: { code: e.code, message: e.message } }) : `agent-deck: ${e.message}`) + "\n");
    return e.exit;
  }
}

