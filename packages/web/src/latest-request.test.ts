// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { createLatestRequest, LatestRequest } from "./latest-request.ts";

describe("LatestRequest", () => {
  it("keeps the newest sequence per key and drops older handles", () => {
    const latest = new LatestRequest();
    const a1 = latest.begin("a");
    const b1 = latest.begin("b");
    const a2 = latest.begin("a");
    expect(a1.isCurrent()).toBe(false);
    expect(a2.isCurrent()).toBe(true);
    expect(b1.isCurrent()).toBe(true);
    expect(a1.seq).toBeLessThan(a2.seq);
    expect(latest.isLatest("a", a2.seq)).toBe(true);
    expect(latest.isLatest("a", a1.seq)).toBe(false);
    expect(latest.isLatest("b", b1.seq)).toBe(true);
    expect(latest.isLatest("missing", 1)).toBe(false);
  });

  it("aborts the previous request's signal when the same key starts again, leaving other keys alone", () => {
    const latest = createLatestRequest();
    const a1 = latest.begin("a");
    const b1 = latest.begin("b");
    expect(a1.signal.aborted).toBe(false);
    expect(b1.signal.aborted).toBe(false);
    const a2 = latest.begin("a");
    expect(a1.signal.aborted).toBe(true);
    expect(a2.signal.aborted).toBe(false);
    expect(b1.signal.aborted).toBe(false);
  });

  it("cancel invalidates one key, reset invalidates every key", () => {
    const latest = new LatestRequest();
    const a = latest.begin("a");
    const b = latest.begin("b");
    latest.cancel("a");
    expect(a.isCurrent()).toBe(false);
    expect(a.signal.aborted).toBe(true);
    expect(latest.current("a")).toBeUndefined();
    expect(b.isCurrent()).toBe(true);
    latest.reset();
    expect(b.isCurrent()).toBe(false);
    expect(b.signal.aborted).toBe(true);
    expect(latest.current("b")).toBeUndefined();
  });

  it("records a begin measure for each begin and none for cancel/reset/edges", () => {
    performance.clearMarks();
    performance.clearMeasures();
    const latest = new LatestRequest();
    const a = latest.begin("a");
    latest.isLatest("a", a.seq);
    latest.current("a");
    const begin = () => performance.getEntriesByName("agent-deck:latest-request:begin", "measure");
    expect(begin()).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:latest-request:begin-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:latest-request:begin-end")).toHaveLength(1);
    expect(begin()[0]!.duration).toBeGreaterThanOrEqual(0);

    latest.cancel("a");
    latest.reset();
    expect(begin()).toHaveLength(1);
    latest.begin("b");
    expect(begin()).toHaveLength(2);
    for (const entry of begin()) expect(entry.duration).toBeGreaterThanOrEqual(0);
  });
});
