// A throwaway sshd for the SSH Side acceptance (GH-546): a Debian container (glibc, so the bundle covers it) with sshd, git, tar and tmux, key login only,
// and a small CLI stub (side.check --version + a TUI session marker/echo; no real Claude login). Everything ssh reads lives under <run>/ssh (the config the
// daemon gets as AGENT_DECK_SSH_CONFIG, the keys, known_hosts): the owner's ~/.ssh is never touched. The `e2e-blocked` alias logs in as user `plain`, whose
// PATH has no CLI stub, so side.check blocks it (cli_missing) while e2e-ok (root) passes. Pure Node (no Playwright import). Needs `docker`, `ssh`,
// `ssh-keygen`, `ssh-keyscan` on PATH and network for the image and apt.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sshDir } from "./paths.ts";

export const SSH_ALIASES = { ok: "e2e-ok", hostKey: "e2e-hostkey", auth: "e2e-auth", blocked: "e2e-blocked", down: "e2e-down" } as const;
/** The project folder the container starts with: a git repo with one untracked file. */
export const REMOTE_PROJECT = "/root/e2e-proj";

const sh = (cmd: string, args: string[], timeout = 60_000) => execFileSync(cmd, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The ssh config text: hosts on one sshd (or a closed port), each with its own keys and known_hosts file. */
export function sshConfigText(o: { dir: string; port: number; closedPort: number }): string {
  const common = (name: string, port: number, key: string, known: string, user = "root") =>
    [`Host ${name}`, "  HostName 127.0.0.1", `  Port ${port}`, `  User ${user}`, `  IdentityFile ${join(o.dir, key)}`, "  IdentitiesOnly yes", "  PasswordAuthentication no", `  UserKnownHostsFile ${join(o.dir, known)}`, "  StrictHostKeyChecking yes", "  LogLevel ERROR", ""].join("\n");
  return [
    common(SSH_ALIASES.ok, o.port, "id_ok", "known_hosts"),
    // Never trusted: strict checking fails on the unknown key.
    common(SSH_ALIASES.hostKey, o.port, "id_ok", "known_hosts_empty"),
    // A key the container does not know.
    common(SSH_ALIASES.auth, o.port, "id_bad", "known_hosts"),
    // Same machine, a login that has no supported CLI on PATH: handshake passes, side.check blocks.
    common(SSH_ALIASES.blocked, o.port, "id_ok", "known_hosts", "plain"),
    common(SSH_ALIASES.down, o.closedPort, "id_ok", "known_hosts"),
  ].join("\n");
}

// The side CLI stub: enough for side.check (--version) and a TUI Session lifecycle (prints a marker, echoes input lines).
const FAKE_CLAUDE = [
  "#!/bin/sh",
  'if [ "$1" = "--version" ]; then echo "2.1.358 (Claude Code)"; exit 0; fi',
  'echo "agent-deck-e2e-side-cli ready"',
  'while IFS= read -r line; do echo "agent-deck-e2e-side-cli: $line"; done',
].join("\n");
const FAKE_CLAUDE_B64 = Buffer.from(FAKE_CLAUDE, "utf8").toString("base64");

/** Optional Node.js exposed in the container as `/opt/side-node`: `E2E_SIDE_NODE=1` uses the runner's own Node.js, a path uses that binary; unset: the bundle installs its own Node.js. */
export function sideNodeOf(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): string | undefined {
  const raw = env.E2E_SIDE_NODE?.trim();
  if (!raw || raw === "0" || raw === "false") return undefined;
  return raw === "1" || raw === "host" ? execPath : raw;
}

/** Optional apt mirror override (`E2E_APT_MIRROR`); undefined keeps the image's standard Debian sources. */
export function aptMirrorOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const mirror = env.E2E_APT_MIRROR?.trim().replace(/[^A-Za-z0-9:/.\-]/g, "");
  return mirror || undefined;
}

/** The container's boot script; `aptMirror` rewrites Debian sources only when given, the host Node.js symlink only when mounted. */
export function bootScript(o: { aptMirror?: string; hostNode?: boolean } = {}): string {
  const mirror = o.aptMirror?.replace(/[^A-Za-z0-9:/.\-]/g, "");
  return [
    ...(mirror ? [`sed -i 's#http://deb.debian.org#${mirror}#g' /etc/apt/sources.list.d/debian.sources`] : []),
    "apt-get update -qq",
    "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server tar gzip git procps tmux libstdc++6 >/dev/null",
    "mkdir -p /run/sshd /root/.ssh /home/plain/.ssh /opt/side/bin",
    // Optional: the runner's own Node.js (>=22) mounted read-only at /opt/side-node lets side.check skip the bundle's Node download.
    ...(o.hostNode ? ["ln -sf /opt/side-node /opt/side/bin/node"] : []),
    // The CLI stub lives only in /opt/side/bin: root's login profile adds it, user `plain` (the blocked alias) has no supported CLI.
    `echo ${FAKE_CLAUDE_B64} | base64 -d > /opt/side/bin/claude`,
    "chmod 755 /opt/side/bin/claude",
    "useradd -m -s /bin/bash plain",
    'echo "$PUBKEY" > /root/.ssh/authorized_keys',
    'echo "$PUBKEY" > /home/plain/.ssh/authorized_keys',
    "chmod 700 /root/.ssh /home/plain/.ssh && chmod 600 /root/.ssh/authorized_keys /home/plain/.ssh/authorized_keys",
    "chown -R plain:plain /home/plain",
    "printf 'export PATH=/usr/local/bin:/usr/bin:/bin\\n' > /home/plain/.bash_profile",
    // GH-592: a login profile with noise on stdout and a PATH entry; sessions and terminals must get the PATH, the noise must not break the protocol.
    "mkdir -p /opt/gh592/bin && printf '#!/bin/sh\\necho gh592\\n' > /opt/gh592/bin/gh592-tool && chmod +x /opt/gh592/bin/gh592-tool",
    "printf 'echo GH592-profile-noise\\nexport PATH=/opt/side/bin:/opt/gh592/bin:$PATH\\n' > /root/.bash_profile",
    `mkdir -p ${REMOTE_PROJECT} && cd ${REMOTE_PROJECT} && git init -q && echo e2e > hello.txt`,
    "exec /usr/sbin/sshd -D -e",
  ].join(" && ");
}

/** `docker run` arguments for the throwaway sshd; the host Node.js is bind-mounted only when given. */
export function sshHostRunArgs(name: string, pubkey: string, o: { aptMirror?: string; hostNode?: string } = {}): string[] {
  return [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-p",
    "127.0.0.1::22",
    ...(o.hostNode ? ["-v", `${o.hostNode}:/opt/side-node:ro`] : []),
    "-e",
    `PUBKEY=${pubkey}`,
    "debian:bookworm-slim",
    "sh",
    "-c",
    bootScript({ aptMirror: o.aptMirror, hostNode: !!o.hostNode }),
  ];
}

export type SshHost = { name: string; port: number; config: string; stop(): void };

/** Starts the container and writes <run>/ssh/{config,id_ok,id_bad,known_hosts,known_hosts_empty}. Resolves when sshd answers. */
export async function startSshHost(run: string): Promise<SshHost> {
  const dir = sshDir(run);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A worker that restarts (a retry) finds the keys of the first one: ssh-keygen would ask to overwrite.
  for (const k of ["id_ok", "id_ok.pub", "id_bad", "id_bad.pub"]) rmSync(join(dir, k), { force: true });
  for (const k of ["id_ok", "id_bad"]) sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, k)]);
  const name = `agent-deck-e2e-sshd-${process.pid}`;
  sh("docker", sshHostRunArgs(name, readFileSync(join(dir, "id_ok.pub"), "utf8").trim(), { aptMirror: aptMirrorOf(), hostNode: sideNodeOf() }), 120_000);
  const stop = () => {
    try {
      sh("docker", ["rm", "-f", name], 30_000);
    } catch {
      // Already gone.
    }
  };
  try {
    const port = Number(sh("docker", ["port", name, "22/tcp"]).trim().split(/\r?\n/)[0]!.split(":").pop());
    let keys = "";
    // apt-get and sshd start take a while on a cold image.
    for (let i = 0; i < 90 && !keys; i++) {
      try {
        keys = sh("ssh-keyscan", ["-T", "3", "-p", String(port), "127.0.0.1"], 10_000);
      } catch {
        keys = "";
      }
      if (!keys) await sleep(2_000);
    }
    if (!keys) throw new Error(`sshd in ${name} did not answer on port ${port} within 3 minutes (docker logs ${name})`);
    writeFileSync(join(dir, "known_hosts"), keys);
    writeFileSync(join(dir, "known_hosts_empty"), "");
    for (const k of ["id_ok", "id_bad"]) chmodSync(join(dir, k), 0o600);
    // A port nothing listens on: the container's port + 1 is as good as any, unless taken; ssh then says Connection refused.
    const config = join(dir, "config");
    writeFileSync(config, sshConfigText({ dir, port, closedPort: port === 65535 ? 1 : port + 1 }));
    return { name, port, config, stop };
  } catch (e) {
    stop();
    throw e;
  }
}
