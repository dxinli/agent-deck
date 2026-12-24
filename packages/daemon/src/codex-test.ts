// Settings › Accounts › Codex API key account › Test (GH-77): one minimal ephemeral `codex exec` proves a key; no
// cheaper CLI call validates it with the server. Runs in a throwaway CODEX_HOME with only the selected key env, so it
// never uses the user's Codex login or writes a rollout/session, and never changes the active account or settings.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexRunResult, CodexRunner } from "./codex-config.ts";

export const CODEX_TEST_PROMPT = "Reply with OK.";
export const CODEX_TEST_TIMEOUT_MS = 60_000;
/** One-shot Codex call: ephemeral (no rollout), read-only sandbox, prompt on stdin (`-`), no user config. */
export const CODEX_TEST_ARGS = ["exec", "--ephemeral", "--sandbox", "read-only", "--color", "never", "--skip-git-repo-check", "--ignore-user-config", "-"];

export type CodexTestOutcome = { ok: true } | { ok: false; code: "codex_auth" | "codex_test_failed"; message: string };

// The throwaway CODEX_HOME is under the system temp dir, which makes Codex print a PATH-alias warning; it is not the failure.
const NOISE_RE = /could not create PATH aliases|Cannot create Codex helper binaries/i;
const STDIN_NOTICE_RE = /^Reading additional input from stdin/i;
const AUTH_RE = /not logged in|please run \/login|invalid api key|incorrect api key|invalid_api_key|authentication_error|authentication failed|unauthorized|\b401\b|\b403\b/i;
const ERROR_RE = /\b(error|failed|failure|refused|denied|unauthorized|invalid|timed out|timeout|disconnected|not found|missing|rejected|cancelled|aborted)\b/i;

/** The test outcome of `codex exec`; the key is masked out of any text. */
export function codexTestOutcome(r: CodexRunResult, key: string): CodexTestOutcome {
  if (r.code === 0) return { ok: true };
  const lines = [r.stderr, r.stdout]
    .flatMap((s) => s.split("\n"))
    .map((l) => l.trim())
    .filter((l) => l && !NOISE_RE.test(l) && !STDIN_NOTICE_RE.test(l));
  const auth = AUTH_RE.test(lines.join("\n"));
  const text = (auth ? lines.find((l) => AUTH_RE.test(l)) : lines.find((l) => ERROR_RE.test(l))) ?? lines[0] ?? `exit ${r.code}`;
  const message = (key ? text.replaceAll(key, "***") : text).slice(0, 200);
  return { ok: false, code: auth ? "codex_auth" : "codex_test_failed", message };
}

/** Runs one minimal ephemeral call with `key` as CODEX_API_KEY in a throwaway CODEX_HOME, cleaned up in every outcome. */
export async function testCodexKey(o: { key: string; runner: CodexRunner; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<CodexTestOutcome> {
  const home = mkdtempSync(join(tmpdir(), "agent-deck-codex-test-"));
  try {
    const env = { ...(o.env ?? process.env), CODEX_HOME: home, CODEX_API_KEY: o.key };
    const r = await o.runner([...CODEX_TEST_ARGS], home, o.timeoutMs ?? CODEX_TEST_TIMEOUT_MS, env, CODEX_TEST_PROMPT);
    return codexTestOutcome(r, o.key);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}