// Generated artifacts of the startup chain: the systemd user unit (and its Tailscale wait helper), the Windows logon
// script and the small PowerShell snippets that register/query the per-user logon task and read AutoAdminLogon.
// Pure renderers: no filesystem or process access, so tests assert the exact text.
import { UNIT_MARKER } from "./config.ts";

export const UNIT_NAME = "agent-deck.service";
export const TASK_NAME = "AgentDeckBootstrap";
export const LOGON_SCRIPT_NAME = "bootstrap-logon.ps1";
export const WAIT_SCRIPT_NAME = "wait-tailscale.sh";
export const TAILSCALE_WAIT_SECONDS = 120;
export const WSL_START_ATTEMPTS = 3;
export const WSL_START_RETRY_SECONDS = 10;
export const LOG_ROTATE_BYTES = 1024 * 1024;

/** A systemd ExecStart/Environment token: bare when safe, else double-quoted with backslash and quote escaped. */
export function systemdQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A PowerShell single-quoted literal (a quote is doubled). */
export const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** `~/.config/systemd/user/agent-deck.service`. `tailscale`: the daemon uses --tailscale, so it waits for tailscaled to be Running. */
export function renderSystemdUnit(o: { nodePath: string; launcherPath: string; daemonArgs: string[]; envPath: string; waitScriptPath: string }): string {
  const tailscale = o.daemonArgs.includes("--tailscale");
  const unit = [
    UNIT_MARKER,
    "[Unit]",
    "Description=agent-deck daemon",
    ...(tailscale ? ["After=network.target tailscaled.service", "Wants=tailscaled.service"] : ["After=network.target"]),
    "",
    "[Service]",
    "Type=simple",
    // The daemon exits 2 when --tailscale preflight fails (e.g. tailscaled not Running yet): wait boundedly first, then Restart retries.
    ...(tailscale ? [`ExecStartPre=${systemdQuote(o.waitScriptPath)}`, "TimeoutStartSec=150"] : []),
    `ExecStart=${[o.nodePath, o.launcherPath, ...o.daemonArgs].map(systemdQuote).join(" ")}`,
    `Environment=${systemdQuote(`PATH=${o.envPath}`)}`,
    "Restart=on-failure",
    "RestartSec=5",
    // Signal only the daemon: the tmux server is detached and must outlive it; the daemon closes its own Attach PTYs.
    "KillMode=process",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return unit.join("\n");
}

/** Bounded wait for Tailscale's backend: up to TAILSCALE_WAIT_SECONDS with 2 s polls, always exits 0 (the daemon decides). */
export function renderWaitTailscaleScript(): string {
  const polls = Math.ceil(TAILSCALE_WAIT_SECONDS / 2);
  return [
    "#!/bin/sh",
    `# ${UNIT_MARKER.slice(2)}`,
    `# Waits up to ${TAILSCALE_WAIT_SECONDS} s for Tailscale to be Running; always exits 0 (the daemon fails and systemd retries).`,
    "i=0",
    `while [ "$i" -lt ${polls} ]; do`,
    '  if tailscale status --json 2>/dev/null | grep -q \'"BackendState":[[:space:]]*"Running"\'; then',
    "    exit 0",
    "  fi",
    "  i=$((i + 1))",
    "  sleep 2",
    "done",
    "exit 0",
    "",
  ].join("\n");
}

/** The Windows logon script: start the WSL distro (bounded retries) and launch Docker Desktop when it is not running. */
export function renderLogonScript(o: { distro: string; wslUser: string; wsl: boolean; dockerDesktop: boolean; dockerExe: string }): string {
  const lines = [
    `# ${UNIT_MARKER.slice(2)}`,
    "$ErrorActionPreference = 'Continue'",
    "$logDir = Join-Path $env:LOCALAPPDATA 'agent-deck'",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$log = Join-Path $logDir 'bootstrap.log'",
    `if ((Test-Path $log) -and ((Get-Item $log).Length -gt ${LOG_ROTATE_BYTES})) { Move-Item -Force $log ($log + '.1') }`,
    "function Write-Log([string]$message) { Add-Content -Path $log -Value (('{0} {1}' -f (Get-Date).ToString('o'), $message)) }",
    "Write-Log 'bootstrap logon start'",
  ];
  if (o.wsl) {
    lines.push(
      "# 1) Start the WSL distro; systemd with linger then starts the enabled units.",
      "$started = $false",
      `for ($i = 1; $i -le ${WSL_START_ATTEMPTS} -and -not $started; $i++) {`,
      `  $out = & wsl.exe -d ${psQuote(o.distro)} -u ${psQuote(o.wslUser)} -- /bin/true 2>&1`,
      "  if ($LASTEXITCODE -eq 0) { $started = $true; Write-Log 'wsl start: ok' }",
      `  else { Write-Log ('wsl start failed (exit {0}, attempt {1}): {2}' -f $LASTEXITCODE, $i, ($out -join ' ')); if ($i -lt ${WSL_START_ATTEMPTS}) { Start-Sleep -Seconds ${WSL_START_RETRY_SECONDS} } }`,
      "}",
      `if (-not $started) { Write-Log 'wsl start: gave up after ${WSL_START_ATTEMPTS} attempts' }`,
    );
  }
  if (o.dockerDesktop) {
    lines.push(
      "# 2) Launch Docker Desktop when it is not running.",
      `$docker = ${psQuote(o.dockerExe)}`,
      "if (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue) { Write-Log 'Docker Desktop: already running' }",
      "elseif (Test-Path -LiteralPath $docker) { Start-Process -FilePath $docker; Write-Log 'Docker Desktop: launched' }",
      "else { Write-Log ('Docker Desktop: not found at ' + $docker) }",
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** PowerShell command (passed to -Command) that registers or replaces the per-user logon task. */
export function renderRegisterTaskPs(o: { taskName: string; scriptWinPath: string; windowsUser: string }): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f ${psQuote(o.scriptWinPath)})`,
    `$trigger = New-ScheduledTaskTrigger -AtLogOn -User ${psQuote(o.windowsUser)}`,
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable",
    `Register-ScheduledTask -TaskName ${psQuote(o.taskName)} -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
    `Write-Output 'registered'`,
  ].join("; ");
}

/** PowerShell command that prints the task state (`missing` when absent, else Ready/Running/Disabled). */
export function renderQueryTaskPs(taskName: string): string {
  return [
    `$t = Get-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction SilentlyContinue | Select-Object -First 1`,
    "if ($null -eq $t) { Write-Output 'missing' } else { Write-Output ([string]$t.State) }",
  ].join("; ");
}

/** PowerShell command that unregisters the task when present. */
export function renderRemoveTaskPs(taskName: string): string {
  return [
    `$t = Get-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `if ($null -ne $t) { Unregister-ScheduledTask -TaskName ${psQuote(taskName)} -Confirm:$false; Write-Output 'removed' } else { Write-Output 'missing' }`,
  ].join("; ");
}

/** PowerShell command that prints `AutoAdminLogon|DefaultUserName` from Winlogon (or `missing`). */
export function renderQueryAutologinPs(): string {
  return [
    "$p = Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue",
    "if ($null -eq $p) { Write-Output 'missing' } else { Write-Output ('{0}|{1}' -f [string]$p.AutoAdminLogon, [string]$p.DefaultUserName) }",
  ].join("; ");
}

/** PowerShell command that prints the Windows account and folders as one JSON line. */
export function renderDetectWindowsPs(): string {
  return "[pscustomobject]@{ user = $env:USERNAME; localAppData = [Environment]::GetFolderPath('LocalApplicationData'); appData = [Environment]::GetFolderPath('ApplicationData'); programFiles = $env:ProgramFiles } | ConvertTo-Json -Compress";
}
