// Updates: the daemon checks the GitHub Releases manifest (`latest.json`) for a newer agent-deck, installs that release's
// tarball on request into its own versions dir (SHA-256 verified, `npm install --prefix`, no global install, no sudo) and
// exits with RESTART_CODE once every session is idle; the launcher (launcher.ts) then starts the newest installed version.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage, UpdateCheckResult, UpdateRestartResult, UpdateState } from "@agent-deck/protocol";
import { configDir } from "./token.ts";

export const PACKAGE = "agent-deck";
/** Default update manifest: the latest GitHub Release's `latest.json` asset. */
export const UPDATE_MANIFEST_URL = "https://github.com/dxinli/agent-deck/releases/latest/download/latest.json";
/** Exit code of a daemon that wants the launcher to start it again (EX_TEMPFAIL). */
export const RESTART_CODE = 75;
export const CHECK_INTERVAL_MS = 24 * 60 * 60_000;
/** A waiting restart exits this long after the last busy session went idle: Claude may start a turn on a finished background task. */
export const RESTART_GRACE_MS = 5000;
const MANIFEST_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Plain release versions only: the manifest answer and directory names are checked against this before any use. */
const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
export const isVersion = (v: unknown): v is string => typeof v === "string" && VERSION.test(v);
export function compareVersions(a: string, b: string) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

/** Where updates install, one folder per version. */
export const versionsDir = () => join(configDir(), "versions");

/** The daemon script of an installed version dir. */
export const versionCli = (dir: string, v: string) => join(dir, v, "node_modules", PACKAGE, "dist", "cli.js");

/** File the launcher leaves in a version dir whose daemon failed to start: the launcher skips it (a reinstall removes it). */
export const FAILED_MARK = "failed-start";

/** The installed versions in `dir` (complete installs that did not fail to start), newest first. */
export function installedVersions(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((v) => isVersion(v) && existsSync(versionCli(dir, v)) && !existsSync(join(dir, v, FAILED_MARK))).sort((a, b) => compareVersions(b, a));
}

/**
 * After a successful start of `current`: removes the version dirs older than the newest one older than `current` (kept as the
 * previous). Newer versions, `.partial` installs (maybe of another daemon) and other names stay.
 */
export function pruneVersions(dir: string, current: string) {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const previous = names.filter((v) => isVersion(v) && compareVersions(v, current) < 0).sort((a, b) => compareVersions(b, a))[0];
  if (!previous) return;
  for (const n of names) if (isVersion(n) && compareVersions(n, previous) < 0) rmSync(join(dir, n), { recursive: true, force: true });
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Whether an update URL may be fetched: https anywhere, plain http only on loopback (tests and mirrors). */
const allowedUpdateUrl = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));

/**
 * `AGENT_DECK_UPDATE_URL`: the update manifest URL (a Releases `latest.json` mirror, or a local fake one). https only, plain
 * http only on loopback. Default UPDATE_MANIFEST_URL; throws when invalid.
 */
export function parseUpdateUrl(env: { AGENT_DECK_UPDATE_URL?: string | undefined }): string {
  const raw = env.AGENT_DECK_UPDATE_URL?.trim();
  if (!raw) return UPDATE_MANIFEST_URL;
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {}
  if (!url || !allowedUpdateUrl(url)) throw new Error("AGENT_DECK_UPDATE_URL must be an https URL (http only for 127.0.0.1, localhost or [::1])");
  return url.href;
}

/** The release manifest (`latest.json`): the tarball to install and the SHA-256 that must match it. */
export type UpdateManifest = { version: string; tarball: string; sha256: string; node?: string };

const SHA256 = /^[0-9a-f]{64}$/i;

/** Validates a manifest; a relative `tarball` resolves against the manifest URL. */
export function parseManifest(raw: unknown, manifestUrl: string): UpdateManifest {
  const m = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const version = m.version;
  const tarballRaw = m.tarball;
  const sha256 = m.sha256;
  const node = m.node;
  if (!isVersion(version)) throw new Error("the update manifest has no X.Y.Z version");
  if (typeof tarballRaw !== "string" || !tarballRaw) throw new Error("the update manifest has no tarball URL");
  let tarball: URL;
  try {
    tarball = new URL(tarballRaw, manifestUrl);
  } catch {
    throw new Error("the update manifest has an invalid tarball URL");
  }
  if (!allowedUpdateUrl(tarball)) throw new Error("the update manifest tarball must be an https URL (http only for 127.0.0.1, localhost or [::1])");
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error("the update manifest has no 64-hex SHA-256");
  if (node !== undefined && (typeof node !== "string" || !node)) throw new Error("the update manifest node must be a non-empty string");
  return { version, tarball: tarball.href, sha256: sha256.toLowerCase(), ...(node !== undefined && { node }) };
}

/** Fetches and validates the manifest at `url` (default UPDATE_MANIFEST_URL); throws on a network, HTTP, JSON or manifest error. */
export async function fetchManifest(opts: { url?: string; fetch?: typeof fetch } = {}): Promise<UpdateManifest> {
  const url = opts.url ?? UPDATE_MANIFEST_URL;
  const r = await (opts.fetch ?? fetch)(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`the update manifest answered ${r.status ?? "an error"}`);
  let raw: unknown;
  try {
    raw = await r.json();
  } catch {
    throw new Error("the update manifest is not valid JSON");
  }
  return parseManifest(raw, url);
}

/** The manifest's version when it is newer than `current`; undefined on the same or older version and on any failure. */
export async function latestNewer(current: string, opts: { url?: string; fetch?: typeof fetch } = {}) {
  if (!isVersion(current)) return undefined;
  try {
    const { version } = await fetchManifest(opts);
    return compareVersions(version, current) > 0 ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Runs a command; resolves with its exit code and combined output. */
export type Runner = (cmd: string, args: string[]) => Promise<{ code: number | null; output: string }>;

/** A Windows cmd.exe argument in double quotes; backslashes before the closing quote are doubled so `C:\dir\` cannot escape it. */
export const winQuote = (arg: string) => `"${arg.replace(/(\\+)$/, "$1$1")}"`;

export const runCommand: Runner = (cmd, args) =>
  new Promise((resolve) => {
    // Windows: npm is npm.cmd, which Node starts only through a shell: every argument is quoted, so `&` or spaces in the config
    // path stay text (Windows paths have no `"`; versions and the tarball path are checked). ponytail: `%NAME%` in a path still expands.
    const win = process.platform === "win32";
    const child = spawn(win ? `${cmd}.cmd` : cmd, win ? args.map(winQuote) : args, { shell: win, windowsHide: true, timeout: INSTALL_TIMEOUT_MS });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (err) => resolve({ code: null, output: `${output}\n${err.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });

/**
 * Installs `version` from its release tarball into `<dir>/<version>`: downloads the tarball, checks its SHA-256, has npm
 * install from the local file into `<version>.partial` (so a cut install is never picked by the launcher; npm resolves
 * `node-pty`), checks the installed version and `dist/cli.js`, then renames it into place atomically. `manifest`: an
 * already fetched manifest (otherwise fetched from `url`). Resolves when the install has exactly that version.
 */
export async function installVersion(
  dir: string,
  version: string,
  opts: { manifest?: UpdateManifest; url?: string; fetch?: typeof fetch; run?: Runner } = {},
): Promise<void> {
  if (!isVersion(version)) throw new Error(`invalid version ${version}`);
  const target = join(dir, version);
  if (installedVersions(dir).includes(version)) return;
  const manifest = opts.manifest ?? (await fetchManifest(opts));
  if (manifest.version !== version) throw new Error(`the update manifest offers ${manifest.version}, not ${version}`);
  const r = await (opts.fetch ?? fetch)(manifest.tarball, { signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`the update tarball answered ${r.status ?? "an error"}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== manifest.sha256.toLowerCase()) throw new Error(`the update tarball failed its SHA-256 check (expected ${manifest.sha256}, got ${got})`);
  const partial = `${target}.partial`;
  rmSync(partial, { recursive: true, force: true });
  let tmp: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    tmp = mkdtempSync(join(tmpdir(), "agent-deck-install-"));
    const tarball = join(tmp, `${PACKAGE}-${version}.tgz`);
    writeFileSync(tarball, bytes);
    // No registry: npm installs the release tarball (its dependencies, node-pty included, come from the user's npm config).
    const args = ["install", "--prefix", partial, "--omit=dev", "--no-save", "--no-fund", "--no-audit", tarball];
    const { code, output } = await (opts.run ?? runCommand)("npm", args);
    if (code !== 0) {
      const status = code === null ? "npm failed to start" : `npm exited with ${code}`;
      // Enough lines to keep the real error above a short crash/footer; bounded so a noisy log cannot bloat the reply.
      const tail = output.trim().split(/\r?\n/).slice(-40).join("\n");
      throw new Error(tail ? `${status}:\n${tail}` : status);
    }
    let installed: unknown;
    try {
      installed = JSON.parse(readFileSync(join(partial, "node_modules", PACKAGE, "package.json"), "utf8")).version;
    } catch {}
    if (installed !== version) throw new Error(`npm installed ${String(installed ?? "nothing")}, not ${version}`);
    if (!existsSync(join(partial, "node_modules", PACKAGE, "dist", "cli.js"))) throw new Error(`npm installed ${version} without dist/cli.js`);
    rmSync(target, { recursive: true, force: true });
    renameSync(partial, target);
  } catch (err) {
    rmSync(partial, { recursive: true, force: true });
    throw err;
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

type UpdateMessage = Extract<ServerMessage, { type: "update_available" | "update_state" }>;

/**
 * `busy`: sessions with a running turn, pending input or a running subagent run, and running terminals.
 * `exit`: ends the daemon with the code. `broadcast`: to every connection.
 * `manifestUrl`: the update manifest (default UPDATE_MANIFEST_URL).
 * `manual`: this daemon cannot restart itself (systemd, or not started by the launcher): `install` works, `restart` never
 * exits and returns this hint so the user can restart it by hand.
 * `retire`: an attach-started Hub: "update" retires it. `install` resolves at once (the attaching Hub brings its build),
 * `restart` calls `onRetire` (no new attach), waits until no turn runs (open terminals do not hold it) and exits 0.
 * `now`: clock of the idle grace period (default `Date.now`).
 */
export function createUpdater(opts: {
  current: string;
  dir: string;
  manifestUrl?: string;
  fetch?: typeof fetch;
  run?: Runner;
  busy: () => { sessions: number; terminals: number };
  exit: (code: number) => void;
  broadcast: (m: UpdateMessage) => void;
  pollMs?: number;
  graceMs?: number;
  now?: () => number;
  manual?: string;
  retire?: { onRetire: () => void };
}) {
  const clock = opts.now ?? Date.now;
  let available: string | undefined;
  let installed: string | undefined;
  let installing: Promise<string> | undefined;
  let state: UpdateState | undefined;
  let waiting: ReturnType<typeof setInterval> | undefined;
  const manifestOpts = { url: opts.manifestUrl, fetch: opts.fetch };
  const setState = (s: UpdateState | undefined) => {
    state = s;
    if (s) opts.broadcast({ type: "update_state", ...s });
    else if (available) opts.broadcast({ type: "update_available", version: available, current: opts.current });
  };
  const restartNow = () => {
    clearInterval(waiting);
    setState({ phase: "restarting" });
    opts.exit(RESTART_CODE);
  };

  const found = (v: string | undefined) => {
    if (v && v !== available && !state) {
      available = v;
      opts.broadcast({ type: "update_available", version: v, current: opts.current });
    }
  };
  async function check() {
    const v = await latestNewer(opts.current, manifestOpts);
    found(v);
    return v;
  }

  return {
    check,
    /** Checks now and every CHECK_INTERVAL_MS. */
    start() {
      if (opts.retire) return;
      void check();
      setInterval(check, CHECK_INTERVAL_MS).unref();
    },
    /**
     * `update.check` (Settings > About, the palette): asks the manifest now, unlike `check` failing silently. A newer version
     * also goes to every connection. Not on an attach-started Hub: it updates with the Hub that attached (code update_unavailable).
     */
    async checkNow(): Promise<UpdateCheckResult> {
      if (opts.retire) throw Object.assign(new Error("this Agent Deck was started by another computer and updates with it"), { code: "update_unavailable" });
      const { version } = await fetchManifest(manifestOpts);
      found(isVersion(opts.current) && compareVersions(version, opts.current) > 0 ? version : undefined);
      return { current: opts.current, ...(available && { latest: available }) };
    },
    /** What a new connection gets: the available version and the update under way. */
    messages(): UpdateMessage[] {
      if (!available) return [];
      return [{ type: "update_available", version: available, current: opts.current }, ...(state ? [{ type: "update_state" as const, ...state }] : [])];
    },
    /** Installs the manifest's available version (once; a second call waits for the first). The daemon keeps running on failure. */
    install(): Promise<string> {
      if (opts.retire) return Promise.resolve(opts.current);
      if (installing) return installing;
      const p = (async () => {
        // Ask the manifest now: a Hub that checked before the release (or never checked) still finds it.
        const manifest = await fetchManifest(manifestOpts);
        const v = isVersion(opts.current) && compareVersions(manifest.version, opts.current) > 0 ? manifest.version : undefined;
        found(v);
        if (!v) throw new Error("no update available");
        if (installed === v) return v;
        setState({ phase: "installing" });
        try {
          await installVersion(opts.dir, v, { manifest, fetch: opts.fetch, run: opts.run });
          installed = v;
          // Silent: update.restart, which follows, sets the next phase.
          state = undefined;
          return v;
        } catch (err) {
          // Every connection is back at "available".
          setState(undefined);
          throw err;
        }
      })();
      // Cleared whatever way it ends (a failed look at the manifest included), so a later call tries again.
      installing = p;
      const clear = () => void (installing === p && (installing = undefined));
      p.then(clear, clear);
      return p;
    },
    /**
     * Exits RESTART_CODE once no session is busy for `graceMs` (`now`: at once). Nothing busy but open terminals: once they
     * are closed, or `now`. Returns the busy sessions it waits for, or the manual restart hint when this daemon cannot exit
     * for the launcher (`systemd` or a direct non-launcher start).
     */
    restart(now = false): UpdateRestartResult {
      if (opts.retire) {
        opts.retire.onRetire();
        const n = opts.busy().sessions;
        const done = () => (clearInterval(waiting), setState({ phase: "restarting" }), opts.exit(0));
        if (now || !n) return (done(), { waitingFor: 0 });
        setState({ phase: "waiting", waitingFor: n, terminals: 0 });
        clearInterval(waiting);
        waiting = setInterval(() => !opts.busy().sessions && done(), opts.pollMs ?? 1000).unref();
        return { waitingFor: n };
      }
      if (!installed) throw new Error("no update installed");
      if (opts.manual) {
        // Installed, but this daemon cannot restart itself (systemd, or no launcher): tell clients why instead of leaving them in
        // "installing", and hand back the hint to restart it by hand.
        setState({ phase: "manual", command: opts.manual });
        return { waitingFor: 0, manual: opts.manual };
      }
      const first = opts.busy();
      if (now || (!first.sessions && !first.terminals)) return (restartNow(), { waitingFor: 0 });
      // Only terminals open: a restart closes them, so it waits until they are closed or "Restart now" (the notice names
      // them). Busy sessions: it waits until none is busy for graceMs; the terminals then close with it.
      let forSessions = first.sessions > 0;
      let idleSince: number | undefined;
      const show = (b: { sessions: number; terminals: number }) => {
        const w = state?.phase === "waiting" ? state : undefined;
        if (b.sessions !== w?.waitingFor || b.terminals !== w?.terminals) setState({ phase: "waiting", waitingFor: b.sessions, terminals: b.terminals });
      };
      show(first);
      clearInterval(waiting);
      // ponytail: polls the session states and terminal count; listeners if the delay matters.
      waiting = setInterval(() => {
        const b = opts.busy();
        if (b.sessions) {
          forSessions = true;
          idleSince = undefined;
          return show(b);
        }
        if (!forSessions) return b.terminals ? show(b) : restartNow();
        // Idle for the whole grace period: exit. Busy again meanwhile: the grace period starts over at the next idle.
        idleSince ??= clock();
        if (clock() - idleSince >= (opts.graceMs ?? RESTART_GRACE_MS)) restartNow();
      }, opts.pollMs ?? 1000).unref();
      return { waitingFor: first.sessions, ...(first.terminals > 0 && { terminals: first.terminals }) };
    },
  };
}

export type Updater = ReturnType<typeof createUpdater>;
