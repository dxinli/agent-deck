// @module-tag user-visible
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_INSTRUCTION, generateCommitMessage, generateConfig, instructionFor, promptFor, unfence } from "../src/commit-message.ts";
import { diffConfig, gitCommitDiff } from "../src/git-write.ts";

if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();

/** A fake `claude` CLI: prints the JSON result selected by FAKE_MODE, or sleeps until killed. */
function fakeCli(script: string): { bin: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "cm-cli-"));
  const bin = join(dir, process.platform === "win32" ? "claude.cmd" : "claude");
  if (process.platform === "win32") writeFileSync(bin, `@echo off\r\nnode -e "${script.replace(/"/g, '\\"')}" %*\r\n`);
  else {
    writeFileSync(bin, `#!/usr/bin/env node\n${script}\n`);
    chmodSync(bin, 0o755);
  }
  return { bin, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
function withCli<T>(script: string, fn: (bin: string) => Promise<T>): Promise<T> {
  const c = fakeCli(script);
  const prev = process.env.CLAUDE_UI_CLAUDE_BIN;
  process.env.CLAUDE_UI_CLAUDE_BIN = c.bin;
  return fn(c.bin).finally(() => {
    if (prev === undefined) delete process.env.CLAUDE_UI_CLAUDE_BIN;
    else process.env.CLAUDE_UI_CLAUDE_BIN = prev;
    c.cleanup();
  });
}
const okScript = (result: string) => `console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: ${JSON.stringify(result)} }));`;
const gen = (signal = new AbortController().signal, extra: Partial<Parameters<typeof generateCommitMessage>[0]> = {}) => generateCommitMessage({ cwd: tmpdir(), prompt: "p", signal, ...extra });

describe("instructionFor", () => {
  const g = { commitMessageInstruction: "global", commitMessageInstructions: { "/p": "mine", "/blank": "  " } as Record<string, string> };
  it("project wins, a blank override or unknown project falls to global, empty global to the built-in", () => {
    expect(instructionFor(g, "/p")).toBe("mine");
    expect(instructionFor(g, "/blank")).toBe("global");
    expect(instructionFor(g, "/other")).toBe("global");
    expect(instructionFor(g, undefined)).toBe("global");
    expect(instructionFor({ ...g, commitMessageInstruction: " " }, "/other")).toBe(DEFAULT_INSTRUCTION);
    expect(instructionFor({ commitMessageInstruction: "", commitMessageInstructions: {} }, "__proto__")).toBe(DEFAULT_INSTRUCTION);
  });
});

describe("prompt of the checked files", () => {
  it("has the hunks of the checked files only, and the truncation note", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cm-")));
    git(root, "init", "-q", "-b", "main");
    for (const f of ["a", "b", "s"]) writeFileSync(join(root, `${f}.txt`), `${f}0\n`);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init");
    writeFileSync(join(root, "a.txt"), `${"x\n".repeat(300)}`);
    writeFileSync(join(root, "b.txt"), "b1\n");
    writeFileSync(join(root, "n.txt"), "new\n");
    writeFileSync(join(root, "s.txt"), "staged\n");
    git(root, "add", "s.txt");
    const keep = diffConfig.maxChars;
    try {
      const d = (await gitCommitDiff(root, { paths: ["a.txt", "n.txt"], allowed: (p) => p.startsWith(root) }))!;
      const p = promptFor("INSTR", d);
      expect(p.startsWith("INSTR\n\n")).toBe(true);
      expect(p).toContain("a.txt");
      expect(p).toContain("+new");
      expect(p).not.toContain("b1");
      expect(p).not.toContain("staged");
      expect(p).not.toContain("truncated");
      diffConfig.maxChars = 300;
      const c = (await gitCommitDiff(root, { paths: ["a.txt", "n.txt"], allowed: (p) => p.startsWith(root) }))!;
      const pc = promptFor("INSTR", c);
      expect(pc).toContain(`The diff was truncated to ${c.diff.length} of ${c.total} characters; the file list above is complete.`);
      expect(pc).toContain("n.txt");
      expect(promptFor("I", { diff: "x", total: 1, cut: "patch" })).toContain("The patch was too large to include; only the file list is given.");
    } finally {
      diffConfig.maxChars = keep;
    }
  });
});

describe("generateCommitMessage", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("runs one-shot claude -p without tools, session, API key or hooks", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-secret");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "tok");
    const script = `const fs=require("fs"); fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ argv: process.argv.slice(2), env: process.env })); ${okScript("feat: x")}`;
    const capture = join(mkdtempSync(join(tmpdir(), "cm-cap-")), "cap.json");
    vi.stubEnv("CAPTURE", capture);
    await withCli(script, async () => expect(await gen()).toBe("feat: x"));
    const seen = JSON.parse((await import("node:fs")).readFileSync(capture, "utf8"));
    expect(seen.argv).toContain("-p");
    expect(seen.argv).toContain("p");
    expect(seen.argv).toContain("--no-session-persistence");
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("haiku");
    expect(seen.argv[seen.argv.indexOf("--system-prompt") + 1]).toContain("length limit");
    expect(seen.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(seen.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
  });
  it("passes the model; a login error is generate_auth, any other error stays generate_failed", async () => {
    const cap = join(mkdtempSync(join(tmpdir(), "cm-cap-")), "cap.json");
    vi.stubEnv("CAPTURE", cap);
    const script = `const fs=require("fs"); fs.writeFileSync(process.env.CAPTURE, JSON.stringify({ argv: process.argv.slice(2) })); ${okScript("m")}`;
    await withCli(script, async () => {
      await gen(new AbortController().signal, { model: "sonnet" });
    });
    expect(JSON.parse((await import("node:fs")).readFileSync(cap, "utf8")).argv).toContain("sonnet");
    await withCli(`console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }));`, async () => {
      await expect(gen()).rejects.toMatchObject({ code: "generate_auth", message: "Not logged in · Please run /login" });
    });
    await withCli(`console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Invalid API key" }));`, async () => {
      await expect(gen()).rejects.toMatchObject({ code: "generate_auth" });
    });
    await withCli(`console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Overloaded" }));`, async () => {
      await expect(gen()).rejects.toMatchObject({ code: "generate_failed" });
    });
  });
  it("unwraps a code fence", async () => {
    await withCli(okScript("```\nfeat: x\n\nbody\n```\n"), async () => expect(await gen()).toBe("feat: x\n\nbody"));
    expect(unfence("  plain  ")).toBe("plain");
  });
  it("an error result carries its text; an empty result is an error", async () => {
    await withCli(`console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Credit balance is too low" }));`, async () => {
      await expect(gen()).rejects.toMatchObject({ code: "generate_failed", message: "Credit balance is too low" });
    });
    await withCli(`console.log(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }));`, async () => {
      await expect(gen()).rejects.toMatchObject({ code: "generate_failed" });
    });
    await withCli(okScript("  "), async () => {
      await expect(gen()).rejects.toMatchObject({ code: "generate_failed", message: "Claude returned no message" });
    });
  });
  it("cancel and timeout kill the CLI process", async () => {
    const wait = `setTimeout(() => {}, 10000);`;
    const c = new AbortController();
    await withCli(wait, async () => {
      const p = gen(c.signal);
      setTimeout(() => c.abort(), 30);
      await expect(p).rejects.toMatchObject({ code: "cancelled" });
      await expect(gen(AbortSignal.abort())).rejects.toMatchObject({ code: "cancelled" });
      const keep = generateConfig.timeout;
      generateConfig.timeout = 60;
      try {
        await expect(gen()).rejects.toMatchObject({ code: "timeout" });
      } finally {
        generateConfig.timeout = keep;
      }
    });
  });
});
