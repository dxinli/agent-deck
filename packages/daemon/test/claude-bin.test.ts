// @module-tag user-visible
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findClaudeBin, claudeBin } from "../src/claude-bin.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("claudeBin", () => {
  it("finds claude on PATH (an executable file) and honours AGENT_DECK_CLAUDE_BIN", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-bin-"));
    dirs.push(root);
    const dir = join(root, "bin");
    mkdirSync(dir);
    const file = join(dir, "claude");
    writeFileSync(file, "#!/bin/sh\n");
    if (process.platform !== "win32") chmodSync(file, 0o755);
    const bin = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
    if (process.platform === "win32") writeFileSync(bin, "");
    const env = { PATH: dir, ...(process.platform === "win32" && { PATHEXT: ".EXE" }) };
    expect(findClaudeBin(env as NodeJS.ProcessEnv, process.platform)).toBe(bin);
    expect(claudeBin(env as NodeJS.ProcessEnv, process.platform)).toBe(bin);
    expect(findClaudeBin({ ...env, AGENT_DECK_CLAUDE_BIN: file } as NodeJS.ProcessEnv, process.platform)).toBe(file);
  });

  it("returns undefined / throws with an install hint when no CLI is installed or the override is wrong", () => {
    const env = { PATH: join(tmpdir(), "no-claude-here"), AGENT_DECK_CLAUDE_BIN: join(tmpdir(), "missing-claude") };
    expect(findClaudeBin(env as NodeJS.ProcessEnv, process.platform)).toBeUndefined();
    expect(() => claudeBin(env as NodeJS.ProcessEnv, process.platform)).toThrow(/AGENT_DECK_CLAUDE_BIN|not installed/);
    expect(() => claudeBin({ PATH: "" } as NodeJS.ProcessEnv, process.platform)).toThrow(/AGENT_DECK_CLAUDE_BIN|not installed/);
  });
});
