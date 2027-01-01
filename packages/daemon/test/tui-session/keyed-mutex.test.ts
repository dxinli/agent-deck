// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { cliKey, createKeyedMutex, isKeyedMutexKey, tuiKey, type KeyedMutexKey } from "../../src/tui-session/keyed-mutex.ts";

// ADR-0051 §3 / ADR-0054 D2: the single per-key mutex coordinator replacing the mixed creating/deleting/inFlight sets.
// Keys are always namespaced: a TUI session instance is `tui:<sessionId>`, a CLI conversation is `cli:<cliSessionId>`.

const deferred = () => {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe("namespaced keys", { tags: ["contract"] }, () => {
  it("builds namespaced keys and refuses unprefixed or empty keys", () => {
    expect(tuiKey("session-1")).toBe("tui:session-1");
    expect(cliKey("conversation-1")).toBe("cli:conversation-1");
    expect(isKeyedMutexKey("tui:session-1")).toBe(true);
    expect(isKeyedMutexKey("cli:conversation-1")).toBe(true);
    expect(isKeyedMutexKey("session-1")).toBe(false);
    expect(isKeyedMutexKey("tui:")).toBe(false);
    expect(isKeyedMutexKey("other:x")).toBe(false);
    expect(() => tuiKey("")).toThrow();
    expect(() => cliKey("")).toThrow();

    const mutex = createKeyedMutex();
    expect(() => mutex.run("session-1" as KeyedMutexKey, () => 1)).toThrow();
    expect(() => mutex.tryAcquire("cli:" as KeyedMutexKey)).toThrow();
  });

  it("keeps tui:<id> and cli:<id> independent even when the raw id strings are equal", async () => {
    const mutex = createKeyedMutex();
    const gate = deferred();
    const events: string[] = [];
    const tui = mutex.run(tuiKey("same-id"), async () => {
      events.push("tui:start");
      await gate.promise;
      events.push("tui:end");
    });
    const cli = mutex.run(cliKey("same-id"), () => {
      events.push("cli:run");
    });
    await cli;
    // The CLI key is free while the TUI key is held: no raw-id mixing.
    expect(events).toEqual(["tui:start", "cli:run"]);
    expect(mutex.isHeld(tuiKey("same-id"))).toBe(true);
    expect(mutex.isHeld(cliKey("same-id"))).toBe(false);
    gate.resolve();
    await tui;
    expect(events).toEqual(["tui:start", "cli:run", "tui:end"]);
  });
});

describe("per-key serialization", () => {
  it("runs operations on the same key strictly in order and never overlaps them", async () => {
    const mutex = createKeyedMutex();
    const gate = deferred();
    const events: string[] = [];
    const first = mutex.run(tuiKey("s1"), async () => {
      events.push("first:start");
      await gate.promise;
      events.push("first:end");
      return 1;
    });
    const second = mutex.run(tuiKey("s1"), async () => {
      events.push("second:start");
      return 2;
    });
    // The second operation must not start until the first settles.
    await Promise.resolve();
    expect(events).toEqual(["first:start"]);
    expect(mutex.isHeld(tuiKey("s1"))).toBe(true);
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
    expect(mutex.isHeld(tuiKey("s1"))).toBe(false);
    expect(mutex.size).toBe(0);
  });

  it("runs operations on different keys in parallel without a global lock", async () => {
    const mutex = createKeyedMutex();
    const gateA = deferred();
    const gateB = deferred();
    const events: string[] = [];
    const a = mutex.run(tuiKey("s1"), async () => {
      events.push("a:start");
      await gateA.promise;
      events.push("a:end");
      return "a";
    });
    const b = mutex.run(cliKey("c1"), async () => {
      events.push("b:start");
      await gateB.promise;
      events.push("b:end");
      return "b";
    });
    await Promise.resolve();
    // Both keys entered their work even though neither has completed.
    expect(events).toEqual(["a:start", "b:start"]);
    gateB.resolve();
    await expect(b).resolves.toBe("b");
    expect(events).toEqual(["a:start", "b:start", "b:end"]);
    expect(mutex.isHeld(tuiKey("s1"))).toBe(true);
    expect(mutex.isHeld(cliKey("c1"))).toBe(false);
    gateA.resolve();
    await expect(a).resolves.toBe("a");
    expect(events).toEqual(["a:start", "b:start", "b:end", "a:end"]);
    expect(mutex.size).toBe(0);
  });

  it("a rejected operation releases the key for the next operation and leaves no entry behind", async () => {
    const mutex = createKeyedMutex();
    await expect(
      mutex.run(tuiKey("s1"), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(mutex.run(tuiKey("s1"), () => "next")).resolves.toBe("next");
    expect(mutex.isHeld(tuiKey("s1"))).toBe(false);
    expect(mutex.size).toBe(0);
  });
});

describe("non-blocking acquire for lifecycle busy answers", () => {
  it("tryAcquire fails while the key is held, succeeds after release, and release is idempotent", async () => {
    const mutex = createKeyedMutex();
    const release = mutex.tryAcquire(tuiKey("s1"));
    expect(release).toEqual(expect.any(Function));
    expect(mutex.tryAcquire(tuiKey("s1"))).toBeUndefined();
    expect(mutex.tryAcquire(cliKey("c1"))).toEqual(expect.any(Function));
    expect(mutex.isHeld(tuiKey("s1"))).toBe(true);
    expect(mutex.isHeld(cliKey("c1"))).toBe(true);

    // A queued run waits for the lock; tryAcquire stays busy while it is queued or running.
    const events: string[] = [];
    const queued = mutex.run(tuiKey("s1"), () => {
      events.push("queued");
      return "done";
    });
    expect(mutex.tryAcquire(tuiKey("s1"))).toBeUndefined();
    release!();
    release!(); // idempotent: a double release must not unlock the queued operation early or leak state
    await expect(queued).resolves.toBe("done");
    expect(events).toEqual(["queued"]);
    expect(mutex.isHeld(tuiKey("s1"))).toBe(false);
    const reacquired = mutex.tryAcquire(tuiKey("s1"));
    expect(reacquired).toEqual(expect.any(Function));
    expect(mutex.size).toBe(2); // tui:s1 reacquired, cli:c1 still held from above
    reacquired!();
  });

  it("tryAcquire is rejected while a run is in flight on the same key but available on another key", () => {
    const mutex = createKeyedMutex();
    const pending = mutex.run(tuiKey("busy"), () => deferred().promise);
    expect(mutex.tryAcquire(tuiKey("busy"))).toBeUndefined();
    expect(mutex.tryAcquire(tuiKey("other"))).toEqual(expect.any(Function));
    void pending;
  });
});
