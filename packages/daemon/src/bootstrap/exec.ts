// The one process seam of the bootstrap modules: tests inject a fake, the CLI runs spawnSync.
import { spawnSync } from "node:child_process";

export type ExecResult = { code: number | null; stdout: string; stderr: string; error?: string };
/** `inherit`: the child shares this terminal (an interactive sudo password prompt); stdout/stderr are then empty. */
export type ExecOptions = { timeoutMs?: number; inherit?: boolean };
export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export const defaultExec: Exec = async (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 10_000,
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (r.error) return { code: r.status, stdout: "", stderr: "", error: r.error.message };
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** First line of a command's failure detail. */
export const execError = (r: ExecResult) => (r.error || r.stderr.trim() || r.stdout.trim() || `exit ${r.code ?? "unknown"}`).split(/\r?\n/)[0]!;
