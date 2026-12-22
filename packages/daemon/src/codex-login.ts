// Held `codex mcp login --no-browser` process lifecycle (GH-74): starts the CLI login process, scans its output for
// the authorization URL, writes the pasted callback URL to stdin and closes/reaps the process. Kept separate from the
// Codex config dialogs (codex-config.ts) because it owns a long-lived child process rather than request/reply CRUD.
import { spawn } from "node:child_process";
import { codexBin, CODEX_MISSING_HINT } from "./codex-bin.ts";
import { ConfigError } from "./config.ts";
import type { CodexRunResult } from "./codex-config.ts";

const firstLine = (t: string) => t.trim().split("\n")[0]?.trim() ?? "";

export type CodexLoginHandle = {
  /** Resolves with the authorization URL printed by `codex mcp login --no-browser`. */
  authUrl: Promise<string>;
  /** Writes the pasted redirect URL as the single line the CLI reads from stdin. */
  submit(callbackUrl: string): void;
  /** Resolves when the login process exits; never rejects (a spawn error resolves a non-zero result). */
  done: Promise<CodexRunResult>;
  /** Ends the login process (replaced, timed out or finished). */
  close(): void;
};
export type CodexLoginRunner = (args: string[], cwd: string) => CodexLoginHandle;

const LOGIN_OUTPUT_LIMIT = 256 * 1024;
/** A held `codex mcp login` process is ended after this long without a pasted callback. */
export const CODEX_LOGIN_FLOW_TIMEOUT_MS = 10 * 60_000;

/** The authorization URL of `codex mcp login --no-browser` output: the URL line after its prompt, else the first URL printed. `final` false waits for the line ending when the process is still printing. */
export function codexLoginAuthUrl(output: string, final = true): string | undefined {
  const marker = output.indexOf("Authorize the MCP server");
  const text = marker >= 0 ? output.slice(marker) : output;
  const ended = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  for (const raw of final || ended ? lines : lines.slice(0, -1)) {
    const line = raw.trim();
    if (/^https?:\/\/\S+$/.test(line)) return line;
  }
  if (!final && !ended) return undefined;
  const m = /https?:\/\/[^\s"'<>`]+/.exec(text);
  return m?.[0]?.replace(/[),.;]+$/, "");
}

/** Starts `codex mcp login` as a process held open for the pasted callback URL. `submit` writes the line and closes stdin. */
export const spawnCodexLogin: CodexLoginRunner = (args, cwd) => {
  let bin: string;
  try {
    bin = codexBin();
  } catch (e) {
    throw new ConfigError("cli_missing", `${(e as Error).message}. ${CODEX_MISSING_HINT}`);
  }
  const child = spawn(bin, args, { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let settledUrl = false;
  let resolveUrl!: (u: string) => void;
  let rejectUrl!: (e: Error) => void;
  const authUrl = new Promise<string>((res, rej) => ((resolveUrl = res), (rejectUrl = rej)));
  // The caller awaits authUrl; mark it handled so a late spawn error before that await cannot crash the daemon.
  void authUrl.catch(() => {});
  let resolveDone!: (r: CodexRunResult) => void;
  const done = new Promise<CodexRunResult>((res) => (resolveDone = res));
  const add = (prev: string, chunk: string) => (prev.length >= LOGIN_OUTPUT_LIMIT ? prev : (prev + chunk).slice(0, LOGIN_OUTPUT_LIMIT));
  const scan = (final = false) => {
    if (settledUrl) return;
    const url = codexLoginAuthUrl(stderr && stdout ? `${stdout}\n${stderr}` : stdout || stderr, final);
    if (url) (settledUrl = true), resolveUrl(url);
  };
  const append = (chunk: string, err: boolean) => {
    if (err) stderr = add(stderr, chunk);
    else stdout = add(stdout, chunk);
    scan();
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (c: string) => append(c, false));
  child.stderr?.on("data", (c: string) => append(c, true));
  child.stdin?.on("error", () => {});
  child.on("error", (e) => {
    if (!settledUrl) (settledUrl = true), rejectUrl(new ConfigError("cli_failed", e.message));
    resolveDone({ code: 127, stdout, stderr: `${stderr}${stderr ? "\n" : ""}${e.message}` });
  });
  child.on("close", (code, signal) => {
    scan(true);
    const result = { code: code ?? (signal ? 1 : 0), stdout, stderr };
    if (!settledUrl) {
      settledUrl = true;
      rejectUrl(new ConfigError(result.code === 127 ? "cli_missing" : "cli_failed", firstLine(stderr) || firstLine(stdout) || `codex mcp login exited with code ${result.code}`));
    }
    resolveDone(result);
  });
  let closed = false;
  return {
    authUrl,
    submit(callbackUrl) {
      try {
        child.stdin?.write(`${callbackUrl}\n`);
        child.stdin?.end();
      } catch {
        // The process may have exited; `done` carries its result.
      }
    },
    done,
    close() {
      if (closed) return;
      closed = true;
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    },
  };
};

