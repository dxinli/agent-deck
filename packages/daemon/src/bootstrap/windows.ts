// The Windows side, reached from WSL through interop: detect the Windows account/folders, write the logon script,
// register/query/remove the per-user logon task, read AutoAdminLogon and toggle Docker Desktop's AutoStart setting.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TASK_NAME, LOGON_SCRIPT_NAME, renderDetectWindowsPs, renderQueryAutologinPs, renderQueryTaskPs, renderRegisterTaskPs, renderRemoveTaskPs } from "./artifacts.ts";
import { execError, type Exec, type ExecResult } from "./exec.ts";

export type WindowsHost = {
  /** Windows account name (`$env:USERNAME`). */
  user: string;
  /** Windows paths (`C:\Users\...`). */
  localAppData: string;
  appData: string;
  programFiles: string;
  /** The same folders as paths inside WSL (`/mnt/c/Users/...`). */
  localAppDataWsl: string;
  appDataWsl: string;
  /** `...\Docker\Docker\Docker Desktop.exe` (Windows path, for the logon script). */
  dockerExe: string;
  /** Windows docker CLI as a WSL path (`.../resources/bin/docker.exe`), for `docker desktop status`. */
  dockerCliWsl: string;
  /** The PowerShell executable WSL calls (absolute /mnt path when it exists, else `powershell.exe`). */
  powershell: string;
};

export const WINDOWS_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

const psArgs = (command: string) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command];

/** `C:\Users\y\AppData\Local` -> `/mnt/c/Users/y/AppData/Local`; a path already POSIX stays as is. */
export function winToWsl(path: string): string {
  if (path.startsWith("/")) return path;
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(path);
  if (!m) return path;
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`;
}

export const windowsJoin = (base: string, ...parts: string[]) => [base.replace(/[\\/]+$/, ""), ...parts].join("\\");

/** Detects the Windows account and folders through one PowerShell call (requires interop). */
export async function detectWindowsHost(exec: Exec, o: { powershell?: string; env?: NodeJS.ProcessEnv } = {}): Promise<WindowsHost> {
  const powershell = o.powershell ?? (existsSync(WINDOWS_POWERSHELL) ? WINDOWS_POWERSHELL : "powershell.exe");
  const r = await exec(powershell, psArgs(renderDetectWindowsPs()), { timeoutMs: 15_000 });
  const out = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  if (r.code !== 0 || !out) throw new Error(`PowerShell detection failed (${execError(r)}); is Windows interop enabled?`);
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(out) as Record<string, unknown>;
  } catch {
    throw new Error(`PowerShell detection returned unexpected output: ${out.slice(0, 200)}`);
  }
  const str = (k: string) => (typeof j[k] === "string" ? (j[k] as string) : "");
  const user = str("user");
  const localAppData = str("localAppData");
  const appData = str("appData");
  const programFiles = str("programFiles");
  if (!user || !localAppData || !appData || !programFiles) throw new Error("PowerShell detection did not return user, localAppData, appData and programFiles");
  return {
    user,
    localAppData,
    appData,
    programFiles,
    localAppDataWsl: winToWsl(localAppData),
    appDataWsl: winToWsl(appData),
    dockerExe: windowsJoin(programFiles, "Docker", "Docker", "Docker Desktop.exe"),
    dockerCliWsl: winToWsl(windowsJoin(programFiles, "Docker", "Docker", "resources", "bin", "docker.exe")),
    powershell,
  };
}

export async function psRun(exec: Exec, host: WindowsHost, command: string, timeoutMs = 30_000, inherit = false): Promise<ExecResult> {
  return exec(host.powershell, psArgs(command), { timeoutMs, inherit });
}

/** Where the generated Windows logon script lives (Windows path for the task argument, WSL path for writing). */
export function logonScriptPaths(host: WindowsHost, name = LOGON_SCRIPT_NAME) {
  return { win: windowsJoin(host.localAppData, "agent-deck", name), wsl: join(host.localAppDataWsl, "agent-deck", name) };
}

export async function writeLogonScript(host: WindowsHost, content: string): Promise<string> {
  const p = logonScriptPaths(host);
  mkdirSync(dirname(p.wsl), { recursive: true });
  writeFileSync(p.wsl, content, { mode: 0o644 });
  return p.win;
}

export async function queryTask(exec: Exec, host: WindowsHost, taskName = TASK_NAME): Promise<{ exists: boolean; enabled: boolean; state: string }> {
  const r = await psRun(exec, host, renderQueryTaskPs(taskName));
  const out = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  if (r.code !== 0) throw new Error(`querying task ${taskName} failed: ${execError(r)}`);
  if (!out || out === "missing") return { exists: false, enabled: false, state: "missing" };
  return { exists: true, enabled: out !== "Disabled", state: out };
}

export async function registerTask(exec: Exec, host: WindowsHost, o: { taskName?: string; scriptWinPath: string; windowsUser: string }) {
  const taskName = o.taskName ?? TASK_NAME;
  const r = await psRun(exec, host, renderRegisterTaskPs({ taskName, scriptWinPath: o.scriptWinPath, windowsUser: o.windowsUser }), 30_000);
  if (r.code !== 0 || /registered/i.test(r.stdout) === false) throw new Error(`registering task ${taskName} failed: ${execError(r)}`);
}

export async function removeTask(exec: Exec, host: WindowsHost, taskName = TASK_NAME): Promise<boolean> {
  const r = await psRun(exec, host, renderRemoveTaskPs(taskName));
  if (r.code !== 0) throw new Error(`removing task ${taskName} failed: ${execError(r)}`);
  return /removed/i.test(r.stdout);
}

export type AutologinState = { state: "missing" | "off" | "on" | "other-user"; user: string };

/** Reads Winlogon's AutoAdminLogon / DefaultUserName (read-only, no admin). */
export async function queryAutologin(exec: Exec, host: WindowsHost): Promise<AutologinState> {
  const r = await psRun(exec, host, renderQueryAutologinPs());
  if (r.code !== 0) throw new Error(`reading AutoAdminLogon failed: ${execError(r)}`);
  const out = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  if (!out || out === "missing") return { state: "missing", user: "" };
  const [flag = "", user = ""] = out.split("|");
  if (flag !== "1") return { state: "off", user };
  if (user.toLowerCase() !== host.user.toLowerCase()) return { state: "other-user", user };
  return { state: "on", user };
}

/** `%APPDATA%\Docker\settings-store.json` as a WSL path. */
export const dockerSettingsPath = (host: WindowsHost) => join(host.appDataWsl, "Docker", "settings-store.json");

/** Sets Docker Desktop's `AutoStart` flag in its settings store; absent file or invalid JSON is reported, never created. */
export function setDockerAutoStart(host: WindowsHost, value: boolean): "changed" | "unchanged" | "missing" | "invalid" {
  const file = dockerSettingsPath(host);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "invalid";
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const settings = raw as Record<string, unknown>;
  if (settings.AutoStart === value) return "unchanged";
  settings.AutoStart = value;
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return "changed";
}

/** Reads Docker Desktop's current `AutoStart` flag (`undefined` when the settings file is absent or invalid). */
export function readDockerAutoStart(host: WindowsHost): boolean | undefined {
  try {
    const j = JSON.parse(readFileSync(dockerSettingsPath(host), "utf8")) as Record<string, unknown>;
    return typeof j?.AutoStart === "boolean" ? j.AutoStart : undefined;
  } catch {
    return undefined;
  }
}
