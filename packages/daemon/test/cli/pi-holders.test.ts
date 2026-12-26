// @module-tag user-visible
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProcPiHolderProbe, PI_HOLDER_SESSION_ENV, PI_HOLDER_TUI_SESSION_ENV } from "../../src/cli/pi-holders.ts";

// The read-only Pi live-holder probe (GH-88): a fake /proc tree stands in for Linux procfs, so no test sees or spawns a
// real `pi` process. The probe only reads comm/cmdline/cwd/environ files and never writes or locks anything.

const roots: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ProcSpec = {
  comm?: string;
  cmdline?: string[];
  /** A cwd symlink target; `null` writes a regular file so reading the link fails (unreadable metadata). */
  cwd?: string | null;
  env?: Record<string, string>;
  /** Write a directory here instead of an environ file (reading it fails). */
  unreadableEnv?: boolean;
};
const addProc = (root: string, pid: number, spec: ProcSpec) => {
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  if (spec.comm !== undefined) writeFileSync(join(dir, "comm"), `${spec.comm}\n`);
  if (spec.cmdline !== undefined) writeFileSync(join(dir, "cmdline"), spec.cmdline.join("\0") + "\0");
  if (spec.cwd === null) writeFileSync(join(dir, "cwd"), "not-a-link");
  else if (spec.cwd !== undefined) symlinkSync(spec.cwd, join(dir, "cwd"));
  if (spec.unreadableEnv) mkdirSync(join(dir, "environ"));
  else if (spec.env) writeFileSync(join(dir, "environ"), Object.entries(spec.env).map(([k, v]) => `${k}=${v}`).join("\0") + "\0");
};

describe("createProcPiHolderProbe", () => {
  it("is unsupported when the process filesystem cannot be read", () => {
    const missing = createProcPiHolderProbe({ procRoot: join(temp("pi-noproc-"), "missing") });
    expect(missing.supported).toBe(false);
    expect(missing.snapshot()).toEqual({ processes: [], uncertain: false });

    const file = join(temp("pi-procfile-"), "proc");
    writeFileSync(file, "not a directory");
    expect(createProcPiHolderProbe({ procRoot: file }).supported).toBe(false);
  });

  it("finds live Pi processes from comm or cmdline with their cwd and agent-deck session marker, ignoring others and itself", () => {
    const root = temp("pi-proc-");
    addProc(root, 100, {
      comm: "pi",
      cmdline: ["pi", ""],
      cwd: "/projects/a",
      env: { [PI_HOLDER_SESSION_ENV]: "11111111-1111-4111-8111-111111111111", [PI_HOLDER_TUI_SESSION_ENV]: "22222222-2222-4222-8222-222222222222", PI_CODING_AGENT_DIR: "/tmp/agent" },
    });
    // A Pi process still starting before process.title = "pi": the node argv names the Pi CLI package.
    addProc(root, 101, {
      comm: "node",
      cmdline: ["node", "/home/u/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"],
      cwd: "/projects/b",
      env: {},
    });
    // A pid used as the fake daemon: never a holder.
    addProc(root, 102, { comm: "pi", cmdline: ["pi"], cwd: "/state", env: {} });
    // A user's own terminal pi: no agent-deck marker.
    addProc(root, 103, { comm: "pi", cmdline: ["pi"], cwd: "/projects/c", env: { HOME: "/home/u" } });
    // Not Pi: a bare `pi` argument (grep) or unrelated node script is not the Pi CLI.
    addProc(root, 104, { comm: "bash", cmdline: ["bash", "-c", "echo pi"], cwd: "/tmp", env: {} });
    addProc(root, 105, { comm: "node", cmdline: ["node", "server.js"], cwd: "/tmp", env: {} });
    addProc(root, 106, { comm: "grep", cmdline: ["grep", "pi", "file"], cwd: "/tmp", env: {} });
    addProc(root, 107, { comm: "node", cmdline: ["node", "pi"], cwd: "/tmp", env: {} });

    const probe = createProcPiHolderProbe({ procRoot: root, selfPid: 102 });
    expect(probe.supported).toBe(true);
    expect(probe.snapshot()).toEqual({
      uncertain: false,
      processes: [
        { pid: 100, cwd: "/projects/a", managedSessionId: "11111111-1111-4111-8111-111111111111", managedTuiSessionId: "22222222-2222-4222-8222-222222222222" },
        { pid: 101, cwd: "/projects/b" },
        { pid: 103, cwd: "/projects/c" },
      ],
    });
  });

  it("fails closed as uncertain when a Pi process's cwd or environment cannot be read", () => {
    const root = temp("pi-proc-bad-");
    addProc(root, 200, { comm: "pi", cmdline: ["pi"], cwd: null, env: {} });
    expect(createProcPiHolderProbe({ procRoot: root }).snapshot()).toMatchObject({ uncertain: true });

    const root2 = temp("pi-proc-envbad-");
    addProc(root2, 201, { comm: "pi", cmdline: ["pi"], cwd: "/projects/x", unreadableEnv: true });
    const snap = createProcPiHolderProbe({ procRoot: root2 }).snapshot();
    expect(snap.uncertain).toBe(true);
    expect(snap.processes).toEqual([{ pid: 201, cwd: "/projects/x" }]);
  });

  it("is strictly read-only: taking snapshots leaves the fake proc tree unchanged", () => {
    const root = temp("pi-proc-ro-");
    addProc(root, 300, { comm: "pi", cmdline: ["pi"], cwd: "/projects/ro", env: { HOME: "/home/u" } });
    const tree = () =>
      readdirSync(root).sort().map((name) => ({
        name,
        files: readdirSync(join(root, name)).sort().map((f) => {
          const path = join(root, name, f);
          return [f, lstatSync(path).isSymbolicLink() ? `-> ${readlinkSync(path)}` : readFileSync(path, "utf8")] as const;
        }),
      }));
    const before = tree();
    const probe = createProcPiHolderProbe({ procRoot: root });
    probe.snapshot();
    probe.snapshot();
    expect(tree()).toEqual(before);
  });
});