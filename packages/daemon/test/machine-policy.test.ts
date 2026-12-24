// @module-tag user-visible
// @module-tag contract
import { describe, expect, it } from "vitest";
import {
  createMachinePolicy,
  machinePathInside,
  machinePathReadOnly,
  machinePlatformSupported,
  mountProtectedPaths,
  parseDarwinMounts,
  parseMountInfo,
  unescapeMountInfo,
} from "../src/machine-policy.ts";
import type { MachineInfo } from "@agent-deck/protocol";

const info = (o: Partial<MachineInfo> = {}): MachineInfo => ({ platform: "linux", home: "/home/u", roots: ["/srv/a", "/srv/b"], ...o });

describe("machine path policy (ADR 0015)", () => {
  it("machinePathInside normalizes and rejects escapes without a trailing-boundary bug", () => {
    expect(machinePathInside("/srv/a", "/srv/a")).toBe(true);
    expect(machinePathInside("/srv/a", "/srv/a/x")).toBe(true);
    expect(machinePathInside("/srv/a", "/srv/ab")).toBe(false);
    expect(machinePathInside("/srv/a/", "/srv/a/x")).toBe(true);
    expect(machinePathInside("/", "/anything")).toBe(true);
    expect(machinePathInside("/srv/a", "/srv/a/../b")).toBe(false);
    expect(machinePathInside("srv/a", "/srv/a")).toBe(false);
    expect(machinePathInside("/srv/a", "relative")).toBe(false);
  });

  it("machinePathReadOnly covers /proc /sys /dev and their descendants only", () => {
    for (const p of ["/proc", "/proc/self", "/sys", "/sys/kernel", "/dev", "/dev/null"]) expect(machinePathReadOnly(p)).toBe(true);
    for (const p of ["/", "/srv", "/process", "/syslog", "/devices", "proc"]) expect(machinePathReadOnly(p)).toBe(false);
  });

  it("only POSIX platforms are supported; native Windows is disabled", () => {
    expect(machinePlatformSupported("linux")).toBe(true);
    expect(machinePlatformSupported("darwin")).toBe(true);
    expect(machinePlatformSupported("other")).toBe(true);
    expect(machinePlatformSupported("win32")).toBe(false);
  });

  it("parseMountInfo reads the mount point field and unescapes octal sequences", () => {
    const line = "36 35 0:33 / /mnt/a\\040b\\011c rw,relatime - ext4 /dev/sda1 rw";
    expect(unescapeMountInfo("a\\040b\\011c\\012d\\134e")).toBe("a b\tc\nd\\e");
    expect(parseMountInfo(`${line}\n`)).toEqual(["/mnt/a b\tc"]);
    expect(parseMountInfo("")).toEqual([]);
    expect(parseDarwinMounts("/dev/disk1s1 on /Volumes/My Disk (apfs, local)")).toEqual(["/Volumes/My Disk"]);
  });

  it("mountProtectedPaths protects every mount point and all of its ancestors, including /", () => {
    const set = mountProtectedPaths(["/mnt/data", "/var/lib/x"]);
    for (const p of ["/", "/mnt", "/mnt/data", "/var", "/var/lib", "/var/lib/x"]) expect(set.has(p)).toBe(true);
    expect(set.has("/mnt/data/sub")).toBe(false);
    expect(set.has("/var/log")).toBe(false);
  });
});

describe("createMachinePolicy", () => {
  it("a Host-local browser gets whole-machine access on a POSIX Side", () => {
    const p = createMachinePolicy({ machineTrust: true, machine: info(), readMounts: () => [] });
    expect(p.wholeMachine).toBe(true);
    expect(p.supported).toBe(true);
    expect(p.inside("/")).toBe(true);
    expect(p.inside("/etc/passwd")).toBe(true);
  });

  it("a Remote browser sees only the Side roots and never `/` itself", () => {
    const p = createMachinePolicy({ machineTrust: false, machine: info(), readMounts: () => [] });
    expect(p.wholeMachine).toBe(false);
    expect(p.inside("/srv/a")).toBe(true);
    expect(p.inside("/srv/a/x")).toBe(true);
    expect(p.inside("/srv/b/y")).toBe(true);
    expect(p.inside("/")).toBe(false);
    expect(p.inside("/etc")).toBe(false);
    expect(p.inside("/srv/ab")).toBe(false);
  });

  it("native Windows turns whole-machine off even with delegated trust", () => {
    const p = createMachinePolicy({ machineTrust: true, machine: info({ platform: "win32" }), readMounts: () => [] });
    expect(p.supported).toBe(false);
    expect(p.wholeMachine).toBe(false);
  });

  it("protectedPath refuses `/`, every mount and every ancestor of a mount, and the remote roots", () => {
    const p = createMachinePolicy({ machineTrust: true, machine: info(), readMounts: () => ["/mnt/data"] });
    expect(p.protectedPath("/")).toBe(true);
    expect(p.protectedPath("/mnt")).toBe(true);
    expect(p.protectedPath("/mnt/data")).toBe(true);
    expect(p.protectedPath("/mnt/data/sub")).toBe(false);
    expect(p.isMount("/mnt/data")).toBe(true);
    expect(p.isMount("/mnt")).toBe(false);
    const remote = createMachinePolicy({ machineTrust: false, machine: info(), readMounts: () => ["/mnt/data"] });
    expect(remote.protectedPath("/srv/a")).toBe(true);
    expect(remote.protectedPath("/srv/a/sub")).toBe(false);
  });

  it("fails closed for destructive paths when the mount table cannot be read", () => {
    const p = createMachinePolicy({
      machineTrust: true,
      machine: info(),
      readMounts: () => {
        throw new Error("no mountinfo");
      },
    });
    expect(p.mountsKnown()).toBe(false);
    expect(p.protectedPath("/tmp")).toBe(true);
    expect(p.isMount("/tmp")).toBe(false);
  });

  it("caches the mount snapshot for the TTL and re-reads after refresh", () => {
    let calls = 0;
    let t = 0;
    const p = createMachinePolicy({
      machineTrust: true,
      machine: info(),
      now: () => t,
      mountTtlMs: 100,
      readMounts: () => {
        calls++;
        return calls === 1 ? ["/mnt/a"] : [];
      },
    });
    expect(p.isMount("/mnt/a")).toBe(true);
    expect(p.isMount("/mnt/a")).toBe(true);
    expect(calls).toBe(1);
    p.refresh();
    expect(p.isMount("/mnt/a")).toBe(false);
    expect(calls).toBe(2);
    t = 1000;
    expect(p.isMount("/mnt/a")).toBe(false);
    expect(calls).toBe(3);
  });
});
