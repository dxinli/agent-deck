// @module-tag user-visible
// @module-tag regression
import { describe, expect, it } from "vitest";
import {
  attachModeOf,
  lifecycleOf,
  outwardStateOf,
  phaseFromPersistedState,
  transitionLifecycle,
  type LifecycleEvent,
  type LifecyclePhase,
} from "../../src/tui-session/lifecycle.ts";

// The TUI Session lifecycle phase module (ADR-0051 §2, ADR-0054 D1): the fixed outward state mapping (only
// "running" | "exited" ever reaches tui.state / session.list), the one attach decision shared by list and attach, and
// pure transitions whose illegal moves are no-ops. exitPending is the existing <=5 s grace after SessionEnd: the row
// already reads "exited", an attach may fetch one final snapshot, but it never subscribes to a live stream.

const PHASES: LifecyclePhase[] = ["starting", "running", "exitPending", "exited", "removing"];

describe("lifecycle phase mapping", () => {
  it.each([
    ["starting", "running", "live"],
    ["running", "running", "live"],
    ["exitPending", "exited", "snapshot"],
    ["exited", "exited", "reject"],
    ["removing", "exited", "reject"],
  ] as [LifecyclePhase, "running" | "exited", "live" | "snapshot" | "reject"][])("%s maps outward to %s and attach to %s", (phase, state, attach) => {
    expect(lifecycleOf(phase)).toEqual({ state, attach });
    expect(outwardStateOf(phase)).toBe(state);
    expect(attachModeOf(phase)).toBe(attach);
  });

  it("restores persisted rows into starting (running) or exited", () => {
    expect(phaseFromPersistedState("running")).toBe("starting");
    expect(phaseFromPersistedState("exited")).toBe("exited");
  });
});

describe("lifecycle transitions", () => {
  it.each([
    ["starting", { type: "runtimeStarted" }, "running"],
    ["running", { type: "runtimeStarted" }, "running"],
    ["starting", { type: "hookExit" }, "exitPending"],
    ["running", { type: "hookExit" }, "exitPending"],
    ["starting", { type: "finalizeExit" }, "exited"],
    ["running", { type: "finalizeExit" }, "exited"],
    ["exitPending", { type: "finalizeExit" }, "exited"],
    ["removing", { type: "finalizeExit" }, "exited"],
    ["exited", { type: "finalizeExit" }, "exited"],
    ["exited", { type: "restart" }, "starting"],
    ["exitPending", { type: "restart" }, "starting"],
    ["starting", { type: "restart" }, "starting"],
    ["starting", { type: "remove" }, "removing"],
    ["running", { type: "remove" }, "removing"],
    ["exitPending", { type: "remove" }, "removing"],
    ["exited", { type: "remove" }, "removing"],
  ] as [LifecyclePhase, LifecycleEvent, LifecyclePhase][])("%s + %j -> %s", (phase, event, next) => {
    expect(transitionLifecycle(phase, event)).toBe(next);
  });

  it("illegal transitions are no-ops and never resurrect an exited/removing session", () => {
    const events: LifecycleEvent[] = [{ type: "runtimeStarted" }, { type: "hookExit" }, { type: "restart" }, { type: "remove" }, { type: "finalizeExit" }];
    expect(transitionLifecycle("exited", { type: "runtimeStarted" })).toBe("exited");
    expect(transitionLifecycle("exitPending", { type: "runtimeStarted" })).toBe("exitPending");
    expect(transitionLifecycle("removing", { type: "runtimeStarted" })).toBe("removing");
    expect(transitionLifecycle("exited", { type: "hookExit" })).toBe("exited");
    expect(transitionLifecycle("removing", { type: "hookExit" })).toBe("removing");
    expect(transitionLifecycle("running", { type: "restart" })).toBe("running");
    expect(transitionLifecycle("removing", { type: "restart" })).toBe("removing");
    expect(transitionLifecycle("removing", { type: "remove" })).toBe("removing");
    for (const phase of PHASES) for (const event of events) expect(PHASES).toContain(transitionLifecycle(phase, event));
  });

  it("exitPending is the 5 s grace: outward exited but snapshot-only attach", () => {
    const grace = transitionLifecycle(transitionLifecycle("running", { type: "hookExit" }), { type: "finalizeExit" });
    expect(grace).toBe("exited");
    expect(outwardStateOf("exitPending")).toBe("exited");
    expect(attachModeOf("exitPending")).toBe("snapshot");
    expect(lifecycleOf("exitPending").attach).not.toBe("live");
  });
});
