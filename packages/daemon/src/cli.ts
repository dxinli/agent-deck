import { delimiter } from "node:path";
import { parseArgs } from "node:util";
import type { Settings } from "@agent-deck/protocol";

export const HELP = `Usage: agent-deck [options]
       agent-deck start [options]    start the daemon in the background and wait until it is ready
       agent-deck stop [options]     gracefully stop the running daemon (--force: SIGKILL)
       agent-deck restart [options]  restart the daemon started by the launcher (--force: kill and start)
       agent-deck update [--now]     install the latest version; the next start runs it (--now: restart at once)
       agent-deck bootstrap <command>  manage this machine's startup chain (Windows + WSL)
       agent-deck <command> [command options]    talk to the running daemon on this machine

Commands:
  status                       daemon up, version, port, session counts
  open [sessionId|path] [--print]   open agent-deck, one session, a file (outside --roots it asks for a
                               read-only confirm in the browser) or a folder (asks to add it as a project);
                               --print prints the link (without an argument the link holds the token)
  sessions, ls                 list sessions [--project <dir>] [--state <state>]
  projects                     list projects
  addon dev <path>             install a local folder as an addon in Dev mode (watched, reloads on edit) and
                               enable it when it needs no approval; an addon with capabilities waits for approval
                               in the Addons dialog

Bootstrap commands: install reconciles <config dir>/bootstrap.json into systemd units (WSL/Linux) and a Windows
  logon task (WSL), taking over a manually started daemon without killing tmux sessions; status probes every enabled
  component and the Windows task/auto-login (--json: machine output); uninstall removes only what bootstrap created.
  Exit codes: 0 healthy/ok, 1 failed or unhealthy, 2 invalid config or usage.

Lifecycle commands: start takes the daemon options below and --json; stop and restart take --port, --token-file,
  --json and --force. start runs the daemon in the background (never opening a browser) and logs to
  <config dir>/daemon.log; stop and restart ask the running daemon over its WebSocket. Exit codes: 0 ok (start
  already running, stop not running), 1 daemon error, 2 usage, 3 daemon not running or no token.

Command options: --json (machine output), --port <n> (default: daemon.json of the running daemon, PORT, 4280),
  --token-file <path> (default: AGENT_DECK_TOKEN_FILE, <config dir>/token).

Options (a flag overrides its environment variable, which overrides Settings › Launcher):
  --port <n>          port                                   (PORT, default 4280)
  --roots <paths>     allowlisted directories, separated like PATH
                                                             (AGENT_DECK_ROOTS, default: home directory)
  --hostname <name>   HTTPS name of a private VPN proxy, e.g. tailscale serve
                                                             (AGENT_DECK_HOSTNAME)
  --tailscale         serve on your tailnet with tailscale serve and print its https link
                                                             (AGENT_DECK_TAILSCALE=1)
  --lan               also listen on the local network, plain HTTP: the token is
                      readable on the network; no browser push, Copy or app install
                                                             (AGENT_DECK_LAN=1)
  --no-update-check   do not check for a newer version       (AGENT_DECK_UPDATE_CHECK=0)
  --no-os-notify      no desktop notification on this machine when no browser
                      is subscribed to push                  (AGENT_DECK_OS_NOTIFY=0)
  --no-open           do not open the web UI in this machine's browser at start
                                                             (AGENT_DECK_OPEN=0)
  -v, --version       print the version
  -h, --help          print this help
`;

/** Printed under a usage error; the full HELP is for `--help`. */
export const USAGE_HINT = "Usage: agent-deck [options] | agent-deck start|stop|restart|update [options] | agent-deck bootstrap install|status|uninstall [options] | agent-deck status|open|sessions|projects|addon dev <path> [options]\nRun agent-deck --help for the options.";

/** Printed under the pairing URL of an HTTPS start (--tailscale, --hostname): installing the app needs HTTPS. */
export const PHONE_HINT = "Phone: open the link, then Install app (Android Chrome) or Share > Add to Home Screen (iOS Safari); on iOS paste the link into the app's pairing field.";

export type ClientCmd = "status" | "open" | "sessions" | "projects" | "addon";
export type LifecycleCmd = "start" | "stop" | "restart";
export type BootstrapCmd = "install" | "status" | "uninstall";
export type BootstrapCli = { kind: "bootstrap"; cmd: BootstrapCmd; json: boolean };
const BOOTSTRAP_CMDS: BootstrapCmd[] = ["install", "status", "uninstall"];

export type LifecycleCli =
  | { kind: "lifecycle"; cmd: "start"; json: boolean; daemonArgs: string[] }
  | { kind: "lifecycle"; cmd: "stop" | "restart"; json: boolean; force?: true; port?: number; tokenFile?: string };

export type Cli =
  | { kind: "run"; port: number; roots: string[]; hostname: string | undefined; lan: boolean; tailscale?: true; updateCheck?: false; osNotify?: false; open?: false }
  | LifecycleCli
  | { kind: "update"; now?: true }
  | BootstrapCli
  | { kind: "attach"; start: boolean }
  | { kind: "client"; cmd: ClientCmd; json: boolean; port?: number; tokenFile?: string; target?: string; print?: true; project?: string; state?: string; addonPath?: string }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "error"; message: string };

const CLIENT_CMDS: Record<string, ClientCmd> = { status: "status", open: "open", sessions: "sessions", ls: "sessions", projects: "projects", addon: "addon" };
const LIFECYCLE_CMDS: LifecycleCmd[] = ["start", "stop", "restart"];
/** Command names kept for later slices: an error now, so no script depends on them meaning something else. */
const RESERVED = ["new", "send", "tail", "interrupt", "doctor", "logs"];
const STATES = ["idle", "running", "needs_input", "error", "closed"];
const CLIENT_FLAGS: Record<ClientCmd, string[]> = { status: [], open: ["print"], sessions: ["project", "state"], projects: [], addon: [] };
const DAEMON_ONLY = ["lan", "roots", "hostname", "tailscale", "no-update-check", "no-os-notify", "no-open"];
/** Flags `start` forwards to the daemon, plus `--json` for the command's own output. */
const START_FLAGS = [...DAEMON_ONLY, "port", "json"];
const STOP_RESTART_FLAGS = ["port", "token-file", "json", "force"];

/**
 * Whether `argv` starts the daemon: everything but a known client command, a Lifecycle command, a reserved name or `update` as the first positional
 * argument, or help or version. Flag tokens are skipped, with the value of the flags this release takes a value for. An unknown flag counts as a daemon
 * flag: an older launcher stays installed while a newer daemon (with flags it does not know) runs under it.
 */
export function isDaemonRun(argv: string[]) {
  if (argv.some((a) => ["-h", "-v", "--help", "--version"].includes(a))) return false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("-")) return !NOT_A_START.includes(a);
    if (VALUE_FLAGS.includes(a)) i++;
  }
  return true;
}
const VALUE_FLAGS = ["--port", "--roots", "--hostname", "--token-file", "--project", "--state"];
const NOT_A_START = [...Object.keys(CLIENT_CMDS), ...LIFECYCLE_CMDS, ...RESERVED, "update", "side", "bootstrap"];

/** `saved`: Settings › Launcher, lowest precedence (flag > env > saved > default); pass it for a daemon start only. */
/** A default-on option is off: its --no-x flag, else its env var ("0" off, other values on), else the saved value. */
const off = (flag: boolean | undefined, envVal: string | undefined, savedVal: boolean | undefined) => flag || (envVal !== undefined ? envVal === "0" : savedVal === false);

/** argv without the command word and without flags that belong to the CLI itself (`--json`), kept as written for the launcher. */
function rawChildArgs(argv: string[], word: string, drop: string[]): string[] {
  const out: string[] = [];
  let skipped = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!skipped && !a.startsWith("-") && a === word) {
      skipped = true;
      continue;
    }
    if (drop.includes(a)) continue;
    out.push(a);
    if (VALUE_FLAGS.includes(a) && i + 1 < argv.length) out.push(argv[++i]!);
  }
  return out;
}

/** `start|stop|restart`: never a daemon run itself; `start` validates the daemon flags it forwards. */
function parseLifecycle(cmd: LifecycleCmd, argv: string[], positionals: string[], values: Record<string, unknown>, env: NodeJS.ProcessEnv, home: string, saved?: Settings["launcher"]): Cli {
  if (positionals.length > 1) return { kind: "error", message: `unexpected argument '${positionals[1]}'` };
  const allowed = cmd === "start" ? START_FLAGS : STOP_RESTART_FLAGS;
  const bad = Object.keys(values).filter((f) => values[f] !== undefined && !allowed.includes(f));
  const daemonOnly = cmd === "start" ? undefined : bad.find((f) => DAEMON_ONLY.includes(f));
  if (daemonOnly) return { kind: "error", message: `--${daemonOnly} starts the daemon; it does not apply to '${cmd}'` };
  if (bad.length) return { kind: "error", message: `--${bad[0]} does not apply to '${cmd}'` };
  const json = values.json === true;
  if (cmd === "start") {
    // The launcher runs the daemon with the same flags, env and saved settings; `--no-open`: a background start never opens a browser.
    const daemonArgs = rawChildArgs(argv, "start", ["--json"]);
    if (!daemonArgs.includes("--no-open")) daemonArgs.push("--no-open");
    const daemon = parseCli(daemonArgs, env, home, saved);
    if (daemon.kind === "error") return daemon;
    if (daemon.kind !== "run") return { kind: "error", message: "invalid start options" };
    return { kind: "lifecycle", cmd: "start", json, daemonArgs };
  }
  if (values.port !== undefined && (!/^\d+$/.test(String(values.port)) || Number(values.port) > 65535)) return { kind: "error", message: `invalid port: ${values.port}` };
  return {
    kind: "lifecycle",
    cmd,
    json,
    ...(values.force === true && { force: true as const }),
    ...(values.port !== undefined && { port: Number(values.port) }),
    ...(values["token-file"] !== undefined && { tokenFile: String(values["token-file"]) }),
  };
}

export function parseCli(argv: string[], env: NodeJS.ProcessEnv, home: string, saved?: Settings["launcher"]): Cli {
  let values;
  let positionals: string[];
  try {
    const r = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { "no-update-check": { type: "boolean" }, "no-os-notify": { type: "boolean" }, "no-open": { type: "boolean" }, port: { type: "string" }, roots: { type: "string" }, hostname: { type: "string" }, tailscale: { type: "boolean" }, lan: { type: "boolean" }, json: { type: "boolean" }, "token-file": { type: "string" }, print: { type: "boolean" }, project: { type: "string" }, state: { type: "string" }, attach: { type: "boolean" }, start: { type: "boolean" }, force: { type: "boolean" }, now: { type: "boolean" }, version: { type: "boolean", short: "v" }, help: { type: "boolean", short: "h" } },
    });
    values = r.values;
    positionals = r.positionals;
  } catch (e) {
    return { kind: "error", message: (e as Error).message };
  }
  const word = positionals[0];
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  // `side --attach [--start]`: the bridge to the Hub of this machine (side-attach.ts); run by an attaching Hub over ssh, wsl.exe or docker exec, not in HELP.
  if (word === "side") return values.attach && positionals.length === 1 ? { kind: "attach", start: values.start === true } : { kind: "error", message: "side needs --attach" };
  if (word !== undefined && (LIFECYCLE_CMDS as string[]).includes(word)) return parseLifecycle(word as LifecycleCmd, argv, positionals, values as Record<string, unknown>, env, home, saved);
  if (word === "bootstrap") {
    const sub = positionals[1];
    if (!sub || !(BOOTSTRAP_CMDS as string[]).includes(sub)) return { kind: "error", message: `usage: agent-deck bootstrap install|status|uninstall [--json]` };
    if (positionals.length > 2) return { kind: "error", message: `unexpected argument '${positionals[2]}'` };
    const bad = Object.keys(values as Record<string, unknown>).find((f) => (values as Record<string, unknown>)[f] !== undefined && f !== "json");
    if (bad) return { kind: "error", message: `--${bad} does not apply to 'bootstrap'` };
    return { kind: "bootstrap", cmd: sub as BootstrapCmd, json: values.json === true };
  }
  const cmd = word === undefined ? undefined : CLIENT_CMDS[word];
  if (word !== undefined && word !== "update" && !cmd) return { kind: "error", message: RESERVED.includes(word) ? `'${word}' is not implemented yet` : `unknown command '${word}'` };
  if (cmd) {
    if (cmd === "addon" && (positionals[1] !== "dev" || positionals[2] === undefined)) return { kind: "error", message: "usage: agent-deck addon dev <path>" };
    const extra = positionals.slice(cmd === "open" ? 2 : cmd === "addon" ? 3 : 1);
    if (extra.length) return { kind: "error", message: `unexpected argument '${extra[0]}'` };
    const bad = ["print", "project", "state"].find((f) => (values as Record<string, unknown>)[f] !== undefined && !CLIENT_FLAGS[cmd].includes(f));
    if (bad) return { kind: "error", message: `--${bad} does not apply to '${word}'` };
    const daemonOnly = DAEMON_ONLY.find((f) => (values as Record<string, unknown>)[f] !== undefined);
    if (daemonOnly) return { kind: "error", message: `--${daemonOnly} starts the daemon; it does not apply to '${word}'` };
    if (values.state !== undefined && !STATES.includes(values.state)) return { kind: "error", message: `invalid state: ${values.state} (${STATES.join(", ")})` };
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535)) return { kind: "error", message: `invalid port: ${values.port}` };
    return {
      kind: "client",
      cmd,
      json: values.json ?? false,
      ...(values.port !== undefined && { port: Number(values.port) }),
      ...(values["token-file"] !== undefined && { tokenFile: values["token-file"] }),
      ...(cmd === "open" && positionals[1] !== undefined && { target: positionals[1] }),
      ...(cmd === "addon" && { addonPath: positionals[2]! }),
      ...(values.print && { print: true as const }),
      ...(values.project !== undefined && { project: values.project }),
      ...(values.state !== undefined && { state: values.state }),
    };
  }
  if (positionals.length > 1) return { kind: "error", message: `unexpected argument '${positionals.at(-1)}'` };
  if (positionals[0] === "update") {
    const bad = Object.keys(values as Record<string, unknown>).find((f) => (values as Record<string, unknown>)[f] !== undefined && f !== "now");
    if (bad) return { kind: "error", message: `--${bad} does not apply to 'update'` };
    return { kind: "update", ...(values.now === true && { now: true as const }) };
  }
  const clientOnly = ["json", "token-file", "print", "project", "state", "force", "now"].find((f) => (values as Record<string, unknown>)[f] !== undefined);
  if (clientOnly === "force") return { kind: "error", message: "--force applies to a command (stop, restart)" };
  if (clientOnly === "now") return { kind: "error", message: "--now applies to 'update'" };
  if (clientOnly) return { kind: "error", message: `--${clientOnly} applies to a command (status, open, sessions, projects, addon)` };
  const rawPort = values.port ?? env.PORT ?? String(saved?.port ?? 4280);
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port > 65535) return { kind: "error", message: `invalid port: ${rawPort}` };
  const hostname = values.hostname ?? env.AGENT_DECK_HOSTNAME;
  const explicitTailscale = values.tailscale ?? (env.AGENT_DECK_TAILSCALE !== undefined ? env.AGENT_DECK_TAILSCALE === "1" : undefined);
  if (explicitTailscale && hostname) return { kind: "error", message: "--tailscale sets the hostname itself; drop --hostname / AGENT_DECK_HOSTNAME" };
  const tailscale = explicitTailscale ?? (!hostname && saved?.tailscale === true);
  return {
    kind: "run",
    port,
    roots: values.roots ?? env.AGENT_DECK_ROOTS ? (values.roots ?? env.AGENT_DECK_ROOTS)!.split(delimiter).filter(Boolean) : saved?.roots.length ? saved.roots : home.split(delimiter).filter(Boolean),
    hostname,
    lan: values.lan ?? (env.AGENT_DECK_LAN !== undefined ? env.AGENT_DECK_LAN === "1" : saved?.lan ?? false),
    ...(tailscale && { tailscale: true as const }),
    ...(off(values["no-update-check"], env.AGENT_DECK_UPDATE_CHECK, saved?.updateCheck) && { updateCheck: false as const }),
    ...(off(values["no-os-notify"], env.AGENT_DECK_OS_NOTIFY, saved?.osNotify) && { osNotify: false as const }),
    ...(off(values["no-open"], env.AGENT_DECK_OPEN, saved?.open) && { open: false as const }),
  };
}

/** Set by the launcher on a start after an update restart (exit 75): the browser from the first start reconnects by itself. */
export const RESTARTED_ENV = "AGENT_DECK_RESTARTED";

/**
 * Whether a daemon start opens the web UI in this machine's browser: not after an update restart, not over SSH (the browser
 * would open on the remote machine, if at all), and not on a Linux without a display (WSL opens the Windows browser).
 */
export function autoOpen(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, wsl: boolean) {
  if (env[RESTARTED_ENV] === "1" || env.SSH_CONNECTION || env.SSH_TTY) return false;
  return platform !== "linux" || wsl || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}
