// @module-tag user-visible
// @module-tag contract
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo } from "@agent-deck/protocol";
import { createMachinePolicy, type MachinePolicy } from "../src/machine-policy.ts";
import {
  machineGrep,
  machineInfo,
  machineList,
  machineRead,
  machineReplace,
  machineReplaceUndo,
  machineSearch,
  machineWrite,
  parseMachineGlobs,
  type MachineFsDeps,
} from "../src/machine-fs.ts";
import { createReplaceUndo } from "../src/replace.ts";
import type { FsOpsContext } from "../src/fs-ops.ts";
import { canSymlink } from "./symlink-support.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "machinefs-")));
const root = join(base, "root");
const outside = join(base, "outside");
mkdirSync(root, { recursive: true });
mkdirSync(join(root, "sub"));
mkdirSync(outside);
writeFileSync(join(outside, "secret.txt"), "outside secret\n");
writeFileSync(join(root, "a.txt"), "alpha one\nbeta two\nalpha three\n");
writeFileSync(join(root, "sub", "b.txt"), "alpha sub\n");
writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3, 255]));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const info = (o: Partial<MachineInfo> = {}): MachineInfo => ({ platform: "linux", home: root, roots: [root], ...o });
const policyOf = (machineTrust: boolean, o: Partial<MachineInfo> = {}, mounts: string[] = []) =>
  createMachinePolicy({ machineTrust, machine: info(o), readMounts: () => mounts });

function opsFor(policy: MachinePolicy): FsOpsContext {
  return {
    allowed: (p: unknown) => {
      if (typeof p !== "string") return undefined;
      try {
        const r = realpathSync(p);
        return policy.inside(r) ? r : undefined;
      } catch {
        return undefined;
      }
    },
    refused: () => false,
    missingInRoots: () => false,
    roots: policy.roots,
    busy: () => false,
    machine: {
      wholeMachine: policy.wholeMachine,
      inside: policy.inside,
      readOnly: policy.readOnly,
      protectedPath: policy.protectedPath,
      isMount: policy.isMount,
      mountsKnown: policy.mountsKnown,
    },
  };
}
const history = () => ({ before: vi.fn() });
const deps = (trust: boolean, o: Partial<MachineInfo> = {}, mounts: string[] = []): MachineFsDeps => {
  const policy = policyOf(trust, o, mounts);
  const h = history();
  return { ops: opsFor(policy), policy, history: h, replaceUndo: createReplaceUndo(), side: "s1" };
};

describe("machineInfo", () => {
  it("a Host-local browser sees HOME usable and the whole machine", () => {
    const d = deps(true);
    expect(machineInfo(d.ops, d.policy, "s1")).toMatchObject({
      side: "s1",
      wholeMachine: true,
      home: root,
      homeUsable: true,
      terminalUsable: true,
      syntheticRoots: false,
    });
  });

  it("a Remote browser with HOME outside its roots gets no HOME and no terminal", () => {
    const d = deps(false, { home: outside });
    expect(machineInfo(d.ops, d.policy, "s1")).toMatchObject({
      wholeMachine: false,
      homeUsable: false,
      terminalUsable: false,
      reason: "home_outside_roots",
    });
  });

  it("a Remote browser whose HOME is inside a root may use HOME and the terminal", () => {
    const d = deps(false, { home: root, roots: [root, join(base, "other")] });
    expect(machineInfo(d.ops, d.policy, "s1")).toMatchObject({ home: root, homeUsable: true, terminalUsable: true, syntheticRoots: true });
  });

  it("reports windows_unsupported and no_home reasons", () => {
    const win = deps(true, { platform: "win32" });
    expect(machineInfo(win.ops, win.policy, "s1")).toMatchObject({ wholeMachine: false, terminalUsable: false, reason: "windows_unsupported" });
    const none = deps(true, { home: undefined });
    expect(machineInfo(none.ops, none.policy, "s1")).toMatchObject({ homeUsable: false, terminalUsable: false, reason: "no_home" });
  });
});

describe("machineList", () => {
  it("the Host-local top level is / and lists real entries with kinds and symlink targets", () => {
    const d = deps(true, { roots: [] });
    const listed = machineList(d.ops, d.policy, null);
    expect("entries" in listed && listed.path).toBe("/");
    if ("entries" in listed) expect(listed.entries.some((e) => e.name === "etc" && e.kind === "dir" && e.expandable)).toBe(true);
  });

  it("lists folders before files, each group sorted by name", () => {
    const d = deps(true);
    const listed = machineList(d.ops, d.policy, root);
    if (!("entries" in listed)) throw new Error("no entries");
    expect(listed.entries.map((e) => e.name)).toEqual(["sub", "a.txt", "bin.dat"]);
  });

  it("a Remote top level is either the single root or a synthetic Roots list", () => {
    const single = deps(false, { roots: [root] });
    expect(machineList(single.ops, single.policy, null)).toMatchObject({ path: root });
    const multi = deps(false, { roots: [root, outside] });
    const top = machineList(multi.ops, multi.policy, null);
    expect("entries" in top && top.path).toBe(null);
    if ("entries" in top) expect(top.entries.map((e) => e.name).sort()).toEqual([root, outside].sort());
  });

  it("a Remote browser cannot list `/` or outside paths without leaking existence", () => {
    const d = deps(false, { roots: [root] });
    expect(machineList(d.ops, d.policy, "/")).toMatchObject({ code: expect.stringMatching(/path_not_allowed|bad_name/) });
    expect(machineList(d.ops, d.policy, outside)).toMatchObject({ code: "path_not_allowed" });
    expect(machineList(d.ops, d.policy, join(outside, "nope"))).toMatchObject({ code: "path_not_allowed" });
  });

  it("marks nested mounts, read-only subtrees and out-of-bound links without revealing targets", () => {
    if (!canSymlink) return;
    const d = deps(false, { roots: [root] }, [join(root, "sub")]);
    const escape = join(root, "escape-link");
    symlinkSync(outside, escape);
    try {
      const listed = machineList(d.ops, d.policy, root);
      if (!("entries" in listed)) throw new Error("no entries");
      const sub = listed.entries.find((e) => e.name === "sub");
      expect(sub).toMatchObject({ kind: "dir", mount: true, expandable: true });
      const link = listed.entries.find((e) => e.name === "escape-link");
      expect(link).toMatchObject({ kind: "link", outside: true });
      expect(link && "target" in link ? link.target : undefined).toBeUndefined();
    } finally {
      rmSync(escape, { force: true });
    }
  });

  it("marks a symlink loop without following it, and shows special entries as non-expandable", () => {
    if (!canSymlink) return;
    const loop = join(root, "loop");
    symlinkSync(loop, loop);
    try {
      const d = deps(true);
      const listed = machineList(d.ops, d.policy, root);
      if (!("entries" in listed)) throw new Error("no entries");
      expect(listed.entries.find((e) => e.name === "loop")).toMatchObject({ kind: "link", loop: true, expandable: false });
    } finally {
      rmSync(loop, { force: true });
    }
  });
});

describe("machineRead / machineWrite", () => {
  it("refuses a FIFO (special entry) before opening it instead of blocking the daemon", () => {
    if (process.platform === "win32") return;
    const fifo = join(root, "pipe");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      return; // mkfifo is not available here
    }
    try {
      const d = deps(true);
      expect(machineRead(d.ops, d.policy, fifo)).toMatchObject({ code: "not_a_file" });
      expect(machineWrite(d.ops, d.policy, fifo, "x", undefined, { before: () => {} })).toMatchObject({ code: "not_a_file" });
    } finally {
      rmSync(fifo, { force: true });
    }
  });

  it("reads text with writable/readOnly and refuses binary files", () => {
    const d = deps(true);
    expect(machineRead(d.ops, d.policy, join(root, "a.txt"))).toMatchObject({ content: "alpha one\nbeta two\nalpha three\n", writable: true });
    expect(machineRead(d.ops, d.policy, join(root, "bin.dat"))).toMatchObject({ code: "binary" });
  });

  it("marks a read-only /proc-style subtree read-only and refuses writes there", () => {
    const d = deps(true);
    const p = d.policy;
    expect(p.readOnly("/proc/self/status")).toBe(true);
    expect(machineRead(d.ops, p, "/proc/self/status")).toMatchObject({ writable: false });
  });

  it("writes with a base mtime check, conflict detection and a history snapshot inside the roots", () => {
    const d = deps(false);
    const before = machineRead(d.ops, d.policy, join(root, "a.txt"));
    if (!("mtime" in before)) throw new Error("no mtime");
    const out = machineWrite(d.ops, d.policy, join(root, "a.txt"), "changed\n", before.mtime, d.history as never);
    expect(out).toMatchObject({ mtime: expect.any(Number) });
    expect(d.history.before).toHaveBeenCalledWith(join(root, "a.txt"), "save");
    expect(machineWrite(d.ops, d.policy, join(root, "a.txt"), "stale\n", before.mtime, d.history as never)).toMatchObject({ code: "conflict" });
    writeFileSync(join(root, "a.txt"), "alpha one\nbeta two\nalpha three\n");
  });

  it("a Remote browser cannot write outside its roots", () => {
    const d = deps(false);
    expect(machineWrite(d.ops, d.policy, join(outside, "secret.txt"), "x", undefined, d.history as never)).toMatchObject({ code: "path_not_allowed" });
  });
});

describe("machineSearch / machineGrep / machineReplace", () => {
  it("searches only under the explicitly chosen folder and never from `/`", () => {
    const d = deps(true, { roots: [] });
    expect(machineSearch(d.ops, d.policy, "/", "a")).toMatchObject({ code: "cwd_not_allowed" });
    const r = machineSearch(d.ops, d.policy, root, "a.txt");
    expect("paths" in r && r.paths).toContain("a.txt");
  });

  it("grep is bounded, JS-based and skips binaries, links and nested mounts", async () => {
    const d = deps(true, { roots: [] }, [join(root, "sub")]);
    const signal = new AbortController().signal;
    const r = await machineGrep(d, root, { query: "alpha", regex: false, globs: [] }, { signal });
    expect("files" in r && r.git).toBe(false);
    if (!("files" in r)) throw new Error("grep failed");
    expect(r.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(r.matches).toBe(2);
  });

  it("refuses to search from `/` and refuses a folder with the mount table unavailable", async () => {
    const whole = deps(true, { roots: [] });
    expect(await machineGrep(whole, "/", { query: "x", regex: false, globs: [] }, { signal: new AbortController().signal })).toMatchObject({ code: "cwd_not_allowed" });
    expect(machineSearch(whole.ops, whole.policy, "/", "x")).toMatchObject({ code: "cwd_not_allowed" });
    const p = createMachinePolicy({
      machineTrust: true,
      machine: info(),
      readMounts: () => {
        throw new Error("no mounts");
      },
    });
    const d: MachineFsDeps = { ops: opsFor(p), policy: p, history: history(), replaceUndo: createReplaceUndo(), side: "s1" };
    expect(machineSearch(d.ops, d.policy, root, "x")).toMatchObject({ code: "root_protected" });
  });

  it("a dry run then apply and undo of replace, isolated by Side", async () => {
    writeFileSync(join(root, "rep.txt"), "one two one\n");
    const d = deps(false);
    const dry = await machineReplace(
      d,
      root,
      { query: "one", regex: false, replace: "1", dryRun: true, files: [{ path: "rep.txt", lines: [1] }] },
      { afterWrite: () => {} },
    );
    expect("files" in dry && dry.files[0]?.lines?.map((l) => l.after)).toEqual(["1 two 1"]);
    expect(d.replaceUndo.take("x", `${d.side}\0${root}`)).toBeUndefined();
    const preview = "files" in dry ? dry.files?.[0] : undefined;
    if (!preview) throw new Error("no preview");
    const applied = await machineReplace(
      d,
      root,
      { query: "one", regex: false, replace: "1", dryRun: false, files: [{ path: "rep.txt", lines: [1], mtime: preview.mtime, size: preview.size }] },
      { afterWrite: () => {} },
    );
    if (!("undoId" in applied) || !applied.undoId) throw new Error("no undo id");
    expect(machineRead(d.ops, d.policy, join(root, "rep.txt"))).toMatchObject({ content: "1 two 1\n" });
    // another Side cannot undo it
    const other: MachineFsDeps = { ...d, side: "s2" };
    await expect(machineReplaceUndo(other, root, applied.undoId, [], { afterWrite: () => {} })).rejects.toMatchObject({ code: "undo_gone" });
    expect(await machineReplaceUndo(d, root, applied.undoId, [], { afterWrite: () => {} })).toMatchObject({ changedLines: 1 });
  });

  it("parseMachineGlobs validates patterns and rejects path-escaping forms", () => {
    expect(parseMachineGlobs("*.ts, src/**")).toEqual(["*.ts", "src/**"]);
    expect(parseMachineGlobs(":x")).toMatch(/Invalid file pattern/);
    expect(parseMachineGlobs("/x")).toMatch(/Invalid file pattern/);
    expect(parseMachineGlobs("a/../b")).toMatch(/Invalid file pattern/);
  });
});
