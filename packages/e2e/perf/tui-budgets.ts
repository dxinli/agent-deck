// Performance budget harness (ADR-0009, ADR-0050, ADR-0054). Not part of `npm test` or Playwright BDD; local only.
// One-command entry: `npm run test:perf -- [--suite all|a|b|c|d|e|tui|workbench|sides] [--quick] [--runs 3] [--duration-min 10]
//   [--baseline <file>] [--write-baseline <file>] [--out <dir>] [--label <name>] [--web-root <dir>] [--self-check]
//   [--inject-regression]`
// It dispatches all five journeys: (a) this file's TUI budgets worker (key-to-echo/output-to-paint, reconnect, replay, 24x80 @
// 30 fps memory window, 8 MiB burst, 390x844 phone viewport, 3 concurrent sessions); (b)(c)(d) the workbench benchmark in
// `reconnect-burst.ts` (12 Session tabs/Split view/panels, 5,000-Part Transcript scroll/append, 10 Tool view round trips);
// (e) the multi-Side benchmark in `reconnect-burst.ts` (Hub child + 3 loopback Side children via createDaemon/createSides/
// runSide, hook fanout, browser WS broadcast accounting, RTT p95, direct Side loopback perf.report).
// Defaults: 3 runs (median), 10-minute (a) memory window; `--quick` = 1 run, 1-minute (a) window, short loops. `--baseline`
// applies the unified gates (relative >10% fails, >5% warns; memory rounds 6-10 mean vs 1-5 <=10% and not monotonic; no
// sustained >50ms long tasks). Exit codes: 0 pass, 1 any gate failure, 2 harness/preflight/self-check/child error.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@agent-deck/protocol";
import WebSocket from "ws";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const here = fileURLToPath(new URL(".", import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const isMain = !!process.argv[1] && resolve(process.argv[1]) === scriptPath;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MB = 2 ** 20;
const round = (n: number) => Math.round(n * 10) / 10;

export type GateCheck = { metric: string; baseline: number; current: number; ratio: number; status: "ok" | "warn" | "fail" };
export type GateResult = { status: "PASS" | "FAIL"; checks: GateCheck[]; failures: GateCheck[]; warnings: GateCheck[] };
export type MetricMap = Record<string, number>;
export type MemoryWindowCheck = { metric: string; firstFiveAvg: number; lastFiveAvg: number; growthPct: number; monotonic: boolean; status: "ok" | "fail" };
export type MemoryGateResult = { status: "PASS" | "FAIL"; rounds: number; keys: string[]; checks: MemoryWindowCheck[]; failures: string[] };
export type LongTaskPhaseInput = { name: string; durations: number[] };
export type LongTaskGateResult = {
  status: "PASS" | "FAIL" | "WARN";
  phases: { name: string; count: number; maxMs: number }[];
  total: number;
  maxMs: number;
  failures: string[];
  warnings: string[];
  sustained: boolean;
};

export const numberAt = (value: unknown, path: readonly string[]): number | undefined => {
  let cur: unknown = value;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : undefined;
};

const USER_TIMING_METRIC_PREFIX = "ut.";

export type UserTimingSummary = { n: number; p50: number; p95: number; max: number };
export type UserTimingReport = Record<string, UserTimingSummary>;

const isUserTimingSummary = (value: unknown): value is UserTimingSummary => {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return ["n", "p50", "p95", "max"].every((k) => typeof v[k] === "number" && Number.isFinite(v[k]));
};

/** Flatten a report's `userTiming` summaries into additive gate metrics (`ut.<measure>.p50/p95/max`). */
export function userTimingMetrics(value: unknown): MetricMap {
  const out: MetricMap = {};
  const ut = value && typeof value === "object" ? (value as { userTiming?: unknown }).userTiming : undefined;
  if (!ut || typeof ut !== "object") return out;
  for (const [name, summary] of Object.entries(ut as Record<string, unknown>)) {
    if (!isUserTimingSummary(summary)) continue;
    out[`${USER_TIMING_METRIC_PREFIX}${name}.p50`] = summary.p50;
    out[`${USER_TIMING_METRIC_PREFIX}${name}.p95`] = summary.p95;
    out[`${USER_TIMING_METRIC_PREFIX}${name}.max`] = summary.max;
  }
  return out;
}

/** Extract the flat metric map of a report/baseline (supports the legacy suite-a report shape as fallback, and
 *  appends the additive User Timing metrics when the report/baseline carries them). */
export function metricsOf(value: unknown): MetricMap {
  const out: MetricMap = {};
  if (!value || typeof value !== "object") return out;
  const m = (value as { metrics?: unknown }).metrics;
  if (m && typeof m === "object") {
    for (const [k, v] of Object.entries(m as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  } else {
    const legacy: [string, readonly string[]][] = [
      ["a.keyToEchoP95", ["budgets", "median", "keyToEchoP95"]],
      ["a.keyToEchoUnderLoadP95", ["budgets", "median", "keyToEchoUnderLoadP95"]],
      ["a.keyToEchoPaintedP95", ["budgets", "median", "keyToEchoPaintedP95"]],
      ["a.outputToPaintP95", ["budgets", "median", "outputToPaintP95"]],
      ["a.reconnectWorst", ["reconnect", "worstFromOfflineMs"]],
      ["a.replayWorst", ["replay", "worstAttachToFirstScreenMs"]],
      ["a.burstElapsed", ["extras", "burst", "elapsedMs"]],
      ["a.phoneOutputToPaintP95", ["extras", "phone", "outputToPaintP95"]],
    ];
    for (const [key, path] of legacy) {
      const v = numberAt(value, path);
      if (v !== undefined) out[key] = v;
    }
  }
  Object.assign(out, userTimingMetrics(value));
  return out;
}

/** Summarize standard User Timing measure entries by name into p50/p95/max (additive report/gate section). */
export function summarizeUserTiming(entries: readonly unknown[]): UserTimingReport {
  const buckets = new Map<string, number[]>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { name?: unknown; duration?: unknown };
    if (typeof entry.name !== "string" || typeof entry.duration !== "number" || !Number.isFinite(entry.duration)) continue;
    const list = buckets.get(entry.name);
    if (list) list.push(entry.duration);
    else buckets.set(entry.name, [entry.duration]);
  }
  const out: UserTimingReport = {};
  for (const name of [...buckets.keys()].sort()) {
    const values = buckets.get(name)!.slice().sort((a, b) => a - b);
    const at = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))]!;
    out[name] = { n: values.length, p50: round(at(0.5)), p95: round(at(0.95)), max: round(values[values.length - 1]!) };
  }
  return out;
}

/** Aggregate per-run User Timing summaries across runs deterministically with median semantics: only measures present
 *  in every run are kept; n is the rounded median sample count and p50/p95/max are the medians across runs. */
export function aggregateUserTiming(runs: readonly (UserTimingReport | undefined | null)[]): UserTimingReport {
  const present = runs.filter((r): r is UserTimingReport => !!r && typeof r === "object");
  if (!present.length) return {};
  const names = new Set<string>();
  for (const report of present) for (const [name, summary] of Object.entries(report)) if (isUserTimingSummary(summary)) names.add(name);
  const out: UserTimingReport = {};
  for (const name of [...names].sort()) {
    const summaries = present.map((report) => report[name]).filter(isUserTimingSummary);
    if (summaries.length !== present.length) continue;
    out[name] = {
      n: Math.round(medianOf(summaries.map((x) => x.n))),
      p50: round(medianOf(summaries.map((x) => x.p50))),
      p95: round(medianOf(summaries.map((x) => x.p95))),
      max: round(medianOf(summaries.map((x) => x.max))),
    };
  }
  return out;
}

/** Browser-side User Timing collection: read `performance.getEntriesByType("measure")` / `getEntriesByName` in the page. */
export async function collectPageUserTiming(page: Page): Promise<UserTimingReport> {
  let entries: unknown = [];
  try {
    entries = await page.evaluate(`(() => {
      const out = [];
      if (typeof performance === "undefined") return out;
      const all = typeof performance.getEntriesByType === "function" ? performance.getEntriesByType("measure") : [];
      const names = Array.from(new Set(all.map((e) => (e && typeof e.name === "string" ? e.name : "")).filter((n) => n)));
      for (const name of names) {
        const list = typeof performance.getEntriesByName === "function" ? performance.getEntriesByName(name, "measure") : all.filter((e) => e && e.name === name);
        for (const e of list) out.push({ name: e.name, duration: e.duration });
      }
      return out;
    })()`);
  } catch {
    entries = [];
  }
  return summarizeUserTiming(Array.isArray(entries) ? entries : []);
}

/** Compare current metrics against baseline metrics: >10% regression fails, >5% warns. Missing baseline metrics are skipped; a missing current metric for an existing baseline metric fails. Additive User Timing metrics are compared when the baseline contains them (and the active suite filter covers the baseline's suites). */
export function compareGate(current: unknown, baseline: unknown, activeSuites?: Iterable<string>): GateResult {
  const curMap = metricsOf(current);
  const baseMap = metricsOf(baseline);
  const active = activeSuites ? new Set(activeSuites) : undefined;
  const baselineSuites = baseline && typeof baseline === "object" && Array.isArray((baseline as { suites?: unknown }).suites) ? ((baseline as { suites: unknown[] }).suites.filter((x): x is string => typeof x === "string") as string[]) : undefined;
  const compareUserTiming = !active || !baselineSuites || baselineSuites.every((s) => active.has(s));
  const checks: GateCheck[] = [];
  for (const key of Object.keys(baseMap).sort()) {
    if (key.startsWith(USER_TIMING_METRIC_PREFIX)) {
      if (!compareUserTiming) continue;
    } else if (active && !active.has(key.split(".")[0]!)) continue;
    const base = baseMap[key]!;
    if (!(base > 0)) continue;
    const cur = curMap[key];
    if (cur === undefined || !Number.isFinite(cur)) {
      checks.push({ metric: key, baseline: base, current: Number.NaN, ratio: Number.POSITIVE_INFINITY, status: "fail" });
      continue;
    }
    const ratio = cur / base;
    checks.push({ metric: key, baseline: base, current: cur, ratio, status: ratio > 1.1 ? "fail" : ratio > 1.05 ? "warn" : "ok" });
  }
  const failures = checks.filter((c) => c.status === "fail");
  const warnings = checks.filter((c) => c.status === "warn");
  return { status: failures.length ? "FAIL" : "PASS", checks, failures, warnings };
}

/** Memory bound gate (ADR-0050 §4): exactly 10 rounds; rounds 6-10 mean vs 1-5 mean <= +10% and must not climb monotonically. */
export function memoryWindowGate(rounds: readonly Record<string, unknown>[], keys: readonly string[]): MemoryGateResult {
  const checks: MemoryWindowCheck[] = [];
  const failures: string[] = [];
  if (rounds.length !== 10) {
    failures.push(`expected exactly 10 memory rounds, got ${rounds.length}`);
    return { status: "FAIL", rounds: rounds.length, keys: [...keys], checks, failures };
  }
  for (const key of keys) {
    const vals = rounds.map((r) => r[key]);
    if (vals.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      failures.push(`${key} is missing or non-finite in a memory round`);
      checks.push({ metric: key, firstFiveAvg: Number.NaN, lastFiveAvg: Number.NaN, growthPct: Number.NaN, monotonic: false, status: "fail" });
      continue;
    }
    const values = vals as number[];
    const first = values.slice(0, 5);
    const last = values.slice(5, 10);
    const firstAvg = first.reduce((a, b) => a + b, 0) / first.length;
    const lastAvg = last.reduce((a, b) => a + b, 0) / last.length;
    const growthPct = firstAvg === 0 ? (lastAvg === 0 ? 0 : Number.POSITIVE_INFINITY) : ((lastAvg - firstAvg) / firstAvg) * 100;
    // "Not monotonic": climbing every round (strictly higher than the previous round) is a monotonic climb; a flat or
    // fluctuating sequence is not a per-round climb (the 6-10 vs 1-5 growth check above still bounds slow growth).
    const monotonic = values.every((v, i) => i === 0 || v > values[i - 1]!);
    const failed = growthPct > 10 || monotonic;
    checks.push({ metric: key, firstFiveAvg: round(firstAvg), lastFiveAvg: round(lastAvg), growthPct: Number.isFinite(growthPct) ? round(growthPct) : growthPct, monotonic, status: failed ? "fail" : "ok" });
    if (growthPct > 10) failures.push(`${key} 6-10 avg grew ${Number.isFinite(growthPct) ? round(growthPct) : growthPct}% > 10%`);
    if (monotonic) failures.push(`${key} rose monotonically across rounds`);
  }
  return { status: failures.length ? "FAIL" : "PASS", rounds: rounds.length, keys: [...keys], checks, failures };
}

/** Long task gate: sustained >50ms long tasks fail (>=2 in one phase, or present in two consecutive phases); an isolated one warns. */
export function longTaskGate(phases: readonly LongTaskPhaseInput[]): LongTaskGateResult {
  const outPhases = phases.map((p) => {
    const long = p.durations.filter((d) => typeof d === "number" && Number.isFinite(d) && d > 50);
    return { name: p.name, count: long.length, maxMs: locMax(long) };
  });
  const failures: string[] = [];
  const warnings: string[] = [];
  const failedPhases = new Set<number>();
  for (let i = 0; i < outPhases.length; i++) {
    const p = outPhases[i]!;
    if (p.count >= 2) {
      failures.push(`${p.name} had ${p.count} >50ms long tasks (sustained)`);
      failedPhases.add(i);
    }
  }
  for (let i = 1; i < outPhases.length; i++) {
    if (outPhases[i - 1]!.count > 0 && outPhases[i]!.count > 0) {
      failures.push(`>50ms long task in consecutive phases ${outPhases[i - 1]!.name} and ${outPhases[i]!.name}`);
      failedPhases.add(i - 1);
      failedPhases.add(i);
    }
  }
  for (let i = 0; i < outPhases.length; i++) {
    const p = outPhases[i]!;
    if (p.count === 1 && !failedPhases.has(i)) warnings.push(`isolated >50ms long task in ${p.name} (${p.maxMs} ms) requires attribution`);
  }
  const total = outPhases.reduce((a, p) => a + p.count, 0);
  const maxMs = outPhases.reduce((a, p) => Math.max(a, p.maxMs), 0);
  return { status: failures.length ? "FAIL" : warnings.length ? "WARN" : "PASS", phases: outPhases, total, maxMs: round(maxMs), failures, warnings, sustained: failures.length > 0 };
}
function locMax(a: readonly number[]): number {
  return a.length ? Math.max(...a) : 0;
}

/** Pure gate self-check: relative >10% fails / >5% warns; memory window growth/monotonic; sustained long tasks. */
export function selfCheck(): number {
  const base = { metrics: { "a.keyToEchoP95": 10, "a.outputToPaintP95": 5, "e.rtt.sessionListSideP95": 20 } };
  const same = { metrics: { ...base.metrics } };
  const pass = compareGate(same, base, ["a", "e"]);
  if (pass.status !== "PASS" || pass.failures.length || pass.warnings.length) {
    console.error("self-check failed: identical metrics did not pass cleanly", pass);
    return 1;
  }
  const regressed = { metrics: { ...base.metrics, "a.keyToEchoP95": 11.1 } };
  const fail = compareGate(regressed, base, ["a", "e"]);
  if (fail.status !== "FAIL" || fail.failures.length !== 1 || fail.failures[0]?.metric !== "a.keyToEchoP95") {
    console.error("self-check failed: injected >10% regression did not fail the gate", fail);
    return 1;
  }
  const warned = { metrics: { ...base.metrics, "a.keyToEchoP95": 10.7 } };
  const warn = compareGate(warned, base, ["a", "e"]);
  if (warn.status !== "PASS" || warn.warnings.length !== 1 || warn.warnings[0]?.metric !== "a.keyToEchoP95") {
    console.error("self-check failed: 7% regression did not warn", warn);
    return 1;
  }
  const missing = { metrics: { "a.outputToPaintP95": 5, "e.rtt.sessionListSideP95": 20 } };
  const missingFail = compareGate(missing, base, ["a", "e"]);
  if (missingFail.status !== "FAIL" || missingFail.failures.length !== 1) {
    console.error("self-check failed: missing current metric did not fail", missingFail);
    return 1;
  }
  const skipped = compareGate({ metrics: { "a.keyToEchoP95": 9, "a.other": 1 } }, { metrics: { "a.other": 1 } });
  if (skipped.status !== "PASS" || skipped.checks.length !== 1) {
    console.error("self-check failed: missing baseline metric was not skipped", skipped);
    return 1;
  }
  const memBase = Array.from({ length: 10 }, (_, i) => ({ x: 100 + (i % 2) }));
  if (memoryWindowGate(memBase, ["x"]).status !== "PASS") {
    console.error("self-check failed: stable memory window did not pass");
    return 1;
  }
  const memGrow = Array.from({ length: 10 }, (_, i) => ({ x: i < 5 ? 100 : 111 }));
  const memGrowGate = memoryWindowGate(memGrow, ["x"]);
  if (memGrowGate.status !== "FAIL" || !memGrowGate.failures.some((f) => f.includes("> 10%"))) {
    console.error("self-check failed: 11% memory window growth did not fail", memGrowGate);
    return 1;
  }
  // Strictly rising but only ~5% overall: the monotonic-climb rule must still fail it.
  const memMono = Array.from({ length: 10 }, (_, i) => ({ x: 100 + i * 0.5 }));
  const memMonoGate = memoryWindowGate(memMono, ["x"]);
  if (memMonoGate.status !== "FAIL" || !memMonoGate.failures.some((f) => f.includes("monotonically"))) {
    console.error("self-check failed: monotonic memory growth <=10% did not fail", memMonoGate);
    return 1;
  }
  const ltPass = longTaskGate([
    { name: "p1", durations: [10, 30] },
    { name: "p2", durations: [] },
  ]);
  if (ltPass.status !== "PASS") {
    console.error("self-check failed: <50ms tasks did not pass", ltPass);
    return 1;
  }
  const ltWarn = longTaskGate([
    { name: "p1", durations: [] },
    { name: "p2", durations: [61] },
    { name: "p3", durations: [] },
  ]);
  if (ltWarn.status !== "WARN" || ltWarn.sustained) {
    console.error("self-check failed: isolated >50ms task did not warn", ltWarn);
    return 1;
  }
  const ltSustained = longTaskGate([{ name: "p1", durations: [60, 55] }]);
  if (ltSustained.status !== "FAIL" || !ltSustained.sustained) {
    console.error("self-check failed: >=2 >50ms tasks in one phase did not fail", ltSustained);
    return 1;
  }
  const ltConsecutive = longTaskGate([
    { name: "p1", durations: [60] },
    { name: "p2", durations: [55] },
    { name: "p3", durations: [] },
  ]);
  if (ltConsecutive.status !== "FAIL" || !ltConsecutive.sustained) {
    console.error("self-check failed: >50ms tasks in consecutive phases did not fail", ltConsecutive);
    return 1;
  }
  // User Timing: additive gate metrics are compared only when the baseline carries them, and multi-run aggregation is median-based.
  const utName = "agent-deck:terminal:attach";
  const utBase = { metrics: { "a.keyToEchoP95": 10 }, userTiming: { [utName]: { n: 12, p50: 4, p95: 8, max: 12 } } };
  const utSame = { metrics: { ...utBase.metrics }, userTiming: { [utName]: { n: 12, p50: 4, p95: 8, max: 12 } } };
  const utPass = compareGate(utSame, utBase, ["a"]);
  if (utPass.status !== "PASS" || utPass.failures.length || utPass.warnings.length) {
    console.error("self-check failed: identical user timing did not pass cleanly", utPass);
    return 1;
  }
  const utRegressed = { metrics: { ...utBase.metrics }, userTiming: { [utName]: { n: 12, p50: 4, p95: 9, max: 12 } } };
  const utFail = compareGate(utRegressed, utBase, ["a"]);
  if (utFail.status !== "FAIL" || !utFail.failures.some((f) => f.metric.startsWith(`${USER_TIMING_METRIC_PREFIX}${utName}.`) && f.metric.endsWith(".p95"))) {
    console.error("self-check failed: User Timing >10% regression did not fail the gate", utFail);
    return 1;
  }
  const utExtra = compareGate(utSame, { metrics: { "a.keyToEchoP95": 10 } }, ["a"]);
  if (utExtra.status !== "PASS" || utExtra.checks.length !== 1) {
    console.error("self-check failed: User Timing metrics without a baseline entry were not skipped", utExtra);
    return 1;
  }
  const utAgg = aggregateUserTiming([
    { [utName]: { n: 10, p50: 2, p95: 8, max: 10 } },
    { [utName]: { n: 12, p50: 4, p95: 12, max: 14 } },
    { [utName]: { n: 14, p50: 6, p95: 10, max: 16 } },
  ]);
  if (utAgg[utName]?.n !== 12 || utAgg[utName]?.p50 !== 4 || utAgg[utName]?.p95 !== 10 || utAgg[utName]?.max !== 14) {
    console.error("self-check failed: multi-run User Timing aggregation did not use medians", utAgg);
    return 1;
  }
  console.log("self-check: PASS (relative 11% fails / 7% warns / missing current fails / missing baseline skipped; memory 6-10 vs 1-5 +11% fails, monotonic <=10% fails, stable passes; long task isolated warns, sustained and consecutive fail; User Timing regression fails, absent baseline skipped, median aggregation deterministic)");
  return 0;
}

/** Environment metadata (no hostname, home path, token or address); recorded with every report and baseline. */
export function collectEnvMeta(): Record<string, unknown> {
  const read = (p: string): string | undefined => {
    try {
      return readFileSync(p, "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const cgroup = (name: "cpu.max" | "memory.max"): string | undefined => {
    let path = "/";
    try {
      const line = read("/proc/self/cgroup")?.split("\n").find((l) => l.startsWith("0::"));
      if (line) path = (line.slice(3).trim() || "/").replace(/^\//, "");
    } catch {}
    const base = "/sys/fs/cgroup";
    return read(join(base, path, name)) ?? read(join(base, name));
  };
  let distro: string | undefined;
  for (const line of (read("/etc/os-release") ?? "").split("\n")) if (line.startsWith("PRETTY_NAME=")) distro = line.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "");
  const versionOf = (cmd: string, args: string[]): string | undefined => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0];
    } catch {
      return undefined;
    }
  };
  return {
    platform: process.platform,
    kernel: read("/proc/sys/kernel/osrelease") ?? versionOf("uname", ["-r"]),
    distro,
    wsl: existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") || existsSync("/proc/sys/fs/binfmt_misc/WSLInterop-late"),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    ramGB: round(totalmem() / 2 ** 30),
    cgroupCpuMax: cgroup("cpu.max") ?? null,
    cgroupMemoryMax: cgroup("memory.max") ?? null,
    node: process.version,
    v8: process.versions.v8,
    tmux: versionOf("tmux", ["-V"]) ?? null,
    git: versionOf("git", ["--version"]) ?? null,
  };
}

/** Resolve an installed Playwright Chromium build when the pinned revision is absent (no machine path in reports). */
export function findChromiumPath(): string | undefined {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), ".cache", "ms-playwright")].filter((p): p is string => !!p);
  const candidates: string[] = [];
  for (const root of roots) {
    try {
      for (const dir of readdirSync(root)) {
        if (!dir.startsWith("chromium-")) continue;
        for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
          const candidate = join(root, dir, rel);
          if (existsSync(candidate)) candidates.push(candidate);
        }
      }
    } catch {}
  }
  return candidates.sort().at(-1);
}

function argValue(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
}
function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

type SuiteAOptions = {
  quick: boolean;
  runs: number;
  durationMin: number;
  latencyMs: number;
  keys: number;
  label: string;
  outDir: string;
  baseline: string;
  webRoot: string;
};

function parseSuiteAOptions(argv: readonly string[]): SuiteAOptions {
  const quick = hasFlag(argv, "quick");
  return {
    quick,
    runs: Number(argValue(argv, "runs") ?? (quick ? "1" : "3")),
    durationMin: Number(argValue(argv, "duration-min") ?? (quick ? "1" : "10")),
    latencyMs: Number(argValue(argv, "latency-ms") ?? "15"),
    keys: Number(argValue(argv, "keys") ?? "40"),
    label: argValue(argv, "label") ?? "run",
    outDir: resolve(argValue(argv, "out") ?? join(repo, ".vitest/perf", argValue(argv, "label") ?? "run")),
    baseline: argValue(argv, "baseline") ?? "",
    webRoot: resolve(argValue(argv, "web-root") ?? join(repo, "packages/web-svelte/dist")),
  };
}

export function loadBaseline(file: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
  if (!parsed || typeof parsed !== "object") throw new Error(`baseline report is not a JSON object: ${file}`);
  return parsed;
}

export function printGate(gate: GateResult): void {
  for (const c of gate.checks) {
    const tag = c.status === "fail" ? "FAIL" : c.status === "warn" ? "WARN" : "ok";
    const ratio = Number.isFinite(c.ratio) ? `${c.ratio.toFixed(3)}x` : "missing";
    console.log(`gate ${tag}: ${c.metric} baseline ${c.baseline} current ${Number.isFinite(c.current) ? c.current : "missing"} (${ratio})`);
  }
  console.log(`gate: ${gate.status} (${gate.failures.length} failed, ${gate.warnings.length} warned)`);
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

// --- suite (a) worker harness -------------------------------------------------------------------------------------------
async function runSuiteA(opt: SuiteAOptions): Promise<number> {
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
        raw: { keyToEcho, keyToEchoPainted, outputToPaint },
        longTasks: p.lt.length,
        longTaskMax: round(Math.max(0, ...p.lt)),
        longTaskDurations: p.lt.slice(),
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
    const longTaskPhases: LongTaskPhaseInput[] = [];
    const pooled = { keyToEcho: [] as number[], keyToEchoUnderLoad: [] as number[], keyToEchoPainted: [] as number[], outputToPaint: [] as number[] };
    const runs: Record<string, any>[] = [];
    for (let i = 1; i <= opt.runs; i++) {
      await sleep(500);
      // Q1 key-to-echo without the 30 fps redraw load, then the same keys under it (the load's effect is reported too).
      const { raw: idleRaw, ...idleFull } = await collect(true);
      await sleep(300);
      const { raw: loadRaw, ...loadFull } = await collect(false);
      pooled.keyToEcho.push(...idleRaw.keyToEcho);
      pooled.keyToEchoUnderLoad.push(...loadRaw.keyToEcho);
      pooled.keyToEchoPainted.push(...loadRaw.keyToEchoPainted);
      pooled.outputToPaint.push(...loadRaw.outputToPaint);
      longTaskPhases.push({ name: `run ${i} key-to-echo idle`, durations: idleFull.longTaskDurations });
      longTaskPhases.push({ name: `run ${i} key-to-echo under load`, durations: loadFull.longTaskDurations });
      const r = {
        ...idleFull,
        keyToEchoUnderLoad: { p50: loadFull.keyToEcho.p50, p95: loadFull.keyToEcho.p95 },
        keyToSendUnderLoad: { p95: loadFull.keyToSend.p95 },
        outputToPaint: loadFull.outputToPaint,
        longTasks: idleFull.longTasks + loadFull.longTasks,
        longTaskMax: Math.max(idleFull.longTaskMax, loadFull.longTaskMax),
        frames: loadFull.frames,
        idleFrames: idleFull.frames,
        bytes: idleFull.bytes + loadFull.bytes,
      };
      runs.push(r);
      console.log(
        `run ${i}: key->echo p95 ${r.keyToEcho.p95} ms (n ${r.keyToEcho.n}; key->send ${r.keyToSend.p95}; idle frames ${r.idleFrames}; under 30 fps ${r.keyToEchoUnderLoad.p95}; keys ${r.keyEvents}, inputs ${r.inputs}, echoes ${r.echoes}), output->paint p95 ${r.outputToPaint.p95} ms (n ${r.outputToPaint.n}), long tasks ${r.longTasks}`,
      );
    }
    const med = (pick: (r: Record<string, any>) => number) => round(median(runs.map(pick)));
    // Pool the raw samples across the internal runs: 3x the samples gives a much steadier p95 than a median of three
    // 90-sample p95s (ADR-0050 3-run median is applied by the dispatcher across fresh worker runs).
    const summary = {
      keyToEchoP50: round(pct(pooled.keyToEcho, 0.5)),
      keyToEchoP95: round(pct(pooled.keyToEcho, 0.95)),
      keyToEchoUnderLoadP95: round(pct(pooled.keyToEchoUnderLoad, 0.95)),
      keyToEchoPaintedP95: round(pct(pooled.keyToEchoPainted, 0.95)),
      outputToPaintP50: round(pct(pooled.outputToPaint, 0.5)),
      outputToPaintP95: round(pct(pooled.outputToPaint, 0.95)),
      longTasks: med((r) => r.longTasks),
      longTaskMax: med((r) => r.longTaskMax),
    };

    const reconnects: { fromOfflineMs: number; wallMs: number }[] = [];
    for (let i = 0; i < 5; i++) {
      await sleep(800);
      const r = await reconnect();
      reconnects.push(r);
      console.log(`reconnect ${i + 1}: ${r.fromOfflineMs} ms until connected + new frame (${r.wallMs} ms including the 400 ms cut)`);
    }
    const reconnectMedian = round(median(reconnects.map((r) => r.fromOfflineMs)));
    const reconnectWorst = round(Math.max(...reconnects.map((r) => r.fromOfflineMs)));
    // `proxy.cut()` destroys every proxied connection, the harness's own included: open a fresh one for the extras below.
    harness.ws.close();
    harness = await connectHarness();
    harnessWs = harness.ws;
    const replays: { attachToFirstScreenMs: number; navigationToFirstScreenMs: number }[] = [];
    for (let i = 0; i < 5; i++) {
      await sleep(500);
      const r = await replay();
      replays.push(r);
      console.log(`replay ${i + 1}: attach-to-first-screen ${r.attachToFirstScreenMs} ms (navigation total ${r.navigationToFirstScreenMs} ms)`);
      await sleep(800);
    }
    const replayMedian = round(median(replays.map((r) => r.attachToFirstScreenMs)));
    const replayWorst = round(Math.max(...replays.map((r) => r.attachToFirstScreenMs)));

    // --- Q2: 24x80 @ 30 fps memory trace: exactly 10 rounds (ADR-0050 §4) ------------------------------------------------
    type Sample = { round: number; atMs: number; rssMB: number; daemonRssMB: number; daemonHeapMB: number; childrenRssMB: number; heapMB: number; nodes: number; listeners: number; ticks: number; bytes: number; longTasks: number; longTaskMax: number; longTaskDurations: number[] };
    let memory: { rounds: Sample[]; checks: MemoryWindowCheck[]; failures: string[]; verdict: string; durationMin: number; phase: string } | undefined;
    if (opt.durationMin > 0) {
      console.log(`memory: ${opt.durationMin} min at 24x80 @ 30 fps (10 rounds)...`);
      // Small warm-up so JIT/startup settle before round 1, while still sampling the full load period.
      await sleep(1500);
      await reset();
      const rounds: Sample[] = [];
      const start = performance.now();
      const intervalMs = Math.max(1000, Math.round((opt.durationMin * 60_000) / 10));
      let seenBytes = 0;
      let seenLong = 0;
      for (let r = 0; r < 10; r++) {
        await sleep(intervalMs);
        const p = await perf();
        // Every comparison point forces GC before reading heapUsed: browser HeapProfiler.collectGarbage, daemon --expose-gc.
        const m = await metrics();
        const ds = await daemonHandle.stats();
        const childrenKB = childrenRssKb(run, daemonPid);
        const daemonRssMB = round(ds.rss / MB);
        const newLong = p.lt.slice(seenLong);
        seenLong = p.lt.length;
        rounds.push({
          round: r + 1,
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
          longTaskDurations: newLong,
        });
        longTaskPhases.push({ name: `memory round ${r + 1}`, durations: newLong });
        const lastSample = rounds.at(-1)!;
        console.log(`  round ${r + 1} +${Math.round(lastSample.atMs / 1000)}s daemon RSS ${lastSample.daemonRssMB} MB heap ${lastSample.daemonHeapMB} MB; children RSS ${lastSample.childrenRssMB} MB; page heap ${lastSample.heapMB} MB nodes ${lastSample.nodes} long ${newLong.length}`);
        // The fake writes continuously; a static tick count would mean the pane stopped.
        if (p.bytes === seenBytes) console.warn("  no new output in the last interval");
        seenBytes = p.bytes;
      }
      const memGate = memoryWindowGate(rounds as unknown as Record<string, unknown>[], ["daemonRssMB", "daemonHeapMB", "heapMB"]);
      memory = {
        rounds,
        checks: memGate.checks,
        failures: memGate.failures,
        verdict: memGate.status === "PASS" ? "PASS (10-round window: 6-10 vs 1-5 <= 10% and not monotonic)" : `FAIL (${memGate.failures.join("; ")})`,
        durationMin: opt.durationMin,
        phase: "24x80 30fps load",
      };
      console.log(`memory: ${memory.verdict} (daemon RSS ${memGate.checks.find((c) => c.metric === "daemonRssMB")?.growthPct}%, daemon heap ${memGate.checks.find((c) => c.metric === "daemonHeapMB")?.growthPct}%, page heap ${memGate.checks.find((c) => c.metric === "heapMB")?.growthPct}%)`);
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
        longTaskDurations: p.lt.slice(),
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
      await sleep(3_000);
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
        longTaskDurations: p.lt.slice(),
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
    longTaskPhases.push({ name: "burst", durations: burst.longTaskDurations });
    console.log(`burst: ${burst.receivedMiB} MiB of ${burst.requestedMiB} MiB in ${burst.elapsedMs} ms (${burst.mibPerSecond} MiB/s, ${burst.deliveredPct}%), complete ${burst.complete}, replay tail ${burst.replayTailRecovered}`);
    const phone = await phoneRun();
    longTaskPhases.push({ name: "phone", durations: phone.longTaskDurations });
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
    const userTiming = await collectPageUserTiming(page);
    const longTaskGateResult = longTaskGate(longTaskPhases);
    const metricMap: MetricMap = {
      "a.keyToEchoP95": summary.keyToEchoP95,
      "a.keyToEchoUnderLoadP95": summary.keyToEchoUnderLoadP95,
      "a.keyToEchoPaintedP95": summary.keyToEchoPaintedP95,
      "a.outputToPaintP95": summary.outputToPaintP95,
      "a.reconnectMedian": reconnectMedian,
      "a.replayMedian": replayMedian,
      "a.burstElapsed": burst.elapsedMs,
      "a.phoneOutputToPaintP95": phone.outputToPaintP95,
    };
    const report = {
      label: opt.label,
      date: new Date().toISOString(),
      hardware: collectEnvMeta(),
      browser: { version: browser.version(), executable: installedChromium ? "system chromium" : "playwright default" },
      network: { requestedLatencyMs: opt.latencyMs, measuredRequestRttMs: measuredRtt, harnessInputToEchoMs: harnessEcho, note: "one-way latency in the TCP proxy (Tailscale-class path); the measured request RTT is the figure to compare with 30-50 ms" },
      loads: {
        tui: "24x80, 30 fps full-frame redraw (fake-tui.mjs), one session",
        extras: "one 8 MiB burst; three concurrent 24x80 @ 30 fps sessions; a 390x844 phone viewport",
      },
      budgets: { runs, median: summary },
      extras: { burst, phone, concurrent },
      reconnect: { runs: reconnects, worstFromOfflineMs: reconnectWorst, medianFromOfflineMs: reconnectMedian },
      replay: { runs: replays, worstAttachToFirstScreenMs: replayWorst, medianAttachToFirstScreenMs: replayMedian },
      memory,
      memoryWindow: memory ? { rounds: memory.rounds, checks: memory.checks, status: memory.failures.length ? "FAIL" : "PASS", failures: memory.failures } : undefined,
      longTasks: { a: longTaskGateResult },
      processes,
      session: { id: sessionId, frames: lastPerf.recv.filter((f) => f.text.includes("TICK ")).length, bytes: lastPerf.bytes },
      metrics: metricMap,
      userTiming,
    };
    let gate: GateResult | undefined;
    let exitCode = 0;
    if (baseline) {
      gate = compareGate(report, baseline, ["a"]);
      printGate(gate);
      if (gate.status === "FAIL") exitCode = 1;
    }
    if (memory && memory.failures.length) exitCode = 1;
    if (longTaskGateResult.status === "FAIL") exitCode = 1;
    for (const w of longTaskGateResult.warnings) console.warn(`longtask WARN: ${w}`);
    mkdirSync(opt.outDir, { recursive: true });
    const reportPath = join(opt.outDir, `tui-budgets-${opt.label}.json`);
    writeFileSync(reportPath, JSON.stringify({ ...report, ...(gate ? { gate } : {}) }, null, 2));
    console.log(`\nsummary (${opt.label}): key->echo p95 ${summary.keyToEchoP95} ms, output->paint p95 ${summary.outputToPaintP95} ms, reconnect median ${reconnectMedian} ms (worst ${reconnectWorst}), replay median ${replayMedian} ms (worst ${replayWorst}), measured RTT ${measuredRtt.median} ms, daemon RSS ${processes.daemon.rssMB} MB, children RSS ${processes.children.rssMB} MB, longTasks ${longTaskGateResult.status}`);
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

// --- one-command dispatcher (suites a-e, 3-run medians, unified gates, baseline) ------------------------------------------
type SuiteName = "a" | "b" | "c" | "d" | "e";
const ALL_SUITES: SuiteName[] = ["a", "b", "c", "d", "e"];

function parseSuites(argv: readonly string[]): SuiteName[] {
  const raw: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--suite") {
      const v = argv[i + 1];
      if (v === undefined) throw new Error("--suite needs a value");
      raw.push(v);
      i++;
    } else if (a.startsWith("--suite=")) raw.push(a.slice("--suite=".length));
  }
  if (!raw.length) return [...ALL_SUITES];
  const set = new Set<SuiteName>();
  for (const group of raw.join(",").split(",")) {
    const token = group.trim().toLowerCase();
    if (!token) continue;
    if (token === "all") ALL_SUITES.forEach((s) => set.add(s));
    else if (token === "tui" || token === "a") set.add("a");
    else if (token === "workbench") (["b", "c", "d"] as SuiteName[]).forEach((s) => set.add(s));
    else if (token === "sides" || token === "e") set.add("e");
    else if (token === "b" || token === "c" || token === "d") set.add(token);
    else throw new Error(`unknown suite: ${token}`);
  }
  if (!set.size) throw new Error("no suites selected");
  return ALL_SUITES.filter((s) => set.has(s));
}

function medianOf(values: number[]): number {
  const a = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return Number.NaN;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid]! : (a[mid - 1]! + a[mid]!) / 2;
}

async function runChild(script: string, args: string[], capture = false): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: repo,
      env: process.env,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      proc.stdout?.on("data", (d) => (stdout += String(d)));
      proc.stderr?.on("data", (d) => (stderr += String(d)));
    }
    proc.once("error", rejectPromise);
    proc.once("exit", (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

async function fixtureSelfCheck(seed: number): Promise<number> {
  const args = [join(here, "synthetic-workload.mjs"), "--self-check", "--seed", String(seed)];
  const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
    const proc = spawn(process.execPath, args, { cwd: repo, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += String(d)));
    proc.stderr.on("data", (d) => (stderr += String(d)));
    proc.once("error", rejectPromise);
    proc.once("exit", (code) => resolvePromise({ code, stdout, stderr }));
  });
  if (r.code !== 0) {
    console.error(`preflight: synthetic workload self-check failed (exit ${r.code})\n${r.stdout}${r.stderr}`);
    return 2;
  }
  try {
    const parsed = JSON.parse(r.stdout) as { ok?: boolean; digest?: string };
    if (parsed.ok !== true) {
      console.error(`preflight: synthetic workload self-check did not report ok: ${r.stdout}`);
      return 2;
    }
    console.log(`preflight: synthetic workload deterministic self-check PASS (seed ${seed}, digest ${parsed.digest?.slice(0, 12)}…)`);
  } catch {
    console.log("preflight: synthetic workload deterministic self-check PASS");
  }
  return 0;
}

const MEMORY_KEYS: Record<SuiteName, string[]> = {
  a: ["daemonRssMB", "daemonHeapMB", "heapMB"],
  b: ["browserHeapMB", "daemonRssMB", "daemonHeapMB"],
  c: ["browserHeapMB", "daemonRssMB", "daemonHeapMB"],
  d: ["browserHeapMB", "daemonRssMB", "daemonHeapMB"],
  e: ["hubRssMB", "hubHeapMB", "sidesRssSumMB", "sidesHeapSumMB", "browserHeapMB"],
};

type MemoryWindowReport = {
  status: "PASS" | "FAIL";
  rounds: Record<string, unknown>[];
  checks?: MemoryWindowCheck[];
  failures: string[];
  runs?: MemoryWindowReport[];
};

type LongTaskReport = {
  status: "PASS" | "FAIL" | "WARN";
  phases?: { name: string; count: number; maxMs: number }[];
  total?: number;
  maxMs?: number;
  failures: string[];
  warnings: string[];
  sustained?: boolean;
  runs?: LongTaskReport[];
};

function representativeRounds(runs: Record<string, unknown>[][]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const len = Math.max(...runs.map((r) => r.length), 0);
  for (let i = 0; i < len; i++) {
    const row: Record<string, unknown> = { round: i + 1 };
    const keys = new Set<string>();
    for (const run of runs) for (const k of Object.keys(run[i] ?? {})) if (typeof (run[i] as Record<string, unknown>)[k] === "number") keys.add(k);
    for (const k of keys) {
      if (k === "round") continue;
      const vals = runs.map((run) => (run[i] as Record<string, unknown> | undefined)?.[k]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      row[k] = round(medianOf(vals));
    }
    out.push(row);
  }
  return out;
}

function aggregateMemorySuite(suite: SuiteName, runReports: Record<string, unknown>[]): MemoryWindowReport | undefined {
  const perRun = runReports.map((r) => {
    const memory = (r.memory as Record<string, MemoryWindowReport | undefined> | undefined)?.[suite];
    if (memory) return memory;
    // Suite a worker reports its window under memoryWindow.
    const mw = r.memoryWindow as MemoryWindowReport | undefined;
    if (suite === "a" && mw) return mw;
    return undefined;
  });
  const present = perRun.filter((x): x is MemoryWindowReport => !!x);
  if (!present.length) return undefined;
  const rounds = representativeRounds(present.map((p) => p.rounds ?? []));
  const repGate = memoryWindowGate(rounds, MEMORY_KEYS[suite]);
  const failures: string[] = [];
  present.forEach((p, i) => {
    for (const f of p.failures ?? []) failures.push(present.length > 1 ? `run ${i + 1}: ${f}` : f);
  });
  const status = present.some((p) => p.status === "FAIL") || repGate.status === "FAIL" ? "FAIL" : "PASS";
  return { status, rounds, checks: repGate.checks, failures, runs: present };
}

function aggregateLongTasksSuite(suite: SuiteName, runReports: Record<string, unknown>[]): LongTaskReport | undefined {
  const perRun = runReports.map((r) => (r.longTasks as Record<string, LongTaskReport | undefined> | undefined)?.[suite]).filter((x): x is LongTaskReport => !!x);
  if (!perRun.length) return undefined;
  const status = perRun.some((p) => p.status === "FAIL") ? "FAIL" : perRun.some((p) => p.status === "WARN") ? "WARN" : "PASS";
  const failures: string[] = [];
  const warnings: string[] = [];
  perRun.forEach((p, i) => {
    for (const f of p.failures ?? []) failures.push(perRun.length > 1 ? `run ${i + 1}: ${f}` : f);
    for (const w of p.warnings ?? []) warnings.push(perRun.length > 1 ? `run ${i + 1}: ${w}` : w);
  });
  const first = perRun[0]!;
  return {
    status,
    phases: first.phases,
    total: perRun.reduce((a, p) => a + (p.total ?? 0), 0),
    maxMs: Math.max(...perRun.map((p) => p.maxMs ?? 0)),
    failures,
    warnings,
    sustained: status === "FAIL",
    runs: perRun,
  };
}

function aggregateWorkerRuns(runReports: Record<string, unknown>[], suites: SuiteName[]): { metrics: MetricMap; memory: Record<string, MemoryWindowReport>; longTasks: Record<string, LongTaskReport>; details: Record<string, unknown> } {
  const metrics: MetricMap = {};
  const active = new Set<string>(suites);
  if (suites.some((s) => s === "b" || s === "c" || s === "d")) active.add("api");
  const keys = new Set<string>();
  for (const r of runReports) for (const k of Object.keys(metricsOf(r))) if (active.has(k.split(".")[0]!)) keys.add(k);
  for (const key of [...keys].sort()) {
    const vals = runReports.map((r) => metricsOf(r)[key]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (vals.length === runReports.length) metrics[key] = Math.round(medianOf(vals) * 100) / 100;
  }
  const memory: Record<string, MemoryWindowReport> = {};
  const longTasks: Record<string, LongTaskReport> = {};
  const details: Record<string, unknown> = {};
  for (const suite of suites) {
    const mem = aggregateMemorySuite(suite, runReports);
    if (mem) memory[suite] = mem;
    const lt = aggregateLongTasksSuite(suite, runReports);
    if (lt) longTasks[suite] = lt;
    if (suite === "b") details.b = runReports.map((r) => r.journeyB).filter(Boolean);
    else if (suite === "c") details.c = runReports.map((r) => r.journeyC).filter(Boolean);
    else if (suite === "d") details.d = runReports.map((r) => r.journeyD).filter(Boolean);
    else if (suite === "e") details.e = runReports.map((r) => ({ topology: r.topology, broadcast: r.broadcast, rtt: r.rtt, daemons: r.daemons, hookChain: r.hookChain, memoryRounds: r.memoryRounds }));
  }
  return { metrics, memory, longTasks, details };
}

type DispatcherOptions = {
  suites: SuiteName[];
  quick: boolean;
  runs: number;
  durationMin: number;
  latencyMs: number;
  keys: number;
  seed: number;
  kbps: number;
  label: string;
  outDir: string;
  baseline: string;
  writeBaseline: string;
  webRoot: string;
  selfCheck: boolean;
  injectRegression: boolean;
};

const KNOWN_FLAGS = new Set(["suite", "quick", "runs", "duration-min", "latency-ms", "keys", "seed", "kbps", "label", "out", "baseline", "write-baseline", "save-baseline", "web-root", "self-check", "inject-regression", "worker", "help"]);
const BOOL_FLAGS = new Set(["quick", "self-check", "inject-regression", "help"]);

function parseDispatcherOptions(argv: readonly string[]): DispatcherOptions | { help: true } {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const name = a.slice(2).split("=")[0]!;
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag: --${name}`);
    if (!BOOL_FLAGS.has(name) && !a.includes("=") && argv[i + 1] === undefined) throw new Error(`flag --${name} needs a value`);
    if (!BOOL_FLAGS.has(name) && !a.includes("=")) i++;
  }
  if (hasFlag(argv, "help")) return { help: true };
  const quick = hasFlag(argv, "quick");
  const label = argValue(argv, "label") ?? "run";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
  return {
    suites: parseSuites(argv),
    quick,
    runs: Number(argValue(argv, "runs") ?? (quick ? "1" : "3")),
    durationMin: Number(argValue(argv, "duration-min") ?? (quick ? "1" : "10")),
    latencyMs: Number(argValue(argv, "latency-ms") ?? "15"),
    keys: Number(argValue(argv, "keys") ?? "40"),
    seed: Number(argValue(argv, "seed") ?? "219"),
    kbps: Number(argValue(argv, "kbps") ?? "0"),
    label,
    outDir: resolve(argValue(argv, "out") ?? join(repo, ".vitest/perf", `${label}-${stamp}`)),
    baseline: argValue(argv, "baseline") ?? "",
    writeBaseline: argValue(argv, "write-baseline") ?? argValue(argv, "save-baseline") ?? "",
    webRoot: resolve(argValue(argv, "web-root") ?? join(repo, "packages/web-svelte/dist")),
    selfCheck: hasFlag(argv, "self-check"),
    injectRegression: hasFlag(argv, "inject-regression"),
  };
}

function mergeBaseline(existing: unknown, current: Record<string, unknown>): Record<string, unknown> {
  const e = existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {};
  const suites = new Set<string>([...(Array.isArray(e.suites) ? (e.suites as string[]) : []), ...((current.suites as string[] | undefined) ?? [])]);
  const currentSuites = new Set<string>((current.suites as string[] | undefined) ?? []);
  const mergeMap = (prev: unknown, cur: unknown, prunePrefixes = false): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...(prev && typeof prev === "object" ? (prev as Record<string, unknown>) : {}) };
    if (prunePrefixes) for (const k of Object.keys(out)) if (currentSuites.has(k.split(".")[0]!)) delete out[k];
    if (cur && typeof cur === "object") Object.assign(out, cur as Record<string, unknown>);
    return out;
  };
  return {
    schema: 1,
    meta: current.meta ?? e.meta ?? {},
    suites: ALL_SUITES.filter((s) => suites.has(s)),
    metrics: mergeMap(e.metrics, current.metrics, true),
    memory: mergeMap(e.memory, current.memory),
    longTasks: mergeMap(e.longTasks, current.longTasks),
    userTiming: mergeMap(e.userTiming, current.userTiming),
  };
}

async function dispatcherMain(argv: readonly string[]): Promise<number> {
  let opt: DispatcherOptions | { help: true };
  try {
    opt = parseDispatcherOptions(argv);
  } catch (err) {
    console.error(`test:perf: ${(err as Error).message}`);
    return 2;
  }
  if ("help" in opt) {
    console.log("usage: npm run test:perf -- [--suite all|a|b|c|d|e|tui|workbench|sides] [--quick] [--runs 3] [--duration-min 10] [--baseline <file>] [--write-baseline <file>] [--out <dir>] [--label <name>] [--web-root <dir>] [--self-check]");
    return 0;
  }
  if (opt.selfCheck) {
    const gate = selfCheck();
    if (gate !== 0) return 1;
    const fixture = await fixtureSelfCheck(opt.seed);
    if (fixture !== 0) return fixture;
    return 0;
  }
  if (!Number.isFinite(opt.runs) || opt.runs < 1 || !Number.isFinite(opt.durationMin) || opt.durationMin <= 0 || !Number.isFinite(opt.seed)) {
    console.error("test:perf: --runs >= 1 and --duration-min > 0 and a numeric --seed are required");
    return 2;
  }
  if (!existsSync(join(opt.webRoot, "index.html"))) {
    console.error(`test:perf: web build not found at ${opt.webRoot}; run npm run build first`);
    return 2;
  }
  const gateSelf = selfCheck();
  if (gateSelf !== 0) return 2;
  const fixture = await fixtureSelfCheck(opt.seed);
  if (fixture !== 0) return fixture;
  const baseline = opt.baseline ? loadBaseline(opt.baseline) : undefined;
  const requestedRuns = opt.quick ? 1 : Math.max(1, Math.round(opt.runs));
  const rawDir = join(opt.outDir, "raw");
  mkdirSync(rawDir, { recursive: true });
  const metrics: MetricMap = {};
  const memory: Record<string, MemoryWindowReport> = {};
  const longTasks: Record<string, LongTaskReport> = {};
  const details: Record<string, unknown> = {};
  const userTimingGroups: UserTimingReport[] = [];
  const runsData: Record<string, unknown> = {};
  let browserVersion: string | undefined;
  const collectBrowser = (r: Record<string, unknown>) => {
    const b = r.browser as { version?: unknown } | undefined;
    if (typeof b?.version === "string" && !browserVersion) browserVersion = b.version;
  };
  const failChild = (what: string, r: { code: number | null; signal: string | null }) => {
    console.error(`test:perf: ${what} failed (exit ${r.code}, signal ${r.signal})`);
  };
  // --- suite (a), run in its own worker process; its internal --runs loop makes the 3-run median and samples one 10-round memory window ---
  if (opt.suites.includes("a")) {
    const label = `${opt.label}-a`;
    const out = join(rawDir, "a");
    const args = [
      "--worker", "a", "--runs", String(requestedRuns), "--duration-min", String(opt.durationMin),
      "--latency-ms", String(opt.latencyMs), "--keys", String(opt.keys), "--label", label, "--out", out, "--web-root", opt.webRoot,
      ...(opt.quick ? ["--quick"] : []),
    ];
    const r = await runChild(scriptPath, args);
    if (r.code !== 0 && r.code !== 1) {
      failChild("suite a worker", r);
      return 2;
    }
    const reportPath = join(out, `tui-budgets-${label}.json`);
    if (!existsSync(reportPath)) {
      console.error(`test:perf: suite a worker produced no report at ${reportPath}`);
      return 2;
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
    collectBrowser(report);
    {
      const ut = report.userTiming;
      if (ut && typeof ut === "object") userTimingGroups.push(ut as UserTimingReport);
    }
    Object.assign(metrics, Object.fromEntries(Object.entries(metricsOf(report)).filter(([k]) => k.startsWith("a."))));
    const mem = aggregateMemorySuite("a", [report]);
    if (mem) memory.a = mem;
    const lt = aggregateLongTasksSuite("a", [report]);
    if (lt) longTasks.a = lt;
    details.a = report;
    runsData.a = report;
  }
  // --- suites (b)(c)(d): fresh workbench topology per run, median across the run reports ---
  const bcd = opt.suites.filter((s): s is "b" | "c" | "d" => s === "b" || s === "c" || s === "d");
  if (bcd.length) {
    const reports: Record<string, unknown>[] = [];
    for (let i = 1; i <= requestedRuns; i++) {
      const label = `${opt.label}-bcd-${i}`;
      const out = join(rawDir, `bcd-${i}`);
      const args = ["--suite", bcd.join(","), "--label", label, "--out", out, "--web-root", opt.webRoot, "--seed", String(opt.seed), "--kbps", String(opt.kbps), ...(opt.quick ? ["--quick"] : [])];
      console.log(`\n=== suite ${bcd.join("+")} run ${i}/${requestedRuns} ===`);
      const r = await runChild(join(here, "reconnect-burst.ts"), args);
      if (r.code !== 0 && r.code !== 1) {
        failChild(`suite ${bcd.join("+")} run ${i}`, r);
        return 2;
      }
      const reportPath = join(out, `workbench-${label}.json`);
      if (!existsSync(reportPath)) {
        console.error(`test:perf: suite ${bcd.join("+")} run ${i} produced no report at ${reportPath}`);
        return 2;
      }
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
      collectBrowser(report);
      reports.push(report);
    }
    {
      const ut = aggregateUserTiming(reports.map((r) => r.userTiming as UserTimingReport | undefined));
      if (Object.keys(ut).length) userTimingGroups.push(ut);
    }
    const agg = aggregateWorkerRuns(reports, bcd);
    Object.assign(metrics, agg.metrics);
    Object.assign(memory, agg.memory);
    Object.assign(longTasks, agg.longTasks);
    Object.assign(details, agg.details);
    for (const s of bcd) runsData[s] = reports.map((r) => (s === "b" ? r.journeyB : s === "c" ? r.journeyC : r.journeyD));
  }
  // --- suite (e): fresh Hub + 3 local Side topology per run ---
  if (opt.suites.includes("e")) {
    const reports: Record<string, unknown>[] = [];
    for (let i = 1; i <= requestedRuns; i++) {
      const label = `${opt.label}-e-${i}`;
      const out = join(rawDir, `e-${i}`);
      const args = ["--suite", "e", "--label", label, "--out", out, "--web-root", opt.webRoot, "--seed", String(opt.seed), ...(opt.quick ? ["--quick"] : [])];
      console.log(`\n=== suite e run ${i}/${requestedRuns} ===`);
      const r = await runChild(join(here, "reconnect-burst.ts"), args);
      if (r.code !== 0 && r.code !== 1) {
        failChild(`suite e run ${i}`, r);
        return 2;
      }
      const reportPath = join(out, `sides-${label}.json`);
      if (!existsSync(reportPath)) {
        console.error(`test:perf: suite e run ${i} produced no report at ${reportPath}`);
        return 2;
      }
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
      collectBrowser(report);
      reports.push(report);
    }
    {
      const ut = aggregateUserTiming(reports.map((r) => r.userTiming as UserTimingReport | undefined));
      if (Object.keys(ut).length) userTimingGroups.push(ut);
    }
    const agg = aggregateWorkerRuns(reports, ["e"]);
    Object.assign(metrics, agg.metrics);
    Object.assign(memory, agg.memory);
    Object.assign(longTasks, agg.longTasks);
    Object.assign(details, agg.details);
    runsData.e = reports.map((r) => ({ topology: r.topology, broadcast: r.broadcast, rtt: r.rtt, daemons: r.daemons, hookChain: r.hookChain }));
  }

  const userTiming = aggregateUserTiming(userTimingGroups);
  const env = collectEnvMeta();
  const meta = {
    label: opt.label,
    date: new Date().toISOString(),
    env,
    browser: browserVersion ? { version: browserVersion } : undefined,
    flags: {
      suites: opt.suites,
      quick: opt.quick,
      runs: requestedRuns,
      durationMin: opt.durationMin,
      latencyMs: opt.latencyMs,
      keys: opt.keys,
      seed: opt.seed,
      kbps: opt.kbps,
      webRoot: opt.webRoot === join(repo, "packages/web-svelte/dist") ? "packages/web-svelte/dist" : "custom",
    },
  };
  let effectiveBaseline = baseline;
  if (opt.injectRegression) {
    if (!effectiveBaseline) {
      // Without --baseline there is still a gate to prove: synthesize a baseline from the pre-injection metrics so the
      // injected regression fails non-zero instead of looking like a clean run.
      effectiveBaseline = { schema: 1, suites: opt.suites, metrics: { ...metrics } };
    }
    const baseMetrics = metricsOf(effectiveBaseline);
    const allKeys = Object.keys(metrics).sort();
    const key = allKeys.find((k) => metrics[k]! > 0 && baseMetrics[k]! > 0) ?? allKeys.find((k) => metrics[k]! > 0) ?? allKeys[0];
    if (!key || !(metrics[key]! > 0)) {
      console.error("test:perf: --inject-regression found no positive metric to scale");
      return 2;
    }
    const baseValue = baseMetrics[key]! > 0 ? baseMetrics[key]! : metrics[key]!;
    const injected = baseValue * 1.11;
    metrics[key] = Math.max(Math.round(injected * 100) / 100, injected);
  }
  const report: Record<string, unknown> = {
    schema: 1,
    meta,
    ...meta,
    suites: opt.suites,
    runs: requestedRuns,
    metrics,
    memory,
    longTasks,
    details,
    userTiming,
    runsData,
    ...(opt.injectRegression ? { injectedRegression: true } : {}),
  };
  let exitCode = 0;
  let gate: GateResult | undefined;
  if (effectiveBaseline) {
    const active = new Set<string>(opt.suites);
    if (opt.suites.some((s) => s === "b" || s === "c" || s === "d")) active.add("api");
    gate = compareGate(report, effectiveBaseline, active);
    printGate(gate);
    if (gate.status === "FAIL") exitCode = 1;
  }
  for (const suite of opt.suites) {
    const mem = memory[suite];
    if (mem) {
      console.log(`memory gate ${mem.status}: ${suite} (${mem.rounds.length} rounds)${mem.failures.length ? ` ${mem.failures.join("; ")}` : ""}`);
      if (mem.status === "FAIL") exitCode = 1;
    }
    const lt = longTasks[suite];
    if (lt) {
      for (const w of lt.warnings ?? []) console.warn(`longtask WARN (${suite}): ${w}`);
      console.log(`longtask gate ${lt.status}: ${suite} (long tasks >50ms ${lt.total ?? 0}, max ${lt.maxMs ?? 0} ms)${lt.failures.length ? ` ${lt.failures.join("; ")}` : ""}`);
      if (lt.status === "FAIL") exitCode = 1;
    }
  }
  mkdirSync(opt.outDir, { recursive: true });
  const reportPath = join(opt.outDir, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ...report, ...(gate ? { gate } : {}) }, null, 2));
  if (opt.writeBaseline) {
    const baselinePath = resolve(opt.writeBaseline);
    const existing = existsSync(baselinePath) ? loadBaseline(baselinePath) : undefined;
    const merged = mergeBaseline(existing, { ...report, metrics, memory, longTasks });
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, JSON.stringify(merged, null, 2));
    console.log(`baseline written: ${baselinePath} (suites: ${(merged.suites as string[]).join(",")})`);
  }
  console.log(`\ntest:perf ${exitCode === 0 ? "PASS" : "FAIL"}: suites ${opt.suites.join(",")}, runs ${requestedRuns}${opt.quick ? " (quick)" : ""}${gate ? `, baseline gate ${gate.status}` : ""}, metrics ${Object.keys(metrics).length}`);
  console.log(`report: ${reportPath}`);
  return exitCode;
}

async function mainEntry(): Promise<number> {
  const argv = process.argv.slice(2);
  if (hasFlag(argv, "worker")) {
    const worker = argValue(argv, "worker");
    if (worker !== "a") {
      console.error(`test:perf: unknown worker: ${String(worker)}`);
      return 2;
    }
    const opt = parseSuiteAOptions(argv);
    return runSuiteA(opt);
  }
  return dispatcherMain(argv);
}

if (isMain) {
  mainEntry().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(2);
    },
  );
}
