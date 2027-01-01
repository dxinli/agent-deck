// Q1/Q2 budget harness for the terminal-first fork (M5, ADR-0009, A3; ADR-0050). Not part of `npm test` or the Cucumber suite:
//   npm run test:perf -- [--quick] [--runs 3 --duration-min 10 --latency-ms 15 --keys 40 --label tailscale --baseline <file> --out <dir>]
//   npx tsx packages/e2e/perf/tui-budgets.ts [--self-check]
// It starts its own daemon in a child process (throwaway XDG/CLAUDE dirs, unique loopback port, private tmux socket) so the
// harness and TCP proxy do not occupy the daemon event loop, runs the fake TUI (`fake-tui.mjs` via AGENT_DECK_CLAUDE_BIN:
// never the real claude, C11), opens Chromium/Playwright, and measures:
//   key-to-echo p50/p95 (keydown -> the echo painted), output-to-paint p50/p95 (frame received -> painted),
//   reconnect (network down -> connected and a new frame), replay first screen (navigation -> terminal painted),
//   and, with --duration-min > 0, browser forced-GC heap / daemon RSS / child-process RSS over that load at 24x80 @ 30 fps.
// Extras (always): one 8 MiB burst, a 390x844 phone viewport, and three concurrent 24x80 @ 30 fps sessions.
// CDP `Network.emulateNetworkConditions` adds --latency-ms per hop; the measured request RTT is reported (30-50 ms is
// Tailscale-class). `--quick` runs one run and a 1-minute memory trace; `--baseline <file>` compares key p95 metrics
// against a previous report (a >10% regression exits 1; >5% warns); `--out <dir>` writes the report (default
// `.vitest/perf/<label>/`, ignored by git); `--self-check` checks the gate logic including an injected regression.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@agent-deck/protocol";
import WebSocket from "ws";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const here = fileURLToPath(new URL(".", import.meta.url));
const argv = process.argv.slice(2);
const arg = (name: string, d: string) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1]! : d);
const quick = argv.includes("--quick");
const opt = {
  quick,
  runs: Number(arg("runs", quick ? "1" : "3")),
  durationMin: Number(arg("duration-min", quick ? "1" : "10")),
  latencyMs: Number(arg("latency-ms", "15")),
  keys: Number(arg("keys", "40")),
  label: arg("label", "run"),
  outDir: resolve(arg("out", "") || join(repo, ".vitest/perf", arg("label", "run"))),
  baseline: arg("baseline", ""),
  webRoot: resolve(arg("web-root", "") || join(repo, "packages/web-svelte/dist")),
  selfCheck: argv.includes("--self-check"),
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MB = 2 ** 20;

// --- baseline gate --------------------------------------------------------------------------------------------------------
type GateCheck = { metric: string; baseline: number; current: number; ratio: number; status: "ok" | "warn" | "fail" };
type GateResult = { status: "PASS" | "FAIL"; checks: GateCheck[]; failures: GateCheck[]; warnings: GateCheck[] };
const GATE_METRICS: readonly { label: string; path: readonly string[] }[] = [
  { label: "key->echo p95", path: ["budgets", "median", "keyToEchoP95"] },
  { label: "key->echo under load p95", path: ["budgets", "median", "keyToEchoUnderLoadP95"] },
  { label: "key->echo painted p95", path: ["budgets", "median", "keyToEchoPaintedP95"] },
  { label: "output->paint p95", path: ["budgets", "median", "outputToPaintP95"] },
  { label: "reconnect worst", path: ["reconnect", "worstFromOfflineMs"] },
  { label: "replay first screen worst", path: ["replay", "worstAttachToFirstScreenMs"] },
  { label: "burst elapsed", path: ["extras", "burst", "elapsedMs"] },
  { label: "phone output->paint p95", path: ["extras", "phone", "outputToPaintP95"] },
];

const numberAt = (value: unknown, path: readonly string[]): number | undefined => {
  let cur: unknown = value;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : undefined;
};

/** Compare the current report against a baseline report: >10% regression fails, >5% warns. Missing baseline metrics are skipped. */
function compareGate(current: unknown, baseline: unknown): GateResult {
  const checks: GateCheck[] = [];
  for (const metric of GATE_METRICS) {
    const base = numberAt(baseline, metric.path);
    if (base === undefined || base <= 0) continue;
    const cur = numberAt(current, metric.path);
    if (cur === undefined) {
      checks.push({ metric: metric.label, baseline: base, current: Number.NaN, ratio: Number.POSITIVE_INFINITY, status: "fail" });
      continue;
    }
    const ratio = cur / base;
    checks.push({ metric: metric.label, baseline: base, current: cur, ratio, status: ratio > 1.1 ? "fail" : ratio > 1.05 ? "warn" : "ok" });
  }
  const failures = checks.filter((c) => c.status === "fail");
  const warnings = checks.filter((c) => c.status === "warn");
  return { status: failures.length ? "FAIL" : "PASS", checks, failures, warnings };
}

function loadBaseline(file: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
  if (!parsed || typeof parsed !== "object") throw new Error(`baseline report is not a JSON object: ${file}`);
  return parsed;
}

function printGate(gate: GateResult): void {
  for (const c of gate.checks) {
    const tag = c.status === "fail" ? "FAIL" : c.status === "warn" ? "WARN" : "ok";
    const ratio = Number.isFinite(c.ratio) ? `${c.ratio.toFixed(3)}x` : "missing";
    console.log(`gate ${tag}: ${c.metric} baseline ${c.baseline} current ${Number.isFinite(c.current) ? c.current : "missing"} (${ratio})`);
  }
  console.log(`gate: ${gate.status} (${gate.failures.length} failed, ${gate.warnings.length} warned)`);
}

/** Gate self-check: unchanged report passes; an injected 11% p95 regression fails; a 7% one warns. */
function selfCheck(): number {
  const baseline = {
    budgets: { median: { keyToEchoP95: 10, keyToEchoUnderLoadP95: 10, keyToEchoPaintedP95: 10, outputToPaintP95: 5 } },
    reconnect: { worstFromOfflineMs: 100 },
    replay: { worstAttachToFirstScreenMs: 100 },
    extras: { burst: { elapsedMs: 1000 }, phone: { outputToPaintP95: 5 } },
  };
  const same = structuredClone(baseline);
  const pass = compareGate(same, baseline);
  if (pass.status !== "PASS" || pass.failures.length || pass.warnings.length) {
    console.error("self-check failed: identical report did not pass cleanly", pass);
    return 1;
  }
  const regressed = structuredClone(baseline);
  regressed.budgets.median.keyToEchoP95 = 11.1;
  const fail = compareGate(regressed, baseline);
  if (fail.status !== "FAIL" || fail.failures.length !== 1 || fail.failures[0]?.metric !== "key->echo p95") {
    console.error("self-check failed: injected >10% regression did not fail the gate", fail);
    return 1;
  }
  const warned = structuredClone(baseline);
  warned.budgets.median.keyToEchoP95 = 10.7;
  const warn = compareGate(warned, baseline);
  if (warn.status !== "PASS" || warn.warnings.length !== 1 || warn.warnings[0]?.metric !== "key->echo p95") {
    console.error("self-check failed: 7% regression did not warn", warn);
    return 1;
  }
  console.log("self-check: PASS (identical report passes, injected 11% regression fails, 7% regression warns)");
  return 0;
}

// --- daemon child process and RSS helpers --------------------------------------------------------------------------------
type DaemonProcessStats = { rss: number; heapUsed: number; heapTotal: number };
type DaemonHandle = { pid: number; port: number; stats(): Promise<DaemonProcessStats>; close(): Promise<void> };
type ProxyHandle = { listen(): Promise<void>; port(): number; cut(): void; close(): void };
type DaemonMessage = { type: "ready"; port: number; pid: number } | { type: "stats"; id: number; rss: number; heapUsed: number; heapTotal: number };

/** Start the daemon in its own Node process: the harness, proxy and browser never block its event loop. `--expose-gc` lets sampling force a GC first. */
async function startDaemon(env: NodeJS.ProcessEnv): Promise<DaemonHandle> {
  const serverUrl = new URL("../../daemon/src/server.ts", import.meta.url).href;
  const script = `
import { createDaemon } from ${JSON.stringify(serverUrl)};
const daemon = createDaemon({
  webRoot: process.env.AGENT_DECK_PERF_WEB_ROOT,
  token: process.env.AGENT_DECK_PERF_TOKEN,
  roots: [process.env.AGENT_DECK_PERF_PROJECT],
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
    cwd: repo,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderrTail = "";
  proc.stdout?.on("data", (d) => process.stdout.write(d));
  proc.stderr?.on("data", (d) => {
    stderrTail = (stderrTail + String(d)).slice(-2000);
    process.stderr.write(d);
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
      readyReject(new Error("daemon child did not become ready in 30 s"));
    }
  }, 30_000);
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

/** PIDs belonging to this run (daemon, tmux server, pane shells, fake TUI) identified by the marker env they inherit. */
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

/** Sum of child-process RSS (tmux server, pane processes, fake CLI, ...), excluding the daemon's own PID. */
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

// --- main harness -------------------------------------------------------------------------------------------------------
async function main(): Promise<number> {
  if (opt.selfCheck) return selfCheck();
  const baseline = opt.baseline ? loadBaseline(opt.baseline) : undefined;
  if (!existsSync(join(opt.webRoot, "index.html"))) throw new Error(`web build not found at ${opt.webRoot}; run npm run build first`);
  const token = randomBytes(32).toString("base64url");
  let runDir: string | undefined;
  let browser: Browser | undefined;
  let proxy: ProxyHandle | undefined;
  let daemon: DaemonHandle | undefined;
  let harnessWs: WebSocket | undefined;
  try {
    runDir = mkdtempSync(join(tmpdir(), "adeck-budgets-"));
    const run = runDir;
    const project = join(run, "projects", "demo");
    for (const d of [join(run, "xdg", "agent-deck"), join(run, "cache"), join(run, "claude"), join(run, "state"), project]) mkdirSync(d, { recursive: true });
    // A shell wrapper: the TUI start command unsets PATH, and node must be reached by an absolute path.
    const fakeTui = join(here, "fake-tui.mjs");
    const wrapper = join(run, "fake-tui.sh");
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeTui)} "$@"\n`);
    chmodSync(wrapper, 0o755);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: join(run, "xdg"),
      XDG_CACHE_HOME: join(run, "cache"),
      CLAUDE_CONFIG_DIR: join(run, "claude"),
      AGENT_DECK_OPEN: "0",
      AGENT_DECK_CLAUDE_BIN: wrapper,
      AGENT_DECK_PERF_RUN: run,
      AGENT_DECK_PERF_WEB_ROOT: opt.webRoot,
      AGENT_DECK_PERF_TOKEN: token,
      AGENT_DECK_PERF_PROJECT: project,
      AGENT_DECK_PERF_STATE: join(run, "state"),
    };
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    const daemonHandle = await startDaemon(childEnv);
    daemon = daemonHandle;
    const daemonPort = daemonHandle.port;
    const daemonPid = daemonHandle.pid;

    // A TCP proxy in front of the daemon: `cut()` destroys every connection like a network drop (CDP offline does not
    // close an open WebSocket), and the browser keeps the /#<session> URL. It stays transparent for bytes and latency.
    const proxyHandle: ProxyHandle = (() => {
      const conns = new Set<Socket>();
      /** One-way latency, like a Tailscale path: CDP's network emulation does not delay WebSocket frames in Chromium. */
      const send = (to: Socket, chunk: Buffer) => {
        if (to.destroyed) return;
        if (opt.latencyMs > 0) setTimeout(() => !to.destroyed && to.write(chunk), opt.latencyMs);
        else to.write(chunk);
      };
      const server = createServer((client) => {
        const upstream = tcpConnect(daemonPort, "127.0.0.1");
        // Small interactive writes must not wait on Nagle + a delayed ACK (~40 ms on a proxied loopback): the real path
        // (Tailscale) is low-latency for keystrokes.
        client.setNoDelay(true);
        upstream.setNoDelay(true);
        conns.add(client).add(upstream);
        client.on("data", (c: Buffer) => send(upstream, c));
        upstream.on("data", (c: Buffer) => send(client, c));
        const close = () => {
          client.destroy();
          upstream.destroy();
          conns.delete(client);
          conns.delete(upstream);
        };
        client.on("close", close).on("error", close);
        upstream.on("close", close).on("error", close);
      });
      return {
        listen: () => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)),
        port: () => (server.address() as { port: number }).port,
        cut: () => conns.forEach((c) => c.destroy()),
        close: () => server.close(),
      };
    })();
    proxy = proxyHandle;
    await proxyHandle.listen();
    const port = proxyHandle.port();
    const base = `http://127.0.0.1:${port}`;

    /** One request on a harness WebSocket (the TUI session is created outside the page). A dead socket answers `timeout`,
     *  so a reconnect test that cut every proxied connection cannot leave an awaiting request hanging forever. */
    type Harness = {
      ws: WebSocket;
      request: (msg: Record<string, unknown>) => Promise<{ type: string; code?: string; result?: { session?: { id: string } } }>;
    };
    const connectHarness = async (): Promise<Harness> => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: base });
      await new Promise<void>((r, j) => (ws.once("open", r), ws.once("error", j)));
      const pending = new Map<string, (m: unknown) => void>();
      ws.on("message", (d) => {
        const m = JSON.parse(String(d)) as { reqId?: string };
        if (m.reqId) pending.get(m.reqId)?.(m);
      });
      const request = (msg: Record<string, unknown>) =>
        new Promise<{ type: string; code?: string; result?: { session?: { id: string } } }>((r) => {
          const reqId = Math.random().toString(36);
          const timer = setTimeout(() => (pending.delete(reqId), r({ type: "timeout" })), 15_000);
          pending.set(reqId, (m) => (clearTimeout(timer), r(m as never)));
          ws.send(JSON.stringify({ ...msg, reqId }));
        });
      return { ws, request };
    };
    let harness = await connectHarness();
    harnessWs = harness.ws;
    const created = await harness.request({ type: "tui.create", name: "budgets", cwd: project });
    const sessionId = created.result?.session?.id;
    if (!sessionId) throw new Error(`tui.create failed: ${JSON.stringify(created)}`);
    console.log(`harness: daemon child ${daemonPid} on ${base}, session ${sessionId}, web ${opt.webRoot}`);
    // Give the fake TUI a moment to draw its first frame into the ring before the browser attaches.
    await sleep(800);

    // --- browser + page instrumentation ---------------------------------------------------------------------------------
    // Playwright's pinned build may be absent (a system Chromium is installed instead): use a Chromium found in the standard
    // browser caches, matching any downloaded revision. No machine path is committed.
    const installedChromium = (() => {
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
    })();
    browser = await chromium.launch({ headless: true, ...(installedChromium ? { executablePath: installedChromium } : {}) });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // Pair this browser without a #token= navigation; every document (reloads included) starts paired.
    await context.addInitScript(`localStorage.setItem("agent-deck.token", ${JSON.stringify(token)});`);
    // Page-side perf recorder: frames + paint, key events, long tasks, first terminal screen, connection status, bytes.
    await context.addInitScript(`(() => {
  const p = (window.__tuiperf = { recv: [], paint: [], lt: [], key: [], sent: [], status: [], seq: 0, frames: 0, firstScreenAt: -1, attachAt: -1, connectedAt: -1, bytes: 0, inputs: 0 });
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) p.lt.push(e.duration); }).observe({ type: "longtask", buffered: true }); } catch {}
  const decode = (b64) => {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    } catch { return ""; }
  };
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...a) {
      super(...a);
      this.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string" || !ev.data.includes('terminal.output')) return;
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type !== "terminal.output") return;
        p.bytes += m.data.length;
        const text = decode(m.data);
        if (!text.includes("TICK ") && !text.includes("ECHO:")) return;
        if (text.includes("TICK ")) p.frames++;
        const id = ++p.seq;
        p.recv.push({ id, t: performance.now(), text: text.slice(0, 3000) });
        requestAnimationFrame(() => setTimeout(() => p.paint.push({ id, t: performance.now(), text: text.slice(0, 3000) }), 0));
        // Bounded, so the 10-minute trace measures the app's memory, not this recorder's growing arrays.
        if (p.recv.length > 600) p.recv.shift();
        if (p.paint.length > 600) p.paint.shift();
      });
    }
    send(data) {
      try {
        const m = JSON.parse(data);
        if (m.type === "terminal.input") {
          p.inputs++;
          p.sent.push({ t: performance.now(), data: m.data });
        }
        if (m.type === "tui.attach") p.attachAt = performance.now();
      } catch {}
      return super.send(data);
    }
  };
  addEventListener("keydown", (e) => { if (e.key.length === 1) p.key.push({ t: performance.now(), key: e.key }); }, true);
  const screen = () => {
    const rows = document.querySelector('[data-testid="terminal-view"] .xterm-rows');
    if (rows && p.firstScreenAt < 0 && p.attachAt >= 0 && performance.now() >= p.attachAt) {
      const text = rows.textContent || "";
      if (text.includes("TICK ") || text.includes("READY")) p.firstScreenAt = performance.now();
    }
    if (p.firstScreenAt < 0) requestAnimationFrame(screen);
  };
  requestAnimationFrame(screen);
  const status = () => {
    const e = document.querySelector('[data-testid="connection-status"]');
    const s = e && e.getAttribute("data-status");
    p.status.push({ t: performance.now(), status: s || "none" });
    if (s === "connected") p.connectedAt = performance.now();
  };
  new MutationObserver(status).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-status"] });
  status();
})();`);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");
    await cdp.send("HeapProfiler.enable").catch(() => {});

    const emulate = (offline: boolean) =>
      cdp.send("Network.emulateNetworkConditions", {
        offline,
        latency: 0,
        downloadThroughput: 10 * 1024 * 1024,
        uploadThroughput: 10 * 1024 * 1024,
        connectionType: "wifi",
      });
    await emulate(false);

    /** CDP `Runtime.evaluate` is not blocked by the app's CSP; `waitForFunction` with a string is (it evals in the page), so poll here. */
    const waitFor = async (expression: string, timeoutMs = 10_000, what = expression) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const ok = await page.evaluate(expression).catch(() => false);
        if (ok) return;
        await sleep(25);
      }
      throw new Error(`timed out after ${timeoutMs} ms: ${what}`);
    };

    /** Open a fresh document on the TUI session (a reload replays the ring; the hash keeps the tab). */
    const open = async () => {
      await page.goto(`${base}/#${sessionId}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForSelector('[data-testid="terminal-view"] .xterm-rows', { timeout: 60_000 });
      await waitFor("!!(window.__tuiperf && window.__tuiperf.recv.some((r) => r.text.includes('TICK ')))", 30_000, "first TICK frame");
    };
    await open();
    await sleep(1500);

    /** Every heap comparison runs HeapProfiler.collectGarbage before reading JSHeapUsedSize (ADR-0050). */
    const metrics = async () => {
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      const m: Record<string, number> = {};
      for (const x of (await cdp.send("Performance.getMetrics")).metrics) m[x.name] = x.value;
      return { heapMB: m.JSHeapUsedSize! / 2 ** 20, nodes: m.Nodes!, listeners: m.JSEventListeners!, tasks: m.TaskDuration!, scripts: m.ScriptDuration! };
    };
    const perf = async () => page.evaluate("window.__tuiperf") as Promise<PerfState>;
    type Frame = { id: number; t: number; text: string };
    type PerfState = { recv: Frame[]; paint: Frame[]; lt: number[]; key: { t: number; key: string }[]; sent: { t: number; data: string }[]; status: { t: number; status: string }[]; seq: number; frames: number; firstScreenAt: number; attachAt: number; connectedAt: number; bytes: number; inputs: number };
    const reset = () => page.evaluate("(() => { const p = window.__tuiperf; p.recv.length = 0; p.paint.length = 0; p.lt.length = 0; p.key.length = 0; p.sent.length = 0; p.bytes = 0; p.inputs = 0; p.frames = 0; })()");
    const pct = (a: number[], q: number) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(q * a.length))]! : NaN);
    const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]! : NaN);
    const round = (n: number) => Math.round(n * 10) / 10;

    /** Debug caliper on the same path without the browser: input posted on the harness socket -> its echo frame arrives. */
    const echoRoundTrip = async () => {
      const outputs: { t: number; text: string }[] = [];
      const onMessage = (data: unknown) => {
        const m = JSON.parse(String(data)) as { type?: string; terminalId?: string; data?: string };
        if (m.type === "terminal.output" && m.terminalId === `tui:${sessionId}` && m.data) outputs.push({ t: performance.now(), text: Buffer.from(m.data, "base64").toString("latin1") });
      };
      harness.ws.on("message", onMessage);
      await harness.request({ type: "tui.attach", sessionId });
      const samples: number[] = [];
      for (let i = 0; i < 10; i++) {
        const before = outputs.length;
        const t0 = performance.now();
        await harness.request({ type: "terminal.input", terminalId: `tui:${sessionId}`, data: "q" });
        for (let n = 0; n < 200 && outputs.slice(before).every((o) => !o.text.includes("ECHO:71")); n++) await sleep(5);
        const hit = outputs.slice(before).find((o) => o.text.includes("ECHO:71"));
        if (hit) samples.push(hit.t - t0);
        await sleep(60);
      }
      harness.ws.off("message", onMessage);
      await harness.request({ type: "tui.detach", sessionId });
      return { samples: samples.map(round), median: round(median(samples)) };
    };

    /** One caliper: a cheap tui.detach request/reply on a second page socket, reported as the actual RTT. */
    const rtt = async () => {
      const samples: number[] = [];
      for (let i = 0; i < 7; i++) {
        const ms = await page.evaluate(
          `(() => new Promise((resolve) => {
            const ws = new WebSocket("ws://" + location.host + "/ws", [${JSON.stringify(WS_PROTOCOL)}, ${JSON.stringify(`${TOKEN_PROTOCOL_PREFIX}${token}`)}]);
            let t0 = 0;
            const reqId = "rtt-" + Math.random();
            const done = (v) => { try { ws.close(); } catch {} resolve(v); };
            ws.onopen = () => { t0 = performance.now(); ws.send(JSON.stringify({ type: "tui.detach", sessionId: "nope", reqId })); };
            ws.onmessage = (ev) => { try { if (JSON.parse(ev.data).reqId === reqId) done(performance.now() - t0); } catch {} };
            setTimeout(() => done(-1), 5000);
          }))()`,
        ) as number;
        if (ms >= 0) samples.push(ms);
        await sleep(30);
      }
      return { samples: samples.map(round), median: round(median(samples)) };
    };

    // --- key-to-echo / output-to-paint -----------------------------------------------------------------------------------
    /** Pause (CAN) or resume (EM) the fake TUI's 30 fps frame stream through the one terminal.input path. */
    const setPaused = (on: boolean) => harness.request({ type: "terminal.input", terminalId: `tui:${sessionId}`, data: on ? "\x18" : "\x19" });

    const collect = async (idle: boolean) => {
      if (idle) {
        await setPaused(true);
        await sleep(200); // let the last frame land before the clean slate
      }
      await reset();
      // Click the pane (makes the tab active), then focus xterm's hidden textarea LAST: a click would blur it.
      await page.click('[data-testid="terminal-view"]', { timeout: 10_000 }).catch(() => {});
      await page.evaluate("(() => { const t = document.querySelector('.xterm-helper-textarea'); if (t) t.focus(); })()");
      const letters = "abcdefghijklmnopqrstuvwxyz";
      for (let i = 0; i < opt.keys; i++) {
        await page.keyboard.type(letters[i % letters.length]!);
        await sleep(70);
      }
      await sleep(250);
      const p = await perf();
      if (idle) await setPaused(false);
      const paintById = new Map(p.paint.map((f) => [f.id, f]));
      // key-to-echo is the transport budget (keydown -> the echo frame received); painting is covered by output-to-paint.
      const keyToEcho: number[] = [];
      const keyToSend: number[] = [];
      const keyToEchoPainted: number[] = [];
      for (const k of p.key) {
        const hex = Buffer.from(k.key).toString("hex");
        const sent = p.sent.find((s) => s.t >= k.t && s.data === k.key);
        if (sent) keyToSend.push(sent.t - k.t);
        const echo = p.recv.find((f) => f.t >= k.t && f.text.includes(`ECHO:${hex}`));
        if (!echo) continue;
        keyToEcho.push(echo.t - k.t);
        const done = paintById.get(echo.id);
        if (done && done.t >= k.t) keyToEchoPainted.push(done.t - k.t);
      }
      const outputToPaint: number[] = [];
      for (const f of p.recv) {
        if (!f.text.includes("TICK ")) continue;
        const painted = paintById.get(f.id);
        if (painted) outputToPaint.push(painted.t - f.t);
      }
      return {
        keyToEcho: { n: keyToEcho.length, p50: round(pct(keyToEcho, 0.5)), p95: round(pct(keyToEcho, 0.95)), max: round(Math.max(0, ...keyToEcho)) },
        keyToSend: { n: keyToSend.length, p95: round(pct(keyToSend, 0.95)) },
        keyToEchoPainted: { n: keyToEchoPainted.length, p95: round(pct(keyToEchoPainted, 0.95)) },
        outputToPaint: { n: outputToPaint.length, p50: round(pct(outputToPaint, 0.5)), p95: round(pct(outputToPaint, 0.95)), max: round(Math.max(0, ...outputToPaint)) },
        longTasks: p.lt.length,
        longTaskMax: round(Math.max(0, ...p.lt)),
        frames: p.recv.filter((f) => f.text.includes("TICK ")).length,
        echoes: p.recv.filter((f) => f.text.includes("ECHO:")).length,
        keyEvents: p.key.length,
        inputs: p.inputs,
        bytes: p.bytes,
      };
    };

    // --- reconnect (offline -> connected and a new frame) ------------------------------------------------------------------
    const reconnect = async () => {
      const before = (await perf()).seq;
      const t0 = performance.now();
      // CDP offline alone leaves an open WebSocket alive; cut the proxy too, like a Wi-Fi drop on the Tailscale path.
      await emulate(true);
      proxyHandle.cut();
      await sleep(400);
      const restoredAt = performance.now();
      await emulate(false);
      // The network is back: the browser's `online` event is the app's cue to redial at once instead of sitting out the backoff.
      await page.evaluate("window.dispatchEvent(new Event('online'))").catch(() => {});
      await waitFor(
        `!!(window.__tuiperf.recv.some((f) => f.id > ${before}) && document.querySelector('[data-testid="connection-status"]')?.getAttribute('data-status') === 'connected')`,
        8000,
        "reconnect",
      );
      return { fromOfflineMs: round(performance.now() - restoredAt), wallMs: round(performance.now() - t0) };
    };

    // --- replay first screen (attach -> first painted screen) ---------------------------------------------------------------
    const replay = async () => {
      await page.reload({ waitUntil: "load", timeout: 60_000 });
      await waitFor("!!(window.__tuiperf && window.__tuiperf.firstScreenAt >= 0)", 10_000, "replay first screen");
      const p = await perf();
      return { attachToFirstScreenMs: round(p.firstScreenAt - p.attachAt), navigationToFirstScreenMs: round(p.firstScreenAt) };
    };

    // --- run the budgets ----------------------------------------------------------------------------------------------------
    const harnessEcho = await echoRoundTrip();
    console.log(`calibration: harness input->echo p50 ${harnessEcho.median} ms (same path without the browser)`);
    const runs: (Awaited<ReturnType<typeof collect>> & { keyToEchoUnderLoad: { p50: number; p95: number }; keyToSendUnderLoad: { p95: number } })[] = [];
    for (let i = 1; i <= opt.runs; i++) {
      await sleep(500);
      // Q1 key-to-echo without the 30 fps redraw load, then the same keys under it (the load's effect is reported too).
      const idle = await collect(true);
      await sleep(300);
      const load = await collect(false);
      const r = {
        ...idle,
        keyToEchoUnderLoad: { p50: load.keyToEcho.p50, p95: load.keyToEcho.p95 },
        keyToSendUnderLoad: { p95: load.keyToSend.p95 },
        outputToPaint: load.outputToPaint,
        longTasks: idle.longTasks + load.longTasks,
        longTaskMax: Math.max(idle.longTaskMax, load.longTaskMax),
        frames: load.frames,
        idleFrames: idle.frames,
        bytes: idle.bytes + load.bytes,
      };
      runs.push(r);
      console.log(
        `run ${i}: key->echo p95 ${r.keyToEcho.p95} ms (n ${r.keyToEcho.n}; key->send ${r.keyToSend.p95}; idle frames ${r.idleFrames}; under 30 fps ${r.keyToEchoUnderLoad.p95}; keys ${r.keyEvents}, inputs ${r.inputs}, echoes ${r.echoes}), output->paint p95 ${r.outputToPaint.p95} ms (n ${r.outputToPaint.n}), long tasks ${r.longTasks}`,
      );
    }
    const med = (pick: (r: (typeof runs)[number]) => number) => round(median(runs.map(pick)));
    const summary = {
      keyToEchoP50: med((r) => r.keyToEcho.p50),
      keyToEchoP95: med((r) => r.keyToEcho.p95),
      keyToEchoUnderLoadP95: med((r) => r.keyToEchoUnderLoad.p95),
      keyToEchoPaintedP95: med((r) => r.keyToEchoPainted.p95),
      outputToPaintP50: med((r) => r.outputToPaint.p50),
      outputToPaintP95: med((r) => r.outputToPaint.p95),
      longTasks: med((r) => r.longTasks),
      longTaskMax: med((r) => r.longTaskMax),
    };

    const reconnects: { fromOfflineMs: number; wallMs: number }[] = [];
    for (let i = 0; i < 3; i++) {
      await sleep(800);
      const r = await reconnect();
      reconnects.push(r);
      console.log(`reconnect ${i + 1}: ${r.fromOfflineMs} ms until connected + new frame (${r.wallMs} ms including the 400 ms cut)`);
    }
    // `proxy.cut()` destroys every proxied connection, the harness's own included: open a fresh one for the extras below.
    harness.ws.close();
    harness = await connectHarness();
    harnessWs = harness.ws;
    const replays: { attachToFirstScreenMs: number; navigationToFirstScreenMs: number }[] = [];
    for (let i = 0; i < 3; i++) {
      await sleep(500);
      const r = await replay();
      replays.push(r);
      console.log(`replay ${i + 1}: attach-to-first-screen ${r.attachToFirstScreenMs} ms (navigation total ${r.navigationToFirstScreenMs} ms)`);
      await sleep(800);
    }

    // --- Q2: 24x80 @ 30 fps memory trace ------------------------------------------------------------------------------------
    type Sample = { atMs: number; rssMB: number; daemonRssMB: number; daemonHeapMB: number; childrenRssMB: number; heapMB: number; nodes: number; listeners: number; ticks: number; bytes: number; longTasks: number; longTaskMax: number };
    let memory: { samples: Sample[]; growthPct: number; rssGrowthPct: number; daemonHeapGrowthPct: number; childrenRssGrowthPct: number; verdict: string; durationMin: number } | undefined;
    if (opt.durationMin > 0) {
      console.log(`memory: ${opt.durationMin} min at 24x80 @ 30 fps...`);
      await reset();
      const samples: Sample[] = [];
      const start = performance.now();
      let seenBytes = 0;
      while (performance.now() - start < opt.durationMin * 60_000) {
        await sleep(15_000);
        const p = await perf();
        // Every comparison point forces GC before reading heapUsed: browser HeapProfiler.collectGarbage, daemon --expose-gc.
        const m = await metrics();
        const ds = await daemonHandle.stats();
        const childrenKB = childrenRssKb(run, daemonPid);
        const daemonRssMB = round(ds.rss / MB);
        samples.push({
          atMs: Math.round(performance.now() - start),
          rssMB: daemonRssMB,
          daemonRssMB,
          daemonHeapMB: round(ds.heapUsed / MB),
          childrenRssMB: round(childrenKB / 1024),
          heapMB: round(m.heapMB),
          nodes: m.nodes,
          listeners: m.listeners,
          ticks: p.frames,
          bytes: p.bytes,
          longTasks: p.lt.length,
          longTaskMax: round(Math.max(0, ...p.lt)),
        });
        const lastSample = samples.at(-1)!;
        console.log(`  +${Math.round(lastSample.atMs / 1000)}s daemon RSS ${lastSample.daemonRssMB} MB heap ${lastSample.daemonHeapMB} MB; children RSS ${lastSample.childrenRssMB} MB; page heap ${lastSample.heapMB} MB nodes ${lastSample.nodes} long ${lastSample.longTasks}`);
        // The fake writes continuously; a static tick count would mean the pane stopped.
        if (p.bytes === seenBytes) console.warn("  no new output in the last interval");
        seenBytes = p.bytes;
      }
      // Compare the steady state after the first minute with the end (startup/JIT settles in the first interval).
      const baseSample = samples.find((s) => s.atMs >= 60_000) ?? samples[0]!;
      const last = samples.at(-1)!;
      const growth = (k: "heapMB" | "daemonRssMB" | "daemonHeapMB" | "childrenRssMB") => (baseSample[k] ? ((last[k] - baseSample[k]) / baseSample[k]) * 100 : 0);
      const heapGrowth = growth("heapMB");
      const daemonRssGrowth = growth("daemonRssMB");
      const daemonHeapGrowth = growth("daemonHeapMB");
      const childrenRssGrowth = growth("childrenRssMB");
      const bounded = heapGrowth <= 10 && daemonRssGrowth <= 10 && daemonHeapGrowth <= 10;
      memory = {
        samples,
        growthPct: round(heapGrowth),
        rssGrowthPct: round(daemonRssGrowth),
        daemonHeapGrowthPct: round(daemonHeapGrowth),
        childrenRssGrowthPct: round(childrenRssGrowth),
        verdict: bounded ? "PASS (forced-GC heap and daemon RSS growth <= 10%)" : "FAIL (forced-GC heap or daemon RSS growth > 10%)",
        durationMin: opt.durationMin,
      };
      console.log(`memory: page heap ${baseSample.heapMB} -> ${last.heapMB} MB (${round(heapGrowth)}%), daemon heap ${baseSample.daemonHeapMB} -> ${last.daemonHeapMB} MB (${round(daemonHeapGrowth)}%), daemon RSS ${baseSample.daemonRssMB} -> ${last.daemonRssMB} MB (${round(daemonRssGrowth)}%), children RSS ${baseSample.childrenRssMB} -> ${last.childrenRssMB} MB (${round(childrenRssGrowth)}%) => ${memory.verdict}`);
    }

    // --- B2 additions: 8 MiB burst, 390x844 phone viewport, 3 concurrent sessions ---------------------------------------------
    const BURST_BYTES = 8 * 1024 * 1024;
    /**
     * Push one 8 MiB burst (BEL to the fake TUI) through the live path and watch the page. The listener's own backlog cap
     * (runtime.ts) may drop frames mid-burst — that is the documented C7 backpressure; the numbers say how much arrived and
     * how fast, and the replay check says the ring recovers the tail.
     */
    const burstRun = async () => {
      await setPaused(true);
      await sleep(200);
      await reset();
      const started = performance.now();
      await harness.request({ type: "terminal.input", terminalId: `tui:${sessionId}`, data: "\x07" });
      const targetB64 = Math.floor((BURST_BYTES * 4) / 3);
      let bytes = 0;
      let stable = 0;
      while (performance.now() - started < 30_000) {
        await sleep(100);
        const next = (await page.evaluate("window.__tuiperf.bytes")) as number;
        if (next === bytes) {
          if (++stable >= 6) break; // no new output for 600 ms: the burst is through (or the listener dropped the rest)
        } else {
          bytes = next;
          stable = 0;
        }
        if (bytes >= targetB64) break;
      }
      const ms = performance.now() - started;
      const p = await perf();
      const rawBytes = Math.floor((bytes * 3) / 4);
      // The ring keeps the newest 1 MiB: a reload replays the burst's tail (B lines), proving recovery after any drops.
      await page.reload({ waitUntil: "load", timeout: 60_000 });
      const replayTail = await waitFor("(document.querySelector('.xterm-rows')?.textContent || '').includes('BBBB')", 15_000, "replayed burst tail").then(() => true, () => false);
      await setPaused(false);
      return {
        requestedMiB: BURST_BYTES / MB,
        receivedMiB: round(rawBytes / MB),
        deliveredPct: round((rawBytes / BURST_BYTES) * 100),
        elapsedMs: round(ms),
        mibPerSecond: round(rawBytes / MB / (ms / 1000)),
        complete: rawBytes >= BURST_BYTES,
        longTasks: p.lt.length,
        longTaskMax: round(Math.max(0, ...p.lt)),
        replayTailRecovered: replayTail,
      };
    };

    /** 390x844: the phone viewport loads the terminal, paints a frame, and has no horizontal overflow (Q4). */
    const phoneRun = async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload({ waitUntil: "load", timeout: 60_000 });
      await waitFor("!!(window.__tuiperf && window.__tuiperf.firstScreenAt >= 0)", 15_000, "phone first screen");
      const layout = (await page.evaluate(
        "({ overflow: document.documentElement.scrollWidth - window.innerWidth, view: document.querySelector('[data-testid=\"terminal-view\"]')?.getBoundingClientRect().width ?? -1 })",
      )) as { overflow: number; view: number };
      await reset();
      await sleep(2_000);
      const p = await perf();
      const paintById = new Map(p.paint.map((f) => [f.id, f]));
      const outputToPaint = p.recv.filter((f) => f.text.includes("TICK ")).flatMap((f) => (paintById.has(f.id) ? [paintById.get(f.id)!.t - f.t] : []));
      await page.setViewportSize({ width: 1440, height: 900 });
      await open();
      await sleep(500);
      return {
        viewport: "390x844",
        horizontalOverflowPx: layout.overflow,
        terminalWidthPx: round(layout.view),
        outputToPaintP95: round(pct(outputToPaint, 0.95)),
        frames: p.recv.filter((f) => f.text.includes("TICK ")).length,
        longTasks: p.lt.length,
      };
    };

    /** Three TUI Sessions (each its own fake pane and its own page) streaming 24x80 @ 30 fps at once. */
    const concurrentRun = async () => {
      const extras: { id: string; page: import("@playwright/test").Page }[] = [];
      for (let i = 0; i < 3; i++) {
        const createdExtra = await harness.request({ type: "tui.create", name: `multi-${i}`, cwd: project });
        const id = createdExtra.result?.session?.id;
        if (!id) throw new Error(`concurrent tui.create failed: ${JSON.stringify(createdExtra)}`);
        const p = await context.newPage();
        // Pages of one context share localStorage, and the app restores every persisted tab: each page keeps only its own
        // session tab, so the 3 pages really run 3 sessions rather than re-mounting each other's terminals.
        await p.addInitScript(`(() => { try { const id = location.hash.slice(1); if (id) { localStorage.setItem("agent-deck.tabs", JSON.stringify([id])); localStorage.removeItem("agent-deck.split"); } } catch {} })()`);
        await p.goto(`${base}/#${id}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await p.waitForSelector('[data-testid="terminal-view"] .xterm-rows', { timeout: 60_000 });
        for (let n = 0; n < 60 && !(await p.evaluate("!!(window.__tuiperf && window.__tuiperf.recv.some((r) => r.text.includes('TICK ')))")); n++) await sleep(100);
        extras.push({ id, page: p });
      }
      const framesOf = async () => (await Promise.all(extras.map((e) => e.page.evaluate("window.__tuiperf.frames") as Promise<number>))).reduce((a, b) => a + b, 0);
      // Every comparison point forces GC then reads heapUsed/RSS (browser HeapProfiler.collectGarbage, daemon --expose-gc).
      await metrics();
      const beforeStats = await daemonHandle.stats();
      const beforeChildrenKB = childrenRssKb(run, daemonPid);
      const f0 = await framesOf();
      const seconds = 15;
      await sleep(seconds * 1000);
      const f1 = await framesOf();
      await metrics();
      const afterStats = await daemonHandle.stats();
      const afterChildrenKB = childrenRssKb(run, daemonPid);
      const longTasks = (await Promise.all(extras.map((e) => e.page.evaluate("Math.max(0, ...window.__tuiperf.lt)") as Promise<number>))).reduce((a, b) => Math.max(a, b), 0);
      for (const e of extras) {
        await e.page.close();
        await harness.request({ type: "tui.delete", sessionId: e.id });
      }
      const daemonRssGrowthMB = round((afterStats.rss - beforeStats.rss) / MB);
      return {
        sessions: extras.length,
        seconds,
        aggregateFps: round((f1 - f0) / seconds),
        perSessionFps: round((f1 - f0) / seconds / extras.length),
        daemonRssMB: round(afterStats.rss / MB),
        daemonRssGrowthMB,
        childrenRssMB: round(afterChildrenKB / 1024),
        childrenRssGrowthMB: round((afterChildrenKB - beforeChildrenKB) / 1024),
        heapGrowthMB: round((afterStats.heapUsed - beforeStats.heapUsed) / MB),
        rssGrowthMB: daemonRssGrowthMB,
        longTaskMax: round(longTasks),
      };
    };

    const burst = await burstRun();
    console.log(`burst: ${burst.receivedMiB} MiB of ${burst.requestedMiB} MiB in ${burst.elapsedMs} ms (${burst.mibPerSecond} MiB/s, ${burst.deliveredPct}%), complete ${burst.complete}, replay tail ${burst.replayTailRecovered}`);
    const phone = await phoneRun();
    console.log(`phone 390x844: overflow ${phone.horizontalOverflowPx}px, terminal ${phone.terminalWidthPx}px, output->paint p95 ${phone.outputToPaintP95} ms, ${phone.frames} frames`);
    const concurrent = await concurrentRun();
    console.log(`concurrent: ${concurrent.sessions} sessions, ${concurrent.aggregateFps} fps aggregate (${concurrent.perSessionFps}/session), daemon RSS +${concurrent.daemonRssGrowthMB} MB (${concurrent.daemonRssMB} MB), child processes RSS ${concurrent.childrenRssMB} MB (+${concurrent.childrenRssGrowthMB} MB), max long task ${concurrent.longTaskMax} ms`);

    const measuredRtt = await rtt();
    // Final process snapshot: force GC in both daemon and browser before reading heapUsed.
    const finalMetrics = await metrics();
    const finalStats = await daemonHandle.stats();
    const finalChildrenKB = childrenRssKb(run, daemonPid);
    const processes = {
      daemon: { pid: daemonPid, rssMB: round(finalStats.rss / MB), heapMB: round(finalStats.heapUsed / MB), heapTotalMB: round(finalStats.heapTotal / MB) },
      children: { rssMB: round(finalChildrenKB / 1024) },
      page: { heapMB: round(finalMetrics.heapMB), nodes: finalMetrics.nodes, listeners: finalMetrics.listeners },
    };
    const lastPerf = await perf();
    const report = {
      label: opt.label,
      date: new Date().toISOString(),
      hardware: {
        os: `${process.platform} ${process.release.name} ${process.version}`,
        kernel: execFileSync("uname", ["-r"], { encoding: "utf8" }).trim(),
        cpu: cpus()[0]?.model ?? "unknown",
        cores: cpus().length,
        ramGB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
        wsl: existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") || existsSync("/proc/sys/fs/binfmt_misc/WSLInterop-late"),
      },
      browser: { version: browser.version(), executable: installedChromium ?? "playwright default" },
      network: { requestedLatencyMs: opt.latencyMs, measuredRequestRttMs: measuredRtt, harnessInputToEchoMs: harnessEcho, note: "one-way latency in the TCP proxy (Tailscale-class path); the measured request RTT is the figure to compare with 30-50 ms" },
      loads: {
        tui: "24x80, 30 fps full-frame redraw (fake-tui.mjs), one session",
        extras: "one 8 MiB burst; three concurrent 24x80 @ 30 fps sessions; a 390x844 phone viewport",
      },
      /** The regression gate's baseline: this committed synthetic harness (there is no pre-M5 session-area baseline). */
      baseline: "synthetic harness (packages/e2e/perf/tui-budgets.ts); a >10% regression of the session-area p95 against these numbers blocks a merge",
      budgets: { runs, median: summary },
      extras: { burst, phone, concurrent },
      reconnect: { runs: reconnects, worstFromOfflineMs: round(Math.max(...reconnects.map((r) => r.fromOfflineMs))) },
      replay: { runs: replays, worstAttachToFirstScreenMs: round(Math.max(...replays.map((r) => r.attachToFirstScreenMs))) },
      memory,
      processes,
      session: { id: sessionId, frames: lastPerf.recv.filter((f) => f.text.includes("TICK ")).length, bytes: lastPerf.bytes },
    };
    let gate: GateResult | undefined;
    let exitCode = 0;
    if (baseline) {
      gate = compareGate(report, baseline);
      printGate(gate);
      if (gate.status === "FAIL") exitCode = 1;
    }
    if (memory && memory.verdict.startsWith("FAIL")) exitCode = 1;
    mkdirSync(opt.outDir, { recursive: true });
    const reportPath = join(opt.outDir, `tui-budgets-${opt.label}.json`);
    writeFileSync(reportPath, JSON.stringify({ ...report, ...(gate ? { gate } : {}) }, null, 2));
    console.log(`\nsummary (${opt.label}): key->echo p95 ${summary.keyToEchoP95} ms, output->paint p95 ${summary.outputToPaintP95} ms, reconnect worst ${report.reconnect.worstFromOfflineMs} ms, replay worst ${report.replay.worstAttachToFirstScreenMs} ms, measured RTT ${measuredRtt.median} ms, daemon RSS ${processes.daemon.rssMB} MB, children RSS ${processes.children.rssMB} MB`);
    console.log(`report: ${reportPath}`);
    return exitCode;
  } finally {
    try {
      await browser?.close();
    } catch {}
    try {
      proxy?.close();
    } catch {}
    try {
      harnessWs?.close();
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

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
