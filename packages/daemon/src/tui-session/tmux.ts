// The tmux contract of the TUI Session mode (DESIGN section 7, ADR-0002): every command is an argv array (never a
// string-concatenated command, C9); the runner it is handed to is injected so tests assert exact argv and stdout parsing
// without spawning tmux (C11). Socket and config file come from the caller (<stateDir>/tmux.sock, <configDir>/tmux.conf).
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { quote } from "./quote.ts";

/** One `adeck_*` tmux session as the reconcile probe reads it: its pane is alive, its exit code, its cwd, its command. */
export type PaneProbe = { dead: boolean; exitCode?: number; cwd: string; command: string };

/** The startup reconcile probe: every session name and the pane of each `adeck_*` one. */
export type ReconcileProbe = { names: string[]; panes: Map<string, PaneProbe> };

/** One tmux run: its exit status and captured output. */
export type TmuxRun = { status: number; stdout: string; stderr: string };

/** Runs one tmux command (argv). Injected in tests; the default spawns tmux detached (daemon exit must not kill it, C3). */
export type TmuxRunner = (argv: string[]) => Promise<TmuxRun>;

/** A tmux failure as the wire sees it: `code` is a wire error code (the tui.create comment lists them), `message` is for the user. */
export type TmuxError = { code: string; message: string };

export type TmuxAdapterOptions = {
  /** The tmux server socket (<stateDir>/tmux.sock). */
  socket: string;
  /** Server config file (<configDir>/tmux.conf); passed with -f. */
  configFile?: string;
  /** The tmux binary; default "tmux" on PATH (C12: absent tmux is reported, not worked around). */
  tmuxBin?: string;
  /** Injected command runner (tests); default spawns tmux. */
  run?: TmuxRunner;
};

/** Default guards for every default tmux child (ADR-0051 §3): 5 s timeout and an explicit output cap, so a hung tmux
 *  client or a runaway probe never holds creation/polling forever or grows memory without bound. */
export const TMUX_RUN_TIMEOUT_MS = 5_000;
export const TMUX_RUN_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export type SpawnRunnerOptions = { timeoutMs?: number; maxBufferBytes?: number };

/** Builds the default runner: one detached tmux process; a missing binary reports status 127 like a shell would. A
 *  timeout or exceeded output cap kills the child and resolves a failed run, which flows into the existing tmux
 *  probe-failure fallback (`failOf` -> tmux_failed / tmux_missing paths). */
export function createSpawnRunner(o: SpawnRunnerOptions = {}): TmuxRunner {
  const timeoutMs = o.timeoutMs ?? TMUX_RUN_TIMEOUT_MS;
  const maxBufferBytes = o.maxBufferBytes ?? TMUX_RUN_MAX_BUFFER_BYTES;
  return (argv) =>
    new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const kill = () => {
        try {
          child.kill("SIGKILL");
        } catch {}
      };
      const done = (status: number, failure?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const out = Buffer.concat(stdout).toString("utf8");
        const base = Buffer.concat(stderr).toString("utf8");
        const err = failure ? (base ? `${base}\n${failure}` : failure) : base;
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ status, stdout: out, stderr: err });
      };
      const onData = (target: Buffer[]) => (d: Buffer) => {
        if (settled) return;
        bytes += d.length;
        if (bytes > maxBufferBytes) {
          kill();
          done(1, `tmux command output exceeded ${maxBufferBytes} bytes`);
          return;
        }
        target.push(d);
      };
      child.stdout?.on("data", onData(stdout));
      child.stderr?.on("data", onData(stderr));
      timer = setTimeout(() => {
        kill();
        done(1, `tmux command timed out after ${timeoutMs}ms`);
      }, timeoutMs);
      timer.unref?.();
      child.on("error", (err) => done((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1));
      child.on("close", (status) => done(status ?? 1));
    });
}

/** The default runner used by the adapter (5 s timeout, 4 MiB output cap). */
export const spawnRunner: TmuxRunner = createSpawnRunner();

/** The adapter's methods (DESIGN section 7 command table + the missing probe). */
export type TmuxAdapter = ReturnType<typeof createTmuxAdapter>;

/** The tmux server config (DESIGN section 7): written 0600 at `<configDir>/tmux.conf` when missing or different.
 *  `extended-keys` lets a TUI inside tmux tell modified Enter keys apart (Pi warns without it). tmux 3.5+ also takes
 *  `extended-keys-format csi-u`; 3.2-3.4 rejects that option and uses xterm's modifyOtherKeys format instead. */
export const TMUX_CONF = `set -s terminal-overrides ",xterm-256color:smcup@:rmcup@"
set -g history-limit 10000
set -g default-terminal "xterm-256color"
set -g focus-events on
set -g extended-keys on
`;

/** The server config for a tmux version banner (`tmux -V`): tmux 3.5+ adds the CSI-u extended-key format. */
export const tmuxConf = (version?: string): string => {
  const m = version ? /(\d+)\.(\d+)/.exec(version) : null;
  const csiU = !!m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 5));
  return csiU ? `${TMUX_CONF}set -g extended-keys-format csi-u\n` : TMUX_CONF;
};

/** The session options applied right after new-session and on every reconnect (DESIGN section 7): one set call, tmux
 *  server scope. `mouse on` is what makes a TUI that probes tmux (Codex) keep mouse capture on: with `mouse off` it
 *  emits alternate-scroll (DEC 1007) only, xterm.js turns the wheel into arrow keys, and Codex's composer eats them as
 *  prompt history instead of scrolling the transcript. The attach PTY's own mouse tracking still decides where wheel
 *  and clicks go; tmux only forwards them (its copy-mode applies to a pane that does not track the mouse). */
export const TMUX_SESSION_OPTS = ["status", "off", "mouse", "on", "remain-on-exit", "on", "focus-events", "on", "window-size", "latest"];

/** Fail-fast copy for a host without tmux (A6, C12): the install command per package manager, never a silent downgrade. */
export const tmuxMissingMessage = (): string =>
  "tmux is not installed; install it to run TUI sessions (Debian/Ubuntu: sudo apt install tmux; Fedora/RHEL: sudo dnf install tmux; Arch: sudo pacman -S tmux; macOS: brew install tmux).";

/** A failed tmux run as the wire code it maps to (DESIGN section 4.2): a taken socket is not a missing binary, a dead server
 * answers like a gone session, anything else is a generic tmux failure. */
const failOf = (run: TmuxRun): TmuxError => {
  const text = `${run.stderr}\n${run.stdout}`.trim();
  if (/already exists|already in use|address already in use|failed to connect to server/i.test(text)) return { code: "port_in_use", message: text || "tmux socket is taken" };
  // "error connecting ... No such file or directory": no socket yet, i.e. the server never started (reconcile: no sessions).
  if (/no server running|error connecting|can't find session|unknown session|can't find pane|no such session/i.test(text)) return { code: "session_not_found", message: text || "no such tmux session" };
  return { code: "tmux_failed", message: text || `tmux exited ${run.status}` };
};

/** One entry of the DESIGN section 7 command table. */
export function createTmuxAdapter(o: TmuxAdapterOptions) {
  const bin = o.tmuxBin ?? "tmux";
  const run = o.run ?? spawnRunner;
  /** Every command addresses this daemon's server: socket, then config file. */
  const base = () => [bin, "-S", o.socket, ...(o.configFile ? ["-f", o.configFile] : [])];
  /** tmux's version banner, read once for the config's version-dependent extended-keys format. */
  let versionPromise: Promise<string | undefined> | undefined;
  const tmuxVersion = () => {
    versionPromise ??= run([bin, "-V"]).then(
      (res) => (res.status === 0 ? res.stdout.trim() : undefined),
      () => undefined,
    );
    return versionPromise;
  };
  /** Runs one command word; a failed tmux run is a typed TmuxError, never a raw throw (handlers answer via r.fail). */
  const exec = async (words: string[]): Promise<string> => {
    const res = await run([...base(), ...words]);
    if (res.status !== 0) throw failOf(res);
    return res.stdout;
  };

  return {
    /** tmux is installed and runnable (the server itself starts lazily with the first session, ADR-0002). */
    async missing(): Promise<boolean> {
      try {
        const res = await run([bin, "-V"]);
        return res.status === 127 || /enoent/i.test(`${res.stderr}`);
      } catch {
        return true;
      }
    },
    /** DESIGN section 6.1: a detached tmux session `name` in `cwd` at `cols` x `rows` running `command`. */
    async newSession(name: string, cwd: string, cols: number, rows: number, command: string): Promise<void> {
      await exec(["new-session", "-d", "-s", name, "-c", cwd, "-x", String(cols), "-y", String(rows), command]);
    },
    /** False when the session is gone (has-session exits 1); any other failure is rethrown as its wire code. */
    async hasSession(name: string): Promise<boolean> {
      try {
        await exec(["has-session", "-t", name]);
        return true;
      } catch (e) {
        if ((e as TmuxError).code === "session_not_found") return false;
        throw e;
      }
    },
    /** The Attach PTY's full argv (the socket/config base + attach-session): handed to node-pty, not run(). */
    attachArgv(name: string): string[] {
      return [...base(), "attach-session", "-t", name];
    },
    /** The session options of DESIGN section 7, set right after new-session and on a live reconnect: one tmux invocation
     *  with `;`-separated commands (argv token, never a shell string), every option/value/scope kept equivalent. */
    async setSessionOptions(name: string): Promise<void> {
      const words: string[] = [];
      for (let i = 0; i < TMUX_SESSION_OPTS.length; i += 2) {
        if (i > 0) words.push(";");
        words.push("set", "-g", TMUX_SESSION_OPTS[i]!, TMUX_SESSION_OPTS[i + 1]!);
      }
      await exec(words);
    },
    /** Writes `<configDir>/tmux.conf` (0600) when missing or different; `-f` of every command needs it to exist. A tmux
     *  server that was already running keeps the config it started with, so the extended-key options are also applied to
     *  it directly in one `;`-chained invocation when the file is written (no server yet or an old tmux that rejects an
     *  option: ignored; the file applies). When the file already matches, neither the rewrite nor the redundant `set`
     *  child calls run. */
    async ensureConfig(): Promise<void> {
      const text = tmuxConf(await tmuxVersion());
      let same = false;
      try {
        same = !!o.configFile && existsSync(o.configFile) && readFileSync(o.configFile, "utf8") === text;
      } catch {}
      if (same) return;
      writeFileSync(o.configFile ?? "", text, { mode: 0o600 });
      try {
        const words = ["set", "-g", "extended-keys", "on"];
        if (text !== TMUX_CONF) words.push(";", "set", "-g", "extended-keys-format", "csi-u");
        await run([...base(), ...words]);
      } catch {}
    },
    async unpipePane(name: string): Promise<void> {
      await exec(["pipe-pane", "-t", name]);
    },
    /** pipe-pane into the FIFO, then RingBuffer (DESIGN section 6.1). */
    async runPipePane(name: string, fifo: string): Promise<void> {
      await exec(["pipe-pane", "-t", name, "-o", `exec cat > ${quote(fifo)}`]);
    },
    /** One display-message read (DESIGN section 6.3): width, height, dead, exit status, cwd (the cwd may contain spaces). */
    async inspect(name: string): Promise<{ width: number; height: number; dead: boolean; deadStatus: string; cwd: string }> {
      const tpl = "#{window_width} #{window_height} #{pane_dead} #{pane_dead_status} #{pane_current_path}";
      const out = await exec(["display-message", "-t", name, "-p", tpl]);
      // tmux collapses empty fields: a live pane with no status is "80 24 0  /cwd" (the 4th field is the path), a dead
      // pane "120 36 1 0" (status, no path), and a signal-killed pane "80 24 1" (three fields: dead, no status/path).
      const parts = out.trim().split(/\s+/);
      if (parts.length < 3) throw { code: "tmux_failed", message: `unexpected tmux output: ${out.trim()}` } as TmuxError;
      const rest = parts.slice(3);
      const hasStatus = rest[0] !== undefined && /^-?\d+$/.test(rest[0]);
      return {
        width: Number(parts[0]),
        height: Number(parts[1]),
        // tmux formats pane_dead as 0/1 (`true` is accepted for a fake/formatted source).
        dead: parts[2] === "1" || parts[2] === "true",
        deadStatus: hasStatus ? rest[0]! : "",
        cwd: (hasStatus ? rest.slice(1) : rest).join(" "),
      };
    },
    /** The pane's current columns and rows (`capture-pane` text is laid out at this size); a malformed answer fails. */
    async paneSize(name: string): Promise<{ cols: number; rows: number }> {
      const out = await exec(["display-message", "-t", name, "-p", "#{pane_width} #{pane_height}"]);
      const [c, r] = out.trim().split(/\s+/).map(Number);
      if (!Number.isInteger(c) || !Number.isInteger(r) || c! < 1 || r! < 1) throw { code: "tmux_failed", message: `unexpected tmux output: ${out.trim()}` } as TmuxError;
      return { cols: c!, rows: r! };
    },
    /** The registry's session names (startup reconcile, ADR-0002): one per line. */
    async listSessions(): Promise<string[]> {
      return (await exec(["list-sessions", "-F", "#{session_name}"])).split("\n").map((l) => l.trim()).filter(Boolean);
    },
    /** The startup reconcile's one round (ADR-0002): listSessions, then one display-message per `adeck_*` name. A gone name between the
     *  two calls is no data for that name; a server that is not running is an empty result, not an error. */
    async reconcileProbe(): Promise<ReconcileProbe> {
      let names: string[];
      try {
        names = await this.listSessions();
      } catch (e) {
        if ((e as TmuxError).code === "session_not_found") return { names: [], panes: new Map() };
        throw e;
      }
      const panes = new Map<string, PaneProbe>();
      const tpl = "#{pane_dead} #{pane_dead_status} #{pane_current_path} #{pane_current_command}";
      for (const name of names) {
        if (!name.startsWith("adeck_")) continue;
        let out: string;
        try {
          out = await exec(["display-message", "-t", name, "-p", tpl]);
        } catch (e) {
          if ((e as TmuxError).code === "session_not_found") continue; // gone between the list and the read
          throw e;
        }
        // dead, then an exit status or the start of the path (empty status collapses to one space: "0  /work/repo"). A
        // signal-killed pane is the bare "1": dead, no status, no path — still a tombstone to clean.
        const text = out.trim();
        const m = text.match(/^(\S+)(?:\s+(\d+))?(?:\s*(.*))?$/);
        if (!m) continue;
        const [d, status, rest] = [m[1]!, m[2], m[3] ?? ""];
        const tail = rest.match(/^(.*?)\s+(\S+)$/);
        panes.set(name, {
          dead: d === "1" || d === "true",
          exitCode: status && /^\d+$/.test(status) ? Number(status) : undefined,          cwd: tail ? tail[1]! : rest,
          command: tail ? tail[2]! : "",
        });
      }
      return { names, panes };
    },
    /** kill-session that treats a session already gone as success (reconcile cleanup, restart's stale tombstone). */
    async killSessionQuiet(name: string): Promise<void> {
      try {
        await exec(["kill-session", "-t", name]);
      } catch (e) {
        if ((e as TmuxError).code !== "session_not_found") throw e;
      }
    },
    /** Replay backfill when the RingBuffer is short (DESIGN section 6.3), escape sequences as the pane holds them. */
    async capturePane(name: string): Promise<string> {
      return exec(["capture-pane", "-t", name, "-p", "-e"]);
    },
    /** The pane's cursor position, visibility, alternate-screen and mouse-tracking flags (for an attach snapshot). */
    async paneCursor(name: string): Promise<{ x: number; y: number; visible: boolean; alternate: boolean; mouse: boolean }> {
      const out = await exec(["display-message", "-t", name, "-p", "#{cursor_x} #{cursor_y} #{cursor_flag} #{alternate_on} #{mouse_any_flag}"]);
      const parts = out.trim().split(/\s+/);
      if (parts.length < 4 || !/^\d+$/.test(parts[0]!) || !/^\d+$/.test(parts[1]!)) throw { code: "tmux_failed", message: `unexpected tmux output: ${out.trim()}` } as TmuxError;
      return { x: Number(parts[0]), y: Number(parts[1]), visible: parts[2] === "1", alternate: parts[3] === "1", mouse: parts[4] === "1" };
    },
    /** The pane's process id: the CLI adapter maps it to the conversation the pane's CLI really holds.
     *  Undefined when the pane is gone or tmux answers no pid. */
    async panePid(name: string): Promise<number | undefined> {
      try {
        const out = (await exec(["display-message", "-t", name, "-p", "#{pane_pid}"])).trim();
        return /^\d+$/.test(out) ? Number(out) : undefined;
      } catch {
        return undefined;
      }
    },
    async killSession(name: string): Promise<void> {
      await exec(["kill-session", "-t", name]);
    },
  };
}
