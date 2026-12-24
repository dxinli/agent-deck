// The Filesystem / HOME Terminal access policy of one browser connection and one Side (ADR 0015).
// Whole-machine access is a connection capability delegated by the Hub, never inferred from a Side's virtual connection.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import type { MachineInfo, MachinePlatform } from "@agent-deck/protocol";

/** A machine Filesystem view is supported on POSIX Sides; native Windows is disabled in the first version. */
export function machinePlatformSupported(platform: MachinePlatform): boolean {
  return platform === "linux" || platform === "darwin" || platform === "other";
}

export function machinePathInside(root: string, canonical: string): boolean {
  if (!root || !canonical || !posix.isAbsolute(root) || !posix.isAbsolute(canonical)) return false;
  const r = posix.normalize(root);
  const p = posix.normalize(canonical);
  if (r === "/") return p.startsWith("/");
  return p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`);
}

/** Read-only machine subtrees: /proc, /sys and /dev, including their descendants. */
export function machinePathReadOnly(canonical: string): boolean {
  if (!posix.isAbsolute(canonical)) return false;
  const p = posix.normalize(canonical);
  return p === "/proc" || p.startsWith("/proc/") || p === "/sys" || p.startsWith("/sys/") || p === "/dev" || p.startsWith("/dev/");
}

/** `/proc/self/mountinfo` escapes space, tab, newline and backslash as octal strings. */
export function unescapeMountInfo(value: string): string {
  return value.replace(/\\(040|011|012|134)/g, (_m, code: string) => String.fromCharCode(parseInt(code, 8)));
}

/** Mount points from a Linux `/proc/self/mountinfo` snapshot. */
export function parseMountInfo(text: string): string[] {
  const mounts = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const fields = line.split(" ");
    const raw = fields[4];
    if (!raw) continue;
    const mount = posix.normalize(unescapeMountInfo(raw));
    if (posix.isAbsolute(mount)) mounts.add(mount);
  }
  return [...mounts];
}

/** Mount points from BSD/macOS `mount` output (`… on /path (…`). */
export function parseDarwinMounts(text: string): string[] {
  const mounts = new Set<string>();
  for (const line of text.split("\n")) {
    const m = / on (.+?) \(/.exec(line);
    if (!m?.[1]) continue;
    const mount = posix.normalize(m[1]);
    if (posix.isAbsolute(mount)) mounts.add(mount);
  }
  return [...mounts];
}

function readDefaultMounts(platform: MachinePlatform): string[] {
  if (platform === "linux") return parseMountInfo(readFileSync("/proc/self/mountinfo", "utf8"));
  if (platform === "darwin") return parseDarwinMounts(execFileSync("/sbin/mount", [], { encoding: "utf8" }));
  return [];
}

/** Every directory whose removal could recursively reach a mount point: each mount point and all of its ancestors. */
export function mountProtectedPaths(mounts: readonly string[]): Set<string> {
  const out = new Set<string>(["/"]);
  for (const raw of mounts) {
    if (!posix.isAbsolute(raw)) continue;
    let cur = posix.normalize(raw);
    for (;;) {
      out.add(cur);
      const up = posix.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  return out;
}

export type MachinePolicyOptions = {
  /** Fixed connection trust, delegated by the Hub for a Host-local browser. */
  machineTrust: boolean;
  machine: MachineInfo;
  /** Test seams. `readMounts` throws when the mount table cannot be read. */
  readMounts?: () => string[];
  now?: () => number;
  mountTtlMs?: number;
};

export type MachinePolicy = {
  readonly machine: MachineInfo;
  readonly wholeMachine: boolean;
  readonly supported: boolean;
  readonly home?: string;
  readonly roots: string[];
  /** A canonical path the connection may touch. Remote never exposes `/` itself. */
  inside(canonical: string): boolean;
  /** A read-only machine subtree (/proc, /sys, /dev). */
  readOnly(canonical: string): boolean;
  /** `/`, mount points, their ancestors and (remote) the roots. */
  protectedPath(canonical: string): boolean;
  /** Whether a canonical directory is itself a mount point (used to stop recursive walks at nested mounts). */
  isMount(canonical: string): boolean;
  /** Whether the mount table is known; false means destructive operations fail closed. */
  mountsKnown(): boolean;
  /** Drops the short-lived mount snapshot (tests and explicit refreshes). */
  refresh(): void;
};

export function createMachinePolicy(opts: MachinePolicyOptions): MachinePolicy {
  const { machine } = opts;
  const supported = machinePlatformSupported(machine.platform);
  const wholeMachine = opts.machineTrust === true && supported;
  const platformTrusted = machine.platform === "linux" || machine.platform === "darwin" || machine.platform === "other";
  const roots = [...new Set(machine.roots.map((r) => posix.normalize(r)).filter((r) => posix.isAbsolute(r)))];
  const now = opts.now ?? Date.now;
  const ttl = opts.mountTtlMs ?? 5000;
  let at = -Infinity;
  let mounts: Set<string> | undefined;
  let protectedByMounts: Set<string> | undefined;
  let known = true;

  const load = () => {
    const t = now();
    if (mounts && t - at < ttl) return;
    try {
      const list = (opts.readMounts ?? (() => readDefaultMounts(machine.platform)))();
      mounts = new Set(list.filter((p) => posix.isAbsolute(p)).map((p) => posix.normalize(p)));
      protectedByMounts = mountProtectedPaths([...mounts]);
      known = true;
    } catch {
      mounts = undefined;
      protectedByMounts = undefined;
      // A POSIX machine whose mount table cannot be read must not allow a destructive recursive operation: it could
      // delete a directory that contains a mount the daemon could not enumerate.
      known = !platformTrusted;
    }
    at = t;
  };

  const inside = (canonical: string) => {
    if (!posix.isAbsolute(canonical)) return false;
    const p = posix.normalize(canonical);
    if (wholeMachine) return true;
    if (p === "/") return false;
    return roots.some((r) => machinePathInside(r, p));
  };

  return {
    machine,
    wholeMachine,
    supported,
    ...(machine.home ? { home: machine.home } : {}),
    roots,
    inside,
    readOnly: machinePathReadOnly,
    protectedPath(canonical: string) {
      if (!posix.isAbsolute(canonical)) return true;
      const p = posix.normalize(canonical);
      if (p === "/") return true;
      if (!wholeMachine && roots.some((r) => r === p)) return true;
      load();
      if (!known) return true;
      return !!protectedByMounts?.has(p);
    },
    isMount(canonical: string) {
      if (!posix.isAbsolute(canonical)) return false;
      load();
      if (!known) return false;
      return !!mounts?.has(posix.normalize(canonical));
    },
    mountsKnown() {
      load();
      return known;
    },
    refresh() {
      at = -Infinity;
      mounts = undefined;
      protectedByMounts = undefined;
    },
  };
}
