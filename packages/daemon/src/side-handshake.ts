// Side handshake and candidate discovery (ADR-0046): settings-only, strictly read-only.
// Connectivity (SSH BatchMode / docker exec / wsl), whether an agent-deck already runs there (HUB_PROBE) and an irreversible
// machine fingerprint (platform, hostname, stable machine id; hashed where it is read and compared with the Hub's own) for
// Self filtering. Candidates sharing a fingerprint are merged; handshake failures and Self are dropped.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import type { DockerState, MachinePlatform, SideCandidate, SideCandidateAlias } from "@agent-deck/protocol";
import { HUB_PROBE, parseHubProbe, type HubProbe } from "./hub-probe.ts";
import { mapLimit } from "./map-limit.ts";
import type { SideTarget } from "./sides.ts";
import { kindOf, nameOf, sideTarget, type SideKindName } from "./side-kinds.ts";

/** Runs one read-only probe command; never rejects (test seam, same shape as docker-side.ts Exec). */
export type ProbeExec = (cmd: string, args: string[], timeoutMs?: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const defaultExec: ProbeExec = (cmd, args, timeoutMs = 30_000) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as unknown as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (err && code === null ? err.message : "") });
    });
  });

const PLATFORMS = new Set<MachinePlatform>(["linux", "darwin", "win32", "other"]);
const platformOf = (p: string): MachinePlatform => (p === "linux" ? "linux" : p === "darwin" ? "darwin" : p === "win32" ? "win32" : "other");

/** `v` as one single-quoted POSIX shell word (same rule as sides.ts shq; no import cycle with sides.ts). */
const shq = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;

/**
 * POSIX sh probe for one Side candidate. Reads only: uname, hostname, `/etc/machine-id` (or `/var/lib/dbus/machine-id`, or macOS
 * IOPlatformUUID) and daemon.json via HUB_PROBE. The machine id is hashed on that machine; only the digest, platform and hostname
 * cross the wire. Nothing is installed, started, copied or written (no temp files, no login profile).
 */
export const HANDSHAKE_SCRIPT = [
  "emit() { printf 'AGENT_DECK_HANDSHAKE %s=%s\\n' \"$1\" \"$2\"; }",
  "pf=other; case \"$(uname -s 2>/dev/null)\" in Linux) pf=linux;; Darwin) pf=darwin;; MINGW*|MSYS*|CYGWIN*) pf=win32;; esac",
  "h=$(hostname 2>/dev/null || uname -n 2>/dev/null || printf '%s' unknown)",
  "mid=",
  "[ -r /etc/machine-id ] && mid=$(tr -d '\\n\\r' < /etc/machine-id 2>/dev/null)",
  "[ -z \"$mid\" ] && [ -r /var/lib/dbus/machine-id ] && mid=$(tr -d '\\n\\r' < /var/lib/dbus/machine-id 2>/dev/null)",
  "[ -z \"$mid\" ] && [ \"$pf\" = darwin ] && mid=$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | sed -n 's/.*\"IOPlatformUUID\" = \"\\([^\"]*\\)\".*/\\1/p' | head -n 1)",
  "raw=$(printf '%s\\n%s\\n%s' \"$pf\" \"$h\" \"$mid\")",
  "if command -v sha256sum >/dev/null 2>&1; then fp=$(printf '%s' \"$raw\" | sha256sum | cut -d' ' -f1)",
  "elif command -v shasum >/dev/null 2>&1; then fp=$(printf '%s' \"$raw\" | shasum -a 256 | cut -d' ' -f1)",
  "elif command -v openssl >/dev/null 2>&1; then fp=$(printf '%s' \"$raw\" | openssl dgst -sha256 | sed 's/^.* //')",
  "else fp=none; fi",
  "emit platform \"$pf\"; emit hostname \"$h\"; emit fingerprint \"$fp\"",
  HUB_PROBE,
  "true",
].join("\n");

/** The identity parts that make up the machine fingerprint; the raw machine id never leaves the machine. */
export type MachineIdentity = { platform: MachinePlatform; hostname: string; machineId: string };
export type IdentityDeps = {
  platform?: string;
  hostname?: string;
  /** Test seam: reads one of the stable machine-id files. */
  readFile?: (path: string) => string | undefined;
  exec?: ProbeExec;
};

const defaultReadFile = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** Stable identity of this machine (Linux `/etc/machine-id`, macOS IOPlatformUUID, Windows MachineGuid). */
export async function localMachineIdentity(o: IdentityDeps = {}): Promise<MachineIdentity> {
  const platform = platformOf(o.platform ?? process.platform);
  const hostname = o.hostname ?? osHostname();
  let machineId = "";
  const exec = o.exec ?? defaultExec;
  if (platform === "linux") {
    const read = o.readFile ?? defaultReadFile;
    machineId = (read("/etc/machine-id") ?? read("/var/lib/dbus/machine-id") ?? "").trim();
  } else if (platform === "darwin") {
    const r = await exec("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], 5_000).catch(() => undefined);
    machineId = /"IOPlatformUUID"\s*=\s*"([^"]*)"/.exec(r?.stdout ?? "")?.[1] ?? "";
  } else if (platform === "win32") {
    const r = await exec("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], 5_000).catch(() => undefined);
    machineId = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(r?.stdout ?? "")?.[1] ?? "";
  }
  return { platform, hostname, machineId };
}

/** Irreversible machine fingerprint digest (ADR-0046). Canonical input matches HANDSHAKE_SCRIPT exactly: `platform\nhostname\nmachineId`. */
export const fingerprintOf = (id: MachineIdentity): string => createHash("sha256").update(`${id.platform}\n${id.hostname}\n${id.machineId}`).digest("hex");

/** Fingerprint of this Hub (`local`) for Self filtering. */
export async function localFingerprint(o: IdentityDeps = {}): Promise<string> {
  return fingerprintOf(await localMachineIdentity(o));
}

/** Result of one candidate's read-only handshake. */
export type SideHandshakeResult = {
  fingerprint: string;
  platform: MachinePlatform;
  hostname: string;
  /** The agent-deck already running there, if any (it need not be schema-compatible with this Hub). */
  agentDeck?: HubProbe;
};

/** Parses a handshake probe's output (other lines, such as shell noise, are ignored). An invalid fingerprint (none, non-hex) is a failed handshake. */
export function parseHandshake(out: string): SideHandshakeResult | undefined {
  const kv = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^AGENT_DECK_HANDSHAKE ([a-z]+)=(.*)$/.exec(line.trim());
    if (m) kv.set(m[1]!, m[2]!);
  }
  const platform = kv.get("platform");
  if (!platform || !PLATFORMS.has(platform as MachinePlatform)) return undefined;
  const hostname = kv.get("hostname") ?? "";
  if (!/^[^\s\x00-\x1f\x7f]{1,255}$/.test(hostname)) return undefined;
  const fingerprint = kv.get("fingerprint") ?? "";
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return undefined;
  const hub = parseHubProbe(out);
  return { fingerprint, platform: platform as MachinePlatform, hostname, ...(hub && { agentDeck: hub }) };
}

/** The command that runs HANDSHAKE_SCRIPT on a candidate, by kind; undefined for an unknown id. */
export function handshakeCommand(id: string, config?: string): { cmd: string; args: string[] } | undefined {
  const kind = kindOf(id);
  if (!kind) return undefined;
  const name = nameOf(id);
  const encoded = Buffer.from(HANDSHAKE_SCRIPT).toString("base64");
  if (kind === "docker") return { cmd: "docker", args: ["exec", "-i", name, "sh", "-c", HANDSHAKE_SCRIPT] };
  if (kind === "wsl") return { cmd: "wsl.exe", args: ["-d", name, "--exec", "sh", "-c", `echo ${encoded} | base64 -d | sh`] };
  return {
    cmd: "ssh",
    args: ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(config ? ["-F", config] : []), "--", name, `sh -c ${shq(`echo ${encoded} | base64 -d | sh`)}`],
  };
}

/** Runs the read-only handshake for one candidate id; undefined when unreachable or the probe did not yield a valid fingerprint. */
export async function handshakeCandidate(id: string, o: { exec?: ProbeExec; config?: string; timeoutMs?: number } = {}): Promise<SideHandshakeResult | undefined> {
  const command = handshakeCommand(id, o.config);
  if (!command) return undefined;
  const exec = o.exec ?? defaultExec;
  const r = await exec(command.cmd, command.args, o.timeoutMs ?? 30_000).catch(() => undefined);
  if (!r) return undefined;
  // HUB_PROBE returns non-zero when no daemon runs; the probe lines (not the exit code) decide success.
  return parseHandshake(r.stdout);
}

/** What the Hub can discover on demand for Settings › Sides (ADR-0046). */
export type RawCandidateDeps = {
  platform?: string;
  /** WSL distro names; called on a Windows Hub only (absent elsewhere or without WSL). */
  wsl?: () => string[];
  /** Running containers when the docker CLI exists; `state` is the engine state (down/empty/ok). */
  docker?: () => Promise<{ state: DockerState; containers: string[] }>;
  /** SSH host aliases (Include resolved) when the ssh CLI exists. */
  ssh?: () => string[];
};

/** Raw Side candidates: WSL distros (Windows Hub only), running Linux Docker containers and ssh config hosts. */
export async function rawSideCandidates(o: RawCandidateDeps = {}): Promise<SideTarget[]> {
  const out: SideTarget[] = [];
  if ((o.platform ?? process.platform) === "win32" && o.wsl) out.push(...o.wsl().map((d) => sideTarget("wsl", d)));
  if (o.docker) {
    const s = await o.docker();
    out.push(...s.containers.map((c) => sideTarget("docker", c)));
  }
  if (o.ssh) out.push(...o.ssh().map((h) => sideTarget("ssh", h)));
  return out;
}

export type SideDiscoveryOptions = {
  /** Raw candidates (WSL distros on a Windows Hub, running Linux Docker containers, ssh config hosts). */
  sources: () => Promise<SideTarget[]> | SideTarget[];
  handshake: (id: string) => Promise<SideHandshakeResult | undefined>;
  /** This Hub's own machine fingerprint: candidates that match it are Self and never shown. */
  selfFingerprint: () => Promise<string | undefined>;
};

/**
 * Runs the handshake on every raw candidate, drops failures and Self (returning their ids so saved records can be cleared), and
 * merges candidates that share a machine fingerprint into one entry with switchable aliases.
 */
export async function discoverSideCandidates(o: SideDiscoveryOptions): Promise<{ candidates: SideCandidate[]; selfIds: string[] }> {
  const raw = await o.sources();
  const seen = new Set<string>();
  const targets: SideTarget[] = [];
  for (const t of raw) {
    if (!t || typeof t.id !== "string" || !kindOf(t.id) || seen.has(t.id)) continue;
    seen.add(t.id);
    targets.push(t);
  }
  const self = await o.selfFingerprint().catch(() => undefined);
  const results = await mapLimit(targets, 8, async (target) => ({ target, result: await o.handshake(target.id).catch(() => undefined) }));
  const selfIds: string[] = [];
  const groups = new Map<string, { target: SideTarget; result: SideHandshakeResult }[]>();
  for (const x of results) {
    if (!x.result) continue;
    if (self !== undefined && x.result.fingerprint === self) {
      selfIds.push(x.target.id);
      continue;
    }
    const group = groups.get(x.result.fingerprint);
    if (group) group.push({ target: x.target, result: x.result });
    else groups.set(x.result.fingerprint, [{ target: x.target, result: x.result }]);
  }
  const candidates: SideCandidate[] = [];
  for (const [fingerprint, group] of groups) {
    const first = group[0]!;
    const kind = kindOf(first.target.id) as SideKindName;
    const aliases: SideCandidateAlias[] = group.map((x) => ({
      id: x.target.id,
      kind: kindOf(x.target.id) as SideKindName,
      name: nameOf(x.target.id),
      label: x.target.label,
    }));
    const agentDeck = group.find((x) => x.result.agentDeck !== undefined)?.result.agentDeck;
    candidates.push({
      id: first.target.id,
      kind,
      name: nameOf(first.target.id),
      label: first.target.label,
      aliases,
      fingerprint,
      platform: first.result.platform,
      hostname: first.result.hostname,
      ...(agentDeck && { agentDeck }),
    });
  }
  return { candidates, selfIds };
}
