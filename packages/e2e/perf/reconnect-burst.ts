// Workbench + multi-Side integration benchmark (ADR-0050, ADR-0054): TUI-only journeys (b)(c)(d) over the real daemon,
// real tmux/fake TUI, real built web app and a real browser through a rate-limiting / cuttable TCP proxy, plus journey (e)
// (Hub child + 3 loopback Side children through the createDaemon/createSides/runSide seam, no real SSH/Docker).
// Not part of `npm test` or Playwright BDD (needs `npm run build`, tmux, Chromium, git):
//   npx tsx packages/e2e/perf/reconnect-burst.ts [--suite b,c,d|e|all] [--quick] [--seed 219 --label workbench --out <dir> --baseline <file> --web-root <dir> --kbps 0]
// Fixtures are fixed-seed deterministic (synthetic-workload.mjs): a 50 MiB / 5,000 Part JSONL Transcript, a git
// Repository with 2,000 changed files and an adapter-contract Hook Event sequence posted by fake-tui.mjs's hook mode.
// Covers (b): 12 Session tabs, Split view, Side/Bottom panel open/close under three concurrent high-throughput TUI Sessions
// + hook broadcasts; (c): long Transcript initial load, scrolling older pages and streamed append; (d): 10 workspace <->
// Tool view round trips with recovery time and forced-GC memory-window comparison; (e): Hub + 3 ready local Sides producing
// session and Hook Event fanout, browser WS broadcast frames/bytes accounting, list/panel RTT p95 and each daemon's own
// perf.report (Side reports read directly over their loopback WebSocket; HUB routing class unchanged).
// Reports to `<out>/workbench-<label>.json` (suites bcd) or `<out>/sides-<label>.json` (suite e); exits 1 on gate/memory/
// long-task failure, 2 on a missed hook/broadcast verification or harness error, 0 otherwise. `--baseline <file>` applies the
// unified relative >10% gate (and memory/long-task gates never depend on a baseline).
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@agent-deck/protocol";
import WebSocket from "ws";

import {
  collectEnvMeta,
  collectPageUserTiming,
  compareGate,
  loadBaseline,
  longTaskGate,
  memoryWindowGate,
  metricsOf,
  numberAt,
  printGate,
  type GateResult,
  type LongTaskGateResult,
  type LongTaskPhaseInput,
  type MemoryWindowCheck,
  type MetricMap,
} from "./tui-budgets.ts";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const here = fileURLToPath(new URL(".", import.meta.url));
const argv = process.argv.slice(2);
const arg = (name: string, d: string) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1]!;
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : d;
};
const quick = argv.includes("--quick");
let suiteError: string | undefined;
function parseReconnectSuites(raw: readonly string[]): Set<"b" | "c" | "d" | "e"> {
  const vals: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!;
    if (a === "--suite") {
      const v = raw[i + 1];
      if (v === undefined) throw new Error("--suite needs a value");
      vals.push(v);
      i++;
    } else if (a.startsWith("--suite=")) vals.push(a.slice("--suite=".length));
  }
  if (!vals.length) return new Set(["b", "c", "d"]);
  const out = new Set<"b" | "c" | "d" | "e">();
  for (const token of vals.join(",").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (token === "all") (["b", "c", "d", "e"] as const).forEach((s) => out.add(s));
    else if (token === "workbench") (["b", "c", "d"] as const).forEach((s) => out.add(s));
    else if (token === "sides" || token === "e") out.add("e");
    else if (token === "b" || token === "c" || token === "d") out.add(token);
    else throw new Error(`unknown suite: ${token}`);
  }
  return out;
}
let suites: Set<"b" | "c" | "d" | "e"> = new Set();
try {
  suites = parseReconnectSuites(argv);
} catch (err) {
  suiteError = (err as Error).message;
}
const opt = {
  quick,
  seed: Number(arg("seed", "219")),
  label: arg("label", "workbench"),
  outDir: resolve(arg("out", "") || join(repoRoot, ".vitest/perf", arg("label", "workbench"))),
  baseline: arg("baseline", ""),
  webRoot: resolve(arg("web-root", "") || join(repoRoot, "packages/web-svelte/dist")),
  kbps: Number(arg("kbps", "0")),
  suites,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MB = 2 ** 20;
const round = (n: number) => Math.round(n * 10) / 10;
const pct = (a: number[], q: number) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(q * a.length))]! : NaN);
const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
type LatencySummary = { n: number; p50: number; p95: number; max: number };
const summarize = (samples: number[]): LatencySummary => ({
  n: samples.length,
  p50: round(pct(samples, 0.5)),
  p95: round(pct(samples, 0.95)),
  max: round(samples.length ? Math.max(...samples) : NaN),
});

// --- shared gate helpers are imported from tui-budgets.ts (one rule set for all suites) --------------------------------

// --- synthetic workload module ------------------------------------------------------------------------------------------
type TranscriptFixture = { file: string; id: string; cwd: string; parts: number; rows: number; bytes: number; sha256: string; firstUuid: string; lastUuid: string; nextIndex: number };
type RepoFixture = { dir: string; changedFiles: number; sha256: string; head: string };
type AppendedRows = { rows: number; markers: string[]; lastUuid: string; nextIndex: number };
type WorkloadModule = {
  createSyntheticRepo: (o: { dir: string; seed?: number; changedFiles?: number }) => RepoFixture;
  writeTranscriptFixture: (o: { projectsDir: string; cwd: string; seed?: number; parts?: number; targetBytes?: number; sessionId?: string }) => TranscriptFixture;
  appendTranscriptRows: (o: { file: string; seed?: number; sessionId?: string; startIndex: number; parentUuid: string; count?: number; cwd?: string }) => AppendedRows;
  createHookSequence: (o: { seed?: number; sessionId?: string; cwd?: string; transcriptPath?: string }) => unknown[];
};

// --- daemon child process and RSS helpers -------------------------------------------------------------------------------
type DaemonProcessStats = { rss: number; heapUsed: number; heapTotal: number };
type DaemonHandle = { pid: number; port: number; stats(): Promise<DaemonProcessStats>; close(): Promise<void> };
type DaemonMessage = { type: "ready"; port: number; pid: number } | { type: "stats"; id: number; rss: number; heapUsed: number; heapTotal: number };

async function startDaemon(env: NodeJS.ProcessEnv, scriptOverride?: string, readyTimeoutMs = 30_000): Promise<DaemonHandle> {
  const serverUrl = new URL("../../daemon/src/server.ts", import.meta.url).href;
  const script = scriptOverride ?? `
import { createDaemon } from ${JSON.stringify(serverUrl)};
const daemon = createDaemon({
  webRoot: process.env.AGENT_DECK_PERF_WEB_ROOT,
  token: process.env.AGENT_DECK_PERF_TOKEN,
  roots: [process.env.AGENT_DECK_PERF_ROOT],
  privateDir: process.env.AGENT_DECK_PERF_STATE,
});
await new Promise((resolve) => daemon.listen(0, "127.0.0.1", resolve));
const address = daemon.address();
if (!address || typeof address === "string") throw new Error("daemon did not bind a port");
if (process.send) process.send({ type: "ready", port: address.port, pid: process.pid });
process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "stats") {
    if (typeof globalThis.gc === "function") {
      globalThis.gc();
      await new Promise((resolve) => setImmediate(resolve));
      globalThis.gc();
    }
    const m = process.memoryUsage();
    process.send?.({ type: "stats", id: msg.id, rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal });
  } else if (msg.type === "close") {
    await daemon.close();
    process.exit(0);
  }
});
`;
  const proc: ChildProcess = spawn(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", script], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderrTail = "";
  let stdoutTail = "";
  proc.stdout?.on("data", (d) => {
    stdoutTail = (stdoutTail + String(d)).slice(-4000);
    if (process.env.PERF_DEBUG) process.stdout.write(d);
  });
  proc.stderr?.on("data", (d) => {
    stderrTail = (stderrTail + String(d)).slice(-4000);
    if (process.env.PERF_DEBUG) process.stderr.write(d);
  });
  const pending = new Map<number, { resolve: (s: DaemonProcessStats) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  let nextId = 0;
  let readySettled = false;
  let readyResolve!: (info: { port: number; pid: number }) => void;
  let readyReject!: (err: Error) => void;
  const ready = new Promise<{ port: number; pid: number }>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  proc.on("message", (raw: unknown) => {
    const msg = raw as DaemonMessage;
    if (msg?.type === "ready" && !readySettled) {
      readySettled = true;
      readyResolve({ port: msg.port, pid: msg.pid });
    } else if (msg?.type === "stats") {
      const p = pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve({ rss: msg.rss, heapUsed: msg.heapUsed, heapTotal: msg.heapTotal });
      }
    }
  });
  proc.once("error", (err) => {
    if (!readySettled) {
      readySettled = true;
      readyReject(err);
    }
  });
  proc.once("exit", (code, signal) => {
    if (!readySettled) {
      readySettled = true;
      readyReject(new Error(`daemon child exited before ready (code ${code}, signal ${signal})${stderrTail ? `: ${stderrTail.trim().slice(-500)}` : ""}`));
    }
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`daemon child exited (code ${code}, signal ${signal})`));
    }
    pending.clear();
  });
  const readyTimer = setTimeout(() => {
    if (!readySettled) {
      readySettled = true;
      readyReject(new Error(`daemon child did not become ready in ${Math.round(readyTimeoutMs / 1000)} s`));
    }
  }, readyTimeoutMs);
  let info: { port: number; pid: number };
  try {
    info = await ready;
  } catch (err) {
    proc.kill("SIGTERM");
    throw err;
  } finally {
    clearTimeout(readyTimer);
  }
  let closing = false;
  return {
    pid: info.pid,
    port: info.port,
    stats() {
      return new Promise<DaemonProcessStats>((resolvePromise, rejectPromise) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return rejectPromise(new Error("daemon child exited"));
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error("daemon stats request timed out"));
        }, 15_000);
        pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
        try {
          proc.send?.({ type: "stats", id });
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectPromise(err as Error);
        }
      });
    },
    async close() {
      if (closing) return;
      closing = true;
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      await new Promise<void>((resolveExit) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          clearTimeout(hardTimer);
          resolveExit();
        };
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
        }, 3000);
        const hardTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
          else finish();
        }, 6000);
        if (proc.exitCode !== null || proc.signalCode !== null) return finish();
        proc.once("exit", finish);
        try {
          proc.send?.({ type: "close" });
        } catch {
          proc.kill("SIGTERM");
        }
      });
    },
  };
}

function readRssKb(pid: number): number | undefined {
  if (existsSync("/proc")) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      return m ? Number(m[1]) : undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) && kb > 0 ? kb : undefined;
  } catch {
    return undefined;
  }
}
function markedPids(marker: string): number[] {
  if (!existsSync("/proc")) return [];
  const entry = `AGENT_DECK_PERF_RUN=${marker}`;
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(entry)) out.push(pid);
    } catch {}
  }
  return out;
}
function childrenRssKb(marker: string, daemonPid: number): number {
  if (existsSync("/proc")) {
    let total = 0;
    for (const pid of markedPids(marker)) {
      if (pid === daemonPid) continue;
      total += readRssKb(pid) ?? 0;
    }
    return total;
  }
  try {
    const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    const kids = new Map<number, number[]>();
    const rss = new Map<number, number>();
    for (const [pid, ppid, kb] of rows) {
      if (!pid || !ppid || kb === undefined) continue;
      rss.set(pid, kb);
      const list = kids.get(ppid) ?? [];
      list.push(pid);
      kids.set(ppid, list);
    }
    let total = 0;
    const stack = [...(kids.get(daemonPid) ?? [])];
    while (stack.length) {
      const pid = stack.pop()!;
      total += rss.get(pid) ?? 0;
      stack.push(...(kids.get(pid) ?? []));
    }
    return total;
  } catch {
    return 0;
  }
}
function killMarked(marker: string): void {
  for (const pid of markedPids(marker)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function markedChildrenRssKb(marker: string, exclude: Set<number>): number {
  if (!existsSync("/proc")) return 0;
  let total = 0;
  for (const pid of markedPids(marker)) {
    if (exclude.has(pid)) continue;
    total += readRssKb(pid) ?? 0;
  }
  return total;
}

type SideWsInfo = { port: number; token: string; pid: number };
type SideStatsInfo = { pid: number; at: number; rss: number; heapUsed: number; heapTotal: number };

async function readJsonWhenReady<T>(file: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "not ready";
  while (Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch (err) {
      lastErr = (err as Error).message;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${file.split("/").pop() ?? "file"}: ${lastErr}`);
}

async function requestSideStats(stateDir: string): Promise<SideStatsInfo> {
  const ws = await readJsonWhenReady<SideWsInfo>(join(stateDir, "ws.json"), 10_000);
  const statsFile = join(stateDir, "stats.json");
  try {
    unlinkSync(statsFile);
  } catch {}
  process.kill(ws.pid, "SIGUSR2");
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const stats = JSON.parse(readFileSync(statsFile, "utf8")) as SideStatsInfo;
      if (stats.pid === ws.pid && Number.isFinite(stats.rss) && Number.isFinite(stats.heapUsed)) return stats;
    } catch {}
    await sleep(30);
  }
  throw new Error("side stats request timed out");
}

function sideRpc(ws: SideWsInfo, msg: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const sock = new WebSocket(`ws://127.0.0.1:${ws.port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${ws.token}`], { origin: `http://127.0.0.1:${ws.port}` });
    let settled = false;
    const timer = setTimeout(() => done(() => rejectPromise(new Error("side rpc timed out"))), 15_000);
    function done(fn: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {}
      fn();
    }
    const reqId = "side-rpc";
    sock.once("open", () => sock.send(JSON.stringify({ ...msg, reqId })));
    sock.on("message", (d) => {
      try {
        const m = JSON.parse(String(d)) as Record<string, unknown>;
        if (m.reqId === reqId) done(() => resolvePromise(m));
      } catch {}
    });
    sock.once("error", (e) => done(() => rejectPromise(e as Error)));
  });
}

function payloadTextOf(p: unknown): string {
  return typeof p === "string" ? p : Buffer.isBuffer(p) ? p.toString("utf8") : String(p);
}

function perfSummary(raw: unknown): Record<string, unknown> {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const handlers = (d.handlers && typeof d.handlers === "object" ? d.handlers : {}) as Record<string, { p95?: unknown } | undefined>;
  const handlerP95s = Object.values(handlers)
    .map((h) => h?.p95)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const memory = Array.isArray(d.memory) ? (d.memory as unknown[]) : [];
  return {
    pid: d.pid,
    monitor: d.monitor,
    eld: d.eld ?? null,
    elu: typeof d.elu === "number" ? d.elu : 0,
    handlers,
    queue: d.queue ?? {},
    spans: d.spans ?? {},
    children: d.children ?? {},
    memoryLast: memory.length ? memory.at(-1) : null,
    memorySamples: memory.length,
    worst: Array.isArray(d.worst) ? (d.worst as unknown[]).slice(0, 5) : [],
    cost: d.cost ?? null,
    ...(handlerP95s.length ? { handlerMaxP95: Math.max(...handlerP95s) } : {}),
  };
}

function findChromium(): string | undefined {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), ".cache", "ms-playwright")].filter((p): p is string => !!p);
  for (const root of roots) {
    try {
      for (const dir of readdirSync(root)) {
        if (!dir.startsWith("chromium-")) continue;
        for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
          const candidate = join(root, dir, rel);
          if (existsSync(candidate)) return candidate;
        }
      }
    } catch {}
  }
  return undefined;
}

// --- throttling / cuttable TCP proxy ------------------------------------------------------------------------------------
type ProxyStats = { down: number; up: number; queuedDown: number; upgrades: number };
type ProxyHandle = { listen(): Promise<void>; port(): number; cut(): void; close(): void; stats: ProxyStats };
async function startProxy(daemonPort: number, kbps: number): Promise<ProxyHandle> {
  const conns = new Set<Socket>();
  const stats: ProxyStats = { down: 0, up: 0, queuedDown: 0, upgrades: 0 };
  /** Like a TCP window: the source is paused while this much is queued for the slow link. */
  const WINDOW = 128 * 1024;
  const pipe = (from: Socket, to: Socket, dir: "down" | "up") => {
    let free = Date.now();
    let queued = 0;
    const account = (n: number) => {
      queued += n;
      if (dir === "down") stats.queuedDown += n;
      if (queued > WINDOW) from.pause();
      else if (queued < WINDOW / 2) from.resume();
    };
    from.on("data", (chunk: Buffer) => {
      stats[dir] += chunk.length;
      if (!kbps) return void to.write(chunk);
      for (let o = 0; o < chunk.length; o += 1400) {
        const piece = chunk.subarray(o, o + 1400);
        free = Math.max(free, Date.now()) + piece.length / (kbps / 8);
        account(piece.length);
        setTimeout(() => {
          account(-piece.length);
          if (!to.destroyed) to.write(piece);
        }, Math.max(0, free - Date.now()));
      }
    });
  };
  const server = createServer((client) => {
    stats.upgrades++;
    const up = tcpConnect(daemonPort, "127.0.0.1");
    client.setNoDelay(true);
    up.setNoDelay(true);
    conns.add(client).add(up);
    pipe(client, up, "up");
    pipe(up, client, "down");
    const end = () => {
      client.destroy();
      up.destroy();
      conns.delete(client);
      conns.delete(up);
    };
    client.on("close", end).on("error", end);
    up.on("close", end).on("error", end);
  });
  return {
    listen: () => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)),
    port: () => (server.address() as { port: number }).port,
    cut: () => conns.forEach((c) => c.destroy()),
    close: () => {
      conns.forEach((c) => c.destroy());
      server.close();
    },
    stats,
  };
}

// --- page script (string: tsx/esbuild keepNames would wrap a serialized function with __name) --------------------------
const PAGE_PERF_SCRIPT = `(() => {
  const p = (window.__wbperf = { lt: [], frames: [], frameOn: false, lastFrame: 0, terminalFrames: 0, terminalBytes: 0 });
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (p.lt.length < 4000) p.lt.push(e.duration); } }).observe({ type: "longtask", buffered: true }); } catch {}
  const loop = (t) => {
    if (p.frameOn) {
      if (p.lastFrame) { p.frames.push(t - p.lastFrame); if (p.frames.length > 2000) p.frames.shift(); }
      p.lastFrame = t;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...a) {
      super(...a);
      this.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string" || !ev.data.includes("terminal.output")) return;
        p.terminalFrames++;
        p.terminalBytes += ev.data.length;
      });
    }
  };
})();`;
type PagePerf = { lt: number[]; frames: number[]; frameOn: boolean; lastFrame: number; terminalFrames: number; terminalBytes: number };

// --- wire/observation types ---------------------------------------------------------------------------------------------
type SessionSummary = { id?: string; cliSessionId?: string; title?: string; state?: string; cwd?: string; terminalId?: string };
type ListReply = { sessions?: SessionSummary[]; version?: string; delta?: boolean; ids?: string[] };
type TranscriptReply = { parts?: unknown[]; older?: string; newer?: string; title?: string };
type WireReply = { type?: string; reqId?: string; code?: string; message?: string; result?: unknown; sessionId?: string; hooks?: string; activity?: string };
type WireMsg = WireReply & { since?: string; before?: string; after?: string; result?: Record<string, unknown> };
type HarnessReply<T = unknown> = { ok: boolean; result?: T; code?: string; message?: string; ms: number; bytes: number };
type Harness = {
  ws: WebSocket;
  request<T = unknown>(msg: Record<string, unknown>): Promise<HarnessReply<T>>;
  close(): void;
};
type Observed = {
  tuiState: number;
  tuiStateHooksOk: Set<string>;
  toolActivity: number;
  transcriptChanged: number;
  transcriptChangedBySession: Map<string, number[]>;
  sessionsChanged: number;
  listRequests: number;
  listRequestsSince: number;
  listDeltaReplies: number;
  permission: number;
  transcriptReplies: number;
  transcriptPartsReceived: number;
  transcriptOlderReplies: number;
  attachRequests: number;
  detachRequests: number;
};
const makeObserved = (): Observed => ({
  tuiState: 0,
  tuiStateHooksOk: new Set(),
  toolActivity: 0,
  transcriptChanged: 0,
  transcriptChangedBySession: new Map(),
  sessionsChanged: 0,
  listRequests: 0,
  listRequestsSince: 0,
  listDeltaReplies: 0,
  permission: 0,
  transcriptReplies: 0,
  transcriptPartsReceived: 0,
  transcriptOlderReplies: 0,
  attachRequests: 0,
  detachRequests: 0,
});
const recordTranscriptChanged = (obs: Observed, sessionId: string | undefined) => {
  if (!sessionId) return;
  const list = obs.transcriptChangedBySession.get(sessionId) ?? [];
  list.push(performance.now());
  while (list.length > 80) list.shift();
  obs.transcriptChangedBySession.set(sessionId, list);
};
const observeBroadcast = (obs: Observed, m: WireReply) => {
  const type = typeof m.type === "string" ? m.type : "";
  if (type === "tui.state") {
    obs.tuiState++;
    if (typeof m.sessionId === "string" && m.hooks === "ok") obs.tuiStateHooksOk.add(m.sessionId);
    if (typeof m.activity === "string" && /^(Read|Bash)\b/.test(m.activity)) obs.toolActivity++;
  } else if (type === "transcript.changed") {
    obs.transcriptChanged++;
    recordTranscriptChanged(obs, typeof m.sessionId === "string" ? m.sessionId : undefined);
  } else if (type === "sessions.changed") obs.sessionsChanged++;
  else if (type === "permission" || type === "permission.resolved") obs.permission++;
};

type TrafficBucket = { n: number; b: number };
type Traffic = {
  up: Record<string, TrafficBucket>;
  down: Record<string, TrafficBucket>;
  upMsgs: number;
  upBytes: number;
  downMsgs: number;
  downBytes: number;
  listDeltaReplies: number;
  transcriptReplies: number;
  transcriptLatestReplies: number;
  transcriptOlderReplies: number;
  transcriptPromptsReplies: number;
  transcriptPartsReceived: number;
};
const emptyTraffic = (): Traffic => ({
  up: {},
  down: {},
  upMsgs: 0,
  upBytes: 0,
  downMsgs: 0,
  downBytes: 0,
  listDeltaReplies: 0,
  transcriptReplies: 0,
  transcriptLatestReplies: 0,
  transcriptOlderReplies: 0,
  transcriptPromptsReplies: 0,
  transcriptPartsReceived: 0,
});

type MemorySample = {
  label: string;
  atMs: number;
  browserHeapMB: number;
  browserNodes: number;
  browserListeners: number;
  daemonRssMB: number;
  daemonHeapMB: number;
  childrenRssMB: number;
};

// --- workbench journeys (b)(c)(d) -------------------------------------------------------------------------------------
async function runWorkbenchSuite(): Promise<number> {
  if (!existsSync(join(opt.webRoot, "index.html"))) throw new Error(`web build not found at ${opt.webRoot}; run npm run build first`);
  const baseline = opt.baseline ? loadBaseline(opt.baseline) : undefined;
  const token = randomBytes(32).toString("base64url");
  const workload = (await import(new URL("./synthetic-workload.mjs", import.meta.url).href)) as WorkloadModule;
  let runDir: string | undefined;
  let browser: Browser | undefined;
  let proxy: ProxyHandle | undefined;
  let daemon: DaemonHandle | undefined;
  let harness: Harness | undefined;
  const verificationErrors: string[] = [];
  try {
    runDir = mkdtempSync(join(tmpdir(), "adeck-workbench-"));
    const run = runDir;
    for (const d of [join(run, "xdg", "agent-deck"), join(run, "cache"), join(run, "claude"), join(run, "state"), join(run, "codex"), join(run, "pi")]) mkdirSync(d, { recursive: true });

    // --- deterministic fixtures ----------------------------------------------------------------------------------------
    const repoDir = join(run, "repo");
    const repo = workload.createSyntheticRepo({ dir: repoDir, seed: opt.seed });
    const transcript = workload.writeTranscriptFixture({ projectsDir: join(run, "claude", "projects"), cwd: repoDir, seed: opt.seed });
    const hookSequence = workload.createHookSequence({ seed: opt.seed, sessionId: transcript.id, cwd: repoDir });
    console.log(`fixtures: seed ${opt.seed}, transcript ${(transcript.bytes / MB).toFixed(1)} MiB / ${transcript.parts} parts, repo ${repo.changedFiles} changed files, ${hookSequence.length} hook events`);

    // --- fake TUI wrapper + daemon child ------------------------------------------------------------------------------
    const fakeTui = join(here, "fake-tui.mjs");
    const wrapper = join(run, "fake-tui.sh");
    const q = (s: string) => JSON.stringify(s);
    writeFileSync(
      wrapper,
      `#!/bin/sh\nmode=low\nif mkdir ${q(join(run, "load-slot-0"))} 2>/dev/null; then mode=high\nelif mkdir ${q(join(run, "load-slot-1"))} 2>/dev/null; then mode=high\nelif mkdir ${q(join(run, "load-slot-2"))} 2>/dev/null; then mode=high\nfi\nif [ "$mode" = high ]; then\n  export FAKE_TUI_FPS=30\n  exec ${q(process.execPath)} ${q(fakeTui)} "$@" --fake-hook --fake-hook-seed=${opt.seed} --fake-hook-interval-ms=500\nelse\n  export FAKE_TUI_FPS=2\n  exec ${q(process.execPath)} ${q(fakeTui)} "$@" --fake-hook --fake-hook-seed=${opt.seed} --fake-hook-interval-ms=2000\nfi\n`,
    );
    chmodSync(wrapper, 0o755);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: join(run, "xdg"),
      XDG_CACHE_HOME: join(run, "cache"),
      CLAUDE_CONFIG_DIR: join(run, "claude"),
      CODEX_HOME: join(run, "codex"),
      PI_CODING_AGENT_DIR: join(run, "pi"),
      AGENT_DECK_OPEN: "0",
      AGENT_DECK_CLAUDE_BIN: wrapper,
      AGENT_DECK_PERF_RUN: run,
      AGENT_DECK_PERF_WEB_ROOT: opt.webRoot,
      AGENT_DECK_PERF_TOKEN: token,
      AGENT_DECK_PERF_ROOT: repoDir,
      AGENT_DECK_PERF_STATE: join(run, "state"),
    };
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    const daemonHandle = await startDaemon(childEnv);
    daemon = daemonHandle;
    const daemonPort = daemonHandle.port;
    const daemonPid = daemonHandle.pid;
    const proxyHandle = await startProxy(daemonPort, opt.kbps);
    proxy = proxyHandle;
    await proxyHandle.listen();
    const proxyPort = proxyHandle.port();
    const base = `http://127.0.0.1:${proxyPort}`;
    console.log(`daemon: child ${daemonPid} on 127.0.0.1:${daemonPort}, proxy on 127.0.0.1:${proxyPort}`);

    // --- page-observed + harness-observed wire signals -----------------------------------------------------------------
    const observed = makeObserved();
    const daemonObserved = makeObserved();
    let traffic = emptyTraffic();
    const addTraffic = (dir: "up" | "down", cls: string, b: number) => {
      const map = dir === "up" ? traffic.up : traffic.down;
      const entry = (map[cls] ??= { n: 0, b: 0 });
      entry.n++;
      entry.b += b;
      if (dir === "up") {
        traffic.upMsgs++;
        traffic.upBytes += b;
      } else {
        traffic.downMsgs++;
        traffic.downBytes += b;
      }
    };
    type ReqInfo = { type: string; sessionId?: string; before?: string; after?: string; since?: string };
    const payloadText = (p: unknown): string => (typeof p === "string" ? p : Buffer.isBuffer(p) ? p.toString("utf8") : String(p));
    const connectHarness = async (): Promise<Harness> => {
      const ws = new WebSocket(`ws://127.0.0.1:${daemonPort}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${daemonPort}` });
      await new Promise<void>((r, j) => (ws.once("open", r), ws.once("error", j)));
      const pending = new Map<string, { resolve: (r: HarnessReply) => void; timer: NodeJS.Timeout }>();
      let seq = 0;
      ws.on("message", (data) => {
        const raw = String(data);
        const bytes = Buffer.byteLength(raw);
        let m: WireReply;
        try {
          m = JSON.parse(raw) as WireReply;
        } catch {
          return;
        }
        if (typeof m.reqId === "string") {
          const p = pending.get(m.reqId);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(m.reqId);
            const ok = m.type === "reply";
            p.resolve({ ok, result: m.result, code: m.code, message: m.message, ms: 0, bytes });
          }
          return;
        }
        observeBroadcast(daemonObserved, m);
      });
      const request = <T = unknown>(msg: Record<string, unknown>): Promise<HarnessReply<T>> =>
        new Promise<HarnessReply<T>>((resolvePromise) => {
          if (ws.readyState !== WebSocket.OPEN) return resolvePromise({ ok: false, code: "disconnected", message: "harness socket is not open", ms: 0, bytes: 0 });
          const reqId = `wb-${++seq}`;
          const t0 = performance.now();
          const timer = setTimeout(() => {
            pending.delete(reqId);
            resolvePromise({ ok: false, code: "timeout", message: `request timed out: ${String(msg.type)}`, ms: performance.now() - t0, bytes: 0 });
          }, 90_000);
          pending.set(reqId, {
            resolve: (r) => resolvePromise({ ...r, result: r.result as T | undefined, ms: performance.now() - t0 }),
            timer,
          });
          ws.send(JSON.stringify({ ...msg, reqId }));
        });
      return { ws, request, close: () => ws.close() };
    };
    harness = await connectHarness();
    const call = <T = Record<string, unknown>>(msg: Record<string, unknown>) => harness!.request<T>(msg);
    const must = async <T = Record<string, unknown>>(msg: Record<string, unknown>): Promise<T> => {
      const r = await call<T>(msg);
      if (!r.ok) throw new Error(`${String(msg.type)} failed: ${r.code ?? "error"} ${r.message ?? ""}`);
      return (r.result ?? ({} as T)) as T;
    };
    await must({ type: "project.open", cwd: repoDir });

    // --- 12 TUI Sessions: long Transcript (resume fixture) + high/low fake TUIs with hook mode -------------------------
    const sessionIds: string[] = [];
    const createLatencies: number[] = [];
    const createSession = async (name: string, resumeSessionId?: string): Promise<string> => {
      const r = await call<{ session?: SessionSummary }>({ type: "tui.create", name, cwd: repoDir, ...(resumeSessionId ? { resumeSessionId } : {}) });
      createLatencies.push(r.ms);
      const id = r.result?.session?.id;
      if (!r.ok || !id) throw new Error(`tui.create ${name} failed: ${r.code ?? "error"} ${r.message ?? ""}`);
      sessionIds.push(id);
      return id;
    };
    const longSessionId = await createSession("long-transcript", transcript.id);
    for (let i = 1; i < 12; i++) await createSession(`workbench-${i}`);
    console.log(`sessions: created ${sessionIds.length} (long ${longSessionId}) in ${(Math.max(...createLatencies) / 1000).toFixed(1)}s max`);

    // --- session.list full + rename + delta check (TUI-only version/since delta) ---------------------------------------
    const listFull = await call<ListReply>({ type: "session.list", since: "" });
    const listFullResult: ListReply = listFull.result ?? {};
    if (!listFull.ok || !Array.isArray(listFullResult.sessions) || listFullResult.sessions.length < 12) throw new Error(`session.list full failed: ${listFull.code ?? "error"} ${listFull.message ?? ""}`);
    const versionBefore = listFullResult.version;
    if (!versionBefore) throw new Error("session.list reply carried no version");
    const renameId = sessionIds[10] ?? sessionIds[0]!;
    const renameReply = await call({ type: "tui.rename", sessionId: renameId, name: "Workbench Renamed" });
    if (!renameReply.ok) throw new Error(`tui.rename failed: ${renameReply.code ?? "error"} ${renameReply.message ?? ""}`);
    const deltaReply = await call<ListReply>({ type: "session.list", since: versionBefore });
    const deltaResult: ListReply = deltaReply.result ?? {};
    const deltaSawRename = Array.isArray(deltaResult.sessions) && deltaResult.sessions.some((s) => s.id === renameId && s.title === "Workbench Renamed");
    const listDeltaCheck = {
      ok: deltaReply.ok && deltaResult.delta === true && Array.isArray(deltaResult.ids) && deltaResult.ids.length >= 12 && deltaSawRename,
      versionBefore,
      versionAfter: deltaResult.version,
      delta: deltaResult.delta === true,
      ids: Array.isArray(deltaResult.ids) ? deltaResult.ids.length : 0,
      changedRows: Array.isArray(deltaResult.sessions) ? deltaResult.sessions.length : 0,
      sawRenamedRow: deltaSawRename,
    };
    if (!listDeltaCheck.ok) verificationErrors.push(`session.list since/version delta check failed: ${JSON.stringify(listDeltaCheck)}`);
    for (let i = 0; i < 2; i++) {
      const latest = i === 0 ? deltaResult.version : undefined;
      const r = await call<ListReply>({ type: "session.list", since: latest ?? versionBefore });
      if (!r.ok) verificationErrors.push(`session.list delta request failed: ${r.code ?? "error"} ${r.message ?? ""}`);
    }

    // --- browser + proxy WS instrumentation ---------------------------------------------------------------------------
    const installedChromium = findChromium();
    browser = await chromium.launch({ headless: true, ...(installedChromium ? { executablePath: installedChromium } : {}) });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(
      `(() => {
        try {
          localStorage.setItem("agent-deck.token", ${JSON.stringify(token)});
          localStorage.setItem("agent-deck.tabs", ${JSON.stringify(JSON.stringify(sessionIds))});
          localStorage.removeItem("agent-deck.split");
          localStorage.removeItem("agent-deck.sidePanelOpen");
          localStorage.removeItem("agent-deck.terminalOpen");
        } catch {}
      })();`,
    );
    await context.addInitScript(PAGE_PERF_SCRIPT);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => {
      if (pageErrors.length < 20) pageErrors.push(String(e));
    });
    page.on("console", (m) => {
      if (m.type() === "error" && pageErrors.length < 20) pageErrors.push(m.text());
    });
    page.on("websocket", (w) => {
      const reqInfo = new Map<string, ReqInfo>();
      w.on("framesent", (f) => {
        const raw = payloadText(f.payload);
        const b = Buffer.byteLength(raw);
        let m: WireMsg;
        try {
          m = JSON.parse(raw) as WireMsg;
        } catch {
          addTraffic("up", "unparsed", b);
          return;
        }
        const type = typeof m.type === "string" ? m.type : "unknown";
        const info: ReqInfo = {
          type,
          ...(typeof m.sessionId === "string" && { sessionId: m.sessionId }),
          ...(typeof m.before === "string" && { before: m.before }),
          ...(typeof m.after === "string" && { after: m.after }),
          ...(typeof m.since === "string" && { since: m.since }),
        };
        if (typeof m.reqId === "string") reqInfo.set(m.reqId, info);
        if (type === "session.list") {
          observed.listRequests++;
          if (info.since) observed.listRequestsSince++;
        } else if (type === "tui.attach") observed.attachRequests++;
        else if (type === "tui.detach") observed.detachRequests++;
        addTraffic("up", `up ${type}`, b);
      });
      w.on("framereceived", (f) => {
        const raw = payloadText(f.payload);
        const b = Buffer.byteLength(raw);
        let m: WireMsg;
        try {
          m = JSON.parse(raw) as WireMsg;
        } catch {
          addTraffic("down", "unparsed", b);
          return;
        }
        if (typeof m.reqId === "string") {
          const info = reqInfo.get(m.reqId);
          reqInfo.delete(m.reqId);
          const type = info?.type ?? (typeof m.type === "string" ? m.type : "?");
          if (type === "session.list") {
            const res = m.result ?? {};
            if (res.delta === true) {
              observed.listDeltaReplies++;
              traffic.listDeltaReplies++;
            }
            addTraffic("down", `down reply session.list${res.delta === true ? " (delta)" : ""}`, b);
          } else if (type === "tui.transcript") {
            const res = m.result ?? {};
            const parts = Array.isArray(res.parts) ? res.parts.length : 0;
            observed.transcriptReplies++;
            observed.transcriptPartsReceived += parts;
            traffic.transcriptReplies++;
            traffic.transcriptPartsReceived += parts;
            const olderPage = typeof info?.before === "string";
            if (olderPage) {
              observed.transcriptOlderReplies++;
              traffic.transcriptOlderReplies++;
            } else {
              traffic.transcriptLatestReplies++;
            }
            addTraffic("down", olderPage ? "down reply tui.transcript (older)" : "down reply tui.transcript", b);
          } else if (type === "tui.transcriptPrompts") {
            traffic.transcriptPromptsReplies++;
            addTraffic("down", "down reply tui.transcriptPrompts", b);
          } else {
            addTraffic("down", m.type === "error" ? `down error ${type}` : `down reply ${type}`, b);
          }
          return;
        }
        observeBroadcast(observed, m);
        const type = typeof m.type === "string" ? m.type : "other";
        addTraffic("down", type === "terminal.output" ? "down push terminal.output" : `down push ${type}`, b);
      });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await cdp.send("HeapProfiler.enable").catch(() => {});
    const waitFor = async (expression: string, timeoutMs = 15_000, what = expression) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const ok = await page.evaluate(expression).catch(() => false);
        if (ok) return;
        await sleep(5);
      }
      throw new Error(`timed out after ${timeoutMs} ms: ${what}`);
    };
    const waitUntil = async (fn: () => boolean, timeoutMs: number, what: string) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (fn()) return;
        await sleep(5);
      }
      throw new Error(`timed out after ${timeoutMs} ms: ${what}`);
    };
    const waitUntilResult = async (fn: () => boolean, timeoutMs: number): Promise<boolean> => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (fn()) return true;
        await sleep(5);
      }
      return false;
    };
    const pagePerf = () => page.evaluate("window.__wbperf") as Promise<PagePerf>;
    const resetPagePerf = () => page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; p.frames.length = 0; p.lastFrame = 0; p.terminalFrames = 0; p.terminalBytes = 0; })()");
    const takeWbLongTasks = () => page.evaluate("window.__wbperf.lt.splice(0)") as Promise<number[]>;
    const startFrames = () => page.evaluate("(() => { const p = window.__wbperf; p.frames.length = 0; p.lastFrame = 0; p.frameOn = true; })()");
    const stopFrames = () => page.evaluate("(() => { window.__wbperf.frameOn = false; })()");
    const metrics = async () => {
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      await sleep(20);
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      const m: Record<string, number> = {};
      for (const x of (await cdp.send("Performance.getMetrics")).metrics) m[x.name] = x.value;
      return { heapMB: m.JSHeapUsedSize! / MB, nodes: m.Nodes!, listeners: m.JSEventListeners! };
    };
    const sampleMemory = async (label: string): Promise<MemorySample> => {
      const bm = await metrics();
      const ds = await daemonHandle.stats();
      return {
        label,
        atMs: Math.round(performance.now()),
        browserHeapMB: round(bm.heapMB),
        browserNodes: bm.nodes,
        browserListeners: bm.listeners,
        daemonRssMB: round(ds.rss / MB),
        daemonHeapMB: round(ds.heapUsed / MB),
        childrenRssMB: round(childrenRssKb(run, daemonPid) / 1024),
      };
    };
    const textOf = (expr: string) => page.evaluate(expr).catch(() => "");

    // --- open the app: all 12 Session tabs restored, active = long Transcript Session --------------------------------
    await page.goto(`${base}/#${longSessionId}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await waitFor(`document.querySelector('[data-testid="connection-status"]')?.getAttribute('data-status') === 'connected'`, 30_000, "connection connected");
    await waitFor(`document.querySelectorAll('[data-testid="tab-strip"] [data-tab-id]').length >= 12`, 30_000, "12 Session tabs restored");
    await waitFor(
      `(() => { const pane = document.querySelector('[data-testid="session-area"] [data-session-id="${longSessionId}"]'); if (!pane || getComputedStyle(pane).display === 'none') return false; const rows = pane.querySelector('.xterm-rows'); return !!rows && /READY|TICK /.test(rows.textContent || ''); })()`,
      30_000,
      "active TUI terminal painted",
    );
    console.log("page: connected, 12 tabs restored, terminal painted");

    // --- hook chain verification: Hook Event -> tui.state -> transcript.changed -> sessions.changed -> session.list delta
    const hookVerified = await waitUntilResult(
      () =>
        observed.tuiState > 0 &&
        observed.tuiStateHooksOk.size > 0 &&
        observed.toolActivity > 0 &&
        observed.transcriptChanged > 0 &&
        observed.sessionsChanged > 0 &&
        observed.listDeltaReplies > 0 &&
        daemonObserved.tuiState > 0 &&
        daemonObserved.transcriptChanged > 0,
      25_000,
    );
    const hookChain = {
      verified: hookVerified,
      page: {
        tuiState: observed.tuiState,
        tuiStateHooksOkSessions: observed.tuiStateHooksOk.size,
        toolActivityCount: observed.toolActivity,
        transcriptChanged: observed.transcriptChanged,
        sessionsChanged: observed.sessionsChanged,
        listRequests: observed.listRequests,
        listRequestsWithSince: observed.listRequestsSince,
        listDeltaReplies: observed.listDeltaReplies,
      },
      daemon: {
        tuiState: daemonObserved.tuiState,
        tuiStateHooksOkSessions: daemonObserved.tuiStateHooksOk.size,
        toolActivityCount: daemonObserved.toolActivity,
        transcriptChanged: daemonObserved.transcriptChanged,
        sessionsChanged: daemonObserved.sessionsChanged,
      },
    };
    if (!hookVerified) verificationErrors.push(`hook chain verification failed: ${JSON.stringify(hookChain)}`);
    console.log(`hook chain: ${hookVerified ? "observed" : "MISSING"} (tui.state ${observed.tuiState}, transcript.changed ${observed.transcriptChanged}, sessions.changed ${observed.sessionsChanged}, list delta ${observed.listDeltaReplies})`);

    // --- browser action helpers ----------------------------------------------------------------------------------------
    const ensureNoSplit = async () => {
      if ((await page.locator('[data-testid="split"]').count()) === 0) return;
      await page.evaluate("(document.activeElement instanceof HTMLElement) && document.activeElement.blur()");
      await page.keyboard.press("Control+k");
      await page.locator('[data-testid="palette-input"]').fill("join");
      const row = page.locator('[data-id="split.join"]');
      await row.waitFor({ state: "visible", timeout: 5000 });
      await row.click();
      await waitFor(`document.querySelectorAll('[data-testid="split"]').length === 0`, 10_000, "join splits");
    };
    const switchTab = async (id: string): Promise<number> => {
      const t0 = performance.now();
      await page.locator(`[data-tab-id="${id}"] [role="tab"]`).click({ timeout: 10_000 });
      await waitFor(
        `(() => { const el = document.querySelector('[data-tab-id="${id}"] [role="tab"]'); const pane = document.querySelector('[data-testid="session-area"] [data-session-id="${id}"]'); return !!el && el.getAttribute('aria-selected') === 'true' && !!pane && getComputedStyle(pane).display !== 'none'; })()`,
        10_000,
        `tab active ${id}`,
      );
      return performance.now() - t0;
    };
    const sidePanelVisible = () =>
      page
        .evaluate(`(() => { const el = document.querySelector('[data-testid="side-panel"]'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; })()`)
        .then((v) => v === true);
    const ensureSidePanel = async (open: boolean): Promise<number> => {
      const toggle = page.locator('[data-testid="panel-toggle"]');
      if (!(await toggle.isVisible().catch(() => false))) return 0;
      const expanded = (await toggle.getAttribute("aria-expanded").catch(() => null)) === "true";
      if (expanded === open) return 0;
      const t0 = performance.now();
      await toggle.click({ timeout: 10_000 });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if ((await sidePanelVisible()) === open) return performance.now() - t0;
        await sleep(5);
      }
      throw new Error(`side panel did not ${open ? "open" : "close"}`);
    };
    const scrollTranscriptTop = () =>
      page.evaluate(`(() => { const el = document.querySelector('[data-testid="tui-transcript-panel"] [role="log"]'); if (!el) return false; el.scrollTop = 1; el.dispatchEvent(new Event("scroll")); el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); return true; })()`);
    const scrollTranscriptBottom = () =>
      page.evaluate(`(() => { const el = document.querySelector('[data-testid="tui-transcript-panel"] [role="log"]'); if (!el) return false; el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); return true; })()`);
    const topClasses = (map: Record<string, TrafficBucket>, limit = 12) =>
      Object.entries(map)
        .sort((a, b) => b[1].b - a[1].b)
        .slice(0, limit)
        .map(([cls, v]) => ({ class: cls, n: v.n, b: v.b }));

    let journeyB: any;
    let journeyC: any;
    let journeyD: any;
    const memoryReports: Record<string, { status: "PASS" | "FAIL"; rounds: Record<string, unknown>[]; checks: MemoryWindowCheck[]; failures: string[] }> = {};
    const longTaskReports: Record<string, LongTaskGateResult> = {};
    if (opt.suites.has("b")) {
    // --- journey (b): 12 Session tab switches + Split view + Side/Bottom panels under 3 high-output sessions ----------
    await ensureNoSplit();
    await resetPagePerf();
    traffic = emptyTraffic();
    await startFrames();
    const bStart = performance.now();
    const switchSamples: number[] = [];
    const tabRounds = opt.quick ? 1 : 3;
    for (let r = 0; r < tabRounds; r++) for (const id of sessionIds) switchSamples.push(await switchTab(id));
    const activeForSplit = sessionIds[1] ?? sessionIds[0]!;
    await switchTab(activeForSplit);
    const tSplit = performance.now();
    await page.locator(`[data-tab-id="${activeForSplit}"]`).click({ button: "right", timeout: 10_000 });
    await page.locator('[data-testid="tab-menu-splitRight"]').waitFor({ state: "visible", timeout: 5000 });
    await page.locator('[data-testid="tab-menu-splitRight"]').click();
    await waitFor(`document.querySelectorAll('[data-testid="split"]').length === 2`, 10_000, "split view shown");
    const splitMs = performance.now() - tSplit;
    await page.evaluate("(document.activeElement instanceof HTMLElement) && document.activeElement.blur()");
    const tJoin = performance.now();
    await ensureNoSplit();
    const joinMs = performance.now() - tJoin;
    const panelCycles = opt.quick ? 1 : 2;
    const sideOpenSamples: number[] = [];
    const sideCloseSamples: number[] = [];
    const bottomOpenSamples: number[] = [];
    const bottomCloseSamples: number[] = [];
    for (let c = 0; c < panelCycles; c++) {
      sideOpenSamples.push(await ensureSidePanel(true));
      await sleep(80);
      sideCloseSamples.push(await ensureSidePanel(false));
      sideOpenSamples.push(await ensureSidePanel(true));
      const tBottom = performance.now();
      await page.locator('[data-testid="side-panel"] [data-testid="side-terminal-toggle"]:visible').click({ timeout: 10_000 });
      await waitFor(`(() => { const el = document.querySelector('[data-testid="bottom-panel"]'); return !!el && el.getBoundingClientRect().height > 0; })()`, 15_000, "bottom panel open");
      bottomOpenSamples.push(performance.now() - tBottom);
      const tHide = performance.now();
      await page.locator('[data-testid="bottom-panel"] [data-testid="dock-hide"]').click({ timeout: 10_000 });
      await waitFor(`!document.querySelector('[data-testid="bottom-panel"]')`, 10_000, "bottom panel closed");
      bottomCloseSamples.push(performance.now() - tHide);
      await ensureSidePanel(false);
    }
    // Reconnect/resync through the proxy's cut() (token-bucket proxy path stays transparent when --kbps 0).
    const beforeReconnect = await pagePerf();
    const up0 = proxyHandle.stats.upgrades;
    const tCut = performance.now();
    proxyHandle.cut();
    await sleep(200);
    await page.evaluate("window.dispatchEvent(new Event('online'))").catch(() => {});
    await waitUntil(() => proxyHandle.stats.upgrades > up0, 15_000, "browser redialed through proxy");
    await waitFor(`document.querySelector('[data-testid="connection-status"]')?.getAttribute('data-status') === 'connected'`, 15_000, "page reconnected");
    await waitFor(`window.__wbperf.terminalFrames > ${beforeReconnect.terminalFrames}`, 15_000, "terminal output after reconnect");
    const resyncMs = performance.now() - tCut;
    await sleep(250);
    await stopFrames();
    const bPerf = await pagePerf();
    const bDurationSec = (performance.now() - bStart) / 1000;
    const bTraffic = traffic;
    journeyB = {
      durationSec: round(bDurationSec),
      tabs: {
        rounds: tabRounds,
        switches: switchSamples.length,
        switchMsP50: round(pct(switchSamples, 0.5)),
        switchMsP95: round(pct(switchSamples, 0.95)),
        switchMsMax: round(Math.max(...switchSamples)),
      },
      split: { splitMs: round(splitMs), joinMs: round(joinMs) },
      panels: {
        cycles: panelCycles,
        sideOpenMs: round(avg(sideOpenSamples)),
        sideCloseMs: round(avg(sideCloseSamples)),
        bottomOpenMs: round(avg(bottomOpenSamples)),
        bottomCloseMs: round(avg(bottomCloseSamples)),
      },
      ws: {
        durationSec: round(bDurationSec),
        downMsgs: bTraffic.downMsgs,
        downBytes: bTraffic.downBytes,
        upMsgs: bTraffic.upMsgs,
        upBytes: bTraffic.upBytes,
        msgsPerSec: round((bTraffic.downMsgs + bTraffic.upMsgs) / bDurationSec),
        bytesPerSec: round((bTraffic.downBytes + bTraffic.upBytes) / bDurationSec),
        downstreamClasses: topClasses(bTraffic.down),
        upstreamClasses: topClasses(bTraffic.up),
      },
      frames: summarize(bPerf.frames),
      longTasks: { n: bPerf.lt.length, totalMs: round(bPerf.lt.reduce((a, v) => a + v, 0)), maxMs: round(Math.max(0, ...bPerf.lt)) },
      reconnect: { resyncMs: round(resyncMs), newTerminalFrames: (await pagePerf()).terminalFrames - beforeReconnect.terminalFrames },
    };
    console.log(
      `journey b: ${switchSamples.length} tab switches p95 ${journeyB.tabs.switchMsP95} ms, split ${journeyB.split.splitMs} ms, side/bottom ${journeyB.panels.sideOpenMs}/${journeyB.panels.bottomOpenMs} ms, WS ${journeyB.ws.msgsPerSec} msg/s ${(journeyB.ws.bytesPerSec / 1024).toFixed(0)} KB/s, long tasks ${journeyB.longTasks.n} (max ${journeyB.longTasks.maxMs} ms), resync ${journeyB.reconnect.resyncMs} ms`,
    );
    // 10 memory rounds under the same 3-session + hook load (one switch cycle per round).
    const bMemoryRounds: Record<string, unknown>[] = [];
    const bLongPhases: LongTaskPhaseInput[] = [{ name: "journey b core", durations: bPerf.lt.slice() }];
    await page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; })()");
    for (let r = 1; r <= 10; r++) {
      await switchTab(sessionIds[(r + 1) % sessionIds.length]!);
      await sleep(opt.quick ? 40 : 80);
      const mem = await sampleMemory(`b-round-${r}`);
      const lt = await takeWbLongTasks();
      bMemoryRounds.push({ round: r, browserHeapMB: mem.browserHeapMB, browserNodes: mem.browserNodes, browserListeners: mem.browserListeners, daemonRssMB: mem.daemonRssMB, daemonHeapMB: mem.daemonHeapMB, childrenRssMB: mem.childrenRssMB, longTaskDurations: lt });
      bLongPhases.push({ name: `b round ${r}`, durations: lt });
      await page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; })()");
    }
    const bMemGate = memoryWindowGate(bMemoryRounds, ["browserHeapMB", "daemonRssMB", "daemonHeapMB"]);
    memoryReports.b = { status: bMemGate.status, rounds: bMemoryRounds, checks: bMemGate.checks, failures: bMemGate.failures };
    longTaskReports.b = longTaskGate(bLongPhases);
    journeyB.memory = memoryReports.b;
    journeyB.longTasksGate = longTaskReports.b;
    console.log(`journey b memory: ${bMemGate.status} (${bMemGate.failures.join("; ") || "ok"}); long tasks ${longTaskReports.b.status}`);
    }

    if (opt.suites.has("c")) {
    // --- journey (c): long Transcript initial load, scrolling older pages, streaming append ---------------------------
    await ensureSidePanel(false).catch(() => {});
    await switchTab(longSessionId);
    const tTranscriptOpen = performance.now();
    const transcriptToggle = page.locator(`[data-testid="session-area"] [data-session-id="${longSessionId}"] [data-testid="tui-transcript-toggle"]:visible`);
    await transcriptToggle.click({ timeout: 10_000 });
    await waitFor(
      `(() => { const el = document.querySelector('[data-testid="tui-transcript-panel"]'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`,
      15_000,
      "transcript panel visible",
    );
    await waitFor(`(() => { const el = document.querySelector('[data-testid="tui-transcript-panel"] [role="log"]'); return !!el && (el.textContent || '').includes('Part 4999'); })()`, 60_000, "transcript newest part rendered");
    const initialLoadMs = performance.now() - tTranscriptOpen;
    const memoryBeforeC = await sampleMemory("before-c");
    await resetPagePerf();
    traffic = emptyTraffic();
    await startFrames();
    const scrollPages = opt.quick ? 3 : 10;
    const olderPageSamples: number[] = [];
    for (let i = 0; i < scrollPages; i++) {
      const beforeOlder = traffic.transcriptOlderReplies;
      const t0 = performance.now();
      await scrollTranscriptTop();
      await waitUntil(() => traffic.transcriptOlderReplies > beforeOlder, 20_000, `transcript older page ${i + 1}`);
      await waitFor(`!document.querySelector('[data-testid="loading-older"]')`, 5000, "older page settled").catch(() => {});
      await sleep(80);
      olderPageSamples.push(performance.now() - t0);
    }
    await scrollTranscriptBottom();
    await sleep(300);
    await stopFrames();
    const cScrollPerf = await pagePerf();
    const cScrollTraffic = traffic;
    const memoryAfterScroll = await sampleMemory("after-scroll");
    await resetPagePerf();
    traffic = emptyTraffic();
    await startFrames();
    const appendRounds = opt.quick ? 2 : 3;
    const appendResults: { index: number; marker: string; broadcastMs: number; renderMs: number }[] = [];
    let cursor = { startIndex: transcript.nextIndex, parentUuid: transcript.lastUuid };
    for (let i = 0; i < appendRounds; i++) {
      const tAppend = performance.now();
      const appended = workload.appendTranscriptRows({
        file: transcript.file,
        seed: opt.seed,
        sessionId: transcript.id,
        startIndex: cursor.startIndex,
        parentUuid: cursor.parentUuid,
        count: 2,
        cwd: transcript.cwd,
      });
      const marker = appended.markers[0]!;
      cursor = { startIndex: appended.nextIndex, parentUuid: appended.lastUuid };
      const changed = await waitUntilResult(() => (observed.transcriptChangedBySession.get(longSessionId) ?? []).some((t) => t >= tAppend), 20_000);
      const changeTimes = observed.transcriptChangedBySession.get(longSessionId) ?? [];
      const changedAt = changeTimes.find((t) => t >= tAppend);
      const broadcastMs = changed && changedAt !== undefined ? changedAt - tAppend : NaN;
      // Render latency is measured from the transcript.changed broadcast to the DOM marker: the daemon's transcript
      // poll delay is reported separately as broadcastMs and does not masquerade as browser render work.
      const tRender = performance.now();
      await scrollTranscriptBottom();
      await waitFor(`(() => { const el = document.querySelector('[data-testid="tui-transcript-panel"]'); return !!el && (el.textContent || '').includes(${JSON.stringify(marker)}); })()`, 20_000, `appended part rendered: ${marker}`);
      const renderMs = performance.now() - tRender;
      appendResults.push({ index: cursor.startIndex - appended.rows, marker, broadcastMs: round(broadcastMs), renderMs: round(renderMs) });
      await sleep(650);
    }
    await stopFrames();
    const cAppendPerf = await pagePerf();
    const memoryAfterAppend = await sampleMemory("after-append");
    journeyC = {
      initialLoadMs: round(initialLoadMs),
      scroll: {
        pages: scrollPages,
        frameIntervalP50: round(pct(cScrollPerf.frames, 0.5)),
        frameIntervalP95: round(pct(cScrollPerf.frames, 0.95)),
        frameIntervalMax: round(cScrollPerf.frames.length ? Math.max(...cScrollPerf.frames) : NaN),
        olderPageMs: summarize(olderPageSamples),
        transcriptReplies: cScrollTraffic.transcriptReplies,
        transcriptOlderReplies: cScrollTraffic.transcriptOlderReplies,
        transcriptLatestReplies: cScrollTraffic.transcriptLatestReplies,
        transcriptPartsReceived: cScrollTraffic.transcriptPartsReceived,
        longTasks: { n: cScrollPerf.lt.length, totalMs: round(cScrollPerf.lt.reduce((a, v) => a + v, 0)), maxMs: round(Math.max(0, ...cScrollPerf.lt)) },
      },
      append: {
        rounds: appendResults,
        partsAppended: appendRounds * 2,
        broadcastMs: summarize(appendResults.map((r) => r.broadcastMs)),
        renderMs: summarize(appendResults.map((r) => r.renderMs)),
        renderMsP95: round(pct(appendResults.map((r) => r.renderMs), 0.95)),
        longTasks: { n: cAppendPerf.lt.length, totalMs: round(cAppendPerf.lt.reduce((a, v) => a + v, 0)), maxMs: round(Math.max(0, ...cAppendPerf.lt)) },
      },
      memory: { before: memoryBeforeC, afterScroll: memoryAfterScroll, afterAppend: memoryAfterAppend },
    };
    console.log(
      `journey c: initial load ${journeyC.initialLoadMs} ms, scroll ${journeyC.scroll.pages} older pages frame p95 ${journeyC.scroll.frameIntervalP95} ms, append render p95 ${journeyC.append.renderMsP95} ms, browser heap ${memoryBeforeC.browserHeapMB} -> ${memoryAfterAppend.browserHeapMB} MB (GC), daemon RSS ${memoryBeforeC.daemonRssMB} -> ${memoryAfterAppend.daemonRssMB} MB`,
    );
    // 10 memory rounds on the loaded long Transcript (scroll between positions; forced GC each round).
    const cMemoryRounds: Record<string, unknown>[] = [];
    const cLongPhases: LongTaskPhaseInput[] = [
      { name: "journey c scroll", durations: cScrollPerf.lt.slice() },
      { name: "journey c append", durations: cAppendPerf.lt.slice() },
    ];
    await page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; })()");
    for (let r = 1; r <= 10; r++) {
      await page.evaluate(`(() => { const el = document.querySelector('[data-testid="tui-transcript-panel"] [role="log"]'); if (el) { el.scrollTop = Math.round(${r % 2 === 0 ? 0.25 : 0.75} * el.scrollHeight); el.dispatchEvent(new Event("scroll")); } })()`);
      await sleep(opt.quick ? 40 : 80);
      const mem = await sampleMemory(`c-round-${r}`);
      const lt = await takeWbLongTasks();
      cMemoryRounds.push({ round: r, browserHeapMB: mem.browserHeapMB, browserNodes: mem.browserNodes, browserListeners: mem.browserListeners, daemonRssMB: mem.daemonRssMB, daemonHeapMB: mem.daemonHeapMB, childrenRssMB: mem.childrenRssMB, longTaskDurations: lt });
      cLongPhases.push({ name: `c round ${r}`, durations: lt });
      await page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; })()");
    }
    const cMemGate = memoryWindowGate(cMemoryRounds, ["browserHeapMB", "daemonRssMB", "daemonHeapMB"]);
    memoryReports.c = { status: cMemGate.status, rounds: cMemoryRounds, checks: cMemGate.checks, failures: cMemGate.failures };
    longTaskReports.c = longTaskGate(cLongPhases);
    journeyC.memory = memoryReports.c;
    journeyC.longTasksGate = longTaskReports.c;
    console.log(`journey c memory: ${cMemGate.status} (${cMemGate.failures.join("; ") || "ok"}); long tasks ${longTaskReports.c.status}`);
    }

    // --- API latency measurements over the harness WS (direct daemon) -------------------------------------------------
    const apiSamples: Record<string, number[]> = {};
    const recordApi = async <T = Record<string, unknown>>(name: string, msg: Record<string, unknown>, validate?: (result: T) => void): Promise<T> => {
      const r = await call<T>(msg);
      if (!r.ok) throw new Error(`${name} (${String(msg.type)}) failed: ${r.code ?? "error"} ${r.message ?? ""}`);
      (apiSamples[name] ??= []).push(r.ms);
      const result = (r.result ?? ({} as T)) as T;
      validate?.(result);
      return result;
    };
    const latestFull = await recordApi<ListReply>("session.list full", { type: "session.list", since: "" });
    const latestVersion = latestFull.version;
    if (!latestVersion) throw new Error("session.list full reply carried no version");
    const deltaSample = await recordApi<ListReply>("session.list delta", { type: "session.list", since: latestVersion }, (r) => {
      if (r.delta !== true) throw new Error("session.list delta reply was not a delta");
    });
    await recordApi<ListReply>("session.list delta", { type: "session.list", since: deltaSample.version ?? latestVersion });
    const transcriptNewest = await recordApi<TranscriptReply>("tui.transcript", { type: "tui.transcript", sessionId: longSessionId, limit: 100 });
    if (!Array.isArray(transcriptNewest.parts) || transcriptNewest.parts.length === 0) throw new Error("tui.transcript newest page returned no parts");
    let older = transcriptNewest.older;
    let transcriptPages = 1;
    let transcriptParts = transcriptNewest.parts.length;
    const transcriptPageTarget = opt.quick ? 2 : 4;
    for (let i = 0; i < transcriptPageTarget && older; i++) {
      const page = await recordApi<TranscriptReply>("tui.transcript", { type: "tui.transcript", sessionId: longSessionId, limit: 100, before: older });
      transcriptPages++;
      transcriptParts += Array.isArray(page.parts) ? page.parts.length : 0;
      older = page.older;
    }
    for (let i = 0; i < 3; i++) {
      const promptsReply = await recordApi("tui.transcriptPrompts", { type: "tui.transcriptPrompts", sessionId: longSessionId });
      if (!promptsReply || typeof promptsReply !== "object") throw new Error("tui.transcriptPrompts returned no result");
    }
    for (let i = 0; i < 3; i++) {
      await recordApi("git.status", { type: "git.status", cwd: repoDir });
      await recordApi("git.log", { type: "git.log", cwd: repoDir, limit: 20 });
      await recordApi("work.list", { type: "work.list", cwd: repoDir });
      await recordApi("machine.list", { type: "machine.list", side: "local", path: repoDir });
      await recordApi("fs.list", { type: "fs.list", path: repoDir });
    }
    for (let i = 0; i < 3; i++) await recordApi("git.diff", { type: "git.diff", cwd: repoDir, base: "head", fresh: true });
    const apiSummary: Record<string, LatencySummary> = {};
    for (const [name, samples] of Object.entries(apiSamples)) apiSummary[name] = summarize(samples);
    const apiP95s = Object.values(apiSummary)
      .map((s) => s.p95)
      .filter((n) => Number.isFinite(n));
    const api = {
      samples: apiSummary,
      overallP95: round(apiP95s.length ? Math.max(...apiP95s) : NaN),
      transcriptPagination: { pages: transcriptPages, parts: transcriptParts },
      listDeltaCheck,
    };
    console.log(`api p95: ${Object.entries(apiSummary).map(([k, v]) => `${k} ${v.p95}ms (n ${v.n})`).join(", ")}`);

    if (opt.suites.has("d")) {
    // --- journey (d): 10 workspace <-> Tool view round trips + memory windows ------------------------------------------
    await ensureSidePanel(false).catch(() => {});
    const terminalSessionId = sessionIds[1] ?? sessionIds[0]!;
    await switchTab(terminalSessionId);
    await waitFor(
      `(() => { const pane = document.querySelector('[data-testid="session-area"] [data-session-id="${terminalSessionId}"]'); if (!pane || getComputedStyle(pane).display === 'none') return false; const rows = pane.querySelector('.xterm-rows'); return !!rows && /READY|TICK /.test(rows.textContent || ''); })()`,
      20_000,
      "terminal session ready for tool view rounds",
    );
    const toolRounds = 10;
    const dRounds: { round: number; openMs: number; recoveryMs: number; browserHeapMB: number; browserNodes: number; browserListeners: number; daemonRssMB: number; daemonHeapMB: number; childrenRssMB: number; longTaskDurations: number[] }[] = [];
    const recoverySamples: number[] = [];
    const dLongPhases: LongTaskPhaseInput[] = [];
    await page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; })()");
    for (let r = 1; r <= toolRounds; r++) {
      const tOpen = performance.now();
      await page.locator('[data-testid="tools-toggle"]').click({ timeout: 10_000 });
      await waitFor(`(() => { const el = document.querySelector('[data-testid="tool-view"]'); if (!el) return false; const rect = el.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; })()`, 15_000, `tool view round ${r}`);
      await sleep(opt.quick ? 80 : 150);
      const openMs = performance.now() - tOpen;
      const tBack = performance.now();
      await page.locator('[data-testid="tool-view-back"]').click({ timeout: 10_000 });
      await waitFor(
        `(() => { const area = document.querySelector('[data-testid="session-area"]'); const pane = document.querySelector('[data-testid="session-area"] [data-session-id="${terminalSessionId}"]'); if (!area || !pane || getComputedStyle(pane).display === 'none') return false; const rows = pane.querySelector('.xterm-rows'); const text = rows ? rows.textContent || '' : ''; return text.includes('TICK ') || text.includes('READY'); })()`,
        20_000,
        `workspace restored round ${r}`,
      );
      const recoveryMs = performance.now() - tBack;
      recoverySamples.push(recoveryMs);
      await sleep(opt.quick ? 120 : 250);
      const mem = await sampleMemory(`round-${r}`);
      const lt = await takeWbLongTasks();
      dRounds.push({
        round: r,
        openMs: round(openMs),
        recoveryMs: round(recoveryMs),
        browserHeapMB: mem.browserHeapMB,
        browserNodes: mem.browserNodes,
        browserListeners: mem.browserListeners,
        daemonRssMB: mem.daemonRssMB,
        daemonHeapMB: mem.daemonHeapMB,
        childrenRssMB: mem.childrenRssMB,
        longTaskDurations: lt,
      });
      dLongPhases.push({ name: `d round ${r}`, durations: lt });
      await page.evaluate("(() => { const p = window.__wbperf; p.lt.length = 0; })()");
    }
    const dMemGate = memoryWindowGate(dRounds as unknown as Record<string, unknown>[], ["browserHeapMB", "daemonRssMB", "daemonHeapMB"]);
    const windowCompare: Record<string, { firstFiveAvg: number; lastFiveAvg: number; growthPct: number; monotonic: boolean }> = {};
    for (const c of dMemGate.checks) windowCompare[c.metric] = { firstFiveAvg: c.firstFiveAvg, lastFiveAvg: c.lastFiveAvg, growthPct: c.growthPct, monotonic: c.monotonic };
    const memoryFailures = dMemGate.failures;
    const dLongGate = longTaskGate(dLongPhases);
    memoryReports.d = { status: dMemGate.status, rounds: dRounds as unknown as Record<string, unknown>[], checks: dMemGate.checks, failures: dMemGate.failures };
    longTaskReports.d = dLongGate;
    journeyD = {
      rounds: dRounds,
      recovery: { p50Ms: round(pct(recoverySamples, 0.5)), p95Ms: round(pct(recoverySamples, 0.95)), maxMs: round(Math.max(...recoverySamples)) },
      memoryWindow: windowCompare,
      verdict: dMemGate.status,
      failures: memoryFailures,
      longTasksGate: dLongGate,
    };
    console.log(
      `journey d: ${toolRounds} round trips recovery p95 ${journeyD.recovery.p95Ms} ms; memory window ${journeyD.verdict}${memoryFailures.length ? `: ${memoryFailures.join("; ")}` : ""} (browser heap ${windowCompare.browserHeapMB?.growthPct}%, daemon heap ${windowCompare.daemonHeapMB?.growthPct}%, daemon RSS ${windowCompare.daemonRssMB?.growthPct}%); long tasks ${dLongGate.status}`,
    );
    }

    // --- report, gate, exit code --------------------------------------------------------------------------------------
    const finalMemory = await sampleMemory("final");
    const lastPerf = await pagePerf();
    const userTiming = await collectPageUserTiming(page);
    const lifecycle = { creates: sessionIds.length, attachRequests: observed.attachRequests, detachRequests: observed.detachRequests };
    const needsDetach = opt.suites.has("c") || opt.suites.has("d");
    if (lifecycle.creates < 12 || lifecycle.attachRequests < 12 || (needsDetach && lifecycle.detachRequests === 0)) {
      verificationErrors.push(`TUI lifecycle messages incomplete: ${JSON.stringify(lifecycle)}`);
    }
    const metricMap: MetricMap = {};
    const putMetric = (key: string, value: number | undefined) => {
      if (typeof value === "number" && Number.isFinite(value)) metricMap[key] = Math.round(value * 100) / 100;
    };
    if (journeyB) {
      putMetric("b.tabSwitchP95", journeyB.tabs?.switchMsP95);
      putMetric("b.frameIntervalP95", journeyB.frames?.p95);
    }
    if (journeyC) {
      putMetric("c.initialLoadMs", journeyC.initialLoadMs);
      putMetric("c.scrollFrameIntervalP95", journeyC.scroll?.frameIntervalP95);
      putMetric("c.appendRenderP95", journeyC.append?.renderMsP95);
    }
    if (journeyD) {
      putMetric("d.recoveryP95", journeyD.recovery?.p95Ms);
    }
    putMetric("api.overallP95", api.overallP95);
    const report = {
      label: opt.label,
      date: new Date().toISOString(),
      quick: opt.quick,
      suites: [...opt.suites],
      hardware: collectEnvMeta(),
      browser: { version: browser.version(), executable: installedChromium ? "system chromium" : "playwright default" },
      fixtures: {
        seed: opt.seed,
        transcript: { bytes: transcript.bytes, parts: transcript.parts, rows: transcript.rows, sha256: transcript.sha256, id: transcript.id },
        repo: { changedFiles: repo.changedFiles, sha256: repo.sha256, head: repo.head },
        hookEvents: hookSequence.length,
      },
      loads: {
        sessions: sessionIds.length,
        tabs: sessionIds.length,
        highFpsSessions: 3,
        lowFpsSessions: 9,
        hookMode: true,
        transcriptParts: transcript.parts,
        repoChangedFiles: repo.changedFiles,
        note: "fixed-seed synthetic workload (synthetic-workload.mjs) via fake-tui.mjs hook mode; no real CLI",
      },
      hookChain,
      lifecycle,
      api,
      ...(journeyB ? { journeyB } : {}),
      ...(journeyC ? { journeyC } : {}),
      ...(journeyD ? { journeyD } : {}),
      processes: { final: finalMemory },
      page: { lastTerminalFrames: lastPerf.terminalFrames, errorCount: pageErrors.length },
      verificationErrors,
      metrics: metricMap,
      memory: memoryReports,
      longTasks: longTaskReports,
      userTiming,
    };
    let gate: GateResult | undefined;
    let gateFailed = Object.values(memoryReports).some((m) => m.status === "FAIL") || Object.values(longTaskReports).some((l) => l.status === "FAIL");
    if (baseline) {
      const active = new Set<string>(opt.suites);
      active.add("api");
      gate = compareGate(report, baseline, active);
      printGate(gate);
      if (gate.status === "FAIL") gateFailed = true;
    }
    for (const w of Object.values(longTaskReports).flatMap((l) => l.warnings)) console.warn(`longtask WARN: ${w}`);
    if (pageErrors.length && !verificationErrors.length) console.warn(`page errors (${pageErrors.length}): ${pageErrors.slice(0, 3).join(" | ")}`);
    const exitCode = verificationErrors.length ? 2 : gateFailed ? 1 : 0;
    mkdirSync(opt.outDir, { recursive: true });
    const reportPath = join(opt.outDir, `workbench-${opt.label}.json`);
    writeFileSync(reportPath, JSON.stringify({ ...report, ...(gate ? { gate } : {}) }, null, 2));
    const parts: string[] = [];
    if (journeyB) parts.push(`b switch p95 ${journeyB.tabs.switchMsP95} ms / long tasks ${journeyB.longTasks.n}`);
    if (journeyC) parts.push(`c load ${journeyC.initialLoadMs} ms / append p95 ${journeyC.append.renderMsP95} ms`);
    if (journeyD) parts.push(`d recovery p95 ${journeyD.recovery.p95Ms} ms / memory ${journeyD.verdict}`);
    parts.push(`api p95 ${api.overallP95} ms`, `hook chain ${hookChain.verified ? "ok" : "MISSING"}`);
    console.log(`\nsummary (${opt.label}): ${parts.join("; ")}`);
    console.log(`report: ${reportPath}`);
    if (verificationErrors.length) console.error(`verification failed (${verificationErrors.length}): ${verificationErrors.join(" | ")}`);
    return exitCode;
  } finally {
    try {
      await browser?.close();
    } catch {}
    try {
      harness?.close();
    } catch {}
    try {
      proxy?.close();
    } catch {}
    try {
      await daemon?.close();
    } catch {}
    if (runDir) {
      try {
        execFileSync("tmux", ["-S", join(runDir, "state", "tmux.sock"), "kill-server"], { stdio: "ignore" });
      } catch {}
      try {
        killMarked(runDir);
      } catch {}
      rmSync(runDir, { recursive: true, force: true });
    }
  }
}

// --- journey (e): Hub child + 3 local Side children on loopback (createDaemon/createSides/runSide) -----------------------
async function runSidesSuite(): Promise<number> {
  if (!existsSync(join(opt.webRoot, "index.html"))) throw new Error(`web build not found at ${opt.webRoot}; run npm run build first`);
  const baseline = opt.baseline ? loadBaseline(opt.baseline) : undefined;
  const workload = (await import(new URL("./synthetic-workload.mjs", import.meta.url).href)) as WorkloadModule;
  const hubToken = randomBytes(32).toString("base64url");
  const sideTokens = [0, 1, 2].map(() => randomBytes(32).toString("base64url"));
  const hookIntervalMs = 250;
  let runDir: string | undefined;
  let browser: Browser | undefined;
  let hub: DaemonHandle | undefined;
  let harnessWs: WebSocket | undefined;
  const verificationErrors: string[] = [];
  try {
    runDir = mkdtempSync(join(tmpdir(), "adeck-sides-"));
    const run = runDir;
    const sideIds = ["wsl:perf-side-1", "wsl:perf-side-2", "wsl:perf-side-3"];
    const hubDir = join(run, "hub");
    const hubProject = join(hubDir, "project");
    const hubState = join(hubDir, "state");
    const sideDirs = [1, 2, 3].map((i) => join(run, `side-${i}`));
    const sideProjects = sideDirs.map((d) => join(d, "project"));
    const sideStates = sideDirs.map((d) => join(d, "state"));
    for (const d of [join(hubDir, "xdg", "agent-deck"), join(hubDir, "cache"), join(hubDir, "claude"), join(hubDir, "codex"), join(hubDir, "pi"), hubState, hubProject]) mkdirSync(d, { recursive: true });
    for (const d of sideDirs) for (const sub of ["xdg/agent-deck", "cache", "claude", "codex", "pi", "state", "project"]) mkdirSync(join(d, sub), { recursive: true });
    writeFileSync(join(hubProject, "README.md"), "# Hub project for the multi-Side perf benchmark\n");

    // Deterministic fixtures per Side: 2,000-change git Repository + short Transcript (resumed so transcript panel RTT reads parts).
    const hubTranscript = workload.writeTranscriptFixture({ projectsDir: join(hubDir, "claude", "projects"), cwd: hubProject, seed: opt.seed + 10, parts: 16, targetBytes: 48 * 1024 });
    const sideTranscripts = sideProjects.map((cwd, i) => workload.writeTranscriptFixture({ projectsDir: join(sideDirs[i]!, "claude", "projects"), cwd, seed: opt.seed + i, parts: 24, targetBytes: 64 * 1024 }));
    for (let i = 0; i < 3; i++) workload.createSyntheticRepo({ dir: sideProjects[i]!, seed: opt.seed + i, changedFiles: 2000 });

    const fakeTui = join(here, "fake-tui.mjs");
    const wrapper = join(run, "fake-tui.sh");
    writeFileSync(wrapper, `#!/bin/sh\nexport FAKE_TUI_FPS=30\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeTui)} "$@" --fake-hook --fake-hook-seed=${opt.seed} --fake-hook-interval-ms=${hookIntervalMs}\n`);
    chmodSync(wrapper, 0o755);

    const serverUrl = new URL("../../daemon/src/server.ts", import.meta.url).href;
    const sidesUrl = new URL("../../daemon/src/sides.ts", import.meta.url).href;
    const sideFrameUrl = new URL("../../daemon/src/side-frame.ts", import.meta.url).href;
    const gitRunnerUrl = new URL("../../daemon/src/git-runner.ts", import.meta.url).href;
    const sideScript = `
import { writeFileSync, renameSync } from "node:fs";
import { createDaemon } from ${JSON.stringify(serverUrl)};
import { runSide } from ${JSON.stringify(sidesUrl)};
import { SIDE_SCHEMA } from ${JSON.stringify(sideFrameUrl)};
import { runGit } from ${JSON.stringify(gitRunnerUrl)};
console.log = console.info = console.debug = (...a) => console.error(...a);
const stateDir = process.env.AGENT_DECK_PERF_SIDE_STATE;
const wsFile = stateDir + "/ws.json";
const statsFile = stateDir + "/stats.json";
const daemon = createDaemon({
  webRoot: process.env.AGENT_DECK_PERF_WEB_ROOT,
  token: process.env.AGENT_DECK_PERF_SIDE_TOKEN,
  roots: [process.env.AGENT_DECK_PERF_SIDE_PROJECT],
  privateDir: stateDir,
});
await new Promise((resolve) => daemon.listen(0, "127.0.0.1", resolve));
const address = daemon.address();
if (!address || typeof address === "string") throw new Error("side daemon did not bind a port");
writeFileSync(wsFile, JSON.stringify({ port: address.port, token: process.env.AGENT_DECK_PERF_SIDE_TOKEN, pid: process.pid }));
process.on("SIGUSR2", () => {
  if (typeof globalThis.gc === "function") globalThis.gc();
  setImmediate(() => {
    if (typeof globalThis.gc === "function") globalThis.gc();
    const m = process.memoryUsage();
    const tmp = statsFile + ".tmp";
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal }));
    try { renameSync(tmp, statsFile); } catch {}
  });
});
let shutting = false;
let side;
const finish = async () => {
  if (shutting) return;
  shutting = true;
  try { side?.end(); } catch {}
  try { await daemon.close(); } catch {}
  process.exit(0);
};
side = runSide({ input: process.stdin, output: process.stdout, accept: daemon.accept, git: runGit, heartbeatMs: 5000, ready: { schema: SIDE_SCHEMA, version: "perf", startedBy: "attach" }, onEnd: () => void finish() });
process.on("SIGTERM", () => void finish());
process.on("SIGINT", () => void finish());
`;
    const hubScript = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createDaemon } from ${JSON.stringify(serverUrl)};
import { createSides, wslSide } from ${JSON.stringify(sidesUrl)};
const sideScript = ${JSON.stringify(sideScript)};
const runDir = process.env.AGENT_DECK_PERF_RUN;
const repoDir = process.env.AGENT_DECK_PERF_REPO;
const tokens = JSON.parse(process.env.AGENT_DECK_PERF_SIDE_TOKENS || "[]");
const targets = ["wsl:perf-side-1", "wsl:perf-side-2", "wsl:perf-side-3"];
const mkEnv = (i) => {
  const dir = runDir + "/side-" + i;
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: dir + "/xdg",
    XDG_CACHE_HOME: dir + "/cache",
    CLAUDE_CONFIG_DIR: dir + "/claude",
    CODEX_HOME: dir + "/codex",
    PI_CODING_AGENT_DIR: dir + "/pi",
    AGENT_DECK_OPEN: "0",
    AGENT_DECK_PERF_RUN: runDir,
    AGENT_DECK_PERF_WEB_ROOT: process.env.AGENT_DECK_PERF_WEB_ROOT,
    AGENT_DECK_PERF_SIDE_TOKEN: tokens[i - 1],
    AGENT_DECK_PERF_SIDE_STATE: dir + "/state",
    AGENT_DECK_PERF_SIDE_PROJECT: dir + "/project",
  };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
};
const sides = createSides({
  targets: targets.map((id) => wslSide(id.slice(4))),
  spawn: (id) => {
    const i = Number(id.slice("wsl:perf-side-".length));
    const proc = spawn(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", sideScript], { cwd: repoDir, env: mkEnv(i), stdio: ["pipe", "pipe", "pipe"] });
    proc.stderr?.on("data", (d) => { if (process.env.PERF_DEBUG) process.stderr.write("[side" + i + "] " + String(d)); });
    return { stdin: proc.stdin, stdout: proc.stdout, stderr: proc.stderr, kill: () => { try { proc.kill("SIGTERM"); } catch {} }, on: (ev, l) => { if (ev === "exit") proc.once("exit", (code) => l(code)); } };
  },
  localLabel: "Hub",
  localHostname: "perf-hub",
  version: "perf",
  key: () => "perf",
  saved: targets.map((id) => ({ id, update: false })),
  save: () => {},
  attached: { read: () => [], write: () => {} },
  onPush: () => {},
  heartbeatMs: 5000,
  discoverMs: 0,
  posixLocal: true,
  localDirs: [process.env.AGENT_DECK_PERF_HUB_PROJECT, process.env.AGENT_DECK_PERF_HUB_STATE],
});
const daemon = createDaemon({
  webRoot: process.env.AGENT_DECK_PERF_WEB_ROOT,
  token: process.env.AGENT_DECK_PERF_TOKEN,
  roots: [process.env.AGENT_DECK_PERF_HUB_PROJECT],
  privateDir: process.env.AGENT_DECK_PERF_HUB_STATE,
  sides,
});
await new Promise((resolve) => daemon.listen(0, "127.0.0.1", resolve));
const address = daemon.address();
if (!address || typeof address === "string") throw new Error("hub daemon did not bind a port");
writeFileSync(process.env.AGENT_DECK_PERF_HUB_STATE + "/ws.json", JSON.stringify({ port: address.port, token: process.env.AGENT_DECK_PERF_TOKEN, pid: process.pid }));
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  try { sides.close(); } catch {}
  try { await daemon.close(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", () => void close());
process.on("SIGINT", () => void close());
process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "stats") {
    if (typeof globalThis.gc === "function") { globalThis.gc(); await new Promise((r) => setImmediate(r)); globalThis.gc(); }
    const m = process.memoryUsage();
    process.send?.({ type: "stats", id: msg.id, rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal });
  } else if (msg.type === "close") await close();
});
try {
  await Promise.all(targets.map((id) => sides.start(id, "never")));
} catch (err) {
  console.error("side start failed:", err);
  try { sides.close(); } catch {}
  try { await daemon.close(); } catch {}
  process.exit(1);
}
if (process.send) process.send({ type: "ready", port: address.port, pid: process.pid });
`;
    const hubEnv: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: join(hubDir, "xdg"),
      XDG_CACHE_HOME: join(hubDir, "cache"),
      CLAUDE_CONFIG_DIR: join(hubDir, "claude"),
      CODEX_HOME: join(hubDir, "codex"),
      PI_CODING_AGENT_DIR: join(hubDir, "pi"),
      AGENT_DECK_OPEN: "0",
      AGENT_DECK_CLAUDE_BIN: wrapper,
      AGENT_DECK_PERF_RUN: run,
      AGENT_DECK_PERF_REPO: repoRoot,
      AGENT_DECK_PERF_WEB_ROOT: opt.webRoot,
      AGENT_DECK_PERF_TOKEN: hubToken,
      AGENT_DECK_PERF_HUB_PROJECT: hubProject,
      AGENT_DECK_PERF_HUB_STATE: hubState,
      AGENT_DECK_PERF_SIDE_TOKENS: JSON.stringify(sideTokens),
    };
    delete hubEnv.ANTHROPIC_API_KEY;
    delete hubEnv.ANTHROPIC_AUTH_TOKEN;
    delete hubEnv.CLAUDE_CODE_OAUTH_TOKEN;
    const hubHandle = await startDaemon(hubEnv, hubScript, 60_000);
    hub = hubHandle;
    const hubPort = hubHandle.port;
    const hubBase = `http://127.0.0.1:${hubPort}`;
    const sideWs = await Promise.all(sideStates.map((d) => readJsonWhenReady<SideWsInfo>(join(d, "ws.json"), 10_000)));
    console.log(`sides: hub child ${hubHandle.pid} on 127.0.0.1:${hubPort}, side children ${sideWs.map((w) => w.pid).join(",")}`);

    // --- raw harness WS to the Hub (setup + RTT probes) ---------------------------------------------------------------
    const connectHarness = async (): Promise<Harness> => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${hubToken}`], { origin: hubBase });
      await new Promise<void>((r, j) => (ws.once("open", r), ws.once("error", j)));
      const pending = new Map<string, { resolve: (r: HarnessReply) => void; timer: NodeJS.Timeout }>();
      let seq = 0;
      ws.on("message", (data) => {
        const raw = String(data);
        const bytes = Buffer.byteLength(raw);
        let m: WireReply;
        try {
          m = JSON.parse(raw) as WireReply;
        } catch {
          return;
        }
        if (typeof m.reqId === "string") {
          const p = pending.get(m.reqId);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(m.reqId);
            p.resolve({ ok: m.type === "reply", result: m.result, code: m.code, message: m.message, ms: 0, bytes });
          }
        }
      });
      const request = <T = unknown>(msg: Record<string, unknown>): Promise<HarnessReply<T>> =>
        new Promise<HarnessReply<T>>((resolvePromise) => {
          if (ws.readyState !== WebSocket.OPEN) return resolvePromise({ ok: false, code: "disconnected", message: "harness socket is not open", ms: 0, bytes: 0 });
          const reqId = `e-${++seq}`;
          const t0 = performance.now();
          const timer = setTimeout(() => {
            pending.delete(reqId);
            resolvePromise({ ok: false, code: "timeout", message: `request timed out: ${String(msg.type)}`, ms: performance.now() - t0, bytes: 0 });
          }, 90_000);
          pending.set(reqId, {
            resolve: (r) => resolvePromise({ ...r, result: r.result as T | undefined, ms: performance.now() - t0 }),
            timer,
          });
          ws.send(JSON.stringify({ ...msg, reqId }));
        });
      return { ws, request, close: () => ws.close() };
    };
    const harness = await connectHarness();
    harnessWs = harness.ws;
    const call = <T = Record<string, unknown>>(msg: Record<string, unknown>) => harness.request<T>(msg);
    const must = async <T = Record<string, unknown>>(msg: Record<string, unknown>): Promise<T> => {
      const r = await call<T>(msg);
      if (!r.ok) throw new Error(`${String(msg.type)} failed: ${r.code ?? "error"} ${r.message ?? ""}`);
      return (r.result ?? ({} as T)) as T;
    };
    await must({ type: "project.open", cwd: hubProject });
    const hubCreated = await must<{ session?: SessionSummary }>({ type: "tui.create", name: "sides-hub", cwd: hubProject, resumeSessionId: hubTranscript.id });
    const hubSessionId = hubCreated.session?.id;
    if (!hubSessionId) throw new Error("hub local tui.create returned no session");
    const sideSessionIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const created = await call<{ session?: SessionSummary }>({ type: "tui.create", name: `sides-${i + 1}`, cwd: sideProjects[i]!, side: sideIds[i]!, resumeSessionId: sideTranscripts[i]!.id });
      if (!created.ok || !created.result?.session?.id) throw new Error(`side ${sideIds[i]} tui.create failed: ${created.code ?? "error"} ${created.message ?? ""}`);
      sideSessionIds.push(created.result.session.id);
      // Pull the per-target list through the Hub so sides.sessionSide claims the session before events are asserted.
      const list = await call({ type: "session.list", since: "", side: sideIds[i]! });
      if (!list.ok) throw new Error(`side ${sideIds[i]} session.list failed: ${list.code ?? "error"}`);
    }

    // --- browser page connected to the Hub: WS accounting + long tasks + forced-GC heap -------------------------------
    type Bucket = { n: number; b: number };
    type ETraffic = {
      downFrames: number;
      downBytes: number;
      upFrames: number;
      upBytes: number;
      broadcastFrames: number;
      broadcastBytes: number;
      byType: Record<string, Bucket>;
      bySide: Record<string, Bucket>;
      replies: Record<string, Bucket>;
      upByType: Record<string, Bucket>;
    };
    const emptyTraffic = (): ETraffic => ({ downFrames: 0, downBytes: 0, upFrames: 0, upBytes: 0, broadcastFrames: 0, broadcastBytes: 0, byType: {}, bySide: {}, replies: {}, upByType: {} });
    const traffic: ETraffic = emptyTraffic();
    const resetTraffic = () => Object.assign(traffic, emptyTraffic());
    const addBucket = (map: Record<string, Bucket>, key: string, bytes: number) => {
      const b = (map[key] ??= { n: 0, b: 0 });
      b.n++;
      b.b += bytes;
    };
    const installedChromium = findChromium();
    browser = await chromium.launch({ headless: true, ...(installedChromium ? { executablePath: installedChromium } : {}) });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(
      `(() => { try { localStorage.setItem("agent-deck.token", ${JSON.stringify(hubToken)}); localStorage.setItem("agent-deck.tabs", ${JSON.stringify(JSON.stringify([hubSessionId]))}); localStorage.removeItem("agent-deck.split"); localStorage.removeItem("agent-deck.sidePanelOpen"); localStorage.removeItem("agent-deck.terminalOpen"); } catch {} })();`,
    );
    await context.addInitScript(
      `(() => { const p = (window.__eperf = { lt: [] }); try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { if (p.lt.length < 4000) p.lt.push(e.duration); } }).observe({ type: "longtask", buffered: true }); } catch {} })();`,
    );
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => {
      if (pageErrors.length < 20) pageErrors.push(String(e));
    });
    page.on("websocket", (w) => {
      w.on("framesent", (f) => {
        const raw = payloadTextOf(f.payload);
        const b = Buffer.byteLength(raw);
        traffic.upFrames++;
        traffic.upBytes += b;
        try {
          const m = JSON.parse(raw) as Record<string, unknown>;
          addBucket(traffic.upByType, typeof m.type === "string" ? m.type : "unknown", b);
        } catch {}
      });
      w.on("framereceived", (f) => {
        const raw = payloadTextOf(f.payload);
        const b = Buffer.byteLength(raw);
        traffic.downFrames++;
        traffic.downBytes += b;
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          addBucket(traffic.replies, "unparsed", b);
          return;
        }
        const type = typeof m.type === "string" ? m.type : "unknown";
        if (typeof m.reqId === "string") {
          addBucket(traffic.replies, type === "error" ? "error" : `reply ${type}`, b);
          return;
        }
        traffic.broadcastFrames++;
        traffic.broadcastBytes += b;
        addBucket(traffic.byType, type, b);
        addBucket(traffic.bySide, typeof m.side === "string" ? m.side : "local", b);
      });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await cdp.send("HeapProfiler.enable").catch(() => {});
    const waitFor = async (expression: string, timeoutMs = 15_000, what = expression) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const ok = await page.evaluate(expression).catch(() => false);
        if (ok) return;
        await sleep(5);
      }
      throw new Error(`timed out after ${timeoutMs} ms: ${what}`);
    };
    const waitUntil = async (fn: () => boolean, timeoutMs: number, what: string) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (fn()) return;
        await sleep(5);
      }
      throw new Error(`timed out after ${timeoutMs} ms: ${what}`);
    };
    await page.goto(`${hubBase}/#${hubSessionId}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await waitFor(`document.querySelector('[data-testid="connection-status"]')?.getAttribute('data-status') === 'connected'`, 30_000, "hub page connected");
    await waitFor(`(() => { const rows = document.querySelector('[data-testid="terminal-view"] .xterm-rows'); return !!rows && /READY|TICK /.test(rows.textContent || ''); })()`, 30_000, "hub terminal painted");
    // Wait for the synthetic Hook Event chain to fan out from the Hub and all three Sides before resetting counters.
    await waitUntil(
      () => sideIds.every((id) => (traffic.bySide[id]?.n ?? 0) > 0) && (traffic.bySide["local"]?.n ?? 0) > 0 && (traffic.byType["tui.state"]?.n ?? 0) > 0,
      30_000,
      "multi-side hook broadcasts",
    );

    const browserMetrics = async () => {
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      await sleep(20);
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      const m: Record<string, number> = {};
      for (const x of (await cdp.send("Performance.getMetrics")).metrics) m[x.name] = x.value;
      return { heapMB: (m.JSHeapUsedSize ?? 0) / MB, nodes: m.Nodes ?? 0, listeners: m.JSEventListeners ?? 0 };
    };

    // Reset daemon perf monitors before the measured window (Hub via harness; each Side directly on its loopback WS).
    await must({ type: "perf.clear" });
    for (const ws of sideWs) {
      const reply = await sideRpc(ws, { type: "perf.clear" });
      if (reply.type !== "reply") throw new Error(`side perf.clear failed: ${String(reply.code ?? reply.type)}`);
    }
    await sleep(800);
    resetTraffic();
    await page.evaluate("window.__eperf.lt.length = 0");

    const rttNames = ["session.list local", "session.list side", "fs.list side", "git.status side", "work.list side", "databases.list side", "tui.transcript side", "tui.transcriptPrompts side"];
    const rttSamples: Record<string, number[]> = Object.fromEntries(rttNames.map((n) => [n, []]));
    const recordRtt = async (name: string, msg: Record<string, unknown>) => {
      const r = await call(msg);
      if (!r.ok) throw new Error(`${name} request failed: ${r.code ?? "error"} ${r.message ?? ""}`);
      rttSamples[name]!.push(r.ms);
    };
    const rounds: Record<string, unknown>[] = [];
    const roundIntervalMs = 1100;
    const measureStart = performance.now();
    for (let r = 1; r <= 10; r++) {
      const roundStart = performance.now();
      // Fast requests get 30 samples per round (n=300 across 10 rounds) so their p95 is not dominated by scheduling jitter.
      for (let k = 0; k < 30; k++) {
        const idx = (r + k) % 3;
        const sideId = sideIds[idx]!;
        const sideProject = sideProjects[idx]!;
        const sideSession = sideSessionIds[idx]!;
        await recordRtt("session.list local", { type: "session.list", since: "" });
        await recordRtt("session.list side", { type: "session.list", since: "", side: sideId });
        await recordRtt("fs.list side", { type: "fs.list", path: sideProject, side: sideId });
        await recordRtt("work.list side", { type: "work.list", cwd: sideProject, side: sideId });
        await recordRtt("tui.transcript side", { type: "tui.transcript", sessionId: sideSession, limit: 100 });
        await recordRtt("tui.transcriptPrompts side", { type: "tui.transcriptPrompts", sessionId: sideSession });
      }
      // Slower panel requests keep n=30 per type across the 10 rounds (3 per round, rotating the Side).
      for (let k = 0; k < 3; k++) {
        const idx = (r + k) % 3;
        const sideId = sideIds[idx]!;
        const sideProject = sideProjects[idx]!;
        await recordRtt("git.status side", { type: "git.status", cwd: sideProject, side: sideId });
        await recordRtt("databases.list side", { type: "databases.list", side: sideId });
      }
      const elapsed = performance.now() - roundStart;
      if (elapsed < roundIntervalMs) await sleep(roundIntervalMs - elapsed);
      const hubStats = await hubHandle.stats();
      const sideStats = await Promise.all(sideStates.map((d) => requestSideStats(d)));
      const bm = await browserMetrics();
      const exclude = new Set<number>([hubHandle.pid, ...sideWs.map((w) => w.pid)]);
      const childrenKb = markedChildrenRssKb(run, exclude);
      const lt = (await page.evaluate("window.__eperf.lt.splice(0)")) as number[];
      const sidesRss = sideStats.map((s) => round(s.rss / MB));
      const sidesHeap = sideStats.map((s) => round(s.heapUsed / MB));
      const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
      const row = {
        round: r,
        atMs: Math.round(performance.now() - measureStart),
        hubRssMB: round(hubStats.rss / MB),
        hubHeapMB: round(hubStats.heapUsed / MB),
        sidesRss,
        sidesHeap,
        sidesRssSumMB: round(sum(sidesRss)),
        sidesHeapSumMB: round(sum(sidesHeap)),
        browserHeapMB: round(bm.heapMB),
        browserNodes: bm.nodes,
        browserListeners: bm.listeners,
        childrenRssMB: round(childrenKb / 1024),
        longTasks: lt,
        longTaskMax: round(Math.max(0, ...lt)),
      };
      rounds.push(row);
      console.log(`  e round ${r}: hub RSS ${row.hubRssMB} MB heap ${row.hubHeapMB} MB; sides RSS sum ${row.sidesRssSumMB} MB heap ${row.sidesHeapSumMB} MB; browser heap ${row.browserHeapMB} MB; long ${lt.length}`);
    }
    const windowSec = round((performance.now() - measureStart) / 1000);

    // Snapshots after the measured window.
    const hubPerfReply = await call<{ daemon?: unknown }>({ type: "perf.report" });
    if (!hubPerfReply.ok) throw new Error(`hub perf.report failed: ${hubPerfReply.code ?? "error"}`);
    const hubPerfRaw = (hubPerfReply.result as { daemon?: unknown } | undefined)?.daemon;
    const sidePerfRaw: unknown[] = [];
    for (const ws of sideWs) {
      const rep = await sideRpc(ws, { type: "perf.report" });
      if (rep.type !== "reply") throw new Error(`side perf.report failed: ${String(rep.code ?? rep.type)}`);
      sidePerfRaw.push((rep.result as { daemon?: unknown } | undefined)?.daemon);
    }
    const last = rounds.at(-1) as Record<string, unknown>;
    const hubPerf = perfSummary(hubPerfRaw);
    const sidePerf = sidePerfRaw.map((raw, i) => ({
      side: `perf-side-${i + 1}`,
      ...perfSummary(raw),
      rssMB: (last.sidesRss as number[])[i],
      heapMB: (last.sidesHeap as number[])[i],
    }));
    const rttSummary: Record<string, LatencySummary> = {};
    for (const name of rttNames) rttSummary[name] = summarize(rttSamples[name]!);
    const broadcast = {
      windowSec,
      frames: traffic.broadcastFrames,
      bytes: traffic.broadcastBytes,
      byType: traffic.byType,
      bySide: traffic.bySide,
      allDown: { frames: traffic.downFrames, bytes: traffic.downBytes },
      up: { frames: traffic.upFrames, bytes: traffic.upBytes, byType: traffic.upByType },
      replies: traffic.replies,
    };
    const hookChain = {
      verified:
        sideIds.every((id) => (traffic.bySide[id]?.n ?? 0) > 0) &&
        (traffic.bySide["local"]?.n ?? 0) > 0 &&
        (traffic.byType["tui.state"]?.n ?? 0) > 0 &&
        (traffic.byType["transcript.changed"]?.n ?? 0) > 0 &&
        (traffic.byType["sessions.changed"]?.n ?? 0) > 0,
      tuiState: traffic.byType["tui.state"]?.n ?? 0,
      transcriptChanged: traffic.byType["transcript.changed"]?.n ?? 0,
      sessionsChanged: traffic.byType["sessions.changed"]?.n ?? 0,
      terminalOutput: traffic.byType["terminal.output"]?.n ?? 0,
      bySide: Object.fromEntries([...sideIds, "local"].map((k) => [k, traffic.bySide[k]?.n ?? 0])),
    };
    if (!hookChain.verified) verificationErrors.push(`multi-side hook fanout missing: ${JSON.stringify(hookChain)}`);
    const memGate = memoryWindowGate(rounds, ["hubRssMB", "hubHeapMB", "sidesRssSumMB", "sidesHeapSumMB", "browserHeapMB"]);
    const ltGate = longTaskGate(rounds.map((row, i) => ({ name: `e round ${i + 1}`, durations: (row.longTasks as number[]) ?? [] })));
    const metricMap: MetricMap = {};
    const putMetric = (key: string, value: unknown) => {
      if (typeof value === "number" && Number.isFinite(value)) metricMap[key] = Math.round(value * 100) / 100;
    };
    putMetric("e.broadcastFrames", broadcast.frames);
    putMetric("e.broadcastBytes", broadcast.bytes);
    const rttKeys: Record<string, string> = {
      "session.list local": "e.rtt.sessionListLocalP95",
      "session.list side": "e.rtt.sessionListSideP95",
      "fs.list side": "e.rtt.fsListSideP95",
      "git.status side": "e.rtt.gitStatusSideP95",
      "work.list side": "e.rtt.workListSideP95",
      "databases.list side": "e.rtt.databasesListSideP95",
      "tui.transcript side": "e.rtt.tuiTranscriptSideP95",
      "tui.transcriptPrompts side": "e.rtt.tuiTranscriptPromptsSideP95",
    };
    // Gate the key list/panel RTT p95 types; sub-2ms loopback types stay in rtt.byType and the baseline table but
    // cannot be compared at a 10% ratio on a shared VM.
    const gatedRtt = new Set(["session.list local", "session.list side", "git.status side", "databases.list side"]);
    for (const [name, key] of Object.entries(rttKeys)) if (gatedRtt.has(name)) putMetric(key, rttSummary[name]?.p95);
    const eld = hubPerf.eld as { excessP95?: unknown } | null | undefined;
    putMetric("e.hubEldExcessP95", typeof eld?.excessP95 === "number" ? eld.excessP95 : 0);
    putMetric("e.hubRssMB", last.hubRssMB);
    putMetric("e.sidesRssSumMB", last.sidesRssSumMB);
    const memory = {
      e: {
        status: memGate.status,
        rounds,
        checks: memGate.checks,
        failures: memGate.failures,
      },
    };
    const longTasks = { e: ltGate };
    const userTiming = await collectPageUserTiming(page);
    const report = {
      label: opt.label,
      date: new Date().toISOString(),
      quick: opt.quick,
      suites: ["e"],
      hardware: collectEnvMeta(),
      browser: { version: browser.version(), executable: installedChromium ? "system chromium" : "playwright default" },
      topology: { hubSides: 3, sideIds: sideIds.map((_, i) => `perf-side-${i + 1}`), browserPages: 1, harnessSockets: 1, hubWsClients: 2, loopback: true, realSshOrDocker: false },
      loads: {
        hubSessions: 1,
        sideSessions: 3,
        hookMode: true,
        hookIntervalMs,
        rounds: 10,
        roundIntervalMs,
        repoChangedFiles: 2000,
        note: "fixed-seed synthetic workload; local Side children via createDaemon/createSides/runSide on loopback; no real SSH/Docker",
      },
      broadcast,
      rtt: { byType: rttSummary },
      daemons: {
        hub: { ...hubPerf, rssMB: last.hubRssMB, heapMB: last.hubHeapMB },
        sides: sidePerf,
      },
      hookChain,
      memoryRounds: rounds,
      memory,
      longTasks,
      metrics: metricMap,
      userTiming,
      verificationErrors,
      page: { longTaskTotal: rounds.reduce((a, row) => a + ((row.longTasks as number[])?.length ?? 0), 0), errorCount: pageErrors.length },
    };
    let gate: GateResult | undefined;
    let gateFailed = memGate.status === "FAIL" || ltGate.status === "FAIL";
    if (baseline) {
      gate = compareGate(report, baseline, ["e"]);
      printGate(gate);
      if (gate.status === "FAIL") gateFailed = true;
    }
    for (const w of ltGate.warnings) console.warn(`longtask WARN: ${w}`);
    if (pageErrors.length && !verificationErrors.length) console.warn(`page errors (${pageErrors.length}): ${pageErrors.slice(0, 3).join(" | ")}`);
    const exitCode = verificationErrors.length ? 2 : gateFailed ? 1 : 0;
    mkdirSync(opt.outDir, { recursive: true });
    const reportPath = join(opt.outDir, `sides-${opt.label}.json`);
    writeFileSync(reportPath, JSON.stringify({ ...report, ...(gate ? { gate } : {}) }, null, 2));
    console.log(
      `\nsummary (${opt.label}): broadcast ${broadcast.frames} frames / ${(broadcast.bytes / 1024).toFixed(1)} KB in ${windowSec}s; RTT p95 ${rttNames.map((n) => `${n} ${rttSummary[n]!.p95}`).join(", ")}; hub RSS ${last.hubRssMB} MB heap ${last.hubHeapMB} MB; sides RSS sum ${last.sidesRssSumMB} MB; memory ${memGate.status}; long tasks ${ltGate.status}; hook chain ${hookChain.verified ? "ok" : "MISSING"}`,
    );
    console.log(`report: ${reportPath}`);
    if (verificationErrors.length) console.error(`verification failed (${verificationErrors.length}): ${verificationErrors.join(" | ")}`);
    return exitCode;
  } finally {
    try {
      await browser?.close();
    } catch {}
    try {
      harnessWs?.close();
    } catch {}
    try {
      await hub?.close();
    } catch {}
    if (runDir) {
      const dir = runDir;
      for (const socket of [join(dir, "hub", "state", "tmux.sock"), ...([1, 2, 3] as const).map((i) => join(dir, `side-${i}`, "state", "tmux.sock"))]) {
        try {
          execFileSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
        } catch {}
      }
      try {
        killMarked(dir);
      } catch {}
      await sleep(100);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
}

// --- main entry ---------------------------------------------------------------------------------------------------------
async function main(): Promise<number> {
  if (suiteError) {
    console.error(`reconnect-burst: ${suiteError}`);
    return 2;
  }
  const wantWorkbench = opt.suites.has("b") || opt.suites.has("c") || opt.suites.has("d");
  let exitCode = 0;
  if (wantWorkbench) exitCode = Math.max(exitCode, await runWorkbenchSuite());
  if (opt.suites.has("e")) exitCode = Math.max(exitCode, await runSidesSuite());
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(2);
  },
);
