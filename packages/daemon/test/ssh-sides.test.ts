// @module-tag user-visible
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { sshError } from "../src/ssh-side.ts";
import { sideTarget } from "../src/side-kinds.ts";
import { createSides, wslSide, type SavedSide, type SideProcess } from "../src/sides.ts";

/** A side process that answers `ready` at once, or exits with `code` after writing `stderr`. */
function proc(o: { ready?: boolean; code?: number; stderr?: string } = {}): SideProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = new EventEmitter();
  setTimeout(() => {
    if (o.ready !== false) stdout.write('{"ready":true,"schema":[2,2],"version":"1.0.0"}\n');
    else (stderr.write(o.stderr ?? ""), setTimeout(() => exit.emit("exit", o.code ?? 255), 5));
  }, 5);
  return { stdin: new PassThrough(), stdout, stderr, kill: () => exit.emit("exit", 0), on: (e, l) => exit.on(e, l) };
}

function registry(spawn: () => SideProcess, saved: SavedSide[] = []) {
  const saves: SavedSide[][] = [];
  const sides = createSides({ targets: [sideTarget("ssh", "box"), wslSide("Ubuntu")], spawn, save: (x) => saves.push(x), saved, exitMessage: (id, code, err) => (id === "ssh:box" ? sshError("box", { code, stderr: err }) : undefined) });
  return { sides, saves };
}
const row = (s: ReturnType<typeof createSides>, id: string) => s.list().find((x) => x.id === id)!;

describe("SSH Side in the registry", () => {
  it("is listed off as SSH: <alias>; once ready it is not saved: Start with Agent Deck is off by default", async () => {
    const { sides, saves } = registry(() => proc());
    expect(row(sides, "ssh:box")).toEqual({ id: "ssh:box", label: "SSH: box", state: "off" });
    await sides.start("ssh:box");
    expect(row(sides, "ssh:box")).toMatchObject({ state: "ready" });
    expect(row(sides, "ssh:box").autoStart).toBeUndefined();
    expect(saves).toEqual([]);
    sides.close();
  });

  it("Start with Agent Deck on: saved, and the next Hub start connects and starts a Daemon by itself; off keeps it configured but never starts a Hub", async () => {
    const { sides, saves } = registry(() => proc());
    expect(sides.prefs("ssh:box", { start: true })).toBe(true);
    expect(saves.at(-1)).toEqual([{ id: "ssh:box" }]);
    sides.close();
    const next = registry(() => proc(), [{ id: "ssh:box" }]);
    await vi_waitFor(() => row(next.sides, "ssh:box").state === "ready");
    expect(row(next.sides, "ssh:box").autoStart).toBe(true);
    next.sides.prefs("ssh:box", { start: false });
    expect(next.saves.at(-1)).toEqual([{ id: "ssh:box", start: false }]);
    expect(row(next.sides, "ssh:box").autoStart).toBeUndefined();
    expect(next.sides.list().map((x) => x.id)).toContain("ssh:box");
    next.sides.close();
    // Off again: still configured, but the next Hub start does not start or attach it by itself.
    const spawn = vi.fn(() => proc());
    const off = registry(spawn, [{ id: "ssh:box", start: false }]);
    await new Promise((r) => setTimeout(r, 30));
    expect(spawn).not.toHaveBeenCalled();
    expect(row(off.sides, "ssh:box").state).toBe("off");
    off.sides.close();
  });

  it("ssh ending with 255 before ready ends in error with the next step; host key and unreachable too", async () => {
    for (const [stderr, text] of [["box: Permission denied (publickey).", "Run `ssh box` once in a terminal"], ["Host key verification failed.", "Run `ssh box` once in a terminal"], ["ssh: connect to host box port 22: Connection refused", "is not reachable"]] as const) {
      const { sides } = registry(() => proc({ ready: false, stderr }));
      await expect(sides.start("ssh:box")).rejects.toThrow(text);
      expect(row(sides, "ssh:box")).toMatchObject({ state: "error" });
      expect(row(sides, "ssh:box").message).toContain(text);
      sides.close();
    }
  });
});

describe("SSH Side: Add SSH host and updates", () => {
  it("a host added shows up in the list at once, as SSH: <alias>; an alias that exists is refused", async () => {
    const hosts: string[] = [];
    const sides = createSides({
      targets: [],
      spawn: () => proc(),
      discover: async () => hosts.map((h) => sideTarget("ssh", h)),
      discoverMs: 0,
      addSshHost: (command, alias) => {
        const a = alias ?? command.split(" ").at(-1)!;
        if (hosts.includes(a)) throw new Error(`The host "${a}" already exists in the ssh config.`);
        hosts.push(a);
        return a;
      },
    });
    expect(await sides.addSshHost("ssh box")).toBe("ssh:box");
    // A new host is a Settings candidate until it is added: not in the normal list yet, but manageable.
    expect(sides.list().map((x) => x.label)).not.toContain("SSH: box");
    expect(sides.manageable("ssh:box")).toBe(true);
    expect(sides.prefs("ssh:box", { start: true })).toBe(true);
    expect(sides.list().map((x) => x.label)).toContain("SSH: box");
    await expect(sides.addSshHost("ssh box")).rejects.toThrow("already exists");
    sides.close();
  });
  it("without ssh on the machine there is no Add SSH host", async () => {
    const sides = createSides({ targets: [], spawn: () => proc() });
    await expect(sides.addSshHost("ssh box")).rejects.toThrow("ssh is not available");
    sides.close();
  });
});

async function vi_waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
}
