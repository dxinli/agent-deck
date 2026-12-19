// The Codex CLI adapter (GH-51, spec GH-47): the interactive Codex TUI behind the CliAdapter seam. Verified facts live
// in docs/terminal-first/codex-cli-spike.md: plain `codex` starts the interactive TUI, `codex resume -C <cwd> <id>`
// resumes with the recorded cwd, a new session has no id at launch (lock file first, rollout `session_meta` after the
// first prompt), and rollouts live under `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` alongside
// subagent child rollouts that are excluded from the session list (GH-53 reads them under their parent subagent run).
// GH-51 never uses a non-TUI Codex driver (no `codex exec --json`, app-server or ACP). Full hook injection is GH-52;
// the read-only rollout reader, list stamps and incremental patch are GH-53 (`codex-transcript.ts`).
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { CODEX_MIN_VERSION, CODEX_MISSING_HINT, codexBin, findCodexBin } from "../codex-bin.ts";
import { createCodexTranscriptReader } from "../codex-transcript.ts";
import { quote } from "../tui-session/quote.ts";
import {
  expireCodexCard,
  initialCodexHookState,
  installCodexHooks,
  parseCodexHook,
  reduceCodexHook,
  removeCodexHooks,
  sweepCodexHooks,
} from "./codex-hooks.ts";
import {
  CLI_CAPABILITY_KEYS,
  type CliAdapter,
  type CliCapabilities,
  type CliDiscoveryAdapter,
  type CliFailure,
  type CliHolder,
  type CliHookInstallation,
  type CliResumeTarget,
  type CliTranscriptInfo,
  type CliTranscriptProbe,
  type CliTranscriptStamp,
  type CliVersionRun,
} from "./adapter.ts";

export type CodexAdapterOptions = {
  /** Binary resolver override (tests / daemon option); default: `findCodexBin() ?? codexBin()`. */
  codexBin?: () => string;
  /** The Codex home folder (`$CODEX_HOME` or `~/.codex`); undefined: transcript features answer empty. */
  codexHome?: string;
  /** Test seam: the `--version` runner; default spawns `<bin> --version`. */
  versionRun?: (bin: string) => Promise<CliVersionRun>;
  /** Test seam: the `features list` runner; default spawns `<bin> features list`. */
  featuresRun?: (bin: string) => Promise<CliVersionRun>;
  /** Test seam: the active holder map; default probes `<codexHome>/thread-writer-locks` with non-blocking `flock`. */
  liveHolders?: () => Map<string, CliHolder>;
  /** Test seam: the lock table used only when `flock` is unavailable; default `/proc/locks`. */
  procLocksPath?: string;
  now?: () => number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Codex's launch command: interactive TUI in the recorded cwd; a resume passes the recorded cwd with `-C` (the spike
 *  verified that a different cwd without `-C` blocks on a modal). Every interpolated value goes through quote(). The
 *  internal command uses no non-TUI driver (`exec`, app-server, ACP). */
export const codexStartCommand = ({
  cwd,
  bin,
  cliSessionId,
  resume,
  env,
}: {
  cwd: string;
  bin: string;
  cliSessionId: string;
  resume?: string | boolean;
  /** Extra env for this launch only (GH-52: the per-session Codex hook guard); quoted like every shell value. */
  env?: Record<string, string>;
}): string => {
  const resumed = resume === true || (typeof resume === "string" && resume !== "new");
  const target = typeof resume === "string" && resume !== "new" ? resume : cliSessionId;
  const script = resumed ? `cd ${quote(cwd)} && exec ${quote(bin)} resume -C ${quote(cwd)} ${quote(target)}` : `cd ${quote(cwd)} && exec ${quote(bin)}`;
  const envPart = env ? Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}; `).join("") : "";
  return `unset PATH; ${envPart}exec "$SHELL" -lic ${quote(script)}`;
};

/** Runs one bounded command (never throws; a missing binary answers status 127 like a shell). */
const spawnRun = (bin: string, args: string[]): Promise<CliVersionRun> =>
  new Promise((resolvePromise) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
    }, 5_000);
    timer.unref?.();
    const done = (status: number) => {
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise({ status, stdout, stderr });
    };
    child.on("error", (err) => done((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1));
    child.on("close", (code) => done(code ?? 1));
  });

const parseSemver = (v: string): { nums: [number, number, number]; pre: boolean } | undefined => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
  if (!m) return undefined;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: v.includes("-") };
};

/** True when `version` is at least the spike baseline (a pre-release of the baseline is below it). */
export const meetsCodexBaseline = (version: string, min = CODEX_MIN_VERSION): boolean => {
  const a = parseSemver(version);
  const b = parseSemver(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.nums[i]! !== b.nums[i]!) return a.nums[i]! > b.nums[i]!;
  }
  return !a.pre;
};

/** The six Claude-only gaps from spec GH-47: Codex does not support these; every other capability is offered. */
const CODEX_GAPS = {
  accountSwitch: "Codex CLI does not support switching accounts from the app",
  configDialogs: "Codex CLI configuration dialogs are not available in the app",
  commitMessage: "Codex CLI has no commit message generation integration",
  interactiveCommands: "Codex CLI interactive commands are not supported in the app",
  imagePaste: "Codex CLI image paste is not supported in the app",
  contextMeter: "Codex CLI context meter is not supported in the app",
} as const;

const CAPABILITIES: CliCapabilities = Object.fromEntries(
  CLI_CAPABILITY_KEYS.map((key) => [key, key in CODEX_GAPS ? { supported: false, reason: CODEX_GAPS[key as keyof typeof CODEX_GAPS] } : { supported: true }]),
) as CliCapabilities;

/** The first line of a file, read incrementally (session_meta lines can be large). */
const firstLine = (file: string, cap = 2 * 1024 * 1024): string | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    let out = "";
    let total = 0;
    while (total < cap) {
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      total += n;
      const chunk = buf.subarray(0, n).toString("utf8");
      out += chunk;
      const nl = out.indexOf("\n");
      if (nl >= 0) return out.slice(0, nl);
    }
    return out || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {}
  }
};

type RolloutMeta = { id: string; cwd?: string; child: boolean };
type Rollout = { id: string; file: string; cwd?: string; mtimeMs: number; bornMs: number; size: number };

const uuidFromRolloutName = (name: string): string | undefined => {
  const m = UUID_ANY.exec(name);
  return m?.[0] && UUID_RE.test(m[0]) ? m[0] : undefined;
};

const parseMeta = (file: string): RolloutMeta | undefined => {
  const line = firstLine(file);
  if (!line) return undefined;
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!row || typeof row !== "object") return undefined;
  const rec = row as { type?: unknown; payload?: unknown };
  const payload = (rec.payload && typeof rec.payload === "object" ? rec.payload : rec) as Record<string, unknown>;
  if (rec.type !== undefined && rec.type !== "session_meta") return undefined;
  const id = typeof payload.id === "string" && UUID_RE.test(payload.id) ? payload.id : typeof payload.session_id === "string" && UUID_RE.test(payload.session_id) ? payload.session_id : uuidFromRolloutName(file.split(/[\\/]/).pop() ?? "");
  if (!id) return undefined;
  const source = payload.source;
  const child =
    payload.thread_source === "subagent" ||
    (!!source && typeof source === "object" && "subagent" in (source as Record<string, unknown>)) ||
    typeof payload.parent_thread_id === "string";
  return { id, child, ...(typeof payload.cwd === "string" && { cwd: payload.cwd }) };
};

/** Extracts the first real user message from a rollout (fallback when session_index has no title). */
const firstUserMessage = (file: string): string | undefined => {
  let text: string;
  try {
    const st = statSync(file);
    // Bound the scan of huge rollouts (the first prompt is near the top).
    const cap = 2 * 1024 * 1024;
    if (st.size <= cap) text = readFileSync(file, "utf8");
    else {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(cap);
        const n = readSync(fd, buf, 0, cap, 0);
        text = buf.subarray(0, n).toString("utf8");
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return undefined;
  }
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = row.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") continue;
    if (row.type === "event_msg" && payload.type === "item_completed") {
      const item = payload.item as Record<string, unknown> | undefined;
      if (item?.type === "UserMessage") {
        const content = Array.isArray(item.content) ? item.content : [];
        const t = content
          .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
          .join("")
          .trim();
        if (t) return t.length > 500 ? `${t.slice(0, 500)}…` : t;
      }
    }
    if (row.type === "response_item" && payload.type === "message" && payload.role === "user") {
      const content = Array.isArray(payload.content) ? payload.content : [];
      const t = content
        .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
        .join("")
        .trim();
      if (t && !t.startsWith("<") && !t.includes("<environment_context>") && !t.includes("<skills_instructions>")) return t.length > 500 ? `${t.slice(0, 500)}…` : t;
    }
  }
  return undefined;
};

const newer = (a: Rollout, b: Rollout) => b.mtimeMs - a.mtimeMs || b.bornMs - a.bornMs || b.size - a.size || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Builds the Codex CLI adapter. */
export function createCodexAdapter(o: CodexAdapterOptions = {}): CliAdapter {
  const codexHome = o.codexHome ?? (process.env.CODEX_HOME?.trim() || `${process.env.HOME ?? ""}/.codex`);
  const versionRun = o.versionRun ?? ((bin: string) => spawnRun(bin, ["--version"]));
  const featuresRun = o.featuresRun ?? ((bin: string) => spawnRun(bin, ["features", "list"]));
  const sessionsDir = join(codexHome, "sessions");
  const locksDir = join(codexHome, "thread-writer-locks");
  const metaCache = new Map<string, { mtimeMs: number; size: number; meta: RolloutMeta | undefined }>();

  const resolveBinary = (): { bin: string } | CliFailure => {
    try {
      const bin = o.codexBin ? o.codexBin() : (findCodexBin() ?? codexBin());
      if (!bin || !existsSync(bin)) return { code: "codex_missing", message: `the Codex CLI${bin ? ` at ${bin}` : ""} is not installed. ${CODEX_MISSING_HINT}` };
      return { bin };
    } catch (e) {
      return { code: "codex_missing", message: `${(e as Error).message}. ${CODEX_MISSING_HINT}` };
    }
  };

  const metaOf = (file: string, st?: { mtimeMs: number; size: number }): RolloutMeta | undefined => {
    let s = st;
    if (!s) {
      try {
        const stat = statSync(file);
        s = { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch {
        return undefined;
      }
    }
    const cached = metaCache.get(file);
    if (cached && cached.mtimeMs === s.mtimeMs && cached.size === s.size) return cached.meta;
    const meta = parseMeta(file);
    metaCache.set(file, { ...s, meta });
    return meta;
  };

  /** Every rollout file under `$CODEX_HOME/sessions/YYYY/MM/DD` (read-only). */
  const rolloutFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < 4) walk(p, depth + 1);
        } else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) out.push(p);
      }
    };
    walk(sessionsDir, 0);
    return out;
  };

  /** Main-session rollouts (subagent child rollouts excluded), newest first. */
  const rollouts = (): Rollout[] => {
    const list: Rollout[] = [];
    for (const file of rolloutFiles()) {
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      const meta = metaOf(file, st);
      if (!meta || meta.child) continue;
      list.push({ id: meta.id, file, ...(meta.cwd && { cwd: meta.cwd }), mtimeMs: st.mtimeMs, bornMs: st.birthtimeMs, size: st.size });
    }
    return list.sort(newer);
  };

  const sameDir = (a: string | undefined, b: string) => {
    if (!a) return false;
    try {
      return resolve(a) === resolve(b);
    } catch {
      return a === b;
    }
  };

  const locate = (id: string, cwd?: string, file?: string): Rollout | undefined => {
    const all = rollouts().filter((r) => r.id === id);
    if (file) {
      const got = all.find((r) => resolve(r.file) === resolve(file));
      if (got) return got;
    }
    if (cwd) {
      const hit = all.find((r) => sameDir(r.cwd, cwd));
      if (hit) return hit;
      if (!all.length) return undefined;
    }
    return all[0];
  };

  const fileInCwd = (cwd: string, id: string): Rollout | undefined => rollouts().find((r) => r.id === id && sameDir(r.cwd, cwd));

  /** Any rollout by conversation id, child rollouts included (subagent child parts, GH-53). */
  const rolloutFileById = (id: string): string | undefined => {
    for (const file of rolloutFiles()) {
      let st: import("node:fs").Stats;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      if (metaOf(file, st)?.id === id) return file;
    }
    return undefined;
  };

  const indexTitles = (): Map<string, string> => {
    const map = new Map<string, string>();
    try {
      const raw = readFileSync(join(codexHome, "session_index.jsonl"), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
          if (typeof row.id === "string" && typeof row.thread_name === "string" && row.thread_name.trim()) map.set(row.id, row.thread_name.trim());
        } catch {}
      }
    } catch {}
    return map;
  };

  /** The change stamp of the Codex transcript store: main rollouts and `session_index.jsonl` (child rollouts are not rows). */
  const transcriptStamp = async (): Promise<CliTranscriptStamp | undefined> => {
    try {
      const map = new Map<string, string>();
      try {
        const st = statSync(join(codexHome, "session_index.jsonl"));
        map.set("session_index.jsonl", `${st.size}:${st.mtimeMs}`);
      } catch {}
      const base = resolve(codexHome);
      for (const r of rollouts()) {
        const key = relative(base, resolve(r.file)).replaceAll("\\", "/");
        map.set(key, `${r.size}:${r.mtimeMs}`);
      }
      return map;
    } catch {
      return undefined;
    }
  };

  const infoOrder = (a: CliTranscriptInfo, b: CliTranscriptInfo) =>
    b.lastModified - a.lastModified ||
    (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
    (b.fileSize ?? 0) - (a.fileSize ?? 0) ||
    (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0);

  /** Incremental list refresh: only added/changed/removed main rollouts and index titles are re-read. */
  const patchTranscripts = async (
    last: { stamp: CliTranscriptStamp; result: CliTranscriptInfo[] },
    stamp: CliTranscriptStamp,
  ): Promise<CliTranscriptInfo[] | undefined> => {
    let changed = false;
    for (const [k, v] of stamp) {
      if (last.stamp.get(k) !== v) {
        changed = true;
        break;
      }
    }
    if (!changed) {
      for (const k of last.stamp.keys()) {
        if (!stamp.has(k)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return last.result;
    const titles = indexTitles();
    const indexChanged = last.stamp.get("session_index.jsonl") !== stamp.get("session_index.jsonl");
    if (indexChanged) {
      // A title rename/removal can affect any row: refresh metadata for the current main rollouts.
      const seen = new Set<string>();
      const out: CliTranscriptInfo[] = [];
      for (const r of rollouts()) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push(infoOf(r, titles));
      }
      return out.sort(infoOrder);
    }
    const base = resolve(codexHome);
    const keyOf = (file: string) => relative(base, resolve(file)).replaceAll("\\", "/");
    const current = new Map(rollouts().map((r) => [resolve(r.file), r]));
    const touched = new Set([...stamp.keys()].filter((k) => last.stamp.get(k) !== stamp.get(k)));
    const removed = new Set([...last.stamp.keys()].filter((k) => !stamp.has(k)));
    const out: CliTranscriptInfo[] = [];
    for (const t of last.result) {
      if (!t.filePath) {
        out.push(t);
        continue;
      }
      const key = keyOf(t.filePath);
      if (removed.has(key) || touched.has(key)) continue;
      const r = current.get(resolve(t.filePath));
      if (!r) continue;
      out.push(t);
    }
    for (const key of touched) {
      if (key === "session_index.jsonl") continue;
      const r = current.get(resolve(base, key));
      if (r && !out.some((t) => t.sessionId === r.id)) out.push(infoOf(r, titles));
    }
    return out.sort(infoOrder);
  };

  const reader = codexHome ? createCodexTranscriptReader({ indexTitles, findRolloutFile: rolloutFileById }) : undefined;

  const infoOf = (r: Rollout, titles = indexTitles()): CliTranscriptInfo => {
    const first = firstUserMessage(r.file);
    const title = titles.get(r.id) ?? first;
    return {
      sessionId: r.id,
      summary: title ?? (r.cwd ? r.cwd.split(/[\\/]/).filter(Boolean).pop() ?? r.id : r.id),
      lastModified: r.mtimeMs,
      fileSize: r.size,
      createdAt: r.bornMs || r.mtimeMs,
      ...(r.cwd && { cwd: r.cwd }),
      ...(first && { firstPrompt: first }),
      filePath: r.file,
    };
  };

  /** Parses `/proc/locks` for active FLOCK inode numbers (read-only). Empty when unavailable. Fallback only. */
  const lockedInodes = (): Set<number> => {
    const set = new Set<number>();
    try {
      const raw = readFileSync(o.procLocksPath ?? "/proc/locks", "utf8");
      for (const line of raw.split("\n")) {
        if (!line.includes("FLOCK")) continue;
        for (const m of line.matchAll(/(?:\d+:\d+:)(\d+)/g)) {
          const n = Number(m[1]);
          if (Number.isFinite(n)) set.add(n);
        }
      }
    } catch {}
    return set;
  };

  /** Non-blocking `flock` probe of one lock file (the spike's verified holder check): true held, false free, undefined
   *  when `flock` itself cannot run (then the caller falls back to `/proc/locks` inodes). The file is opened read-only
   *  and passed as an inherited fd so a missing file is never created and the lock file is never written. */
  const flockHeld = (path: string): boolean | undefined => {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return false; // a vanished/unreadable lock file is not a live holder (and must never be created)
    }
    try {
      const r = spawnSync("flock", ["-n", "-E", "75", "/proc/self/fd/3", "true"], { stdio: ["ignore", "ignore", "ignore", fd], windowsHide: true });
      if (r.error) return undefined;
      if (r.status === 75) return true;
      if (r.status === 0) return false;
      return undefined;
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  };

  const defaultHolders = (): Map<string, CliHolder> => {
    const out = new Map<string, CliHolder>();
    let names: string[];
    try {
      names = readdirSync(locksDir);
    } catch {
      return out;
    }
    let locked: Set<number> | undefined;
    for (const name of names) {
      const m = /^(.+)\.lock$/.exec(name);
      if (!m || !UUID_RE.test(m[1]!)) continue;
      const id = m[1]!;
      const path = join(locksDir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const held = flockHeld(path);
      if (held === true) {
        out.set(id, { sdk: false });
        continue;
      }
      if (held === false) continue;
      locked ??= lockedInodes();
      if (locked.has(st.ino)) out.set(id, { sdk: false });
    }
    return out;
  };

  const holders = () => (o.liveHolders ? o.liveHolders() : defaultHolders());

  const probe: CliTranscriptProbe = {
    async newestFor(cwd, floorMs) {
      return rollouts().find((r) => sameDir(r.cwd, cwd) && (floorMs === undefined || r.mtimeMs >= floorMs))?.id;
    },
    async newestHeldFor(cwd, floorMs) {
      const held = holders();
      return rollouts().find((r) => sameDir(r.cwd, cwd) && (floorMs === undefined || r.mtimeMs >= floorMs) && held.has(r.id))?.id;
    },
    async heldBy(_cwd, id) {
      return holders().has(id);
    },
    async heldByAny(_cwd, id) {
      return holders().has(id);
    },
  };

  const snapshot = (): { rollouts: string[]; locks: string[] } => {
    let locks: string[] = [];
    try {
      locks = readdirSync(locksDir).sort();
    } catch {}
    return { rollouts: rolloutFiles().sort(), locks };
  };

  const discover: CliDiscoveryAdapter = {
    snapshot: () => snapshot(),
    async find(opts) {
      const snap = (opts.snapshot && typeof opts.snapshot === "object" ? opts.snapshot : { rollouts: [], locks: [] }) as { rollouts?: string[]; locks?: string[] };
      const seenRollouts = new Set(snap.rollouts ?? []);
      const seenLocks = new Set(snap.locks ?? []);
      // A rollout is the authoritative conversation id; a new lock file is the launch-time hint before the first prompt.
      const freshRollout = rollouts().find(
        (r) =>
          sameDir(r.cwd, opts.cwd) &&
          !seenRollouts.has(r.file) &&
          r.id !== opts.current &&
          !opts.claimed(r.id) &&
          r.mtimeMs >= opts.since - 60_000,
      );
      if (freshRollout) return { cliSessionId: freshRollout.id, transcriptPath: freshRollout.file };
      let names: string[] = [];
      try {
        names = readdirSync(locksDir);
      } catch {}
      const freshLocks: { id: string; mtimeMs: number }[] = [];
      for (const name of names) {
        if (seenLocks.has(name)) continue;
        const m = /^(.+)\.lock$/.exec(name);
        if (!m || !UUID_RE.test(m[1]!)) continue;
        const id = m[1]!;
        if (id === opts.current || opts.claimed(id)) continue;
        try {
          const st = statSync(join(locksDir, name));
          if (st.mtimeMs < opts.since - 60_000) continue;
          freshLocks.push({ id, mtimeMs: st.mtimeMs });
        } catch {}
      }
      freshLocks.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      return freshLocks[0] ? { cliSessionId: freshLocks[0].id } : undefined;
    },
  };

  const version = async (bin: string): Promise<string | undefined> => {
    try {
      const res = await versionRun(bin);
      if (res.status !== 0) return undefined;
      return /codex-cli\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(res.stdout)?.[1] ?? /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(res.stdout)?.[1];
    } catch {
      return undefined;
    }
  };

  return {
    id: "codex",
    capabilities: CAPABILITIES,
    resolveBinary,
    version,
    async preflight(bin: string): Promise<CliFailure | undefined> {
      const ver = await version(bin);
      if (!ver) {
        return {
          code: "codex_version_unsupported",
          message: `Could not determine the Codex CLI version. codex-ui requires codex-cli >= ${CODEX_MIN_VERSION} with hooks stable and enabled.`,
        };
      }
      if (!meetsCodexBaseline(ver)) {
        return {
          code: "codex_version_unsupported",
          message: `Codex CLI ${ver} is not supported. codex-ui requires codex-cli >= ${CODEX_MIN_VERSION} with hooks stable and enabled; upgrade Codex CLI and try again.`,
        };
      }
      let res: CliVersionRun;
      try {
        res = await featuresRun(bin);
      } catch {
        res = { status: 1, stdout: "", stderr: "" };
      }
      const m = res.status === 0 ? /^\s*hooks\s+(\S+)\s+(true|false)\s*$/m.exec(res.stdout) : null;
      if (!m || m[1] !== "stable" || m[2] !== "true") {
        return {
          code: "codex_hooks_unsupported",
          message: `Codex CLI ${ver} does not report hooks stable and enabled (codex features list must include \`hooks stable true\`). Upgrade Codex CLI to >= ${CODEX_MIN_VERSION}.`,
        };
      }
      return undefined;
    },
    isSessionId: (id: string) => UUID_RE.test(id),
    newSessionId: () => randomUUID(),
    launchCommand: ({ cwd, bin, cliSessionId, resume, hooks }) => codexStartCommand({ cwd, bin, cliSessionId, resume, ...(hooks?.ok && hooks.env && { env: hooks.env }) }),
    hooks: {
      // GH-52 (ADR-0012 fallback): env-guarded, removable, idempotent hooks.json merge + per-session 0600 marker.
      install: ({ sessionId, token, baseUrl, hooksDir }): CliHookInstallation => {
        const installed = installCodexHooks({ sessionId, token, baseUrl, hooksDir, codexHome });
        return { ok: true, settingsFile: installed.settingsFile, env: installed.env };
      },
      remove: (hooksDir, sessionId) => removeCodexHooks(hooksDir, codexHome, sessionId),
      sweep: (hooksDir, keep) => sweepCodexHooks(hooksDir, codexHome, keep),
      parse: parseCodexHook,
      initialState: initialCodexHookState,
      reduce: reduceCodexHook,
      expireCard: expireCodexCard,
    },
    transcript: {
      available: !!codexHome,
      file: (cwd, cliSessionId) => fileInCwd(cwd, cliSessionId)?.file,
      ownsPath: (file, cwd, cliSessionId) => {
        try {
          const got = resolve(file);
          if (!got.startsWith(resolve(sessionsDir) + sep)) return false;
          const hit = rollouts().find((r) => resolve(r.file) === got);
          return !!hit && hit.id === cliSessionId && sameDir(hit.cwd, cwd);
        } catch {
          return false;
        }
      },
      exists: (cwd, cliSessionId) => !!fileInCwd(cwd, cliSessionId),
      probe,
      reader,
      info: async (cliSessionId, opts) => {
        const hit = locate(cliSessionId, opts?.cwd, opts?.file);
        return hit ? infoOf(hit) : undefined;
      },
      list: async () => {
        const titles = indexTitles();
        const seen = new Set<string>();
        const out: CliTranscriptInfo[] = [];
        for (const r of rollouts()) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(infoOf(r, titles));
        }
        return out;
      },
      stamp: transcriptStamp,
      patch: patchTranscripts,
      find: async (cliSessionId, cwd) => {
        const hit = locate(cliSessionId, cwd);
        return hit ? { file: hit.file, ...(hit.cwd && { cwd: hit.cwd }) } : undefined;
      },
      resumeTarget: async (rt): Promise<CliResumeTarget> => {
        const newId = rt.newId ?? randomUUID;
        if (rt.fresh) return { cliSessionId: newId(), resumed: false, reason: "fresh" };
        const candidates = rollouts().filter(
          (r) => sameDir(r.cwd, rt.cwd) && r.mtimeMs >= rt.createdAt - 60_000 && (r.bornMs === 0 || r.bornMs >= rt.createdAt),
        );
        for (const c of candidates) {
          if (rt.claimed?.(c.id)) continue;
          if (rt.held && (await rt.held(c.id))) continue;
          return { cliSessionId: c.id, resumed: true, reason: "newest" };
        }
        if (rt.stored && fileInCwd(rt.cwd, rt.stored)) return { cliSessionId: rt.stored, resumed: true, reason: "stored" };
        return { cliSessionId: newId(), resumed: false, reason: rt.stored ? "no-file" : "fresh" };
      },
    },
    liveHolders: () => holders(),
    findImage: () => undefined,
    discover,
  };
}
