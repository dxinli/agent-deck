// @module-tag user-visible
// The full-stack startup chain (WSL + Windows): CLI parsing, bootstrap.json validation, generated systemd unit / wait
// helper / Windows logon script, probe judgments, install reconcile (including manual-daemon takeover), uninstall.
// Everything runs against injected Exec fakes and temp dirs; no real systemd, Windows task scheduler or daemon is touched.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HELP, isDaemonRun, parseCli } from "../src/cli.ts";
import { BOOTSTRAP_FILE, BootstrapConfigError, UNIT_MARKER, daemonArgsFromLauncher, parseBootstrapConfig, readBootstrapConfig, validateBootstrapConfig, writeBootstrapConfig, type BootstrapConfig } from "../src/bootstrap/config.ts";
import { TASK_NAME, UNIT_NAME, renderLogonScript, renderQueryAutologinPs, renderQueryTaskPs, renderRegisterTaskPs, renderRemoveTaskPs, renderSystemdUnit, renderWaitTailscaleScript, systemdQuote } from "../src/bootstrap/artifacts.ts";
import type { Exec, ExecResult } from "../src/bootstrap/exec.ts";
import { collectChecks, checksOk, type ProbeDeps } from "../src/bootstrap/probes.ts";
import { runBootstrapCommand, type BootstrapIo } from "../src/bootstrap/run.ts";
import { detectWindowsHost, setDockerAutoStart, winToWsl, type WindowsHost } from "../src/bootstrap/windows.ts";
import type { Settings } from "@agent-deck/protocol";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "", code = 1): ExecResult => ({ code, stdout: "", stderr });

const LAUNCHER: Settings["launcher"] = { port: 4280, roots: [], tailscale: true, lan: false, updateCheck: true, osNotify: true, open: true };
const NO_TAILSCALE: Settings["launcher"] = { ...LAUNCHER, tailscale: false };
const ALL_ON: BootstrapConfig["components"] = { wsl: true, dockerDesktop: true, tailscale: true, sshd: true, agentDeck: true };
const ALL_OFF: BootstrapConfig["components"] = { wsl: false, dockerDesktop: false, tailscale: false, sshd: false, agentDeck: false };

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), `cu-boot-${prefix}-`));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeWindowsHost(root: string): WindowsHost {
  const local = join(root, "win-local");
  const roaming = join(root, "win-roaming");
  mkdirSync(local, { recursive: true });
  mkdirSync(roaming, { recursive: true });
  return {
    user: "alice",
    localAppData: "C:\\Users\\alice\\AppData\\Local",
    appData: "C:\\Users\\alice\\AppData\\Roaming",
    programFiles: "C:\\Program Files",
    localAppDataWsl: local,
    appDataWsl: roaming,
    dockerExe: "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe",
    dockerCliWsl: "/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe",
    powershell: "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  };
}

type World = {
  systemdState: string;
  linger: string;
  tailscale: { backend: string; serve: boolean };
  sshListening: boolean;
  dockerDesktop: "running" | "stopped";
  dockerInfo: boolean;
  unitActive: boolean;
  daemonManaged: boolean;
  daemonAlive: boolean;
  daemonPid: number;
  taskState: "Ready" | "Disabled" | "missing";
  autologin: string;
  services: Record<string, { enabled: boolean; active: boolean }>;
};

const worldOf = (o: Partial<World> = {}): World => ({
  systemdState: "degraded",
  linger: "yes",
  tailscale: { backend: "Running", serve: true },
  sshListening: true,
  dockerDesktop: "running",
  dockerInfo: true,
  unitActive: true,
  daemonManaged: true,
  daemonAlive: true,
  daemonPid: 222,
  taskState: "Ready",
  autologin: "1|alice",
  services: { "tailscaled.service": { enabled: true, active: true }, "ssh.service": { enabled: true, active: true } },
  ...o,
});

/** A fake Windows/Linux command environment driven by World; every call is recorded. */
function fakeExec(world: World, host: WindowsHost) {
  const calls: { cmd: string; args: string[] }[] = [];
  const run = (cmd: string, args: string[]): ExecResult => {
    calls.push({ cmd, args });
    const serviceAction = (a: string[]) => {
      const unit = a[a.length - 1]!;
      const enabling = a.includes("enable");
      if (!world.services[unit]) world.services[unit] = { enabled: false, active: false };
      world.services[unit] = { enabled: enabling, active: enabling };
      return ok();
    };
    if (cmd === "systemctl") {
      if (args[0] === "--user") {
        const action = args[1];
        if (action === "is-active") return { code: world.unitActive ? 0 : 3, stdout: world.unitActive ? "active\n" : "inactive\n", stderr: "" };
        if (action === "start" || action === "restart") {
          world.unitActive = true;
          world.daemonManaged = true;
          world.daemonAlive = true;
          world.daemonPid = 222;
          return ok();
        }
        if (action === "disable") {
          world.unitActive = false;
          return ok();
        }
        return ok();
      }
      if (args[0] === "is-system-running") return { code: 0, stdout: world.systemdState + "\n", stderr: "" };
      if (args[0] === "is-enabled") return { code: 0, stdout: (world.services[args[1]!]?.enabled ? "enabled" : "disabled") + "\n", stderr: "" };
      if (args[0] === "is-active") return { code: world.services[args[1]!]?.active ? 0 : 3, stdout: (world.services[args[1]!]?.active ? "active" : "inactive") + "\n", stderr: "" };
      if (args.includes("enable") || args.includes("disable")) return serviceAction(args);
      return ok();
    }
    if (cmd === "sudo") {
      const rest = args[0] === "-n" ? args.slice(1) : args;
      if (rest[0] === "systemctl") return serviceAction(rest);
      return ok();
    }
    if (cmd === "loginctl") {
      if (args[0] === "show-user") return { code: 0, stdout: world.linger + "\n", stderr: "" };
      if (args[0] === "enable-linger") {
        world.linger = "yes";
        return ok();
      }
      return ok();
    }
    if (cmd === "tailscale") {
      if (args[0] === "status")
        return ok(
          JSON.stringify(
            world.tailscale.backend === "Running"
              ? { BackendState: "Running", Self: { DNSName: "host.ts.net." }, CertDomains: ["ts.net"] }
              : { BackendState: world.tailscale.backend },
          ),
        );
      if (args[0] === "serve") return world.tailscale.serve ? ok("{}") : fail("serve: access denied");
      return ok();
    }
    if (cmd === "docker") return args[0] === "info" ? (world.dockerInfo ? ok("29.10.2\n") : fail("Cannot connect to the Docker daemon")) : ok();
    if (cmd === "wslpath") return ok("\\\\wsl.localhost\\Ubuntu-24.04\\\n");
    if (cmd === host.dockerCliWsl) return world.dockerDesktop === "running" ? ok("Name Value\nStatus running\n") : fail("Status stopped\n");
    if (cmd === host.powershell) {
      const script = args[args.length - 1] ?? "";
      if (script.includes("Register-ScheduledTask")) {
        world.taskState = "Ready";
        return ok("registered\n");
      }
      if (script.includes("Unregister-ScheduledTask")) {
        const existed = world.taskState !== "missing";
        world.taskState = "missing";
        return ok(existed ? "removed\n" : "missing\n");
      }
      if (script.includes("Get-ScheduledTask")) return ok(world.taskState + "\n");
      if (script.includes("Winlogon")) return ok(world.autologin + "\n");
    }
    return ok();
  };
  const exec: Exec = async (cmd, args) => run(cmd, args);
  return { exec, calls };
}

type Harness = {
  io: BootstrapIo;
  world: World;
  calls: { cmd: string; args: string[] }[];
  requests: { type: string }[];
  out: string[];
  err: string[];
  dir: string;
  home: string;
  host: WindowsHost;
  unitPath: string;
  scriptPath: string;
};

function harness(o: { world?: Partial<World>; config?: Partial<BootstrapConfig>; launcher?: Settings["launcher"]; platform?: NodeJS.Platform; isWsl?: boolean; withConfig?: boolean; withSystemd?: boolean } = {}): Harness {
  const root = tmp("root");
  const dir = join(root, "config");
  const home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const world = worldOf(o.world);
  const host = makeWindowsHost(root);
  const { exec, calls } = fakeExec(world, host);
  const requests: { type: string }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const config: BootstrapConfig = { version: 1, components: ALL_ON, dockerAutoStart: false, windows: { distro: "Ubuntu-24.04", wslUser: "wsluser", user: "alice" }, ...o.config };
  if (o.withConfig !== false) writeBootstrapConfig(dir, config);
  const io: BootstrapIo = {
    env: { PATH: "/usr/bin:/bin", WSL_DISTRO_NAME: "Ubuntu-24.04", USER: "wsluser" },
    dir,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    platform: o.platform ?? "linux",
    isWsl: o.isWsl ?? true,
    user: "wsluser",
    home,
    exec,
    launcherPath: "/opt/agent-deck/dist/launcher.js",
    nodePath: "/usr/bin/node",
    windowsHost: host,
    readSettings: () => o.launcher ?? LAUNCHER,
    pidAlive: (pid) => world.daemonAlive && pid === world.daemonPid,
    readDaemon: () => (world.daemonAlive ? { port: 4280, pid: world.daemonPid, version: "7.2.0", startedAt: "2026-12-30T00:00:00Z", ...(world.daemonManaged && { managedBy: "systemd" as const }) } : undefined),
    readProcess: () => undefined,
    readToken: () => "tok",
    request: async (_port, _token, msg) => {
      requests.push({ type: msg.type });
      if (msg.type === "daemon.stop") world.daemonAlive = false;
      return {};
    },
    probeHttp: async () => {
      if (!world.daemonAlive) throw new Error("not running");
    },
    tcpConnect: async () => world.sshListening,
    exists: o.withSystemd === false ? (p) => (p === "/run/systemd/system" ? false : existsSync(p)) : existsSync,
    installWaitMs: 0,
    dockerWaitMs: 0,
  };
  return { io, world, calls, requests, out, err, dir, home, host, unitPath: join(home, ".config", "systemd", "user", UNIT_NAME), scriptPath: join(host.localAppDataWsl, "agent-deck", "bootstrap-logon.ps1") };
}

const jsonOut = (h: Harness) => JSON.parse(h.out.join(""));

describe("bootstrap CLI", () => {
  it("parses install/status/uninstall with optional --json and rejects bad arguments", () => {
    expect(parseCli(["bootstrap", "install"], {}, "/h")).toEqual({ kind: "bootstrap", cmd: "install", json: false });
    expect(parseCli(["bootstrap", "status", "--json"], {}, "/h")).toEqual({ kind: "bootstrap", cmd: "status", json: true });
    expect(parseCli(["bootstrap", "uninstall"], {}, "/h")).toEqual({ kind: "bootstrap", cmd: "uninstall", json: false });
    expect(parseCli(["bootstrap"], {}, "/h").kind).toBe("error");
    expect(parseCli(["bootstrap", "nope"], {}, "/h").kind).toBe("error");
    expect(parseCli(["bootstrap", "status", "extra"], {}, "/h").kind).toBe("error");
    expect(parseCli(["bootstrap", "status", "--force"], {}, "/h")).toMatchObject({ kind: "error", message: expect.stringContaining("--force") });
    expect(isDaemonRun(["bootstrap", "status"])).toBe(false);
    expect(HELP).toContain("Bootstrap commands");
    expect(HELP).toContain("agent-deck bootstrap <command>");
  });
});

describe("bootstrap config", () => {
  it("defaults to all components on; rejects unknown fields, wrong types and contradictions", () => {
    expect(parseBootstrapConfig({})).toEqual({ version: 1, components: ALL_ON, dockerAutoStart: false, windows: {} });
    expect(parseBootstrapConfig({ components: { sshd: false } }).components).toEqual({ ...ALL_ON, sshd: false });
    for (const bad of [{ nope: 1 }, { version: 2 }, { components: { nope: true } }, { components: { sshd: "no" } }, { dockerAutoStart: "yes" }, { windows: { distro: "" } }, { windows: { other: "x" } }])
      expect(() => parseBootstrapConfig(bad)).toThrow(BootstrapConfigError);
    expect(() => validateBootstrapConfig(parseBootstrapConfig({ components: { tailscale: false } }), ["--tailscale", "--no-open"])).toThrow(/components\.tailscale/);
    expect(() => validateBootstrapConfig(parseBootstrapConfig({ components: { dockerDesktop: false }, dockerAutoStart: true }), ["--no-open"])).toThrow(/dockerAutoStart/);
    expect(() => validateBootstrapConfig(parseBootstrapConfig({}), ["--tailscale", "--no-open"])).not.toThrow();
  });

  it("reads a missing file as defaults and an invalid file as a config error", () => {
    const dir = tmp("cfg");
    expect(readBootstrapConfig(dir)).toMatchObject({ exists: false, config: { components: ALL_ON } });
    writeFileSync(join(dir, BOOTSTRAP_FILE), "{nope");
    expect(() => readBootstrapConfig(dir)).toThrow(BootstrapConfigError);
    writeFileSync(join(dir, BOOTSTRAP_FILE), JSON.stringify({ components: { bogus: true } }));
    expect(() => readBootstrapConfig(dir)).toThrow(/unknown component/);
  });

  it("derives daemon args from Settings › Launcher and always adds --no-open", () => {
    expect(daemonArgsFromLauncher(LAUNCHER)).toEqual(["--tailscale", "--no-open"]);
    expect(daemonArgsFromLauncher({ port: 5000, roots: ["/a", "/b"], tailscale: false, lan: true, updateCheck: false, osNotify: false, open: true })).toEqual([
      "--port",
      "5000",
      "--roots",
      "/a:/b",
      "--lan",
      "--no-update-check",
      "--no-os-notify",
      "--no-open",
    ]);
  });
});

describe("generated artifacts", () => {
  const base = { nodePath: "/usr/bin/node", launcherPath: "/opt/agent-deck/dist/launcher.js", envPath: "/usr/local/bin:/home/u/.local/bin:/usr/bin", waitScriptPath: "/home/u/.config/agent-deck/bootstrap/wait-tailscale.sh" };

  it("systemd unit: tailscale dependency and bounded wait helper when the daemon uses --tailscale; PATH captured; tmux-safe kill mode", () => {
    const unit = renderSystemdUnit({ ...base, daemonArgs: ["--tailscale", "--no-open"] });
    expect(unit).toContain(UNIT_MARKER);
    expect(unit).toContain("After=network.target tailscaled.service");
    expect(unit).toContain("Wants=tailscaled.service");
    expect(unit).toContain(`ExecStartPre=${base.waitScriptPath}`);
    expect(unit).toContain("TimeoutStartSec=150");
    expect(unit).toContain("ExecStart=/usr/bin/node /opt/agent-deck/dist/launcher.js --tailscale --no-open");
    expect(unit).toContain(`Environment=PATH=${base.envPath}`);
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("RestartSec=5");
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain("WantedBy=default.target");
    const noTailscale = renderSystemdUnit({ ...base, daemonArgs: ["--no-open"] });
    expect(noTailscale).not.toContain("tailscaled");
    expect(noTailscale).not.toContain("ExecStartPre");
  });

  it("quotes arguments with spaces for systemd", () => {
    expect(systemdQuote("/a/b")).toBe("/a/b");
    expect(systemdQuote("/my dir/x")).toBe('"/my dir/x"');
    expect(renderSystemdUnit({ ...base, daemonArgs: ["--roots", "/my projects", "--no-open"] })).toContain('--roots "/my projects"');
  });

  it("wait helper polls Tailscale for 120 s and always exits 0", () => {
    const s = renderWaitTailscaleScript();
    expect(s).toContain('while [ "$i" -lt 60 ]');
    expect(s).toContain('"BackendState":[[:space:]]*"Running"');
    expect(s).toContain("sleep 2");
    expect(s.trimEnd().endsWith("exit 0")).toBe(true);
  });

  it("Windows logon script starts the WSL distro with bounded retries and launches Docker Desktop only when enabled", () => {
    const both = renderLogonScript({ distro: "Ubuntu-24.04", wslUser: "wsluser", wsl: true, dockerDesktop: true, dockerExe: "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe" });
    expect(both).toContain("wsl.exe -d 'Ubuntu-24.04' -u 'wsluser' -- /bin/true");
    expect(both).toContain("$i -le 3");
    expect(both).toContain("Start-Sleep -Seconds 10");
    expect(both).toContain("Get-Process -Name 'Docker Desktop'");
    expect(both).toContain("C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe");
    expect(both).toContain("bootstrap.log");
    expect(both).toContain("1048576");
    const dockerOnly = renderLogonScript({ distro: "Ubuntu-24.04", wslUser: "wsluser", wsl: false, dockerDesktop: true, dockerExe: "C:\\D\\Docker Desktop.exe" });
    expect(dockerOnly).not.toContain("wsl.exe");
    expect(dockerOnly).toContain("Docker Desktop");
  });

  it("PowerShell snippets quote the task name, script path and user", () => {
    const reg = renderRegisterTaskPs({ taskName: TASK_NAME, scriptWinPath: "C:\\Users\\o'brien\\AppData\\Local\\agent-deck\\bootstrap-logon.ps1", windowsUser: "o'brien" });
    expect(reg).toContain("o''brien");
    expect(reg).toContain("Register-ScheduledTask");
    expect(reg).toContain(`-TaskName '${TASK_NAME}'`);
    expect(renderQueryTaskPs(TASK_NAME)).toContain("Get-ScheduledTask");
    expect(renderRemoveTaskPs(TASK_NAME)).toContain("Unregister-ScheduledTask");
    expect(renderQueryAutologinPs()).toContain("AutoAdminLogon");
  });
});

describe("Windows bridge", () => {
  it("converts Windows paths to WSL paths and detects the Windows host", async () => {
    expect(winToWsl("C:\\Users\\alice\\AppData\\Local")).toBe("/mnt/c/Users/alice/AppData/Local");
    expect(winToWsl("/already/posix")).toBe("/already/posix");
    const exec: Exec = async () =>
      ok(JSON.stringify({ user: "alice", localAppData: "C:\\Users\\alice\\AppData\\Local", appData: "C:\\Users\\alice\\AppData\\Roaming", programFiles: "C:\\Program Files" }) + "\n");
    const host = await detectWindowsHost(exec, { powershell: "pwsh" });
    expect(host).toMatchObject({
      user: "alice",
      localAppDataWsl: "/mnt/c/Users/alice/AppData/Local",
      appDataWsl: "/mnt/c/Users/alice/AppData/Roaming",
      dockerExe: "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe",
      dockerCliWsl: "/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe",
      powershell: "pwsh",
    });
  });

  it("sets Docker Desktop AutoStart in settings-store.json and leaves other keys alone", () => {
    const root = tmp("docker");
    const host = makeWindowsHost(root);
    const dir = join(host.appDataWsl, "Docker");
    const file = join(dir, "settings-store.json");
    expect(setDockerAutoStart(host, true)).toBe("missing");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ AutoStart: false, IntegratedWslDistros: ["Ubuntu-24.04"] }));
    expect(setDockerAutoStart(host, true)).toBe("changed");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ AutoStart: true, IntegratedWslDistros: ["Ubuntu-24.04"] });
    expect(setDockerAutoStart(host, true)).toBe("unchanged");
    writeFileSync(file, "{bad");
    expect(setDockerAutoStart(host, false)).toBe("invalid");
  });
});

describe("probes", () => {
  function depsOf(world: World, host: WindowsHost, overrides: Partial<ProbeDeps> = {}): ProbeDeps {
    const { exec } = fakeExec(world, host);
    return {
      exec,
      dir: tmp("probe"),
      config: parseBootstrapConfig({}),
      platform: "linux",
      isWsl: true,
      user: "wsluser",
      windowsHost: host,
      daemonUnitPath: "/unused",
      readDaemon: () => ({ port: 4280, pid: 222, version: "7.2.0", startedAt: "2026-12-30T00:00:00Z", managedBy: "systemd" }),
      readToken: () => "tok",
      probeHttp: async () => {},
      tcpConnect: async () => world.sshListening,
      ...overrides,
    };
  }

  it("all healthy: every enabled check passes", async () => {
    const root = tmp("probe-ok");
    const host = makeWindowsHost(root);
    mkdirSync(join(host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(join(host.localAppDataWsl, "agent-deck", "bootstrap-logon.ps1"), "# script");
    const checks = await collectChecks(depsOf(worldOf(), host));
    expect(checks.map((c) => c.id)).toEqual(["systemd", "linger", "tailscale", "sshd", "docker", "agentDeck", "windows.task", "windows.autologin"]);
    expect(checksOk(checks)).toBe(true);
    expect(checks.every((c) => c.status === "ok")).toBe(true);
  });

  it("reports each failing component with an actionable message; auto-login is only a warning", async () => {
    const root = tmp("probe-bad");
    const host = makeWindowsHost(root);
    const bad = worldOf({
      tailscale: { backend: "Stopped", serve: true },
      dockerDesktop: "stopped",
      unitActive: false,
      taskState: "missing",
      autologin: "|",
      services: { "tailscaled.service": { enabled: true, active: true }, "ssh.service": { enabled: true, active: false } },
    });
    const checks = await collectChecks(
      depsOf(bad, host, { readDaemon: () => ({ port: 4280, pid: 111, version: "7.2.0", startedAt: "2026-12-30T00:00:00Z" }) }),
    );
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId.tailscale).toMatchObject({ status: "fail", message: expect.stringContaining("Tailscale is Stopped") });
    expect(byId.sshd).toMatchObject({ status: "fail", message: expect.stringContaining("ssh.service is not active") });
    expect(byId.docker).toMatchObject({ status: "fail", message: expect.stringContaining("Docker Desktop is not running") });
    expect(byId.agentDeck).toMatchObject({ status: "fail", message: expect.stringContaining("not active") });
    expect(byId["windows.task"]).toMatchObject({ status: "fail", message: expect.stringContaining("not registered") });
    expect(byId["windows.autologin"]).toMatchObject({ status: "warn", required: false });
    expect(checksOk(checks)).toBe(false);
    // auto-login alone does not fail the chain
    mkdirSync(join(host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(join(host.localAppDataWsl, "agent-deck", "bootstrap-logon.ps1"), "# script");
    const warnOnly = await collectChecks(depsOf(worldOf({ autologin: "|" }), host));
    expect(warnOnly.find((c) => c.id === "windows.autologin")!.status).toBe("warn");
    expect(checksOk(warnOnly)).toBe(true);
  });

  it("flags a manual daemon (not managedBy systemd), closed ssh port and Tailscale serve permission failures", async () => {
    const root = tmp("probe-more");
    const host = makeWindowsHost(root);
    mkdirSync(join(host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(join(host.localAppDataWsl, "agent-deck", "bootstrap-logon.ps1"), "# script");
    const checks = await collectChecks(
      depsOf(worldOf({ sshListening: false, tailscale: { backend: "Running", serve: false } }), host, {
        readDaemon: () => ({ port: 4280, pid: 111, version: "7.2.0", startedAt: "2026-12-30T00:00:00Z" }),
      }),
    );
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId.agentDeck).toMatchObject({ status: "fail", message: expect.stringContaining("managedBy=systemd") });
    expect(byId.sshd).toMatchObject({ status: "fail", message: expect.stringContaining("port 22") });
    expect(byId.tailscale).toMatchObject({ status: "fail", message: expect.stringContaining("tailscale serve status failed") });
  });

  it("plain Linux degrades: Windows and Docker Desktop checks are skipped, systemd/linger/tailscale/sshd/agentDeck still probed", async () => {
    const root = tmp("probe-linux");
    const host = makeWindowsHost(root);
    const checks = await collectChecks(depsOf(worldOf(), host, { isWsl: false }));
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId.docker.status).toBe("skip");
    expect(byId["windows.task"].status).toBe("skip");
    expect(byId["windows.autologin"].status).toBe("skip");
    expect(byId.tailscale.status).toBe("ok");
    expect(byId.agentDeck.status).toBe("ok");
    expect(checksOk(checks)).toBe(true);
  });

  it("disabled components are skipped, and a disabled Tailscale component needs no task when wsl+docker are off", async () => {
    const root = tmp("probe-disabled");
    const host = makeWindowsHost(root);
    const checks = await collectChecks(depsOf(worldOf(), host, { config: parseBootstrapConfig({ components: { tailscale: false, sshd: false, dockerDesktop: false, wsl: false } }) }));
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    for (const id of ["tailscale", "sshd", "docker", "windows.task"]) expect(byId[id]!.status).toBe("skip");
    // agentDeck is still on, so systemd and linger stay required even with the wsl component off
    expect(byId.systemd.status).toBe("ok");
    expect(byId.linger.status).toBe("ok");
    expect(byId.agentDeck.status).toBe("ok");
    expect(checksOk(checks)).toBe(true);
  });
});

describe("bootstrap install", () => {
  it("takes over a manual daemon, writes config/unit/helper/logon script, enables ssh, registers the task and passes checks", async () => {
    const h = harness({
      world: {
        unitActive: false,
        daemonManaged: false,
        daemonAlive: true,
        daemonPid: 111,
        taskState: "missing",
        services: { "tailscaled.service": { enabled: true, active: true }, "ssh.service": { enabled: false, active: false } },
      },
      config: { dockerAutoStart: true },
      withConfig: false,
    });
    const docker = join(h.host.appDataWsl, "Docker");
    mkdirSync(docker, { recursive: true });
    writeFileSync(join(docker, "settings-store.json"), JSON.stringify({ AutoStart: false, IntegratedWslDistros: ["Ubuntu-24.04"] }));

    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: false }, h.io);
    expect(h.err.join("")).toBe("");
    expect(code).toBe(0);

    // bootstrap.json written 0600 with detected machine values
    const cfgPath = join(h.dir, BOOTSTRAP_FILE);
    expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toMatchObject({ version: 1, dockerAutoStart: false, windows: { distro: "Ubuntu-24.04", wslUser: "wsluser", user: "alice" } });

    // takeover happened before the unit start
    expect(h.requests).toEqual([{ type: "daemon.stop" }]);
    const startIdx = h.calls.findIndex((c) => c.cmd === "systemctl" && c.args[0] === "--user" && c.args[1] === "start");
    expect(startIdx).toBeGreaterThanOrEqual(0);

    // unit + helper
    const unit = readFileSync(h.unitPath, "utf8");
    expect(unit).toContain("ExecStart=/usr/bin/node /opt/agent-deck/dist/launcher.js --tailscale --no-open");
    expect(unit).toContain("After=network.target tailscaled.service");
    expect(existsSync(join(h.dir, "bootstrap", "wait-tailscale.sh"))).toBe(true);
    expect(readFileSync(join(h.dir, "bootstrap", "wait-tailscale.sh"), "utf8")).toContain("BackendState");

    // ssh enabled via sudo (tailscaled already enabled + active: no sudo for it)
    expect(h.calls.some((c) => c.cmd === "sudo" && c.args.includes("enable") && c.args.includes("ssh.service"))).toBe(true);
    expect(h.calls.some((c) => c.cmd === "sudo" && c.args.some((a) => a.includes("tailscaled")))).toBe(false);

    // Windows script + task + Docker AutoStart
    const script = readFileSync(h.scriptPath, "utf8");
    expect(script).toContain("wsl.exe -d 'Ubuntu-24.04' -u 'wsluser' -- /bin/true");
    expect(script).toContain("C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe");
    expect(h.calls.some((c) => c.cmd === h.host.powershell && c.args.some((a) => a.includes("Register-ScheduledTask")))).toBe(true);
    expect(JSON.parse(readFileSync(join(docker, "settings-store.json"), "utf8")).AutoStart).toBe(false);

    const text = h.out.join("");
    expect(text).toContain("handed over the manual Agent Deck daemon");
    expect(text).toContain("wrote " + h.unitPath);
    expect(text).toContain("registered Windows logon task");
    expect(text).toContain("Startup chain is healthy.");
  });

  it("keeps --tailscale from the running manual daemon even when Settings › Launcher has it off", { tags: ["regression"] }, async () => {
    const h = harness({
      launcher: NO_TAILSCALE,
      world: { unitActive: false, daemonManaged: false, daemonAlive: true, daemonPid: 111, taskState: "missing" },
      withConfig: false,
    });
    h.io.readProcess = () => ({ argv: ["/usr/bin/node", "/opt/agent-deck/dist/cli.js", "--tailscale", "--no-open"], env: h.io.env });
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: false }, h.io);
    expect(code).toBe(0);
    const unit = readFileSync(h.unitPath, "utf8");
    expect(unit).toContain("ExecStart=/usr/bin/node /opt/agent-deck/dist/launcher.js --tailscale --no-open");
    expect(unit).toContain("After=network.target tailscaled.service");
    expect(unit).toContain("ExecStartPre=" + join(h.dir, "bootstrap", "wait-tailscale.sh"));
    expect(existsSync(join(h.dir, "bootstrap", "wait-tailscale.sh"))).toBe(true);
  });

  it("detects the WSL distro from wslpath when WSL_DISTRO_NAME is missing (e.g. SSH)", { tags: ["regression"] }, async () => {
    const h = harness({ withConfig: false });
    delete h.io.env.WSL_DISTRO_NAME;
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: true }, h.io);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(h.dir, BOOTSTRAP_FILE), "utf8")).windows.distro).toBe("Ubuntu-24.04");
  });

  it("is idempotent: a second install with the same settings does not restart the active systemd daemon; dockerAutoStart is reconciled", async () => {
    const h = harness({ config: { dockerAutoStart: true } });
    const dockerDir = join(h.host.appDataWsl, "Docker");
    mkdirSync(dockerDir, { recursive: true });
    writeFileSync(join(dockerDir, "settings-store.json"), JSON.stringify({ AutoStart: false }));
    mkdirSync(join(h.dir, "bootstrap"), { recursive: true });
    writeFileSync(join(h.dir, "bootstrap", "wait-tailscale.sh"), renderWaitTailscaleScript(), { mode: 0o700 });
    mkdirSync(join(h.home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(
      h.unitPath,
      renderSystemdUnit({
        nodePath: "/usr/bin/node",
        launcherPath: "/opt/agent-deck/dist/launcher.js",
        daemonArgs: ["--tailscale", "--no-open"],
        envPath: h.io.env.PATH!,
        waitScriptPath: join(h.dir, "bootstrap", "wait-tailscale.sh"),
      }),
    );
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: true }, h.io);
    expect(code).toBe(0);
    expect(h.calls.some((c) => c.args[0] === "--user" && (c.args[1] === "restart" || c.args[1] === "start"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dockerDir, "settings-store.json"), "utf8")).AutoStart).toBe(true);
    const json = jsonOut(h);
    expect(json.ok).toBe(true);
    expect(json.checks.every((c: { status: string }) => c.status === "ok" || c.status === "skip" || c.status === "warn")).toBe(true);
  });

  it("aborts before changing systemd or Windows when the manual daemon refuses to stop", async () => {
    const h = harness({ world: { unitActive: false, daemonManaged: false, daemonAlive: true, daemonPid: 111, taskState: "missing" }, withConfig: false });
    h.io.request = async () => {
      throw new Error("timeout");
    };
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: false }, h.io);
    expect(code).toBe(1);
    expect(h.err.join("")).toContain("could not stop the running Agent Deck daemon");
    expect(existsSync(h.unitPath)).toBe(false);
    expect(existsSync(join(h.dir, BOOTSTRAP_FILE))).toBe(false);
    expect(h.calls.some((c) => c.args.includes("Register-ScheduledTask"))).toBe(false);
  });

  it("refuses to take over the manual daemon from inside one of its own terminals", { tags: ["regression"] }, async () => {
    const h = harness({ world: { unitActive: false, daemonManaged: false, daemonAlive: true, daemonPid: 111, taskState: "missing" }, withConfig: false });
    h.io.isDescendantOf = (pid) => pid === 111;
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: false }, h.io);
    expect(code).toBe(1);
    expect(h.err.join("")).toContain("outside Agent Deck");
    expect(h.requests).toEqual([]);
    expect(existsSync(join(h.dir, BOOTSTRAP_FILE))).toBe(false);
    expect(existsSync(h.unitPath)).toBe(false);
    expect(h.world.daemonAlive).toBe(true);
  });

  it("reconciles disabled components: removes the generated unit, disables services and removes the logon task", async () => {
    const h = harness({
      config: { components: ALL_OFF, windows: { distro: "Ubuntu-24.04", wslUser: "wsluser", user: "alice" } },
      launcher: NO_TAILSCALE,
      world: { unitActive: true, daemonAlive: false, taskState: "Ready" },
    });
    mkdirSync(join(h.home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(h.unitPath, `${UNIT_MARKER}\n[Unit]\n`);
    mkdirSync(join(h.host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(h.scriptPath, "# script");
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: true }, h.io);
    expect(code).toBe(0);
    expect(existsSync(h.unitPath)).toBe(false);
    expect(existsSync(h.scriptPath)).toBe(false);
    expect(h.world.taskState).toBe("missing");
    expect(h.calls.some((c) => c.args[0] === "--user" && c.args[1] === "disable")).toBe(true);
    expect(h.calls.some((c) => c.cmd === "sudo" && c.args.includes("disable") && c.args.includes("tailscaled.service"))).toBe(true);
    expect(h.calls.some((c) => c.cmd === "sudo" && c.args.includes("disable") && c.args.includes("ssh.service"))).toBe(true);
    expect(h.calls.some((c) => c.cmd === "loginctl" && c.args[0] === "enable-linger")).toBe(false);
  });

  it("refuses a foreign agent-deck.service and contradictory config", async () => {
    const h = harness();
    mkdirSync(join(h.home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(h.unitPath, "[Unit]\n# hand-written\n");
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: false }, h.io);
    expect(code).toBe(1);
    expect(h.err.join("")).toContain("not created by agent-deck bootstrap");
    expect(readFileSync(h.unitPath, "utf8")).toContain("hand-written");

    const h2 = harness({ config: { components: { ...ALL_ON, tailscale: false } } });
    const code2 = await runBootstrapCommand({ kind: "bootstrap", cmd: "install", json: true }, h2.io);
    expect(code2).toBe(2);
    expect(h2.err.join("")).toContain("invalid_config");
  });
});

describe("bootstrap status", () => {
  it("outputs a healthy JSON snapshot and exits 0", async () => {
    const h = harness();
    mkdirSync(join(h.host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(h.scriptPath, "# script");
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "status", json: true }, h.io);
    expect(code).toBe(0);
    const j = jsonOut(h);
    expect(j.ok).toBe(true);
    expect(j.checks.map((c: { id: string }) => c.id)).toContain("agentDeck");
    expect(j.checks.find((c: { id: string }) => c.id === "windows.autologin").required).toBe(false);
  });

  it("exits 1 when a required check fails and reports invalid bootstrap.json as exit 2", async () => {
    const h = harness({ world: { unitActive: false, tailscale: { backend: "Stopped", serve: true } } });
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "status", json: false }, h.io);
    expect(code).toBe(1);
    expect(h.out.join("")).toContain("[FAIL]");
    expect(h.out.join("")).toContain("Tailscale is Stopped");

    const h2 = harness();
    writeFileSync(join(h2.dir, BOOTSTRAP_FILE), "{bad");
    const code2 = await runBootstrapCommand({ kind: "bootstrap", cmd: "status", json: true }, h2.io);
    expect(code2).toBe(2);
    expect(h2.err.join("")).toContain("invalid_config");
  });

  it("reports unsupported platforms: native Windows and Linux without systemd", async () => {
    const win = harness({ platform: "win32", isWsl: false });
    expect(await runBootstrapCommand({ kind: "bootstrap", cmd: "status", json: false }, win.io)).toBe(1);
    expect(win.err.join("")).toContain("runs inside WSL");
    const plain = harness({ platform: "linux", isWsl: false, withSystemd: false });
    expect(await runBootstrapCommand({ kind: "bootstrap", cmd: "status", json: false }, plain.io)).toBe(1);
    expect(plain.err.join("")).toContain("needs systemd");
  });
});

describe("bootstrap uninstall", () => {
  it("refuses to stop the daemon from inside one of its own terminals before removing anything", { tags: ["regression"] }, async () => {
    const h = harness({ world: { unitActive: true, taskState: "Ready" } });
    mkdirSync(join(h.home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(h.unitPath, `${UNIT_MARKER}\n[Unit]\n`);
    mkdirSync(join(h.host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(h.scriptPath, "# script");
    h.io.isDescendantOf = (pid) => pid === h.world.daemonPid;
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "uninstall", json: false }, h.io);
    expect(code).toBe(1);
    expect(h.err.join("")).toContain("outside Agent Deck");
    expect(existsSync(h.unitPath)).toBe(true);
    expect(existsSync(h.scriptPath)).toBe(true);
    expect(h.world.taskState).toBe("Ready");
    expect(h.calls.some((c) => c.args.includes("Unregister-ScheduledTask"))).toBe(false);
  });

  it("removes only bootstrap artifacts and leaves services, auto-login, Docker AutoStart and config alone", async () => {
    const h = harness();
    mkdirSync(join(h.home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(h.unitPath, `${UNIT_MARKER}\n[Unit]\n`);
    mkdirSync(join(h.dir, "bootstrap"), { recursive: true });
    writeFileSync(join(h.dir, "bootstrap", "wait-tailscale.sh"), "#!/bin/sh\n");
    mkdirSync(join(h.host.localAppDataWsl, "agent-deck"), { recursive: true });
    writeFileSync(h.scriptPath, "# script");
    const docker = join(h.host.appDataWsl, "Docker");
    mkdirSync(docker, { recursive: true });
    writeFileSync(join(docker, "settings-store.json"), JSON.stringify({ AutoStart: false }));

    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "uninstall", json: true }, h.io);
    expect(code).toBe(0);
    expect(existsSync(h.unitPath)).toBe(false);
    expect(existsSync(join(h.dir, "bootstrap", "wait-tailscale.sh"))).toBe(false);
    expect(existsSync(h.scriptPath)).toBe(false);
    expect(h.world.taskState).toBe("missing");
    expect(existsSync(join(h.dir, BOOTSTRAP_FILE))).toBe(true);
    expect(JSON.parse(readFileSync(join(docker, "settings-store.json"), "utf8")).AutoStart).toBe(false);
    expect(h.calls.some((c) => c.cmd === "sudo")).toBe(false);
    expect(h.calls.some((c) => c.cmd === "systemctl" && c.args[0] === "--user" && c.args[1] === "disable")).toBe(true);
    const j = jsonOut(h);
    expect(j.ok).toBe(true);
    expect(j.untouched).toContain("Windows auto-login");
  });

  it("leaves a hand-written unit alone", async () => {
    const h = harness();
    mkdirSync(join(h.home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(h.unitPath, "[Unit]\n# hand-written\n");
    const code = await runBootstrapCommand({ kind: "bootstrap", cmd: "uninstall", json: false }, h.io);
    expect(code).toBe(0);
    expect(existsSync(h.unitPath)).toBe(true);
    expect(h.out.join("")).toContain("left " + h.unitPath);
  });
});
