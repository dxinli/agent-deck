// The client commands: status, open (also `open <path>`), sessions, projects, addon. Text by default, `--json` for scripts.
// The token is never written to stdout or stderr except by `open --print`.
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { release } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { LOCAL_SIDE, type AddonInfo, type FsOutsideResult, type ListResult, type SessionListItem, type SideListResult, type UpdateRestartResult } from "@agent-deck/protocol";
import type { Cli } from "../cli.ts";
import { CtlError, pidAlive, probe, readToken, request, resolvePort, tokenPath } from "./connect.ts";
import { readDaemonFile, type DaemonInfo } from "./daemon-file.ts";

export type ClientIo = {
  env: NodeJS.ProcessEnv;
  /** The config dir: token and daemon.json. */
  dir: string;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** Opens `url`; resolves "app" when the installed app took it, else the browser did. */
  openUrl: (url: string) => Promise<"app" | "browser" | void>;
  /** The folder a relative `open` path resolves against; default `process.cwd()`. */
  cwd?: string;
  /** Replaces the daemon's `session.list` reply (tests). */
  request?: () => Promise<ListResult>;
  /** Replaces the daemon's `side.list` reply (tests). */
  sideList?: () => Promise<SideListResult>;
};

/** An `open` argument that names a path rather than a session id (a missing one is an error, not a session lookup). */
const looksLikePath = (a: string) => isAbsolute(a) || /[/\\]/.test(a) || a.startsWith(".") || a.startsWith("~");

type Client = Extract<Cli, { kind: "client" }>;

/** Runs a client command; resolves with the process exit code (0 ok, 1 daemon error, 2 usage, 3 daemon unreachable or no token). */
export async function runClient(cli: Client, io: ClientIo): Promise<number> {
  const out = (s: string) => io.stdout(s.endsWith("\n") ? s : s + "\n");
  const json = (v: unknown) => out(JSON.stringify(v, null, 2));
  try {
    const port = resolvePort({ flag: cli.port, env: io.env, dir: io.dir });
    const tp = tokenPath({ tokenFile: cli.tokenFile, env: io.env, dir: io.dir });
    const token = readToken(tp.file, tp.explicit);
    await probe(port, token);
    const list = () => (io.request ? io.request() : request<ListResult>(port, token, { type: "session.list" }));
    const sideList = () =>
      io.sideList
        ? io.sideList()
        : io.request
          ? Promise.resolve({ sides: [] } satisfies SideListResult)
          : request<SideListResult>(port, token, { type: "side.list" }).catch(() => ({ sides: [] }) satisfies SideListResult);
    const url = `http://127.0.0.1:${port}/`;
    switch (cli.cmd) {
      case "status": {
        const l = await list();
        const live = l.sessions;
        const byState: Record<string, number> = {};
        for (const s of live) byState[s.state] = (byState[s.state] ?? 0) + 1;
        const file = readDaemonFile(io.dir);
        const info = file?.port === port ? file : undefined;
        const sideRows = (await sideList()).sides.filter((s) => s.id !== LOCAL_SIDE);
        const sides = sideRows.length ? sideRows.map(({ id, label, state }) => ({ id, label, state })) : undefined;
        if (cli.json) json({ running: true, port, ...(info && { version: info.version, pid: info.pid, startedAt: info.startedAt }), sessions: { total: live.length, byState }, needsInput: byState.needs_input ?? 0, projects: l.projects.length, ...(sides && { sides }) });
        else
          out(
            `agent-deck${info ? ` ${info.version}` : ""} running on 127.0.0.1:${port}${info ? ` (pid ${info.pid}, since ${info.startedAt})` : ""}\n` +
              `sessions: ${live.length}${live.length ? ` (${Object.entries(byState).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}, needs input: ${byState.needs_input ?? 0}, projects: ${l.projects.length}` +
              (sides?.length ? `\nsides: ${sides.map((s) => `${s.label} ${s.state}`).join(", ")}` : ""),
          );
        return 0;
      }
      case "sessions": {
        const project = cli.project && resolve(cli.project);
        const rows = (await list()).sessions.filter((s) => (!project || s.cwd === project) && (!cli.state || s.state === cli.state));
        if (cli.json) json(rows);
        else out(rows.length ? table(["ID", "STATE", "PROJECT", "ACTIVITY", "TITLE"], rows.map(row)) : "No sessions.");
        return 0;
      }
      case "projects": {
        const l = await list();
        if (cli.json) json({ projects: l.projects, recentProjects: l.recentProjects });
        else out(l.projects.length ? l.projects.join("\n") : "No projects.");
        return 0;
      }
      case "addon": {
        // `addon dev <path>`: install as a dev addon (or switch an installed one of the same folder to dev), enable it unless it needs approval.
        const path = resolve(cli.addonPath!);
        const real = (() => {
          try {
            return realpathSync(path); // the daemon stores the real path
          } catch {
            return path;
          }
        })();
        const call = <T>(msg: { type: string } & Record<string, unknown>) => request<T>(port, token, msg);
        let info: AddonInfo;
        try {
          info = await call<AddonInfo>({ type: "addons.install", source: { kind: "local", path } });
        } catch (e) {
          if (!(e instanceof CtlError) || e.code !== "exists") throw e;
          const { addons } = await call<{ addons: AddonInfo[] }>({ type: "addons.list" });
          const same = addons.find((a) => a.source.kind === "local" && a.source.path === real);
          if (!same) throw e; // the name belongs to another folder or a git addon: say so
          info = same;
        }
        info = await call<AddonInfo>({ type: "addons.setDev", name: info.name, dev: true });
        if (info.state === "disabled") info = await call<AddonInfo>({ type: "addons.setEnabled", name: info.name, enabled: true });
        const next = info.state === "needs_approval" ? "approve its capabilities in the Addons dialog to start watching" : info.state === "enabled" ? "watching the folder, edits reload" : `state ${info.state}`;
        // The kitchen-sink page of the web app (every part in every state, light and dark); no token: the browser is paired already.
        const preview = `${url}#/addon-preview`;
        if (cli.json) json({ name: info.name, state: info.state, dev: true, path, preview, ...(info.lint && { lint: info.lint }) });
        else out(`${info.name}: ${next}${info.lint?.length ? `\nlint: ${info.lint.length} warning(s), see the Addons dialog` : ""}\npreview: ${preview}`);
        return 0;
      }
      case "open": {
        let target = `${url}#token=${token}`;
        let opened = "";
        const arg = cli.target;
        const abs = arg === undefined ? undefined : resolve(io.cwd ?? process.cwd(), arg);
        if (arg !== undefined && abs && existsSync(abs)) {
          // A file or folder (GH-1112): the browser on this machine opens it; no token, like a session link.
          const canon = realpathSync(abs);
          if (statSync(canon).isDirectory()) {
            const o = await request<FsOutsideResult>(port, token, { type: "fs.outside", path: canon });
            if (o.state === "ask") throw new CtlError(1, "path_not_allowed", `${canon} is outside the allowed folders (--roots); a project must be inside them`);
            target = `${url}#open-folder=${encodeURIComponent(o.path)}`;
            opened = (await list()).projects.includes(o.path) ? `Opened project ${o.path}` : `Asked the browser to add ${o.path} as a project`;
          } else {
            // A file opens in the Filesystem Tool view on the local Side, locating the file (ADR-0041).
            target = `${url}tools/filesystem?side=${LOCAL_SIDE}&path=${encodeURIComponent(canon)}`;
            opened = `Opened ${canon}`;
          }
        } else if (arg !== undefined && looksLikePath(arg)) {
          throw new CtlError(2, "not_found", `no such file or folder: ${abs}`);
        } else if (arg) {
          const found = (await list()).sessions.some((s) => s.id === arg);
          if (!found) throw new CtlError(1, "not_found", `no session ${arg}`);
          // The pairing fragment replaces the session fragment: a deep link opens in a browser that is already paired.
          target = `${url}#${arg}`;
          opened = `Opened session ${arg}`;
        }
        if (cli.print) return out(target), 0;
        let where: "app" | "browser" | void;
        try {
          where = await io.openUrl(target);
        } catch (e) {
          throw new CtlError(1, "open_failed", `cannot open a browser: ${(e as Error).message}; use --print`);
        }
        const into = where === "app" ? "the app" : "the browser";
        out(opened ? `${opened} in ${into}.` : `Opened agent-deck in ${into}.`);
        return 0;
      }
    }
  } catch (e) {
    if (!(e instanceof CtlError)) throw e;
    io.stderr((cli.json ? JSON.stringify({ error: { code: e.code, message: e.message } }) : `agent-deck: ${e.message}`) + "\n");
    return e.exit;
  }
}

const oneLine = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 60);
const when = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "");
const row = (s: SessionListItem) => [s.id, s.state, s.cwd, when(s.lastActivity), oneLine(s.title)];
const table = (head: string[], rows: string[][]) => {
  const all = [head, ...rows];
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join("  ").trimEnd()).join("\n");
};

/** How long an opener may run before it counts as launched (xdg-open may stay while the browser starts). */
const OPENER_WAIT_MS = 5_000;

/** Runs the opener; rejects when it cannot start or exits non-zero (a launcher that was still running after OPENER_WAIT_MS counts as launched). */
export function runOpener(cmd: string, args: string[], waitMs = OPENER_WAIT_MS, o: { verbatim?: boolean; ignoreExit?: boolean; show?: boolean; env?: Record<string, string>; detached?: boolean } = {}): Promise<void> {
  return new Promise((ok, fail) => {
    const c = spawn(cmd, args, { stdio: "ignore", windowsHide: !o.show, windowsVerbatimArguments: o.verbatim, env: o.env, detached: o.detached });
    const timer = setTimeout(() => (c.unref(), ok()), waitMs);
    c.once("error", (e) => (clearTimeout(timer), fail(e)));
    c.once("exit", (code) => (clearTimeout(timer), code && !o.ignoreExit ? fail(new Error(`${cmd} exited with code ${code}`)) : ok()));
  });
}

/** This process runs in WSL (1 or 2). */
export const isWsl = process.platform === "linux" && /microsoft/i.test(release());

/** Opens `url` in the default browser: `open` on macOS, `cmd /c start` on Windows, `cmd.exe /c start` in WSL, else xdg-open. */
export function openInBrowser(url: string): Promise<void> {
  const wsl = isWsl;
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : wsl ? ["cmd.exe", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return runOpener(cmd, args);
}

/** How long `update.install` may take (downloading the tarball, then npm installing node-pty). */
export const UPDATE_INSTALL_TIMEOUT_MS = 10 * 60_000;
/** How long to wait after `update.restart` for the old daemon to exit and the new one to answer `/auth`. */
export const UPDATE_RESTART_TIMEOUT_MS = 30_000;
const UPDATE_POLL_MS = 200;

/** The result of `agent-deck update` against a running Hub: the installed version plus the restart state (or manual hint). */
export type UpdateCommandResult = UpdateRestartResult & { installed: string };

/** Asks a running Hub to install its update and restart once idle (`now`: at once; an attach-started Hub: to retire). */
export async function askUpdate(port: number, token: string, now = false): Promise<UpdateCommandResult> {
  const { installed } = await request<{ installed: string }>(port, token, { type: "update.install" }, UPDATE_INSTALL_TIMEOUT_MS);
  const r = await request<UpdateRestartResult>(port, token, { type: "update.restart", ...(now && { now: true }) });
  return { installed, waitingFor: r.waitingFor, ...(r.terminals && { terminals: r.terminals }), ...(r.manual && { manual: r.manual }) };
}

export type UpdateHubIo = {
  dir: string;
  env: NodeJS.ProcessEnv;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** `--now`: restart at once, even with busy sessions. */
  now?: boolean;
  /** Tests: `update.install` + `update.restart` and the liveness / readiness polling seams. */
  ask?: (port: number, token: string, now: boolean) => Promise<UpdateCommandResult>;
  alive?: (pid: number) => boolean;
  probe?: (port: number, token: string) => Promise<void>;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
};

/**
 * `agent-deck update` with a Hub running here: the Hub installs, then restarts itself when it can (or retires when another
 * computer's attach started it). Resolves with the exit code; undefined when no Hub answers or it has no updater (then the
 * caller installs into the versions dir).
 */
export async function updateLiveHub(io: UpdateHubIo): Promise<number | undefined> {
  const alive = io.alive ?? pidAlive;
  const d = readDaemonFile(io.dir);
  if (!d || !alive(d.pid)) return undefined;
  let token: string;
  let r: UpdateCommandResult;
  try {
    const tp = tokenPath({ env: io.env, dir: io.dir });
    token = readToken(tp.file, tp.explicit);
    r = await (io.ask ?? askUpdate)(d.port, token, io.now === true);
  } catch (e) {
    if (!(e instanceof CtlError)) throw e;
    // No Hub answers, or it has no updater (--no-update-check, source checkout, direct non-launcher start): install as without a Hub.
    if (e.exit === 3 || e.code === "update_unavailable") return undefined;
    io.stderr(`agent-deck: ${e.message}\n`);
    return 1;
  }
  if (r.manual) {
    io.stdout(`Installed ${r.installed}; restart it to use it: ${r.manual}\n`);
    return 0;
  }
  if (d.startedBy === "attach") {
    io.stdout(`The Agent Deck started by another computer's attach (pid ${d.pid}) ends ${r.waitingFor ? `when ${r.waitingFor} running turn(s) end` : "now"}; the next attach starts the current build.\n`);
    return 0;
  }
  if (r.waitingFor > 0) {
    io.stdout(`Installed ${r.installed}; the running Agent Deck (pid ${d.pid}) restarts when ${r.waitingFor} session(s) are idle.\n`);
    return 0;
  }
  if ((r.terminals ?? 0) > 0) {
    io.stdout(`Installed ${r.installed}; the running Agent Deck (pid ${d.pid}) restarts when ${r.terminals} open terminal(s) close; run "agent-deck update --now" to restart now.\n`);
    return 0;
  }
  // Idle or --now: wait for the old daemon to exit and a new one to answer /auth with the installed version.
  const probeFn = io.probe ?? probe;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = io.clock ?? Date.now;
  const timeoutMs = io.timeoutMs ?? UPDATE_RESTART_TIMEOUT_MS;
  const pollMs = io.pollMs ?? UPDATE_POLL_MS;
  const deadline = clock() + timeoutMs;
  let next: DaemonInfo | undefined;
  for (;;) {
    if (!alive(d.pid)) {
      const info = readDaemonFile(io.dir);
      if (info && info.pid !== d.pid && alive(info.pid)) {
        try {
          await probeFn(info.port, token);
          next = info;
        } catch (e) {
          // A daemon that answers but rejects the token is not still starting: stop early.
          if (e instanceof CtlError && e.code === "token_rejected") {
            io.stderr(`agent-deck: ${e.message}\n`);
            return 1;
          }
          // Still starting: keep waiting.
        }
      }
      if (next) break;
    }
    if (clock() >= deadline) {
      if (alive(d.pid))
        io.stderr(`agent-deck: the running Agent Deck (pid ${d.pid}) did not restart within ${timeoutMs / 1000} s; check the daemon log or run "agent-deck update --now".\n`);
      else io.stderr(`agent-deck: the Agent Deck (pid ${d.pid}) did not come back within ${timeoutMs / 1000} s; run "agent-deck start" or check the daemon log.\n`);
      return 1;
    }
    await sleep(pollMs);
  }
  if (next.version !== r.installed) {
    io.stderr(`agent-deck: installed ${r.installed}, but the Agent Deck came back as ${next.version} (the launcher rolled back after a failed start); check the daemon log.\n`);
    return 1;
  }
  io.stdout(`Installed ${r.installed}; the Agent Deck restarted (pid ${next.pid}).\n`);
  return 0;
}
