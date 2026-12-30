// Health checks of the startup chain: one check per managed component plus the Windows logon task and auto-login.
// `status` reports the instant snapshot; `install` waits on the same checks. No side effects beyond read-only commands.
import { existsSync } from "node:fs";
import { readStatus } from "../tailscale.ts";
import type { DaemonInfo } from "../ctl/daemon-file.ts";
import type { BootstrapConfig } from "./config.ts";
import { execError, type Exec } from "./exec.ts";
import { UNIT_NAME } from "./artifacts.ts";
import { logonScriptPaths, queryAutologin, queryTask, type WindowsHost } from "./windows.ts";

export type CheckStatus = "ok" | "fail" | "warn" | "skip";
export type Check = { id: string; label: string; status: CheckStatus; required: boolean; message: string };

export type ProbeDeps = {
  exec: Exec;
  dir: string;
  config: BootstrapConfig;
  platform: NodeJS.Platform;
  isWsl: boolean;
  user: string;
  windowsHost?: WindowsHost;
  windowsError?: string;
  daemonUnitPath: string;
  readDaemon: () => DaemonInfo | undefined;
  readToken: () => string | undefined;
  probeHttp: (port: number, token: string) => Promise<void>;
  tcpConnect: (host: string, port: number) => Promise<boolean>;
  exists?: (path: string) => boolean;
};

const LABELS: Record<string, string> = {
  systemd: "systemd",
  linger: "User linger",
  tailscale: "Tailscale (WSL)",
  sshd: "sshd (WSL)",
  docker: "Docker Desktop + WSL integration",
  agentDeck: "agent-deck daemon (systemd)",
  "windows.task": "Windows logon task",
  "windows.autologin": "Windows auto-login",
};

const skip = (id: string, message = "disabled in bootstrap.json"): Check => ({ id, label: LABELS[id] ?? id, status: "skip", required: false, message });
const check = (id: string, status: CheckStatus, message: string, required = true): Check => ({ id, label: LABELS[id] ?? id, status, required, message });

export const checksOk = (checks: Check[]) => checks.every((c) => c.status !== "fail");
export const failedChecks = (checks: Check[]) => checks.filter((c) => c.status === "fail");

/** Runs every enabled check (never throws: a failing probe becomes a fail check with its reason). */
export async function collectChecks(d: ProbeDeps): Promise<Check[]> {
  const checks: Check[] = [];
  const add = async (id: string, fn: () => Promise<Check>) => {
    try {
      checks.push(await fn());
    } catch (e) {
      checks.push(check(id, "fail", (e as Error).message));
    }
  };

  // systemd hosts every service below; linger starts the user daemon unit at boot. On a WSL host the `wsl` component
  // covers both systemd and linger, so disabling it skips them when nothing else needs systemd either.
  const anySystemService = d.isWsl ? d.config.components.wsl || d.config.components.tailscale || d.config.components.sshd || d.config.components.agentDeck : true;
  const needLinger = d.config.components.agentDeck || (d.isWsl && d.config.components.wsl);
  if (!anySystemService) {
    checks.push(skip("systemd"), skip("linger"));
  } else {
    await add("systemd", () => probeSystemd(d.exec));
    if (needLinger) await add("linger", () => probeLinger(d.exec, d.user));
    else checks.push(skip("linger", "no user unit needs linger"));
  }

  if (!d.config.components.tailscale) checks.push(skip("tailscale"));
  else await add("tailscale", () => probeTailscale(d.exec, d.user));

  if (!d.config.components.sshd) checks.push(skip("sshd"));
  else await add("sshd", () => probeSshd(d.exec, d.tcpConnect));

  if (!d.config.components.dockerDesktop) checks.push(skip("docker"));
  else if (!d.isWsl) checks.push(skip("docker", "Docker Desktop is Windows-only; skipped on a non-WSL host"));
  else await add("docker", () => probeDocker(d.exec, d.windowsHost));

  if (!d.config.components.agentDeck) checks.push(skip("agentDeck"));
  else await add("agentDeck", () => probeAgentDeck(d));

  if (!d.isWsl) {
    checks.push(skip("windows.task", "not a WSL host"), skip("windows.autologin", "not a WSL host"));
  } else {
    const needTask = d.config.components.wsl || d.config.components.dockerDesktop;
    if (!needTask) checks.push(skip("windows.task", "wsl and dockerDesktop are both disabled"));
    else await add("windows.task", () => probeWindowsTask(d));
    await add("windows.autologin", () => probeAutologin(d));
  }
  return checks;
}

async function probeSystemd(exec: Exec): Promise<Check> {
  const r = await exec("systemctl", ["is-system-running"]);
  const state = r.stdout.trim();
  if (r.code === null) return check("systemd", "fail", `systemctl is not available: ${execError(r)}`);
  if (state === "running" || state === "degraded") return check("systemd", "ok", `systemd is ${state}`);
  return check("systemd", "fail", `systemd is not running (systemctl is-system-running: ${state || execError(r)}); in WSL set [boot] systemd=true in /etc/wsl.conf and restart the distro`);
}

async function probeLinger(exec: Exec, user: string): Promise<Check> {
  const r = await exec("loginctl", ["show-user", user, "-p", "Linger", "--value"]);
  if (r.code === 0 && r.stdout.trim() === "yes") return check("linger", "ok", `linger is enabled for ${user}`);
  return check("linger", "fail", `linger is not enabled for ${user} (loginctl enable-linger ${user}); user units will not start at boot`);
}

async function probeTailscale(exec: Exec, user: string): Promise<Check> {
  const r = await exec("tailscale", ["status", "--json"]);
  if (r.code !== 0) {
    const missing = /ENOENT|not found/i.test(r.error ?? "") || r.code === null;
    return check("tailscale", "fail", missing ? "tailscale CLI not found in this WSL distro" : `tailscale status failed: ${execError(r)}`);
  }
  let status;
  try {
    status = readStatus(JSON.parse(r.stdout));
  } catch {
    return check("tailscale", "fail", "could not read the output of tailscale status --json");
  }
  if ("error" in status) return check("tailscale", "fail", status.error);
  const serve = await exec("tailscale", ["serve", "status", "--json"]);
  if (serve.code !== 0) {
    const hint = /denied|permission/i.test(serve.stderr + serve.stdout) ? `; run once: sudo tailscale set --operator=${user}` : "";
    return check("tailscale", "fail", `Tailscale is Running (${status.hostname}) but tailscale serve status failed: ${execError(serve)}${hint}`);
  }
  return check("tailscale", "ok", `Running as ${status.hostname}; tailscale serve readable`);
}

async function probeSshd(exec: Exec, tcpConnect: ProbeDeps["tcpConnect"]): Promise<Check> {
  const r = await exec("systemctl", ["is-active", "ssh.service"]);
  const active = r.stdout.trim() === "active";
  if (!active) return check("sshd", "fail", `ssh.service is not active (${r.stdout.trim() || execError(r)}); run: sudo systemctl enable --now ssh.service`);
  const listening = await tcpConnect("127.0.0.1", 22);
  if (!listening) return check("sshd", "fail", "ssh.service is active but nothing listens on port 22");
  return check("sshd", "ok", "ssh.service is active and listening on port 22");
}

async function probeDocker(exec: Exec, host?: WindowsHost): Promise<Check> {
  if (!host) return check("docker", "fail", "Windows interop is unavailable from this WSL distro");
  const desktop = await exec(host.dockerCliWsl, ["desktop", "status"], { timeoutMs: 15_000 });
  if (desktop.code !== 0 || !/Status\s+running/i.test(desktop.stdout)) {
    const hint = desktop.code === null ? "is Windows interop unavailable?" : execError(desktop);
    return check("docker", "fail", `Docker Desktop is not running (${hint}); log in to Windows or start Docker Desktop`);
  }
  const info = await exec("docker", ["info"], { timeoutMs: 15_000 });
  if (info.code !== 0) return check("docker", "fail", `Docker Desktop is running but docker in this WSL distro cannot reach the engine (${execError(info)}); enable WSL integration for this distro in Docker Desktop settings`);
  return check("docker", "ok", "Docker Desktop is running and reachable from WSL");
}

async function probeAgentDeck(d: ProbeDeps): Promise<Check> {
  const active = await d.exec("systemctl", ["--user", "is-active", UNIT_NAME]);
  if (active.stdout.trim() !== "active") return check("agentDeck", "fail", `${UNIT_NAME} is not active (${active.stdout.trim() || execError(active)}); run: systemctl --user status ${UNIT_NAME}`);
  const info = d.readDaemon();
  if (!info) return check("agentDeck", "fail", `${UNIT_NAME} is active but daemon.json is missing; check journalctl --user -u ${UNIT_NAME}`);
  if (info.managedBy !== "systemd") return check("agentDeck", "fail", `daemon.json (pid ${info.pid}) is not marked managedBy=systemd; run "agent-deck bootstrap install" to hand it over to ${UNIT_NAME}`);
  const token = d.readToken();
  if (!token) return check("agentDeck", "fail", `the daemon token is unreadable in ${d.dir}`);
  try {
    await d.probeHttp(info.port, token);
  } catch (e) {
    return check("agentDeck", "fail", `the daemon on 127.0.0.1:${info.port} does not answer /auth: ${(e as Error).message}`);
  }
  return check("agentDeck", "ok", `${UNIT_NAME} is active; daemon on 127.0.0.1:${info.port} answers /auth (pid ${info.pid})`);
}

async function probeWindowsTask(d: ProbeDeps): Promise<Check> {
  if (!d.windowsHost) return check("windows.task", "fail", `Windows interop is unavailable${d.windowsError ? ` (${d.windowsError})` : ""}; run from WSL with interop enabled`);
  const task = await queryTask(d.exec, d.windowsHost);
  if (!task.exists) return check("windows.task", "fail", "the AgentDeckBootstrap logon task is not registered; run: agent-deck bootstrap install");
  if (!task.enabled) return check("windows.task", "fail", `the AgentDeckBootstrap logon task is disabled (state ${task.state}); run: agent-deck bootstrap install`);
  const script = logonScriptPaths(d.windowsHost).wsl;
  if (!(d.exists ?? existsSync)(script)) return check("windows.task", "fail", `the logon task exists but its script is missing (${logonScriptPaths(d.windowsHost).win}); run: agent-deck bootstrap install`);
  return check("windows.task", "ok", `AgentDeckBootstrap logon task is enabled (${task.state})`);
}

async function probeAutologin(d: ProbeDeps): Promise<Check> {
  if (!d.windowsHost) return check("windows.autologin", "warn", `Windows interop is unavailable; cannot check Windows auto-login`, false);
  const a = await queryAutologin(d.exec, d.windowsHost);
  if (a.state === "on") return check("windows.autologin", "ok", `Windows auto-login is enabled for ${d.windowsHost.user}`, false);
  const hint = "enable Windows auto-login once (netplwiz, or Sysinternals Autologon) so the logon task runs after an automatic restart";
  if (a.state === "other-user") return check("windows.autologin", "warn", `AutoAdminLogon signs in '${a.user}', not '${d.windowsHost.user}'; ${hint}`, false);
  return check("windows.autologin", "warn", `Windows auto-login is not enabled; ${hint}`, false);
}

const ICON: Record<CheckStatus, string> = { ok: "[ok]  ", fail: "[FAIL]", warn: "[warn]", skip: "[skip]" };

export function formatChecks(checks: Check[]): string {
  return checks.map((c) => `${ICON[c.status]} ${c.label}: ${c.message}`).join("\n");
}
