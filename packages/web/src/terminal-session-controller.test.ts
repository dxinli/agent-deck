// @module-tag user-visible
import { describe, expect, it } from "vitest";
import {
  createTerminalSessionController,
  createTerminalTicker,
  sharedTerminalTicker,
  type TerminalSessionInputs,
} from "./terminal-session-controller.ts";

const mountInputs = (over: Partial<TerminalSessionInputs> = {}): Partial<TerminalSessionInputs> => ({
  status: "connected",
  connectionEpoch: 1,
  enabled: true,
  sessionState: "running",
  attached: true,
  reattachTick: 0,
  ...over,
});

/** A controller after the initial connected mount: attach seq 1 is in flight. */
const mounted = () => {
  const c = createTerminalSessionController();
  const effects = c.send({ type: "sync", inputs: mountInputs() });
  expect(effects).toEqual([{ type: "attach", seq: 1 }]);
  return c;
};

/** A controller on the live screen: the attach result's snapshot has been written. */
const live = () => {
  const c = mounted();
  expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "snap", cols: 80, rows: 24 } })).toEqual([
    { type: "resetTerminal", replaySeq: 1 },
    { type: "writeSnapshot", replaySeq: 1, snapshot: { data: "snap", cols: 80, rows: 24 } },
  ]);
  expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([{ type: "replayComplete", replaySeq: 1 }]);
  expect(c.state.phase).toBe("live");
  return c;
};

it("attaches once on a connected mount and ignores an unchanged sync", () => {
  const c = createTerminalSessionController();
  expect(c.state.phase).toBe("idle");
  expect(c.send({ type: "sync", inputs: mountInputs() })).toEqual([{ type: "attach", seq: 1 }]);
  expect(c.state.phase).toBe("attaching");
  expect(c.send({ type: "sync", inputs: mountInputs() })).toEqual([]);
  expect(c.state.attachSeq).toBe(1);
});

it("a socket status drop disconnects and reconnect attaches once more; old results are dropped", () => {
  const c = mounted();
  expect(c.send({ type: "status", status: "reconnecting" })).toEqual([]);
  expect(c.state.phase).toBe("disconnected");
  // The old attach reply arriving while disconnected is not applied.
  expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "old" } })).toEqual([]);
  expect(c.state.phase).toBe("disconnected");
  expect(c.send({ type: "status", status: "connected" })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  // Repeating the same connected status is not a new trigger.
  expect(c.send({ type: "status", status: "connected" })).toEqual([]);
});

it("a connectionEpoch change on a live screen re-attaches once, separately from status", () => {
  const c = live();
  expect(c.send({ type: "sync", inputs: { connectionEpoch: 2 } })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  expect(c.send({ type: "sync", inputs: { connectionEpoch: 2 } })).toEqual([]);
  // An epoch bump while disconnected waits for the socket: the connect itself is the one attach trigger.
  c.send({ type: "status", status: "reconnecting" });
  expect(c.send({ type: "sync", inputs: { connectionEpoch: 3 } })).toEqual([]);
  expect(c.send({ type: "sync", inputs: { status: "connected", connectionEpoch: 3 } })).toEqual([{ type: "attach", seq: 3 }]);
});

it("exited round-trip attaches nothing while exited, attaches once on restart, and ignores non-exit state changes", () => {
  const c = createTerminalSessionController();
  expect(c.send({ type: "sync", inputs: mountInputs({ enabled: false, sessionState: "exited", attached: false }) })).toEqual([]);
  expect(c.state.phase).toBe("idle");
  expect(c.send({ type: "sync", inputs: { enabled: true, sessionState: "idle" } })).toEqual([{ type: "attach", seq: 1 }]);
  c.send({ type: "attachResult", seq: 1, snapshot: { data: "s" } });
  c.send({ type: "snapshotWritten", replaySeq: 1 });
  expect(c.send({ type: "sessionState", state: "running" })).toEqual([]);
  expect(c.send({ type: "sessionState", state: "exited" })).toEqual([]);
  expect(c.state.phase).toBe("idle");
  expect(c.send({ type: "sessionState", state: "idle" })).toEqual([{ type: "attach", seq: 2 }]);
});

it("enabled false leaves the live phase without attaching and enabled true starts one fresh attach", () => {
  const c = live();
  expect(c.send({ type: "enabled", enabled: false })).toEqual([]);
  expect(c.state.phase).toBe("idle");
  expect(c.send({ type: "enabled", enabled: true })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.send({ type: "enabled", enabled: true })).toEqual([]);
});

it("late attach results and stale failures from an older sequence have no effect", () => {
  const c = mounted();
  // A newer trigger supersedes the in-flight attach.
  expect(c.send({ type: "sync", inputs: { connectionEpoch: 2 } })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "old" } })).toEqual([]);
  expect(c.send({ type: "attachFailed", seq: 1 })).toEqual([]);
  expect(c.state.phase).toBe("attaching");
  expect(c.state.attachSeq).toBe(2);
  // The current result is accepted and replayed; its duplicate later does nothing.
  expect(c.send({ type: "attachResult", seq: 2, snapshot: { data: "new" } })).toHaveLength(2);
  expect(c.send({ type: "attachResult", seq: 2, snapshot: { data: "again" } })).toEqual([]);
  expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "late" } })).toEqual([]);
});

it("snapshot write must finish before live; a stale or duplicate snapshotWritten adds no recovery effect", () => {
  const c = mounted();
  const result = c.send({ type: "attachResult", seq: 1, snapshot: { data: "snap", cols: 120, rows: 40 } });
  expect(result).toEqual([
    { type: "resetTerminal", replaySeq: 1 },
    { type: "writeSnapshot", replaySeq: 1, snapshot: { data: "snap", cols: 120, rows: 40 } },
  ]);
  expect(c.state.phase).toBe("replaying");
  expect(c.send({ type: "snapshotWritten", replaySeq: 0 })).toEqual([]);
  expect(c.state.phase).toBe("replaying");
  expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([{ type: "replayComplete", replaySeq: 1 }]);
  expect(c.state.phase).toBe("live");
  expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([]);
});

it("a stale replay callback after a newer replay does not finish the new snapshot", () => {
  const c = mounted();
  c.send({ type: "attachResult", seq: 1, snapshot: { data: "old" } });
  expect(c.state.phase).toBe("replaying");
  // Reconnect starts a newer attach while the old snapshot is still being written.
  expect(c.send({ type: "sync", inputs: { connectionEpoch: 2 } })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  const newer = c.send({ type: "attachResult", seq: 2, snapshot: { data: "new" } });
  expect(newer).toEqual([
    { type: "resetTerminal", replaySeq: 2 },
    { type: "writeSnapshot", replaySeq: 2, snapshot: { data: "new" } },
  ]);
  // The old write callback arrives late: it must not take the new replay live.
  expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([]);
  expect(c.state.phase).toBe("replaying");
  expect(c.send({ type: "snapshotWritten", replaySeq: 2 })).toEqual([{ type: "replayComplete", replaySeq: 2 }]);
  expect(c.state.phase).toBe("live");
});

it("snapshot write racing dispose drops the late callback and detaches exactly once", () => {
  const c = mounted();
  c.send({ type: "attachResult", seq: 1, snapshot: { data: "snap" } });
  expect(c.send({ type: "dispose" })).toEqual([{ type: "detach" }]);
  expect(c.state.phase).toBe("disposed");
  expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([]);
  expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "late" } })).toEqual([]);
  expect(c.send({ type: "sync", inputs: mountInputs({ connectionEpoch: 9 }) })).toEqual([]);
  expect(c.send({ type: "retry" })).toEqual([]);
  expect(c.send({ type: "dispose" })).toEqual([]);
  expect(c.state.phase).toBe("disposed");
});

it("an attach failure enters backingOff, waits for a trigger, and manual retry/reset starts one fresh attach", () => {
  const c = mounted();
  expect(c.send({ type: "attachFailed", seq: 1 })).toEqual([]);
  expect(c.state.phase).toBe("backingOff");
  // Repeating the same inputs does not spin retries.
  expect(c.send({ type: "sync", inputs: mountInputs() })).toEqual([]);
  expect(c.state.phase).toBe("backingOff");
  // A stale failure from the old attempt cannot knock a newer attach down.
  expect(c.send({ type: "retry" })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  expect(c.send({ type: "attachFailed", seq: 1 })).toEqual([]);
  expect(c.state.phase).toBe("attaching");
  expect(c.send({ type: "attachFailed", seq: 2 })).toEqual([]);
  expect(c.state.phase).toBe("backingOff");
  // The reset event (slow-listener recovery, ticket 226) uses the same single attach path.
  expect(c.send({ type: "reset" })).toEqual([{ type: "attach", seq: 3 }]);
  expect(c.state.phase).toBe("attaching");
  expect(c.send({ type: "attachFailed", seq: 3 })).toEqual([]);
  // A reconnect signal from backingOff attaches again without a manual retry.
  expect(c.send({ type: "status", status: "reconnecting" })).toEqual([]);
  expect(c.state.phase).toBe("disconnected");
  expect(c.send({ type: "status", status: "connected" })).toEqual([{ type: "attach", seq: 4 }]);
});

it("a manual retry from a live screen re-attaches once through the same path", () => {
  const c = live();
  expect(c.send({ type: "retry" })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  expect(c.send({ type: "retry" })).toEqual([{ type: "attach", seq: 3 }]);
});

it("a reset event on a live screen re-attaches once through the same snapshot replay path and drops stale replies", () => {
  const c = live();
  expect(c.send({ type: "reset" })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  // The old live frame's reply (or any stale result) cannot be applied after the reset triggered a new attach.
  expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "old" } })).toEqual([]);
  expect(c.send({ type: "attachResult", seq: 2, snapshot: { data: "fresh", cols: 80, rows: 24 } })).toEqual([
    { type: "resetTerminal", replaySeq: 2 },
    { type: "writeSnapshot", replaySeq: 2, snapshot: { data: "fresh", cols: 80, rows: 24 } },
  ]);
  expect(c.send({ type: "snapshotWritten", replaySeq: 2 })).toEqual([{ type: "replayComplete", replaySeq: 2 }]);
  expect(c.state.phase).toBe("live");
  // An exited session does not attach on reset.
  c.send({ type: "sessionState", state: "exited" });
  expect(c.send({ type: "reset" })).toEqual([]);
  expect(c.state.phase).toBe("idle");
});

it("an attached true → false fallback edge re-attaches once and does not loop", () => {
  const c = live();
  expect(c.send({ type: "attached", attached: false })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.state.phase).toBe("attaching");
  // The same persistent attached: false is not a new edge.
  expect(c.send({ type: "attached", attached: false })).toEqual([]);
  expect(c.send({ type: "sync", inputs: { attached: false } })).toEqual([]);
});

it("an exited state clears the attached fallback edge, so an attached frame during exit does not arm it", () => {
  const c = mounted();
  expect(c.send({ type: "sessionState", state: "exited" })).toEqual([]);
  expect(c.send({ type: "attached", attached: true })).toEqual([]);
  expect(c.send({ type: "sync", inputs: { enabled: true, sessionState: "idle", attached: true } })).toEqual([
    { type: "attach", seq: 2 },
  ]);
  expect(c.send({ type: "attached", attached: false })).toEqual([{ type: "attach", seq: 3 }]);
});

it("a reattachTick bump (shell terminal retry) triggers one attach and then settles", () => {
  const c = live();
  expect(c.send({ type: "sync", inputs: { reattachTick: 1 } })).toEqual([{ type: "attach", seq: 2 }]);
  expect(c.send({ type: "sync", inputs: { reattachTick: 1 } })).toEqual([]);
});

it("a combined sync applies multiple signal changes as a single attach", () => {
  const c = createTerminalSessionController();
  c.send({ type: "sync", inputs: mountInputs({ enabled: false, sessionState: "exited", attached: false }) });
  expect(c.send({ type: "sync", inputs: mountInputs({ enabled: true, sessionState: "idle", connectionEpoch: 2 }) })).toEqual([
    { type: "attach", seq: 1 },
  ]);
});

describe("shared terminal watchdog/focus ticker", () => {
  type Job = { fn: () => void; ms: number; cleared: boolean };
  const setup = () => {
    const jobs: Job[] = [];
    let focused = true;
    let wake: (() => void) | undefined;
    let wakeUnsubscribed = 0;
    const hub = createTerminalTicker({
      intervalMs: 500,
      schedule: (fn, ms) => {
        const job: Job = { fn, ms, cleared: false };
        jobs.push(job);
        return job;
      },
      clear: (handle) => {
        (handle as Job).cleared = true;
      },
      hasFocus: () => focused,
      subscribeWake: (fn) => {
        wake = fn;
        return () => {
          wake = undefined;
          wakeUnsubscribed++;
        };
      },
    });
    return {
      hub,
      jobs,
      setFocused: (v: boolean) => (focused = v),
      wake: () => wake?.(),
      wakeUnsubscribed: () => wakeUnsubscribed,
    };
  };

  it("shares one interval across subscribers and stops it when the last unsubscribes", () => {
    const { hub, jobs, wake, wakeUnsubscribed } = setup();
    const ticks: string[] = [];
    const wakes: string[] = [];
    const off1 = hub.subscribe({ visible: () => true, onTick: () => ticks.push("1"), onWake: () => wakes.push("1") });
    const off2 = hub.subscribe({ visible: () => true, onTick: () => ticks.push("2"), onWake: () => wakes.push("2") });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.ms).toBe(500);
    jobs[0]!.fn();
    expect(ticks).toEqual(["1", "2"]);
    wake();
    expect(wakes).toEqual(["1", "2"]);
    off1();
    expect(jobs[0]!.cleared).toBe(false);
    off1(); // duplicate unsubscribe is a no-op
    jobs[0]!.fn();
    expect(ticks).toEqual(["1", "2", "2"]);
    off2();
    expect(jobs[0]!.cleared).toBe(true);
    expect(wakeUnsubscribed()).toBe(1);
    // A later subscriber starts a fresh interval and wake hook.
    const off3 = hub.subscribe({ visible: () => true, onTick: () => ticks.push("3"), onWake: () => wakes.push("3") });
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.cleared).toBe(false);
    off3();
    expect(jobs[1]!.cleared).toBe(true);
  });

  it("skips hidden subscribers and only runs the watchdog tick while the window has focus", () => {
    const { hub, jobs, setFocused, wake } = setup();
    let visible1 = true;
    const ticks: string[] = [];
    const wakes: string[] = [];
    const off1 = hub.subscribe({ visible: () => visible1, onTick: () => ticks.push("1"), onWake: () => wakes.push("1") });
    const off2 = hub.subscribe({ visible: () => true, onTick: () => ticks.push("2"), onWake: () => wakes.push("2") });
    setFocused(false);
    jobs[0]!.fn();
    expect(ticks).toEqual([]);
    expect(wakes).toEqual([]);
    setFocused(true);
    visible1 = false;
    jobs[0]!.fn();
    expect(ticks).toEqual(["2"]);
    wake();
    expect(wakes).toEqual(["2"]);
    visible1 = true;
    wake();
    expect(wakes).toEqual(["2", "1", "2"]);
    off1();
    off2();
  });

  it("sharedTerminalTicker is a process-wide singleton", () => {
    expect(sharedTerminalTicker()).toBe(sharedTerminalTicker());
  });
});

describe("User Timing instrumentation", () => {
  it("records attach/replay marks and measures and skips stale events", () => {
    performance.clearMarks();
    performance.clearMeasures();
    const c = createTerminalSessionController();
    // Stale/edge events before any attach emit no timing entries.
    expect(c.send({ type: "attachResult", seq: 99, snapshot: { data: "x" } })).toEqual([]);
    expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([]);
    expect(performance.getEntriesByName("agent-deck:terminal:attach", "measure")).toHaveLength(0);
    expect(performance.getEntriesByName("agent-deck:terminal:replay", "measure")).toHaveLength(0);

    expect(c.send({ type: "sync", inputs: mountInputs() })).toEqual([{ type: "attach", seq: 1 }]);
    expect(performance.getEntriesByName("agent-deck:terminal:attach-request")).toHaveLength(1);
    // A stale attach result is dropped without marking result or measuring attach.
    expect(c.send({ type: "attachResult", seq: 9, snapshot: { data: "old" } })).toEqual([]);
    expect(performance.getEntriesByName("agent-deck:terminal:attach-result")).toHaveLength(0);
    expect(performance.getEntriesByName("agent-deck:terminal:attach", "measure")).toHaveLength(0);

    expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "snap" } })).toHaveLength(2);
    expect(performance.getEntriesByName("agent-deck:terminal:attach-result")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:terminal:replay-start")).toHaveLength(1);
    const attach = performance.getEntriesByName("agent-deck:terminal:attach", "measure");
    expect(attach).toHaveLength(1);
    expect(attach[0]!.duration).toBeGreaterThanOrEqual(0);

    // A stale replay callback does not complete or measure the replay.
    expect(c.send({ type: "snapshotWritten", replaySeq: 42 })).toEqual([]);
    expect(performance.getEntriesByName("agent-deck:terminal:replay-complete")).toHaveLength(0);
    expect(performance.getEntriesByName("agent-deck:terminal:replay", "measure")).toHaveLength(0);

    expect(c.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([{ type: "replayComplete", replaySeq: 1 }]);
    expect(performance.getEntriesByName("agent-deck:terminal:replay-complete")).toHaveLength(1);
    const replay = performance.getEntriesByName("agent-deck:terminal:replay", "measure");
    expect(replay).toHaveLength(1);
    expect(replay[0]!.duration).toBeGreaterThanOrEqual(0);

    // A duplicate late result after live adds nothing.
    expect(c.send({ type: "attachResult", seq: 1, snapshot: { data: "dup" } })).toEqual([]);
    expect(performance.getEntriesByName("agent-deck:terminal:attach-result")).toHaveLength(1);

    // Dispose during replay drops the late callback and records no replay completion.
    performance.clearMarks();
    performance.clearMeasures();
    const disposed = mounted();
    disposed.send({ type: "attachResult", seq: 1, snapshot: { data: "s" } });
    expect(disposed.send({ type: "dispose" })).toEqual([{ type: "detach" }]);
    expect(disposed.send({ type: "snapshotWritten", replaySeq: 1 })).toEqual([]);
    expect(performance.getEntriesByName("agent-deck:terminal:replay-complete")).toHaveLength(0);
    expect(performance.getEntriesByName("agent-deck:terminal:replay", "measure")).toHaveLength(0);
  });
});
