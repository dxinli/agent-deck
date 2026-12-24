// @module-tag user-visible
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/config.ts";
import { exitOnSignal } from "../src/exit-log.ts";

const dir = mkdtempSync(join(tmpdir(), "exit-log-"));
const src = (f: string) => new URL(`../src/${f}`, import.meta.url).pathname;
const run = (body: string) => {
  const f = join(dir, `${Math.random()}.ts`);
  writeFileSync(f, `import { logExit } from ${JSON.stringify(src("exit-log.ts"))};\nlogExit(process, console.error);\n${body}`);
  return spawnSync(process.execPath, [f], { encoding: "utf8" });
};

describe("logExit", () => {
  it("logs an uncaught exception with its stack, then exits 1", () => {
    const r = run('setTimeout(() => { throw new Error("boom"); }, 1);');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/uncaughtException: Error: boom\n\s+at /);
    expect(r.stderr).toContain("exit, code 1");
  });
  it("logs an unhandled rejection, then exits 1 as Node does", () => {
    const r = run('Promise.reject(new Error("nope"));');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unhandledRejection: Error: nope/);
  });
});

describe.skipIf(process.platform === "win32")("exitOnSignal", () => {
  // Windows has no POSIX signals: child.kill(sig) is TerminateProcess, so no handler runs and there is no signal exit code to assert.
  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("%s runs cleanup, logs the exit line and exits %i", async (sig, code) => {
    const f = join(dir, `${Math.random()}.ts`);
    writeFileSync(f, `import { exitOnSignal, logExit } from ${JSON.stringify(src("exit-log.ts"))};\nlogExit(process, console.error);\nexitOnSignal(process, () => console.error("cleanup"));\nsetInterval(() => {}, 1000);\nconsole.error("ready");`);
    const child = spawn(process.execPath, [f], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => ((err += d), err.includes("ready") && !child.killed && child.kill(sig)));
    const status = await new Promise((r) => child.on("exit", r));
    expect(status).toBe(code);
    expect(err).toMatch(new RegExp(`cleanup\\n.*exit, code ${code}`));
  });
});

describe("exitOnSignal async cleanup (fake process)", () => {
  const fake = () => Object.assign(new EventEmitter(), { exit: vi.fn() });
  it("waits for an async cleanup before exiting 128 + the signal number", async () => {
    const proc = fake();
    let finish!: () => void;
    const cleanup = vi.fn(() => new Promise<void>((r) => (finish = r)));
    exitOnSignal(proc as never, cleanup);
    proc.emit("SIGTERM");
    await Promise.resolve();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(proc.exit).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(143));
  });
  it("a second signal while cleanup runs exits at once", () => {
    const proc = fake();
    exitOnSignal(proc as never, () => new Promise<void>(() => {}));
    proc.emit("SIGINT");
    expect(proc.exit).not.toHaveBeenCalled();
    proc.emit("SIGTERM");
    expect(proc.exit).toHaveBeenCalledWith(143);
  });
});

describe("runCli stdin", () => {
  it("a child that exits before reading a large stdin rejects/resolves, not crashes", async () => {
    const old = process.env.AGENT_DECK_CLAUDE_BIN;
    // Any program that exits 0 without reading stdin; there is no `true` on Windows.
    process.env.AGENT_DECK_CLAUDE_BIN = process.platform === "win32" ? "hostname" : execFileSync("which", ["true"], { encoding: "utf8" }).trim();
    try {
      const r = await runCli([], dir, "x".repeat(1 << 22));
      expect(r.code).toBe(0);
    } finally {
      if (old === undefined) delete process.env.AGENT_DECK_CLAUDE_BIN;
      else process.env.AGENT_DECK_CLAUDE_BIN = old;
    }
  });
});
