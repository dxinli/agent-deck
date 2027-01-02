// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { createAttachSubscriptions, createHeldWindow } from "../../src/tui-session/attach-subscriptions.ts";

type Res = { detach?: () => void };

describe("attach subscription ledger", () => {
  it("issues a strictly increasing attachSeq per (owner, sessionId) and marks the previous claim stale", () => {
    const ledger = createAttachSubscriptions<Res>();
    const ownerA = {};
    const ownerB = {};
    const rt = {};
    const first = ledger.begin(ownerA, "s1", rt);
    expect(first.claim.seq).toBe(1);
    expect(first.previous).toBeUndefined();
    expect(ledger.isCurrent(first.claim)).toBe(true);

    const second = ledger.begin(ownerA, "s1", rt);
    expect(second.claim.seq).toBeGreaterThan(first.claim.seq);
    expect(second.previous).toBe(first.claim);
    expect(first.claim.state).toBe("stale");
    expect(ledger.isCurrent(first.claim)).toBe(false);
    expect(ledger.isCurrent(second.claim)).toBe(true);
    expect(ledger.current(ownerA, "s1")).toBe(second.claim);

    // Other sessions and other owners are independent keys.
    const otherSession = ledger.begin(ownerA, "s2", rt);
    expect(ledger.isCurrent(otherSession.claim)).toBe(true);
    expect(ledger.isCurrent(second.claim)).toBe(true);
    const otherOwner = ledger.begin(ownerB, "s1", rt);
    expect(ledger.isCurrent(otherOwner.claim)).toBe(true);
    expect(ledger.current(ownerA, "s1")).toBe(second.claim);
    expect(ledger.current(ownerB, "s1")).toBe(otherOwner.claim);
    expect(ledger.size()).toBe(3);
  });

  it("binds a resource once and commits only the current pending claim", () => {
    const ledger = createAttachSubscriptions<Res>();
    const owner = {};
    const rt = {};
    const first = ledger.begin(owner, "s1", rt).claim;
    const firstRes: Res = { detach: () => {} };
    ledger.bind(first, firstRes);
    expect(first.resource).toBe(firstRes);

    // A newer attach invalidates the pending one before it wakes up.
    const second = ledger.begin(owner, "s1", rt);
    expect(second.previous).toBe(first);
    expect(ledger.commit(first)).toEqual({ kind: "stale" });
    expect(first.state).toBe("stale");

    const secondRes: Res = { detach: () => {} };
    ledger.bind(second.claim, secondRes);
    const decision = ledger.commit(second.claim);
    expect(decision).toEqual({ kind: "commit", subscription: second.claim });
    expect(second.claim.state).toBe("live");
    expect(ledger.isCurrent(second.claim)).toBe(true);
    // A committed or stale claim is never committed a second time.
    expect(ledger.commit(second.claim)).toEqual({ kind: "stale" });
    expect(ledger.commit(first)).toEqual({ kind: "stale" });
  });

  it("release removes only the calling claim and never the newer replacement", () => {
    const ledger = createAttachSubscriptions<Res>();
    const owner = {};
    const rt = {};
    const stale = ledger.begin(owner, "s1", rt).claim;
    const current = ledger.begin(owner, "s1", rt).claim;
    expect(ledger.release(stale)).toBe(false);
    expect(ledger.current(owner, "s1")).toBe(current);
    expect(ledger.isCurrent(current)).toBe(true);
    expect(ledger.release(current)).toBe(true);
    expect(ledger.current(owner, "s1")).toBeUndefined();
    expect(ledger.isCurrent(current)).toBe(false);
    // Sequence numbers stay monotonic for the key after a release.
    const next = ledger.begin(owner, "s1", rt).claim;
    expect(next.seq).toBeGreaterThan(current.seq);
  });

  it("cancel, cancelAllForSession, cancelAllForOwner and clear return every detached subscription", () => {
    const ledger = createAttachSubscriptions<Res>();
    const ownerA = {};
    const ownerB = {};
    const rt = {};
    const a1 = ledger.begin(ownerA, "s1", rt).claim;
    const a2 = ledger.begin(ownerA, "s2", rt).claim;
    const b1 = ledger.begin(ownerB, "s1", rt).claim;
    ledger.commit(a1);
    ledger.commit(a2);
    ledger.commit(b1);

    expect(ledger.cancel(ownerA, "s1")).toBe(a1);
    expect(a1.state).toBe("stale");
    expect(ledger.current(ownerA, "s1")).toBeUndefined();
    expect(ledger.cancel(ownerA, "s1")).toBeUndefined();

    // One session's cleanup drops its claims for every owner, leaving other sessions untouched.
    expect(ledger.cancelAllForSession("s1")).toEqual([b1]);
    expect(b1.state).toBe("stale");
    expect(ledger.current(ownerB, "s1")).toBeUndefined();
    expect(ledger.current(ownerA, "s2")).toBe(a2);

    const c1 = ledger.begin(ownerA, "s3", rt).claim;
    const d1 = ledger.begin(ownerB, "s3", rt).claim;
    expect(ledger.cancelAllForOwner(ownerA)).toEqual(expect.arrayContaining([a2, c1]));
    expect(ledger.current(ownerB, "s3")).toBe(d1);
    expect(ledger.size()).toBe(1);

    const e1 = ledger.begin(ownerB, "s4", rt).claim;
    expect(ledger.clear()).toEqual(expect.arrayContaining([d1, e1]));
    expect(ledger.size()).toBe(0);
    expect(ledger.current(ownerB, "s3")).toBeUndefined();
  });
});

describe("held byte window ledger", () => {
  it("holds output and resize frames in order and drains within its byte budget", () => {
    const held = createHeldWindow(100);
    expect(held.maxBytes).toBe(100);
    expect(held.addOutput("aGVsbG8=", 5)).toBe(true);
    expect(held.addResize(100, 40)).toBe(true);
    expect(held.addOutput("d29ybGQ=", 5)).toBe(true);
    expect(held.overflowed).toBe(false);
    expect(held.drain()).toEqual([
      { kind: "output", data: "aGVsbG8=", bytes: 5 },
      { kind: "resize", cols: 100, rows: 40 },
      { kind: "output", data: "d29ybGQ=", bytes: 5 },
    ]);
    expect(held.bytes).toBe(0);
    expect(held.length).toBe(0);
  });

  it("stops accepting frames at the 4 MiB byte boundary, latches overflow, and clear resets it", () => {
    const max = 4 * 1024 * 1024;
    const held = createHeldWindow();
    expect(held.maxBytes).toBe(max);
    expect(held.addOutput("x", max - 1)).toBe(true);
    expect(held.addOutput("y", 1)).toBe(true);
    expect(held.bytes).toBe(max);
    expect(held.overflowed).toBe(false);
    // One more byte exceeds the budget: the frame is refused and the window latches overflow (the manager suspends and resets).
    expect(held.addOutput("z", 1)).toBe(false);
    expect(held.overflowed).toBe(true);
    expect(held.addOutput("w", 1)).toBe(false);
    expect(held.addResize(80, 24)).toBe(false);
    expect(held.bytes).toBe(max);
    expect(held.length).toBe(2);
    // Draining the accepted frames keeps the latch; clear drops everything and resets it.
    expect(held.drain()).toHaveLength(2);
    expect(held.bytes).toBe(0);
    expect(held.overflowed).toBe(true);
    expect(held.addOutput("x", 1)).toBe(false);
    held.clear();
    expect(held.overflowed).toBe(false);
    expect(held.bytes).toBe(0);
    expect(held.length).toBe(0);
    expect(held.addOutput("x", 1)).toBe(true);
    expect(held.drain()).toEqual([{ kind: "output", data: "x", bytes: 1 }]);
  });

  it("counts default output bytes from the base64 string and resize frames toward the budget", () => {
    const tiny = createHeldWindow(1);
    expect(tiny.addResize(80, 24)).toBe(false);
    expect(tiny.overflowed).toBe(true);
    const exact = createHeldWindow(7);
    expect(exact.addOutput("YQ==")).toBe(true); // 4 UTF-8 bytes of base64
    expect(exact.addOutput("YWI=")).toBe(false); // 4 more would exceed 7
    expect(exact.overflowed).toBe(true);
    expect(exact.drain()).toEqual([{ kind: "output", data: "YQ==", bytes: 4 }]);
  });
});
