// @module-tag contract
import { afterEach, describe, expect, it, vi } from "vitest";
import { finishTiming, markTiming } from "./user-timing.ts";

// Contract of the shared User Timing helper (ADR-0050 §8, ADR-0054 W9): standard mark/measure entries reach the
// Performance API and instrumentation failures never throw into the measured path.
describe("user-timing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    performance.clearMarks();
    performance.clearMeasures();
  });

  it("records standard marks and measures for a finished span", () => {
    const prefix = "agent-deck:test:user-timing";
    performance.clearMarks();
    performance.clearMeasures();
    markTiming(`${prefix}:start`);
    finishTiming(prefix, `${prefix}:start`, `${prefix}:end`);
    expect(performance.getEntriesByName(`${prefix}:start`, "mark")).toHaveLength(1);
    expect(performance.getEntriesByName(`${prefix}:end`, "mark")).toHaveLength(1);
    const measures = performance.getEntriesByName(prefix, "measure");
    expect(measures).toHaveLength(1);
    expect(measures[0]!.duration).toBeGreaterThanOrEqual(0);
  });

  it("is guarded when the Performance API is unavailable or rejects entries", () => {
    vi.stubGlobal("performance", undefined);
    expect(() => markTiming("agent-deck:test:missing")).not.toThrow();
    expect(() => finishTiming("agent-deck:test:missing", "start", "end")).not.toThrow();

    const mark = vi.fn(() => {
      throw new Error("mark failed");
    });
    const measure = vi.fn(() => {
      throw new Error("measure failed");
    });
    vi.stubGlobal("performance", { mark, measure });
    expect(() => markTiming("agent-deck:test:throwing")).not.toThrow();
    expect(() => finishTiming("agent-deck:test:throwing", "start", "end")).not.toThrow();
    expect(mark).toHaveBeenCalled();
    expect(measure).toHaveBeenCalled();
  });
});
