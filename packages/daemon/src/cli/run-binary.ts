// One bounded command run for the CLI adapters (version and feature probes): a 5 s timeout, a missing binary answers
// status 127 like a shell, and it never throws or rejects.
import { spawn } from "node:child_process";
import type { CliVersionRun } from "./adapter.ts";

/** The timeout of one probe run (version / features list): long enough for a cold CLI start, short enough to bound a hang. */
export const RUN_BINARY_TIMEOUT_MS = 5_000;

/** Runs `bin args` with a timeout; resolves `{ status, stdout, stderr }` and never rejects (ENOENT → 127). */
export const runBinary = (bin: string, args: string[], timeoutMs = RUN_BINARY_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<CliVersionRun> =>
  new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(env && { env: { ...process.env, ...env } }) });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => (stdout += d));
    child.stderr?.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    const done = (status: number) => {
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, stdout, stderr });
    };
    child.on("error", (err) => done((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1));
    child.on("close", (code) => done(code ?? 1));
  });
