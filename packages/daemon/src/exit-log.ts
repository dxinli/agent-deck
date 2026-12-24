import { constants } from "node:os";

/**
 * Leaves the reason of a daemon exit in the log. Uses the monitor event, so Node's own policy stays: an uncaught exception, and an unhandled rejection
 * (Node 15+ raises it as one), still end the process with code 1 after the line is written. A swallowed fault would leave the daemon in an unknown state.
 */
export function logExit(proc: Pick<NodeJS.Process, "on">, log: (line: string) => void) {
  proc.on("uncaughtExceptionMonitor", (err, origin) => log(`agent-deck daemon: ${origin}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
  proc.on("exit", (code) => log(`agent-deck daemon: exit, code ${code}`));
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/**
 * SIGINT, SIGTERM, SIGHUP: await `cleanup` (sync or async), then exit 128 + the signal number (as a shell reports it). Through exit, so the
 * exit line is logged. A second signal while cleanup runs exits at once.
 */
export function exitOnSignal(proc: Pick<NodeJS.Process, "on" | "exit">, cleanup: () => void | Promise<void> = () => {}) {
  let exiting = false;
  let exited = false;
  const leave = (code: number) => {
    if (exited) return;
    exited = true;
    proc.exit(code);
  };
  for (const s of SIGNALS) {
    proc.on(s, () => {
      if (exiting) return leave(128 + constants.signals[s]);
      exiting = true;
      void Promise.resolve()
        .then(cleanup)
        .catch((e) => console.error(`agent-deck daemon: signal cleanup failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => leave(128 + constants.signals[s]));
    });
  }
}
