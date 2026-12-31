// @module-tag contract
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SSH_ALIASES, aptMirrorOf, bootScript, sideNodeOf, sshConfigText, sshHostRunArgs } from "../support/ssh-host.ts";

describe("sshConfigText", () => {
  const text = sshConfigText({ dir: "/run/ssh", port: 2222, closedPort: 2223 });
  it("has one Host block per alias, all inside the run folder", () => {
    for (const a of Object.values(SSH_ALIASES)) expect(text).toContain(`Host ${a}\n`);
    expect(text.match(/IdentityFile (\S+)/g)!.every((l) => l.includes(join("/run/ssh", "x").slice(0, -1)))).toBe(true);
    expect(text.match(/UserKnownHostsFile (\S+)/g)!.every((l) => l.includes(join("/run/ssh", "x").slice(0, -1)))).toBe(true);
  });
  it("host key host trusts nothing, auth host has the wrong key, blocked alias logs in as plain, down host has the closed port", () => {
    const block = (a: string) => text.split("\n\n").find((b) => b.startsWith(`Host ${a}\n`))!;
    expect(block(SSH_ALIASES.hostKey)).toContain("known_hosts_empty");
    expect(block(SSH_ALIASES.auth)).toContain("id_bad");
    expect(block(SSH_ALIASES.blocked)).toContain("User plain");
    expect(block(SSH_ALIASES.down)).toContain("Port 2223");
    expect(block(SSH_ALIASES.ok)).toContain("Port 2222");
  });
});

describe("ssh-host container defaults", () => {
  it("keeps the image's standard Debian sources and mounts no host Node.js by default; keeps tmux, libstdc++6 and the CLI stub", () => {
    const script = bootScript();
    expect(script).not.toContain("sed -i");
    expect(script).not.toContain("/opt/side-node");
    expect(script).toContain(" tmux libstdc++6 ");
    expect(script).toContain("/opt/side/bin/claude");
    expect(script).toContain("useradd -m -s /bin/bash plain");
    const args = sshHostRunArgs("box", "ssh-ed25519 AAAA");
    expect(args).not.toContain("-v");
    expect(args.some((a) => a.includes("/opt/side-node"))).toBe(false);
  });

  it("overrides the apt mirror and mounts the host Node.js only when configured", () => {
    const script = bootScript({ aptMirror: "http://mirror.example", hostNode: true });
    expect(script).toContain("sed -i 's#http://deb.debian.org#http://mirror.example#g'");
    expect(script).toContain("ln -sf /opt/side-node /opt/side/bin/node");
    const args = sshHostRunArgs("box", "ssh-ed25519 AAAA", { aptMirror: "http://mirror.example", hostNode: "/usr/bin/node" });
    expect(args).toContain("-v");
    expect(args).toContain("/usr/bin/node:/opt/side-node:ro");
    const i = args.indexOf("sh");
    expect(args[i + 2]).toContain("sed -i 's#http://deb.debian.org#http://mirror.example#g'");
    expect(args[i + 2]).toContain("ln -sf /opt/side-node /opt/side/bin/node");
  });

  it("reads the optional env overrides without defaulting them", () => {
    expect(sideNodeOf({}, "/usr/bin/node")).toBeUndefined();
    expect(sideNodeOf({ E2E_SIDE_NODE: "0" }, "/usr/bin/node")).toBeUndefined();
    expect(sideNodeOf({ E2E_SIDE_NODE: "false" }, "/usr/bin/node")).toBeUndefined();
    expect(sideNodeOf({ E2E_SIDE_NODE: "1" }, "/usr/bin/node")).toBe("/usr/bin/node");
    expect(sideNodeOf({ E2E_SIDE_NODE: "host" }, "/usr/bin/node")).toBe("/usr/bin/node");
    expect(sideNodeOf({ E2E_SIDE_NODE: "/opt/node/bin/node" }, "/usr/bin/node")).toBe("/opt/node/bin/node");
    expect(aptMirrorOf({})).toBeUndefined();
    expect(aptMirrorOf({ E2E_APT_MIRROR: "http://mirror.example" })).toBe("http://mirror.example");
    expect(aptMirrorOf({ E2E_APT_MIRROR: "http://x; rm -rf /" })).toBe("http://xrm-rf/");
  });
});
