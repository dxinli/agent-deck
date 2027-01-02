// @module-tag user-visible
// @module-tag contract
import { describe, expect, it } from "vitest";
import { CONTROL_TIMEOUT_MS, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS, createSideRequestLedger, defaultTimeoutMs, sideRequestPolicy } from "../src/side-request-ledger.ts";

describe("side request timeout policy", () => {
  it.each([
    ["session.list", READ_TIMEOUT_MS],
    ["fs.read", READ_TIMEOUT_MS],
    ["fs.list", READ_TIMEOUT_MS],
    ["fs.grep", READ_TIMEOUT_MS],
    ["git.status", READ_TIMEOUT_MS],
    ["git.log", READ_TIMEOUT_MS],
    ["git.diff", READ_TIMEOUT_MS],
    ["databases.list", READ_TIMEOUT_MS],
    ["databases.connection", READ_TIMEOUT_MS],
    ["tui.transcript", READ_TIMEOUT_MS],
    ["tui.transcriptPrompts", READ_TIMEOUT_MS],
    ["tui.context", READ_TIMEOUT_MS],
    ["fs.watch", READ_TIMEOUT_MS],
  ])("read-only %s defaults to 12s", (type, expected) => {
    expect(expected).toBe(12_000);
    expect(defaultTimeoutMs(type)).toBe(expected);
    expect(sideRequestPolicy(type)).toEqual({ kind: "read", timeoutMs: expected });
  });

  it.each([
    ["fs.write", WRITE_TIMEOUT_MS],
    ["fs.upload", WRITE_TIMEOUT_MS],
    ["git.commit", WRITE_TIMEOUT_MS],
    ["git.push", WRITE_TIMEOUT_MS],
    ["mcp.toggle", WRITE_TIMEOUT_MS],
    ["plugins.setEnabled", WRITE_TIMEOUT_MS],
    ["tui.rename", WRITE_TIMEOUT_MS],
    ["tickets.update", WRITE_TIMEOUT_MS],
  ])("ordinary write %s defaults to 60s", (type, expected) => {
    expect(expected).toBe(60_000);
    expect(defaultTimeoutMs(type)).toBe(expected);
    expect(sideRequestPolicy(type)).toEqual({ kind: "write", timeoutMs: expected });
  });

  it.each(["terminal.attach", "terminal.create", "terminal.close", "tui.attach", "tui.close", "machine.terminal.attach"])("receipt-required control %s defaults to 15s", (type) => {
    expect(CONTROL_TIMEOUT_MS).toBe(15_000);
    expect(defaultTimeoutMs(type)).toBe(CONTROL_TIMEOUT_MS);
    expect(sideRequestPolicy(type)).toEqual({ kind: "control", timeoutMs: CONTROL_TIMEOUT_MS });
  });

  it.each(["terminal.input", "terminal.resize", "terminal.detach", "machine.terminal.input", "tui.detach", "push.focus"])("fire-and-forget control %s has no deadline", (type) => {
    expect(defaultTimeoutMs(type)).toBeUndefined();
    expect(sideRequestPolicy(type)).toEqual({ kind: "fire-and-forget" });
  });

  it.each(["side.start", "side.updateRemote", "plugins.install", "plugins.update", "project.clone", "project.cloneCancel", "tui.create", "tui.restart", "machine.copy"])(
    "start/install/update/progress %s keeps its existing long path (no short default)",
    (type) => {
      expect(defaultTimeoutMs(type)).toBeUndefined();
      expect(sideRequestPolicy(type).kind).toBe("long");
    },
  );

  it("an unknown forwarded type gets the ordinary write timeout", () => {
    expect(defaultTimeoutMs("future.unknown")).toBe(WRITE_TIMEOUT_MS);
  });
});

describe("side request ledger", () => {
  it("computes due batches, removes settled requests and reports the next reschedule delay", () => {
    const l = createSideRequestLedger();
    l.add("a", { side: "s1", deadline: 100, kind: "read" });
    l.add("b", { side: "s2", deadline: 250, kind: "write" });
    l.add("c", { side: "s1", deadline: 100, kind: "control" });
    expect(l.size).toBe(3);
    expect(l.nextDelay(50)).toBe(50);
    expect(l.nextDelay(300)).toBe(0);
    expect(l.due(99)).toEqual([]);
    expect(l.due(100)).toEqual([
      { reqId: "a", side: "s1", deadline: 100, kind: "read" },
      { reqId: "c", side: "s1", deadline: 100, kind: "control" },
    ]);
    const batch = l.takeDue(100);
    expect(batch.map((x) => x.reqId)).toEqual(["a", "c"]);
    expect(l.has("a")).toBe(false);
    expect(l.nextDelay(100)).toBe(150);
    expect(l.remove("b")).toBe(true);
    expect(l.nextDelay(100)).toBeUndefined();
  });

  it("computes per-side disconnect cleanup sets without touching other sides", () => {
    const l = createSideRequestLedger();
    l.add("a", { side: "s1", deadline: 100, kind: "read" });
    l.add("b", { side: "s2", deadline: 200, kind: "write" });
    l.add("c", { side: "s1", deadline: 300, kind: "control" });
    expect(l.forSide("s1").map((x) => x.reqId)).toEqual(["a", "c"]);
    expect(l.takeSide("s1").map((x) => x.reqId)).toEqual(["a", "c"]);
    expect(l.size).toBe(1);
    expect(l.has("b")).toBe(true);
    expect(l.forSide("s1")).toEqual([]);
    l.clear();
    expect(l.size).toBe(0);
    expect(l.nextDelay(0)).toBeUndefined();
  });
});
