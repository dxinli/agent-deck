// @module-tag user-visible
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCodexCli, type CodexRunner } from "../src/codex-config.ts";
import { CODEX_TEST_ARGS, CODEX_TEST_PROMPT, CODEX_TEST_TIMEOUT_MS, codexTestOutcome, testCodexKey } from "../src/codex-test.ts";

const KEY = "sk-codex-TESTSECRET";
const PATH_WARNING = 'WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries because CODEX_HOME resolves to "/tmp/x" under the system temporary directory "/tmp". Set CODEX_HOME to an existing writable directory outside the system temporary directory.';
const result = (code: number, stderr = "", stdout = "") => ({ code, stdout, stderr });

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeCodex(script: string): string {
  const dir = temp("codex-test-bin-");
  const bin = join(dir, "codex");
  writeFileSync(bin, `#!/usr/bin/env node\n${script}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe("codexTestOutcome", () => {
  it("is ok when codex exec exits 0", () => {
    expect(codexTestOutcome(result(0, PATH_WARNING), KEY)).toEqual({ ok: true });
  });

  it("auth refusals are codex_auth, ignoring the CODEX_HOME PATH warning", () => {
    const out = codexTestOutcome(result(1, `${PATH_WARNING}\nError: 401 Unauthorized: Incorrect API key provided: ${KEY}\nmore`), KEY);
    expect(out).toEqual({ ok: false, code: "codex_auth", message: "Error: 401 Unauthorized: Incorrect API key provided: ***" });
    for (const line of ["invalid_api_key", "Incorrect API key provided", "Not logged in. Run `codex login` or set CODEX_API_KEY.", "403 Forbidden"]) {
      expect(codexTestOutcome(result(1, `${PATH_WARNING}\n${line}`), KEY), line).toMatchObject({ ok: false, code: "codex_auth" });
    }
    const logged = codexTestOutcome(result(1, `${PATH_WARNING}\n2026-12-22T12:18:00Z ERROR codex_models_manager::manager: failed to refresh available models\nError: 401 Unauthorized: invalid key`), KEY);
    expect(logged).toEqual({ ok: false, code: "codex_auth", message: "Error: 401 Unauthorized: invalid key" });
  });

  it("other failures are codex_test_failed with the first meaningful line", () => {
    expect(codexTestOutcome(result(1, `${PATH_WARNING}\nstream disconnected before completion\nmore`), KEY)).toEqual({ ok: false, code: "codex_test_failed", message: "stream disconnected before completion" });
    expect(codexTestOutcome(result(2, PATH_WARNING), KEY)).toEqual({ ok: false, code: "codex_test_failed", message: "exit 2" });
  });

  it("masks the key, keeps the first line, cuts at 200 characters", () => {
    expect(codexTestOutcome(result(1, `bad ${KEY}\nsecond`), KEY)).toMatchObject({ message: "bad ***" });
    expect(codexTestOutcome(result(1, `x ${KEY}`), KEY)).toMatchObject({ message: "x ***" });
    const m = (codexTestOutcome(result(1, "a".repeat(500)), KEY) as { message: string }).message;
    expect(m).toHaveLength(200);
  });
});

describe("testCodexKey", () => {
  it("runs one ephemeral read-only codex exec with the selected key in an isolated CODEX_HOME and cleans it up", async () => {
    const calls: { args: string[]; cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; stdin?: string; homeExisted: boolean }[] = [];
    let home = "";
    const runner: CodexRunner = async (args, cwd, timeoutMs, env, stdin) => {
      home = env?.CODEX_HOME ?? "";
      calls.push({ args, cwd, timeoutMs, env, stdin, homeExisted: !!home && existsSync(home) });
      return result(0, PATH_WARNING);
    };
    expect(await testCodexKey({ key: KEY, runner })).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.args).toEqual(CODEX_TEST_ARGS);
    expect(c.args.slice(0, 7)).toEqual(["exec", "--ephemeral", "--sandbox", "read-only", "--color", "never", "--skip-git-repo-check"]);
    expect(c.args).toContain("--ignore-user-config");
    expect(c.args.at(-1)).toBe("-");
    expect(c.args).not.toContain("--json");
    expect(c.args).not.toContain("--model");
    expect(c.stdin).toBe(CODEX_TEST_PROMPT);
    expect(c.timeoutMs).toBe(CODEX_TEST_TIMEOUT_MS);
    expect(c.cwd).toBe(home);
    expect(home.startsWith(tmpdir())).toBe(true);
    expect(home).not.toBe(join(process.env.HOME ?? "", ".codex"));
    expect(c.env?.CODEX_API_KEY).toBe(KEY);
    expect(c.homeExisted).toBe(true);
    expect(existsSync(home)).toBe(false);
  });

  it("removes the throwaway CODEX_HOME even when the runner fails", async () => {
    let home = "";
    const runner: CodexRunner = async (_args, _cwd, _timeoutMs, env) => {
      home = env?.CODEX_HOME ?? "";
      throw new Error("boom");
    };
    await expect(testCodexKey({ key: KEY, runner })).rejects.toThrow("boom");
    expect(home).not.toBe("");
    expect(existsSync(home)).toBe(false);
  });

  it("passes argv, prompt and key env through the real CLI runner and reports a refusal", async () => {
    const cap = join(temp("codex-test-cap-"), "cap.json");
    vi.stubEnv("CODEX_UI_CODEX_BIN", fakeCodex(`const fs=require("fs"); let input=""; process.stdin.on("data",(d)=>input+=d); process.stdin.on("end",()=>{ fs.writeFileSync(${JSON.stringify(cap)}, JSON.stringify({ argv: process.argv.slice(2), input, key: process.env.CODEX_API_KEY, home: process.env.CODEX_HOME })); process.stderr.write(${JSON.stringify(`${PATH_WARNING}\n`)}); process.stderr.write("401 Unauthorized: bad key\\n"); process.exit(1); });`));
    const r = await testCodexKey({ key: KEY, runner: runCodexCli });
    expect(r).toMatchObject({ ok: false, code: "codex_auth", message: "401 Unauthorized: bad key" });
    const seen = JSON.parse(readFileSync(cap, "utf8"));
    expect(seen.argv).toEqual(CODEX_TEST_ARGS);
    expect(seen.input).toBe(CODEX_TEST_PROMPT);
    expect(seen.key).toBe(KEY);
    expect(seen.home).not.toBe(join(process.env.HOME ?? "", ".codex"));
    expect(existsSync(seen.home)).toBe(false);
  });

  it("reports a missing Codex CLI clearly", async () => {
    vi.stubEnv("CODEX_UI_CODEX_BIN", join(tmpdir(), "no-such-codex-gh77"));
    await expect(testCodexKey({ key: KEY, runner: runCodexCli })).rejects.toMatchObject({ code: "cli_missing", message: expect.stringContaining("Install Codex CLI") });
  });
});