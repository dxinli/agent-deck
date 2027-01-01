// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdLabel, createPerf, type PerfMonitor } from "../src/perf.ts";

let clock = 0;
let perfs: PerfMonitor[] = [];
const fakeEld = () => ({ enable: vi.fn(), disable: vi.fn(), reset: vi.fn(), percentile: (p: number) => (p <= 50 ? 15.6 : 15.9), max: 16 });
const make = () => {
  const eld = fakeEld();
  const p = createPerf({ now: () => clock, eld: () => eld, memory: () => ({ rss: 100e6, heapUsed: 50e6 }), elu: () => ({ utilization: 0.0001 }) });
  perfs.push(p);
  return { p, eld };
};
const tick = (ms: number) => {
  clock += ms;
  vi.advanceTimersByTime(ms);
};

beforeEach(() => {
  clock = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  perfs.forEach((p) => p.close());
  perfs = [];
  vi.useRealTimers();
});

describe("spans", () => {
  it("a session.start span that never ends closes as a timeout after 60 s, with no stall label afterwards", () => {
    const { p } = make();
    p.setEnabled(true);
    const s = p.span("session.start");
    tick(61_000);
    const r = p.report();
    expect(r.spans["session.start"]).toBeUndefined();
    expect(r.spans["session.start.timeout"]?.n).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    s.end();
    expect(p.report().spans["session.start"]).toBeUndefined();
    const q = p.span("session.open");
    tick(300);
    const stall = p.report().worst.filter((w) => w.kind === "stall").at(-1);
    expect(stall && stall.kind === "stall" && stall.spans.map((x) => x.name)).toEqual(["session.open"]);
    q.end();
  });

  it("closes every span the daemon opens at the timeout and stops the watchdog when they close", { tags: ["regression"] }, () => {
    const { p } = make();
    p.setEnabled(true);
    const used = ["side.start", "side.install", "side.spawn", "side.firstFrame", "worktree.list", "session.scan", "session.scanAll"] as const;
    const handles = used.map((name) => p.span(name));
    tick(29_999);
    const before = p.report().spans as Record<string, { n: number } | undefined>;
    for (const name of used) expect(before[`${name}.timeout`]).toBeUndefined();
    tick(1);
    const after = p.report().spans as Record<string, { n: number } | undefined>;
    for (const name of used) expect(after[`${name}.timeout`]?.n).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    handles.forEach((s) => s.end());
  });

  it("closes an unlisted span with the 30 s fallback timeout instead of leaving the watchdog running", { tags: ["regression"] }, () => {
    const { p } = make();
    p.setEnabled(true);
    const s = p.span("transcript.sync");
    expect(vi.getTimerCount()).toBe(2);
    tick(30_000);
    expect((p.report().spans as Record<string, { n: number } | undefined>)["transcript.sync.timeout"]?.n).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    s.end();
  });

  it("records the retained transcript window as a number; off records nothing and Clear drops it", () => {
    const { p } = make();
    p.setEnabled(true);
    expect(p.report().retainedBytes).toBeUndefined();
    p.retained(1234);
    expect(p.report().retainedBytes).toBe(1234);
    p.setEnabled(false);
    p.retained(9);
    expect(p.report().retainedBytes).toBe(1234);
    p.clear();
    expect(p.report().retainedBytes).toBeUndefined();
  });
});

describe("privacy", () => {
  it("report holds no path, title or id", () => {
    const { p } = make();
    p.setEnabled(true);
    const end = p.request("git.status", "/home/u/secret-project");
    const sp = p.span("session.open");
    const done = p.child({ cmd: "/home/u/secret-project/secret-tool", args: ["log", "secret.txt", "feature/secret-branch", "0a1b2c3d-1111-2222-3333-444455556666"], cwd: "/home/u/secret-project", thread: "main" });
    clock += 400;
    done(0);
    const g = p.child({ cmd: "git", args: ["log", "secret.txt", "secret-branch"], cwd: "/home/u/secret-project", thread: "worker" });
    clock += 400;
    g(0);
    // A git subcommand outside the allowlist is "other", never its name.
    const h = p.child({ cmd: "git", args: ["secret-subcommand", "secret.txt"], cwd: "/home/u/secret-project", thread: "worker" });
    clock += 400;
    h(0);
    sp.end();
    end();
    const json = JSON.stringify(p.report());
    expect(json).not.toContain("secret");
    expect(json).not.toContain("/home/");
    expect(json).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(json).toContain("git.status");
  });
});

describe("child process labels", () => {
  it("labels tmux, codex and pi by their own command names, not other", { tags: ["regression"] }, () => {
    expect(cmdLabel("/usr/bin/tmux")).toBe("tmux");
    expect(cmdLabel("C:\\tools\\codex.exe")).toBe("codex");
    expect(cmdLabel("pi")).toBe("pi");
    const { p } = make();
    p.setEnabled(true);
    for (const cmd of ["/usr/bin/tmux", "codex", "pi"] as const) {
      const done = p.child({ cmd, args: [], thread: "main" });
      clock += 1;
      done(0);
    }
    const children = p.report().children;
    expect(children.tmux?.n).toBe(1);
    expect(children.codex?.n).toBe(1);
    expect(children.pi?.n).toBe(1);
    expect(children.other).toBeUndefined();
  });
});

describe("queue and client marks", () => {
  it("client keeps the known marks with valid values only; off records nothing", () => {
    const { p } = make();
    p.client({ "firstSend.sent": 5 });
    expect(p.report().client).toEqual({});
    p.setEnabled(true);
    p.client({ "firstSend.sent": 5, "firstSend.info": 70, "firstSend.taken": -1, "firstSend.tab": Number.NaN, "my.secret": 1, "firstSend.nope": 2 });
    p.client({ "firstSend.sent": 600_001, "firstSend.info": "9" });
    const c = p.report().client!;
    expect(Object.keys(c).sort()).toEqual(["firstSend.info", "firstSend.sent"]);
    expect(c["firstSend.sent"]!.n).toBe(1);
    expect(c["firstSend.info"]!.n).toBe(1);
  });
});
