// @module-tag user-visible
// GH-298: refs stamp and repository top never read the file system synchronously (UNC over 9P on the main thread).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  on: false,
  names: [] as string[],
  trackAsync: false,
  asyncCalls: [] as { name: string; path: string }[],
  virtual: undefined as { entries: Map<string, Buffer>; opened?: boolean; onFirstOpen?: () => void } | undefined,
}));
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const wrap = <K extends keyof typeof fs>(k: K) => ((...a: unknown[]) => (seen.on && seen.names.push(k), (fs[k] as (...x: unknown[]) => unknown)(...a))) as (typeof fs)[K];
  const realpathSync = Object.assign(wrap("realpathSync"), { native: (...a: unknown[]) => (seen.on && seen.names.push("realpathSync.native"), (fs.realpathSync.native as (...x: unknown[]) => unknown)(...a)) });
  const m = { ...fs, statSync: wrap("statSync"), lstatSync: wrap("lstatSync"), readdirSync: wrap("readdirSync"), readFileSync: wrap("readFileSync"), existsSync: wrap("existsSync"), realpathSync };
  return { ...m, default: m };
});
vi.mock("node:fs/promises", async (orig) => {
  const fsp = await orig<typeof import("node:fs/promises")>();
  const record = (name: string, path: unknown) => {
    if (seen.trackAsync && typeof path === "string") seen.asyncCalls.push({ name, path });
  };
  const cast = <K extends keyof typeof fsp>(f: (...a: unknown[]) => unknown) => f as unknown as (typeof fsp)[K];
  const lstat = cast<"lstat">((p: unknown, o?: unknown) => {
    const e = typeof p === "string" ? seen.virtual?.entries.get(p) : undefined;
    if (e) return Promise.resolve({ isFile: () => true, size: e.length });
    return o === undefined ? fsp.lstat(p as string) : fsp.lstat(p as string, o as never);
  });
  const open = cast<"open">((p: unknown, flags?: unknown, mode?: unknown) => {
    const e = typeof p === "string" ? seen.virtual?.entries.get(p) : undefined;
    if (e && seen.virtual) {
      if (!seen.virtual.opened) {
        seen.virtual.opened = true;
        seen.virtual.onFirstOpen?.();
      }
      return Promise.resolve({
        read: async (buf: Buffer, offset: number, length: number, position: number | null) => {
          const at = position ?? 0;
          const slice = e.subarray(at, at + Math.min(length, Math.max(0, e.length - at)));
          slice.copy(buf, offset);
          return { bytesRead: slice.length, buffer: buf };
        },
        close: async () => {},
      });
    }
    return flags === undefined ? fsp.open(p as string) : mode === undefined ? fsp.open(p as string, flags as never) : fsp.open(p as string, flags as never, mode as never);
  });
  const stat = cast<"stat">((p: unknown) => {
    record("stat", p);
    return fsp.stat(p as string);
  });
  const readdir = cast<"readdir">((p: unknown, o?: unknown) => {
    record("readdir", p);
    return o === undefined ? fsp.readdir(p as string) : fsp.readdir(p as string, o as { withFileTypes: true });
  });
  const m = { ...fsp, lstat, open, stat, readdir };
  return { ...m, default: m };
});
const { gitDiff, gitLog, gitRefs, gitStatus, listRepos } = await import("../src/git.ts");

const repo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gh298f-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "1\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: dir });
  return dir;
};
const during = async <T>(fn: () => Promise<T> | T) => {
  seen.names = [];
  seen.on = true;
  try {
    return await fn();
  } finally {
    seen.on = false;
  }
};

describe("GH-298 refs stamp and repository top without sync fs", { tags: ["regression"] }, () => {
  it("git.refs reads no file synchronously", async () => {
    const dir = repo();
    const r = await during(() => gitRefs(dir, () => true));
    expect(typeof r).toBe("string");
    expect(seen.names).toEqual([]);
  });

  it("git.status (repository top, pin, refs stamp) reads no file synchronously", async () => {
    const dir = repo();
    const s = await during(() => gitStatus(dir, { allowed: () => true }));
    expect(s).toMatchObject({ branch: "main" });
    expect(seen.names).toEqual([]);
  });
});

describe("listRepos without sync fs", () => {
  it("listRepos reads the file system only asynchronously", async () => {
    const dir = repo();
    mkdirSync(join(dir, "nested/.git"), { recursive: true });
    writeFileSync(join(dir, ".gitmodules"), '[submodule "n"]\n\tpath = nested\n\turl = u\n');
    const { DEFAULTS } = await import("../src/settings.ts");
    const r = await during(() => listRepos(dir, { settings: DEFAULTS.git, allowed: () => true }));
    expect(r.repos.map((x) => x.rel)).toEqual(["", "nested"]);
    expect(seen.names).toEqual([]);
  });
});

describe("git.diff untracked files", { tags: ["user-visible"] }, () => {
  it("1,000 untracked files keep exact line counts (including trailing-newline rules) and yield timers between batches", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gh239-")));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    writeFileSync(join(dir, "base.txt"), "base\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x.test", "commit", "-qm", "init"], { cwd: dir });
    mkdirSync(join(dir, "u"));
    const cases = [Buffer.from(""), Buffer.from("a"), Buffer.from("a\n"), Buffer.from("a\nb"), Buffer.from("a\nb\n")];
    const expected = [0, 1, 1, 2, 2];
    const entries = new Map<string, Buffer>();
    for (let i = 0; i < 1000; i++) {
      const p = join(dir, "u", `f${i}.txt`);
      writeFileSync(p, "");
      entries.set(p, cases[i % cases.length]!);
    }
    const order: string[] = [];
    seen.virtual = { entries, onFirstOpen: () => setImmediate(() => order.push("timer")) };
    try {
      const d = (await gitDiff(dir, { base: "head", allowed: () => true }))!;
      order.push("done");
      expect(d.files.filter((f) => f.untracked)).toHaveLength(1000);
      for (let i = 0; i < 1000; i++) {
        const f = d.files.find((x) => x.path === `u/f${i}.txt`);
        expect(f, `u/f${i}.txt`).toMatchObject({ status: "A", path: `u/f${i}.txt`, untracked: true, added: expected[i % expected.length], removed: 0 });
      }
      expect(order).toEqual(["timer", "done"]);
    } finally {
      seen.virtual = undefined;
    }
  }, 60_000);
});

describe("same-tick refs stamp sharing", { tags: ["user-visible"] }, () => {
  const refsPath = (dir: string) => join(dir, ".git", "refs");
  const countRefs = (dir: string, name: string) => seen.asyncCalls.filter((c) => c.name === name && c.path.replace(/[\\/]+$/, "") === refsPath(dir)).length;
  it("git.status and git.log started in one tick share one refs traversal; a changed ref is seen by the next calls", async () => {
    const dir = repo();
    seen.asyncCalls = [];
    seen.trackAsync = true;
    try {
      const [status, log] = await Promise.all([gitStatus(dir, { allowed: () => true }), gitLog(dir, { allowed: () => true })]);
      expect(status?.refs).toBe(log?.refs);
      expect(countRefs(dir, "readdir")).toBe(1);
      expect(countRefs(dir, "stat")).toBe(1);
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x.test", "commit", "-q", "--allow-empty", "-m", "new latest"], { cwd: dir });
      seen.asyncCalls = [];
      const [status2, log2] = await Promise.all([gitStatus(dir, { allowed: () => true }), gitLog(dir, { allowed: () => true })]);
      expect(status2?.refs).not.toBe(status?.refs);
      expect(log2?.refs).toBe(status2?.refs);
      expect(log2?.commits[0]?.subject).toBe("new latest");
      expect(countRefs(dir, "readdir")).toBe(1);
      expect(countRefs(dir, "stat")).toBe(1);
    } finally {
      seen.trackAsync = false;
      seen.virtual = undefined;
    }
  });
});
