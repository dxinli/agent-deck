// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import { createChangesReadScheduler, type ChangesReadRequestMessage, type ChangesReadSnapshot, type SidesSyncInput } from "./changes-read-scheduler.ts";

function manualScheduler(responder: (msg: ChangesReadRequestMessage) => Promise<unknown> | unknown = () => ({})) {
  const calls: ChangesReadRequestMessage[] = [];
  let snapshot: ChangesReadSnapshot = { sides: {} };
  const onChange = vi.fn((s: ChangesReadSnapshot) => void (snapshot = s));
  const scheduler = createChangesReadScheduler({
    request: (msg) => {
      calls.push(msg);
      return Promise.resolve(responder(msg));
    },
    onChange,
  });
  return { scheduler, calls, snapshot: () => snapshot, onChange };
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

  it("maps a before-side binary, too-large or not-UTF-8 failure to that row's state without garbled text", async () => {
    const failures: Record<string, { code: string; size?: number }> = {
      "a.zip": { code: "binary", size: 2048 },
      "big.log": { code: "too_large", size: 5 * 1024 ** 2 },
      "u16.txt": { code: "not_utf8", size: 10 },
    };
    const h = manualScheduler((msg) => {
      if (msg.type === "git.fileAt") {
        const fail = failures[msg.path];
        if (fail) return Promise.reject(Object.assign(new Error(`${fail.code} file: ${msg.path}`), fail));
        return { content: "now text\n" };
      }
      return { content: "now text\n" };
    });
    h.scheduler.syncSides(
      baseInput({
        wanted: ["/p/a.zip", "/p/big.log", "/p/u16.txt"],
        rows: [
          { path: "/p/a.zip", rel: "a.zip", kind: "M", stats: { added: 1, removed: 1 } },
          { path: "/p/big.log", rel: "big.log", kind: "M", stats: { added: 1, removed: 1 } },
          { path: "/p/u16.txt", rel: "u16.txt", kind: "M", stats: { added: 1, removed: 1 } },
        ],
      }),
    );
    await settle();
    expect(h.snapshot().sides["/p/a.zip"]?.error).toContain("Binary file, not shown");
    expect(h.snapshot().sides["/p/big.log"]?.error).toContain("File too large to show");
    expect(h.snapshot().sides["/p/u16.txt"]?.error).toContain("File is not UTF-8 text, not shown");
    for (const p of ["/p/a.zip", "/p/big.log", "/p/u16.txt"]) expect(h.snapshot().sides[p]).toMatchObject({ notice: true });
  });

  it("reset clears the sides snapshot and ignores in-flight replies from the old client", async () => {
    const slow = deferred<{ content: string }>();
    const h = manualScheduler((msg) => (msg.type === "git.fileAt" ? slow.promise : { content: "after" }));
    h.scheduler.syncSides(baseInput());
    h.scheduler.reset();
    expect(h.snapshot().sides).toEqual({});
    slow.resolve({ content: "stale" });
    await settle();
    expect(h.snapshot().sides).toEqual({});
  });
});

describe("User Timing instrumentation", () => {
  it("records schedule/read measures for sides reads and stops after dispose", async () => {
    performance.clearMarks();
    performance.clearMeasures();
    const h = manualScheduler((msg) => (msg.type === "git.fileAt" ? { content: "a\n" } : { content: "a\nb\n" }));
    h.scheduler.syncSides(baseInput());
    expect(performance.getEntriesByName("agent-deck:changes-read:schedule", "measure")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:changes-read:read-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:changes-read:read", "measure")).toHaveLength(0);
    await settle();
    expect(performance.getEntriesByName("agent-deck:changes-read:read", "measure")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:changes-read:read", "measure")[0]!.duration).toBeGreaterThanOrEqual(0);
    h.scheduler.dispose();
    h.scheduler.syncSides(baseInput({ gen: 2 }));
    expect(performance.getEntriesByName("agent-deck:changes-read:schedule", "measure")).toHaveLength(1);
  });
});
