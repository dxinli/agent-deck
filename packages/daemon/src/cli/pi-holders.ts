// The read-only live Pi holder probe (GH-88, ADR-0014; C5): Pi 1.11.0 has no session lock, keeps no session file
// descriptor open and overwrites its process title/argv with `pi`, so neither a session id nor a session path is
// observable. On Linux `/proc` still reveals that a process is Pi, its launch working directory (Pi does not chdir on
// `--session`/`--resume`, verified against 1.11.0) and its initial environment. agent-deck launches its own Pi TUI
// Sessions with an internal session-id environment marker so those exact conversations are identifiable; every other
// (user terminal) Pi process is treated conservatively: it may have opened any conversation through its hidden
// arguments, so adoption must fail closed while one runs.
//
// The probe only stats/reads directory entries, files and symlinks under the process filesystem root: it never creates,
// locks, modifies or deletes a Pi file (or a file of any kind) and never signals a process.
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";

/** The internal environment variable a agent-deck launch adds to its Pi process: the CLI conversation it was started for. */
export const PI_HOLDER_SESSION_ENV = "PI_UI_CLI_SESSION_ID";
/** The stable TUI Session id a agent-deck launch adds to its Pi process: unlike the launch conversation id, it does not
 *  change when Pi switches conversations in-process (`/new`, `/resume`, `/fork`). */
export const PI_HOLDER_TUI_SESSION_ENV = "PI_UI_TUI_SESSION_ID";

/** One live Pi process the probe could inspect. */
export type PiLiveProcess = {
  pid: number;
  /** The process launch directory from `/proc/<pid>/cwd`; absent when unreadable. */
  cwd?: string;
  /** The CLI conversation id agent-deck launched this process for (`PI_UI_CLI_SESSION_ID`), when present. */
  managedSessionId?: string;
  /** The stable TUI Session id agent-deck launched this process for (`PI_UI_TUI_SESSION_ID`), when present. */
  managedTuiSessionId?: string;
};

/** One strictly read-only snapshot of the live Pi processes. */
export type PiHolderSnapshot = {
  /** Inspectable live Pi processes, sorted by pid. */
  processes: PiLiveProcess[];
  /** A visible process could not be fully inspected: the absence of a holder is not proven (fail closed). */
  uncertain: boolean;
};

/** The platform's live Pi holder probe. */
export type PiHolderProbe = {
  /** Whether this platform has a usable process view (`/proc`); false keeps Continue in TUI a capability gap. */
  readonly supported: boolean;
  /** A read-only snapshot; never throws. */
  snapshot(): PiHolderSnapshot;
};

export type ProcPiHolderProbeOptions = {
  /** The process filesystem root (default `/proc`); injectable for tests. */
  procRoot?: string;
  /** The process id to ignore (the daemon itself); default `process.pid`. */
  selfPid?: number;
};

const isGone = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
};

const baseName = (value: string): string => {
  const normalized = value.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? normalized : normalized.slice(slash + 1);
};

const PI_PACKAGE_RE = /(^|[\\/])@earendil-works[\\/]pi-coding-agent([\\/]|$)/;

/** True when the process metadata names a Pi CLI process (`pi`, or its node entry path before the process title is set).
 *  A bare `pi` argument (e.g. `grep pi`) is not a Pi path. */
export const isPiProcess = (comm: string, argv: readonly string[]): boolean =>
  comm === "pi" || argv.some((arg) => ((arg.includes("/") || arg.includes("\\")) && baseName(arg) === "pi") || PI_PACKAGE_RE.test(arg));

/** The Linux `/proc` probe (a readable process filesystem). Strictly read-only from construction to snapshot. */
export function createProcPiHolderProbe(o: ProcPiHolderProbeOptions = {}): PiHolderProbe {
  const root = o.procRoot ?? "/proc";
  const selfPid = o.selfPid ?? process.pid;
  let supported = false;
  try {
    supported = statSync(root).isDirectory();
    if (supported) readdirSync(root);
  } catch {
    supported = false;
  }

  return {
    supported,
    snapshot() {
      if (!supported) return { processes: [], uncertain: false };
      let names: string[];
      try {
        names = readdirSync(root);
      } catch {
        return { processes: [], uncertain: true };
      }
      const processes: PiLiveProcess[] = [];
      let uncertain = false;
      for (const name of names) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid === selfPid) continue;
        const dir = join(root, name);
        let comm: string;
        try {
          comm = readFileSync(join(dir, "comm"), "utf8").replace(/\0/g, "").trim();
        } catch (e) {
          if (isGone(e)) continue;
          uncertain = true;
          continue;
        }
        let argv: string[] = [];
        if (comm !== "pi") {
          try {
            argv = readFileSync(join(dir, "cmdline"), "utf8").split("\0").map((s) => s.trim()).filter(Boolean);
          } catch (e) {
            if (isGone(e)) continue;
            uncertain = true;
            continue;
          }
        }
        if (!isPiProcess(comm, argv)) continue;

        let cwd: string | undefined;
        try {
          const target = readlinkSync(join(dir, "cwd"));
          if (target) cwd = target;
        } catch (e) {
          if (isGone(e)) continue;
          uncertain = true;
        }
        let envRaw: string | undefined;
        try {
          envRaw = readFileSync(join(dir, "environ"), "utf8");
        } catch (e) {
          if (isGone(e)) continue;
          uncertain = true;
        }
        let managedSessionId: string | undefined;
        let managedTuiSessionId: string | undefined;
        if (envRaw) {
          for (const entry of envRaw.split("\0")) {
            if (entry.startsWith(`${PI_HOLDER_SESSION_ENV}=`)) {
              const value = entry.slice(PI_HOLDER_SESSION_ENV.length + 1).trim();
              if (value) managedSessionId = value;
            } else if (entry.startsWith(`${PI_HOLDER_TUI_SESSION_ENV}=`)) {
              const value = entry.slice(PI_HOLDER_TUI_SESSION_ENV.length + 1).trim();
              if (value) managedTuiSessionId = value;
            }
          }
        }
        processes.push({ pid, ...(cwd && { cwd }), ...(managedSessionId && { managedSessionId }), ...(managedTuiSessionId && { managedTuiSessionId }) });
      }
      processes.sort((a, b) => a.pid - b.pid);
      return { processes, uncertain };
    },
  };
}