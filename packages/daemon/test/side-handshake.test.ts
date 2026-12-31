// @module-tag user-visible
// @module-tag contract
// ADR-0046: read-only Side handshake, machine fingerprint, Self filtering and candidate merging for Settings › Sides.
import { spawnSync } from "node:child_process";
import { hostname as osHostname } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { discoverSideCandidates, fingerprintOf, HANDSHAKE_SCRIPT, handshakeCandidate, handshakeCommand, localFingerprint, localMachineIdentity, parseHandshake, rawSideCandidates, type ProbeExec, type SideHandshakeResult } from "../src/side-handshake.ts";
import { sideTarget } from "../src/side-kinds.ts";

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const FP_SELF = "c".repeat(64);
const HUB_INFO = { port: 1, pid: 2, version: "1.2.3", startedAt: "x", attach: "/s.sock", schema: [2, 2], exec: ["/usr/bin/node", "/cli.js"] };
const hubLine = (info: unknown = HUB_INFO) => `AGENT_DECK_CHECK hub=${Buffer.from(JSON.stringify(info)).toString("base64")}`;
const probe = (o: { fp?: string; platform?: string; hostname?: string; hub?: unknown } = {}) =>
  [
    `AGENT_DECK_HANDSHAKE platform=${o.platform ?? "linux"}`,
    `AGENT_DECK_HANDSHAKE hostname=${o.hostname ?? "box"}`,
    `AGENT_DECK_HANDSHAKE fingerprint=${o.fp ?? FP_A}`,
    ...(o.hub ? [typeof o.hub === "string" ? o.hub : hubLine(o.hub)] : []),
  ].join("\n");

describe("machine fingerprint", () => {
  it("is an irreversible sha256 digest of platform, hostname and machine id, pinned against an independent calculation", () => {
    // printf 'linux\nbox\nmid-123' | sha256sum
    expect(fingerprintOf({ platform: "linux", hostname: "box", machineId: "mid-123" })).toBe("e2438bfd92cdd3b627f745afb86fb2355318e9dd946b5822427b74374ff89752");
    expect(fingerprintOf({ platform: "linux", hostname: "box", machineId: "other" })).not.toBe(fingerprintOf({ platform: "linux", hostname: "box", machineId: "mid-123" }));
  });

  it("reads the stable machine id per platform (test seam) and hashes only the digest", async () => {
    const linux = await localMachineIdentity({ platform: "linux", hostname: "box", readFile: (p) => (p === "/etc/machine-id" ? "mid-123\n" : undefined) });
    expect(linux).toEqual({ platform: "linux", hostname: "box", machineId: "mid-123" });
    expect(fingerprintOf(linux)).toBe("e2438bfd92cdd3b627f745afb86fb2355318e9dd946b5822427b74374ff89752");
    expect(await localFingerprint({ platform: "linux", hostname: "box", readFile: () => "mid-123\n" })).toBe(fingerprintOf(linux));
    const dbus = await localMachineIdentity({ platform: "linux", hostname: "box", readFile: (p) => (p === "/var/lib/dbus/machine-id" ? "dbus-id\n" : undefined) });
    expect(dbus.machineId).toBe("dbus-id");
    const missing = await localMachineIdentity({ platform: "linux", hostname: "box", readFile: () => undefined });
    expect(missing.machineId).toBe("");
  });
});

describe("parseHandshake", () => {
  it("reads platform, hostname and fingerprint past shell noise; reports a running agent-deck and whether its schema is compatible", () => {
    expect(parseHandshake(`motd\r\n${probe({ hub: HUB_INFO })}`)).toEqual({
      fingerprint: FP_A,
      platform: "linux",
      hostname: "box",
      agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true },
    });
    expect(parseHandshake(probe({ hub: { ...HUB_INFO, schema: [1, 1] } }))?.agentDeck).toEqual({ version: "1.2.3", schema: [1, 1], compatible: false });
    expect(parseHandshake(probe())?.agentDeck).toBeUndefined();
  });

  it("rejects a failed handshake: no / invalid fingerprint, bad platform or hostname, or a malformed hub line", () => {
    expect(parseHandshake(probe({ fp: "none" }))).toBeUndefined();
    expect(parseHandshake(probe({ fp: "abc" }))).toBeUndefined();
    expect(parseHandshake(probe({ fp: FP_A.toUpperCase() }))).toBeUndefined();
    expect(parseHandshake(probe({ platform: "plan9" }))).toBeUndefined();
    expect(parseHandshake(probe({ hostname: "" }))).toBeUndefined();
    expect(parseHandshake(probe({ hostname: "a b" }))).toBeUndefined();
    expect(parseHandshake(probe({ hub: "AGENT_DECK_CHECK hub=%%%" }))?.agentDeck).toBeUndefined();
    expect(parseHandshake("Permission denied (publickey).")).toBeUndefined();
  });
});

describe("HANDSHAKE_SCRIPT", () => {
  it("is strictly read-only: no install, start, copy or file write (only /dev/null redirects)", () => {
    const script = HANDSHAKE_SCRIPT;
    for (const bad of [/\bnpm\s+\w/, /\binstall\b/, /\bmkdir\b/, /\brm\b/, /\bmv\b/, /\bcp\b/, /\btouch\b/, /\bchmod\b/, /\btee\b/, /\bmktemp\b/, /\bcurl\b/, /\bwget\b/, /--start/, /--attach/, /--install-links/, /\bexec\b/, /loginEnvScript/]) expect(script, String(bad)).not.toMatch(bad);
    for (const m of script.matchAll(/\d?>>?\s*([^\s;&|)]+)/g)) expect(m[1]).toMatch(/^(\/dev\/null|&\d)$/);
    expect(script).not.toMatch(/\bemit\s+\w+\s+"\$mid"|echo\s+"?\$mid/);
    expect(script).toContain("AGENT_DECK_HANDSHAKE");
    expect(script).toContain("AGENT_DECK_CHECK hub=");
  });
});

const hasSh = process.platform !== "win32" && spawnSync("sh", ["-c", "true"]).status === 0;
describe.skipIf(!hasSh)("HANDSHAKE_SCRIPT in a real sh", () => {
  it("is valid sh and produces the same fingerprint as localMachineIdentity", async () => {
    expect(spawnSync("sh", ["-n", "-c", HANDSHAKE_SCRIPT]).status).toBe(0);
    const r = spawnSync("sh", ["-c", HANDSHAKE_SCRIPT], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const parsed = parseHandshake(r.stdout)!;
    expect(parsed, r.stdout + r.stderr).toBeDefined();
    expect(parsed.hostname).toBe(osHostname());
    const local = await localMachineIdentity();
    expect(parsed.platform).toBe(local.platform);
    expect(parsed.fingerprint).toBe(fingerprintOf(local));
  });
});

describe("handshakeCandidate", () => {
  it("ssh runs BatchMode without login profile or temp files; docker exec and wsl executable carry the same read-only script", () => {
    const docker = handshakeCommand("docker:dev")!;
    expect(docker).toEqual({ cmd: "docker", args: ["exec", "-i", "dev", "sh", "-c", HANDSHAKE_SCRIPT] });
    const ssh = handshakeCommand("ssh:box", "/tmp/cfg")!;
    expect(ssh.cmd).toBe("ssh");
    expect(ssh.args.slice(0, 9)).toEqual(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-F", "/tmp/cfg", "--", "box"]);
    expect(ssh.args[9]).toMatch(/^sh -c '/);
    expect(ssh.args.join(" ")).not.toMatch(/mktemp|-ilc|\.bashrc|--start/);
    expect(handshakeCommand("ssh:box")!.args).not.toContain("-F");
    const wsl = handshakeCommand("wsl:Ubuntu")!;
    expect(wsl.cmd).toBe("wsl.exe");
    expect(wsl.args.slice(0, 5)).toEqual(["-d", "Ubuntu", "--exec", "sh", "-c"]);
    const encoded = /echo (\S+) \| base64 -d \| sh/.exec(wsl.args[5]!)![1]!;
    expect(Buffer.from(encoded, "base64").toString()).toBe(HANDSHAKE_SCRIPT);
    expect(handshakeCommand("bogus:thing")).toBeUndefined();
  });

  it("runs the probe through the injected exec and parses the result; an unreachable candidate is undefined", async () => {
    const exec = vi.fn<ProbeExec>(async () => ({ code: 0, stdout: probe({ hub: HUB_INFO }), stderr: "" }));
    const r = await handshakeCandidate("docker:dev", { exec, timeoutMs: 1234 });
    expect(r).toMatchObject({ fingerprint: FP_A, agentDeck: { version: "1.2.3", compatible: true } });
    expect(exec).toHaveBeenCalledWith("docker", ["exec", "-i", "dev", "sh", "-c", HANDSHAKE_SCRIPT], 1234);
    const down = vi.fn<ProbeExec>(async () => ({ code: 255, stdout: "", stderr: "ssh: connect to host box port 22: Connection refused" }));
    expect(await handshakeCandidate("ssh:box", { exec: down })).toBeUndefined();
    const fail = vi.fn<ProbeExec>(async () => Promise.reject(new Error("boom")));
    expect(await handshakeCandidate("ssh:box", { exec: fail })).toBeUndefined();
  });
});

describe("rawSideCandidates", () => {
  it("includes WSL distros only on a Windows Hub; Docker containers and ssh hosts when available", async () => {
    const wsl = vi.fn(() => ["Ubuntu"]);
    const linux = await rawSideCandidates({ platform: "linux", wsl, docker: async () => ({ state: "ok", containers: ["dev", "db"] }), ssh: () => ["box"] });
    expect(linux.map((t) => t.id)).toEqual(["docker:dev", "docker:db", "ssh:box"]);
    expect(wsl).not.toHaveBeenCalled();
    const win = await rawSideCandidates({ platform: "win32", wsl, docker: async () => ({ state: "empty", containers: [] }), ssh: () => [] });
    expect(win.map((t) => t.id)).toEqual(["wsl:Ubuntu"]);
    expect(wsl).toHaveBeenCalledTimes(1);
    expect(await rawSideCandidates({ platform: "darwin" })).toEqual([]);
  });
});

describe("discoverSideCandidates", () => {
  it("drops handshake failures and Self, merges equal fingerprints with switchable aliases, and keeps the agent-deck answer", async () => {
    const calls: string[] = [];
    const answers: Record<string, SideHandshakeResult | undefined> = {
      "wsl:Ubuntu": { fingerprint: FP_SELF, platform: "linux", hostname: "selfbox" },
      "docker:dev": { fingerprint: FP_A, platform: "linux", hostname: "devbox", agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true } },
      "docker:dev2": { fingerprint: FP_A, platform: "linux", hostname: "devbox" },
      "ssh:box": { fingerprint: FP_B, platform: "linux", hostname: "box" },
      "ssh:box-alias": { fingerprint: FP_B, platform: "linux", hostname: "box" },
      "ssh:down": undefined,
    };
    const r = await discoverSideCandidates({
      sources: () => [sideTarget("wsl", "Ubuntu"), sideTarget("docker", "dev"), sideTarget("docker", "dev2"), sideTarget("ssh", "box"), sideTarget("ssh", "box-alias"), sideTarget("ssh", "down"), sideTarget("docker", "dev")],
      handshake: async (id) => {
        calls.push(id);
        return answers[id];
      },
      selfFingerprint: async () => FP_SELF,
    });
    expect(calls.sort()).toEqual(["docker:dev", "docker:dev2", "ssh:box", "ssh:box-alias", "ssh:down", "wsl:Ubuntu"]);
    expect(r.selfIds).toEqual(["wsl:Ubuntu"]);
    expect(r.candidates.map((c) => c.id)).toEqual(["docker:dev", "ssh:box"]);
    expect(r.candidates[0]).toMatchObject({
      id: "docker:dev",
      kind: "docker",
      name: "dev",
      label: "Docker: dev",
      fingerprint: FP_A,
      platform: "linux",
      hostname: "devbox",
      agentDeck: { version: "1.2.3", schema: [2, 2], compatible: true },
      aliases: [
        { id: "docker:dev", kind: "docker", name: "dev", label: "Docker: dev" },
        { id: "docker:dev2", kind: "docker", name: "dev2", label: "Docker: dev2" },
      ],
    });
    expect(r.candidates[1]).toMatchObject({
      id: "ssh:box",
      aliases: [
        { id: "ssh:box", kind: "ssh", name: "box", label: "SSH: box" },
        { id: "ssh:box-alias", kind: "ssh", name: "box-alias", label: "SSH: box-alias" },
      ],
    });
    expect(r.candidates[1]!.agentDeck).toBeUndefined();
  });

  it("merges candidates of different kinds with the same fingerprint and tolerates a handshake that rejects", async () => {
    const r = await discoverSideCandidates({
      sources: () => [sideTarget("ssh", "box"), sideTarget("docker", "dev")],
      handshake: async (id) => (id === "ssh:box" ? { fingerprint: FP_A, platform: "linux", hostname: "same" } : Promise.reject(new Error("boom"))),
      selfFingerprint: async () => FP_SELF,
    });
    expect(r.candidates.map((c) => c.id)).toEqual(["ssh:box"]);
    expect(r.selfIds).toEqual([]);
    expect(r.candidates[0]!.aliases.map((a) => a.kind)).toEqual(["ssh"]);
  });
});
