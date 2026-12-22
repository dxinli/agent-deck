// Held `pi mcp login` process lifecycle (GH-90): Pi's interactive OAuth login needs a TTY on stdin to accept a
// pasted redirect URL (it only falls back to the local browser callback without one), so the process runs under a
// managed PTY. The daemon scans the terminal output for the authorization URL, writes the pasted callback URL into
// the PTY and closes/reaps the process on cancel, timeout or dialog close. Credentials stay in Pi's own store.
import { spawn, type IPty } from "node-pty";
import { piBin, PI_MISSING_HINT } from "./pi-bin.ts";
import { ConfigError, redactUrl } from "./config.ts";
import type { PiRunResult } from "./pi-config.ts";

export type PiLoginHandle = {
  /** Resolves with the authorization URL printed by `pi mcp login`. */
  authUrl: Promise<string>;
  /** Writes the pasted redirect URL as the line the CLI reads from stdin. */
  submit(callbackUrl: string): void;
  /** Resolves when the login process exits; never rejects (a spawn error resolves a non-zero result). */
  done: Promise<PiRunResult>;
  /** Ends the login process (cancelled, timed out or finished). */
  close(): void;
};
export type PiLoginRunner = (args: string[], cwd: string) => PiLoginHandle;

const LOGIN_OUTPUT_LIMIT = 256 * 1024;
/** A held `pi mcp login` process is ended after this long without a completed sign-in. */
export const PI_LOGIN_FLOW_TIMEOUT_MS = 10 * 60_000;

const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Terminal output without ANSI sequences, with CRLF as LF. */
export const stripPiTerminalCodes = (text: string) => text.replace(ANSI_OSC, "").replace(ANSI_CSI, "").replace(/\r/g, "\n");

const TOKEN_PARAM = /\b(access_token|refresh_token|id_token|token|code|state|client_secret)=([^&\s"'<>]+)/gi;

/** CLI text safe to show in the dialog: no ANSI/control characters, no URL query/userinfo/fragment or token values. */
export function sanitizePiLoginText(text: string, secrets: readonly string[] = []): string {
  let out = stripPiTerminalCodes(text);
  for (const secret of secrets) {
    const s = secret.trim();
    if (s) out = out.split(s).join("[redacted]");
  }
  out = out.replace(/https?:\/\/[^\s"'<>`]+/g, (match) => {
    const trailing = /[),.;]+$/.exec(match)?.[0] ?? "";
    const core = trailing ? match.slice(0, -trailing.length) : match;
    let safe = redactUrl(core);
    const hash = safe.indexOf("#");
    if (hash >= 0) safe = `${safe.slice(0, hash)}#***`;
    return safe + trailing;
  });
  out = out.replace(TOKEN_PARAM, "$1=***");
  return out.replace(CONTROL, "").replace(/\s+/g, " ").trim();
}

/**
 * The authorization URL of `pi mcp login` output: the URL line after Pi's sign-in prompt, else the first URL printed.
 * `final` false waits for the line ending when the process is still printing.
 */
export function piLoginAuthUrl(output: string, final = true): string | undefined {
  const text = stripPiTerminalCodes(output);
  const marker = text.indexOf('Sign in to MCP server "');
  const scope = marker >= 0 ? text.slice(marker) : text;
  const ended = /\n$/.test(scope);
  const lines = scope.split("\n");
  for (const raw of final || ended ? lines : lines.slice(0, -1)) {
    const line = raw.trim();
    if (/^https?:\/\/\S+$/.test(line)) return line;
  }
  if (!final && !ended) return undefined;
  const m = /https?:\/\/[^\s"'<>`]+/.exec(scope);
  return m?.[0]?.replace(/[),.;]+$/, "");
}

const NOISE_LINE = (line: string) =>
  /^https?:\/\//i.test(line) || line.startsWith("If the browser cannot reach this machine") || line.startsWith("Sign in to MCP server ");
const ERROR_LINE = /^(?:Error:|No MCP server\b|MCP server\b|Sign-in to MCP server\b|Signed in, but\b|Already signed in\b|Usage:|--timeout\b|Unknown mcp command\b)/;

/** The CLI's error line from PTY output (past the authorization URL, prompt and echoed callback), sanitized. */
export function piLoginErrorMessage(output: string, fallback: string, secrets: readonly string[] = []): string {
  const lines = stripPiTerminalCodes(output)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !NOISE_LINE(l));
  const picked = [...lines].reverse().find((l) => ERROR_LINE.test(l)) ?? lines.at(-1);
  const message = sanitizePiLoginText(picked ?? fallback, secrets) || sanitizePiLoginText(fallback, secrets);
  return message.slice(0, 400);
}

/** Starts `pi mcp login` in a PTY held open for the pasted callback URL. `submit` writes the line into the terminal. */
export const spawnPiLogin: PiLoginRunner = (args, cwd) => {
  let bin: string;
  try {
    bin = piBin();
  } catch (e) {
    throw new ConfigError("cli_missing", `${(e as Error).message}. ${PI_MISSING_HINT}`);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  let pty: IPty;
  try {
    pty = spawn(bin, args, { name: "xterm-256color", cols: 200, rows: 50, cwd, env });
  } catch (e) {
    throw new ConfigError("cli_failed", sanitizePiLoginText((e as Error).message) || "could not start pi mcp login");
  }
  let output = "";
  let settledUrl = false;
  let exited = false;
  let closed = false;
  let resolveUrl!: (u: string) => void;
  let rejectUrl!: (e: Error) => void;
  const authUrl = new Promise<string>((res, rej) => ((resolveUrl = res), (rejectUrl = rej)));
  // The caller awaits authUrl; mark it handled so a late spawn error before that await cannot crash the daemon.
  void authUrl.catch(() => {});
  let resolveDone!: (r: PiRunResult) => void;
  const done = new Promise<PiRunResult>((res) => (resolveDone = res));
  const add = (prev: string, chunk: string) => (prev.length >= LOGIN_OUTPUT_LIMIT ? prev : (prev + chunk).slice(0, LOGIN_OUTPUT_LIMIT));
  const scan = (final = false) => {
    if (settledUrl) return;
    const url = piLoginAuthUrl(output, final);
    if (url) (settledUrl = true), resolveUrl(url);
  };
  pty.onData((chunk: string) => {
    output = add(output, chunk);
    scan();
  });
  pty.onExit(({ exitCode }) => {
    exited = true;
    scan(true);
    const result: PiRunResult = { code: exitCode ?? 1, stdout: output, stderr: "" };
    if (!settledUrl) {
      settledUrl = true;
      if (result.code === 0 && /Already signed in to MCP server/i.test(stripPiTerminalCodes(output))) {
        rejectUrl(new ConfigError("already_signed_in", piLoginErrorMessage(output, "Already signed in")));
      } else {
        rejectUrl(
          new ConfigError(
            result.code === 127 ? "cli_missing" : "cli_failed",
            piLoginErrorMessage(output, `pi mcp login exited with code ${result.code}`),
          ),
        );
      }
    }
    resolveDone(result);
  });
  return {
    authUrl,
    submit(callbackUrl) {
      if (closed) return;
      try {
        // Enter in a terminal line editor is CR.
        pty.write(`${callbackUrl}\r`);
      } catch {
        // The process may have exited; `done` carries its result.
      }
    },
    done,
    close() {
      if (closed) return;
      closed = true;
      if (exited) return;
      try {
        pty.kill();
      } catch {
        // Already exited.
      }
    },
  };
};
