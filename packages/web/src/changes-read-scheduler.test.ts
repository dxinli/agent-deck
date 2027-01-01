// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import { createChangesReadScheduler, type ChangesReadRequestMessage, type ChangesReadSnapshot, type SidesSyncInput } from "./changes-read-scheduler.ts";

function manualScheduler(responder: (msg: ChangesReadRequestMessage) => Promise<unknown> | unknown = () => ({})) {
  const calls: ChangesReadRequestMessage[] = [];
  const scheduled: (() => void)[] = [];
  let snapshot: ChangesReadSnapshot = { disk: {}, sides: {} };
  const onChange = vi.fn((s: ChangesReadSnapshot) => void (snapshot = s));
  const scheduler = createChangesReadScheduler({
    request: (msg) => {
      calls.push(msg);
      return Promise.resolve(responder(msg));
    },
    schedule: (flush) => void scheduled.push(flush),
    onChange,
  });
  const flush = () => {
    const fns = scheduled.splice(0);
    for (const fn of fns) fn();
  };
  return { scheduler, calls, scheduled, flush, snapshot: () => snapshot, onChange };
}

const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

describe("ChangesReadScheduler session disk reads", () => {
  it("reads each changed file once per version, batches results into the snapshot on the frame tick, and rereads stale files", async () => {
    const d = deferred<{ content: string }>();
    const h = manualScheduler((msg) => (msg.type === "fs.read" ? d.promise : {}));
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "1" }]);
    expect(h.calls).toEqual([{ type: "fs.read", path: "/p/a.ts" }]);
    expect(h.snapshot().disk).toEqual({});
    d.resolve({ content: "one" });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.snapshot().disk).toEqual({});
    expect(h.scheduled).toHaveLength(1);
    h.flush();
    expect(h.snapshot().disk).toEqual({ "/p/a.ts": { content: "one" } });

    h.scheduler.syncSession([{ path: "/p/a.ts", version: "1" }]);
    expect(h.calls).toHaveLength(1);
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "2" }]);
    expect(h.calls).toHaveLength(2);

    h.scheduler.markStale("/p/a.ts");
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "2" }]);
    expect(h.calls).toHaveLength(3);

    h.scheduler.syncSession([{ path: "/p/a.ts", version: "2" }], { reloadAll: 1 });
    expect(h.calls).toHaveLength(4);
  });

  it("drops a slow older reply after a faster newer one, including its error", { tags: ["regression"] }, async () => {
    const slow = deferred<{ content: string }>();
    const fast = deferred<{ content: string }>();
    let n = 0;
    const h = manualScheduler(() => (++n === 1 ? slow.promise : fast.promise));
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "1" }]);
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "2" }]);
    fast.resolve({ content: "new" });
    await Promise.resolve();
    await Promise.resolve();
    h.flush();
    expect(h.snapshot().disk["/p/a.ts"]).toEqual({ content: "new" });
    slow.resolve({ content: "old" });
    await Promise.resolve();
    await Promise.resolve();
    h.flush();
    expect(h.snapshot().disk["/p/a.ts"]).toEqual({ content: "new" });

    const slowErr = deferred<{ content: string }>();
    const fastOk = deferred<{ content: string }>();
    let m = 0;
    const h2 = manualScheduler(() => (++m === 1 ? slowErr.promise : fastOk.promise));
    h2.scheduler.syncSession([{ path: "/p/b.ts", version: "1" }]);
    h2.scheduler.syncSession([{ path: "/p/b.ts", version: "2" }]);
    fastOk.resolve({ content: "latest" });
    await Promise.resolve();
    await Promise.resolve();
    h2.flush();
    slowErr.reject(Object.assign(new Error("boom"), { code: "internal" }));
    await Promise.resolve();
    await Promise.resolve();
    h2.flush();
    expect(h2.snapshot().disk["/p/b.ts"]).toEqual({ content: "latest" });
  });

  it("maps not_found to a deleted disk entry and other failures to readFailure text/notice", async () => {
    const h = manualScheduler((msg) => {
      if (msg.type !== "fs.read") return {};
      if (msg.path === "/p/gone.ts") return Promise.reject(Object.assign(new Error("no such file"), { code: "not_found" }));
      return Promise.reject(Object.assign(new Error("raw binary"), { code: "binary", size: 2048 }));
    });
    h.scheduler.syncSession([
      { path: "/p/gone.ts", version: "1" },
      { path: "/p/bin.ts", version: "1" },
    ]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    h.flush();
    expect(h.snapshot().disk["/p/gone.ts"]).toEqual({ content: "", deleted: true });
    expect(h.snapshot().disk["/p/bin.ts"]).toMatchObject({ notice: true });
    expect(h.snapshot().disk["/p/bin.ts"]!.error).toContain("Binary");
  });

  it("reset invalidates in-flight replies and drops the pending buffer", async () => {
    const d = deferred<{ content: string }>();
    const h = manualScheduler(() => d.promise);
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "1" }]);
    h.scheduler.reset();
    d.resolve({ content: "late" });
    await Promise.resolve();
    await Promise.resolve();
    h.flush();
    expect(h.snapshot().disk).toEqual({});
  });
});

const baseInput = (over: Partial<SidesSyncInput> = {}): SidesSyncInput => ({
  cwd: "/p",
  exact: false,
  base: "base1",
  gen: 1,
  wanted: ["/p/a.ts"],
  rows: [{ path: "/p/a.ts", rel: "a.ts", kind: "M" }],
  ...over,
});

describe("ChangesReadScheduler sides reads", () => {
  it("requests before/after sides and derives stats when the row has none", async () => {
    const replies: Record<string, unknown> = {
      "git.fileAt": { content: "a\n" },
      "fs.read": { content: "a\nb\n" },
    };
    const h = manualScheduler((msg) => replies[msg.type] ?? {});
    h.scheduler.syncSides(baseInput());
    expect(h.calls).toEqual([
      { type: "git.fileAt", cwd: "/p", hash: "base1", path: "a.ts" },
      { type: "fs.read", path: "/p/a.ts" },
    ]);
    await settle();
    const side = h.snapshot().sides["/p/a.ts"];
    expect(side).toMatchObject({ base: "base1", before: "a\n", after: "a\nb\n", stats: { added: 1, removed: 0 } });
    expect(side?.large).toBeUndefined();
  });

  it("added and deleted rows skip their missing side and a rename reads the old path; exact is forwarded", async () => {
    const h = manualScheduler((msg) => (msg.type === "git.fileAt" ? { content: "old" } : { content: "new" }));
    h.scheduler.syncSides(
      baseInput({
        exact: true,
        wanted: ["/p/added.ts", "/p/gone.ts", "/p/renamed.ts"],
        rows: [
          { path: "/p/added.ts", rel: "added.ts", kind: "A" },
          { path: "/p/gone.ts", rel: "gone.ts", kind: "D" },
          { path: "/p/renamed.ts", rel: "renamed.ts", kind: "R", oldPath: "old.ts" },
        ],
      }),
    );
    expect(h.calls).toEqual([
      { type: "fs.read", path: "/p/added.ts" },
      { type: "git.fileAt", cwd: "/p", exact: true, hash: "base1", path: "gone.ts" },
      { type: "git.fileAt", cwd: "/p", exact: true, hash: "base1", path: "old.ts" },
      { type: "fs.read", path: "/p/renamed.ts" },
    ]);
    await settle();
    expect(h.snapshot().sides["/p/added.ts"]).toMatchObject({ before: "", after: "new" });
    expect(h.snapshot().sides["/p/gone.ts"]).toMatchObject({ before: "old", after: "" });
  });

  it("requests fs.media for an image row's before/after panes", async () => {
    const h = manualScheduler((msg) => (msg.type === "fs.media" ? { url: `/media/${msg.hash ? "old" : "new"}`, mime: "image/png", size: 2, mtime: 1 } : {}));
    h.scheduler.syncSides(
      baseInput({
        exact: true,
        wanted: ["/p/pic.png"],
        rows: [{ path: "/p/pic.png", rel: "pic.png", kind: "M" }],
      }),
    );
    expect(h.calls).toEqual([
      { type: "fs.media", cwd: "/p", exact: true, hash: "base1", path: "pic.png" },
      { type: "fs.media", path: "/p/pic.png" },
    ]);
    await settle();
    const image = h.snapshot().sides["/p/pic.png"]?.image;
    expect(image?.before?.media?.url).toBe("/media/old");
    expect(image?.after?.media?.url).toBe("/media/new");
  });

  it("dedupes asked sides per gen/base/path, resets on repo switch and ignores stale repo replies", async () => {
    const slow = deferred<{ content: string }>();
    let block = true;
    const h = manualScheduler((msg) => (msg.type === "git.fileAt" && block ? slow.promise : msg.type === "git.fileAt" ? { content: "x" } : { content: "y" }));
    h.scheduler.syncSides(baseInput());
    h.scheduler.syncSides(baseInput());
    expect(h.calls).toHaveLength(2);
    h.scheduler.syncSides(baseInput({ gen: 2 }));
    expect(h.calls).toHaveLength(4);
    h.scheduler.resetRepo();
    expect(h.snapshot().sides).toEqual({});
    block = false;
    h.scheduler.syncSides(baseInput());
    expect(h.calls).toHaveLength(6);
    await settle();
    slow.resolve({ content: "stale" });
    await settle();
    expect(h.snapshot().sides["/p/a.ts"]).toMatchObject({ before: "x" });
  });

  it("maps side read failures to error/notice on that row", async () => {
    const h = manualScheduler(() => Promise.reject(Object.assign(new Error("raw binary"), { code: "binary", size: 2048 })));
    h.scheduler.syncSides(baseInput());
    await settle();
    const side = h.snapshot().sides["/p/a.ts"];
    expect(side).toMatchObject({ base: "base1", notice: true });
    expect(side?.error).toContain("Binary");
  });
});

describe("User Timing instrumentation", () => {
  it("records schedule/read measures for current replies and skips stale/disposed paths", async () => {
    performance.clearMarks();
    performance.clearMeasures();
    const schedule = () => performance.getEntriesByName("agent-deck:changes-read:schedule", "measure");
    const read = () => performance.getEntriesByName("agent-deck:changes-read:read", "measure");
    const slow = deferred<{ content: string }>();
    const fast = deferred<{ content: string }>();
    let n = 0;
    const h = manualScheduler(() => (++n === 1 ? slow.promise : fast.promise));
    h.scheduler.syncSession([{ path: "/p/a.ts", version: "1" }]);
    expect(schedule()).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:changes-read:read-start")).toHaveLength(1);
    expect(read()).toHaveLength(0);

    h.scheduler.syncSession([{ path: "/p/a.ts", version: "2" }]);
    expect(schedule()).toHaveLength(2);
    expect(performance.getEntriesByName("agent-deck:changes-read:read-start")).toHaveLength(2);

    fast.resolve({ content: "new" });
    await Promise.resolve();
    await Promise.resolve();
    expect(read()).toHaveLength(1);
    expect(read()[0]!.duration).toBeGreaterThanOrEqual(0);

    // The stale older reply is ignored and records no read measure.
    slow.resolve({ content: "old" });
    await Promise.resolve();
    await Promise.resolve();
    expect(read()).toHaveLength(1);
    for (const entry of schedule()) expect(entry.duration).toBeGreaterThanOrEqual(0);
    expect(performance.getEntriesByName("agent-deck:changes-read:schedule-start")).toHaveLength(2);
    expect(performance.getEntriesByName("agent-deck:changes-read:schedule-end")).toHaveLength(2);

    // Disposed scheduler ignores syncSession without recording another schedule measure.
    h.scheduler.dispose();
    h.scheduler.syncSession([{ path: "/p/b.ts", version: "1" }]);
    expect(schedule()).toHaveLength(2);
  });

  it("records a schedule measure for sides reads", async () => {
    performance.clearMarks();
    performance.clearMeasures();
    const h = manualScheduler((msg) => (msg.type === "git.fileAt" ? { content: "a\n" } : { content: "a\nb\n" }));
    h.scheduler.syncSides(baseInput());
    expect(performance.getEntriesByName("agent-deck:changes-read:schedule", "measure")).toHaveLength(1);
    await settle();
    expect(performance.getEntriesByName("agent-deck:changes-read:read", "measure")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:changes-read:read", "measure")[0]!.duration).toBeGreaterThanOrEqual(0);
  });
});
