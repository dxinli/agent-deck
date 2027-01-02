// @module-tag user-visible
import type { WorkFilter, WorkListResult } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  createWorkListController,
  workListCacheDropCwd,
  workListCacheGet,
  workListCacheSet,
  workWatchPaths,
  type WorkListRequestMessage,
  type WorkListSnapshot,
} from "./work-list-controller.ts";

const list = (title: string, extra: Partial<WorkListResult> = {}): WorkListResult => ({
  specs: [{ source: "scratch", slug: title, title, path: `/p/.scratch/${title}/spec.md`, status: "open" }],
  tickets: [],
  artifacts: [],
  tracker: { kind: "local", available: true },
  source: "scratch",
  fallback: false,
  ...extra,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

function setup(req?: (msg: WorkListRequestMessage) => Promise<WorkListResult>) {
  const calls: WorkListRequestMessage[] = [];
  let snap: WorkListSnapshot = { visible: false, runs: [], loading: false };
  let controller!: ReturnType<typeof createWorkListController>;
  const owner = {};
  controller = createWorkListController({
    request: (msg) => {
      calls.push(msg);
      return req ? req(msg) : Promise.resolve(list("login"));
    },
    cacheOwner: owner,
    onChange: (s) => void (snap = s),
  });
  return { controller, calls, snapshot: () => snap, owner };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("WorkListController SWR coordination", () => {
  it("shows a cached list at once and revalidates it once; visibility toggles do not refetch", async () => {
    const d = deferred<WorkListResult>();
    const first = setup(() => d.promise);
    first.controller.sync({ cwd: "/p", filter: "open", visible: true });
    expect(first.calls).toEqual([{ type: "work.list", cwd: "/p", filter: "open" }]);
    expect(first.snapshot().loading).toBe(true);
    d.resolve(list("cached"));
    await flush();
    expect(first.snapshot().loading).toBe(false);
    expect(first.snapshot().result?.specs[0]?.title).toBe("cached");

    const second = setup(() => Promise.resolve(list("fresh")));
    second.controller.sync({ cwd: "/p", filter: "open", visible: false });
    expect(second.calls).toEqual([]);
    const res = second.controller.sync({ cwd: "/p", filter: "open", visible: true });
    // The cache owner is different here; reuse the first owner for cache reuse below.
    expect(res.requested).toBe(true);
    expect(second.snapshot().loading).toBe(true);
    await flush();
    expect(second.snapshot().result?.specs[0]?.title).toBe("fresh");

    const third = setup(() => Promise.resolve(list("fresh")));
    third.controller.dispose();
    expect(third.controller.sync({ cwd: "/p", filter: "open", visible: true }).requested).toBe(false);
  });

  it("reuses the cache for the same connection owner and paints it before the revalidation reply", async () => {
    const owner = {};
    const d1 = deferred<WorkListResult>();
    const c1 = createWorkListController({ request: () => d1.promise, cacheOwner: owner });
    c1.sync({ cwd: "/p", filter: "open", visible: true });
    d1.resolve(list("cached"));
    await flush();
    expect(workListCacheGet(owner, "/p\u0000open")?.specs[0]?.title).toBe("cached");
    c1.dispose();

    const d2 = deferred<WorkListResult>();
    const c2 = createWorkListController({ request: () => d2.promise, cacheOwner: owner });
    const res = c2.sync({ cwd: "/p", filter: "open", visible: true });
    expect(res.requested).toBe(true);
    expect(c2.snapshot.loading).toBe(false);
    expect(c2.snapshot.result?.specs[0]?.title).toBe("cached");
    expect(c2.snapshot.revalidatedKey).toBeUndefined();
    d2.resolve(list("updated"));
    await flush();
    expect(c2.snapshot.result?.specs[0]?.title).toBe("updated");
    expect(c2.snapshot.revalidatedKey).toBe("/p\u0000open");
    // Visibility switches keep the revalidated key and do not fetch again.
    const calls: WorkListRequestMessage[] = [];
    const c3 = createWorkListController({ request: (m) => (calls.push(m), Promise.resolve(list("x"))), cacheOwner: owner });
    c2.dispose();
    c3.sync({ cwd: "/p", filter: "open", visible: true });
    await flush();
    expect(calls).toHaveLength(1);
    c3.sync({ cwd: "/p", filter: "open", visible: false });
    c3.sync({ cwd: "/p", filter: "open", visible: true });
    expect(calls).toHaveLength(1);
    c3.dispose();
  });

  it("resets on a key change, reports cwd change for UI reset, and drops a stale reply", { tags: ["regression"] }, async () => {
    const slow = deferred<WorkListResult>();
    let first = true;
    const h = setup(() => (first ? ((first = false), slow.promise) : Promise.resolve(list("closed"))));
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    const r = h.controller.sync({ cwd: "/q", filter: "open", visible: true });
    expect(r).toMatchObject({ keyChanged: true, cwdChanged: true });
    expect(h.snapshot().loading).toBe(true);
    await flush();
    expect(h.snapshot().result?.specs[0]?.title).toBe("closed");
    slow.resolve(list("stale"));
    await flush();
    expect(h.snapshot().result?.specs[0]?.title).toBe("closed");
  });

  it("single-flights revalidations while in flight and runs one trailing revalidation", async () => {
    const first = deferred<WorkListResult>();
    const second = deferred<WorkListResult>();
    let n = 0;
    const h = setup(() => (++n === 1 ? first.promise : second.promise));
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    expect(h.calls).toHaveLength(1);
    expect(h.controller.reload({ cwd: "/p", filter: "open" })).toBe(false);
    expect(h.controller.reload({ cwd: "/p", filter: "open" })).toBe(false);
    expect(h.calls).toHaveLength(1);
    first.resolve(list("one"));
    await flush();
    expect(h.calls).toHaveLength(2);
    second.resolve(list("two"));
    await flush();
    expect(h.snapshot().result?.specs[0]?.title).toBe("two");
  });

  it("a fresh reload supersedes an in-flight read and ignores the older reply", { tags: ["regression"] }, async () => {
    const slow = deferred<WorkListResult>();
    const fast = deferred<WorkListResult>();
    let n = 0;
    const h = setup(() => (++n === 1 ? slow.promise : fast.promise));
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    expect(h.controller.reload({ cwd: "/p", filter: "open", fresh: true })).toBe(true);
    expect(h.calls).toEqual([
      { type: "work.list", cwd: "/p", filter: "open" },
      { type: "work.list", cwd: "/p", filter: "open", fresh: true },
    ]);
    fast.resolve(list("fresh"));
    await flush();
    expect(h.snapshot().result?.specs[0]?.title).toBe("fresh");
    slow.resolve(list("old"));
    await flush();
    expect(h.snapshot().result?.specs[0]?.title).toBe("fresh");
    expect(workListCacheGet(h.owner, "/p\u0000open")?.specs[0]?.title).toBe("fresh");
  });

  it("surfaces an error and clears it on the next reload", async () => {
    let fail = true;
    const h = setup(() => (fail ? Promise.reject(new Error("boom")) : Promise.resolve(list("ok"))));
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    await flush();
    expect(h.snapshot().error).toBeInstanceOf(Error);
    expect(h.snapshot().loading).toBe(false);
    fail = false;
    h.controller.reload({ cwd: "/p", filter: "open" });
    expect(h.snapshot().error).toBeUndefined();
    await flush();
    expect(h.snapshot().result?.specs[0]?.title).toBe("ok");
  });

  it("invalidateCwd drops cached lists and marks the loaded key invalid for next sync", async () => {
    const h = setup();
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    await flush();
    expect(h.calls).toHaveLength(1);
    h.controller.invalidateCwd("/p");
    expect(workListCacheGet(h.owner, "/p\u0000open")).toBeUndefined();
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    expect(h.calls).toHaveLength(2);
  });

  it("merges runs and artifacts into the result and cache", async () => {
    const h = setup();
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    await flush();
    const runs = [{ sessionId: "s1", cwd: "/p", action: "grill-with-docs" as const, status: "running" as const, expected: "none" as const, actions: [], title: "Run", sessionState: "running" as const, slug: "login" }];
    h.controller.setRuns(runs);
    expect(h.snapshot().runs).toEqual(runs);
    expect(h.snapshot().result?.runs).toEqual(runs);
    expect(workListCacheGet(h.owner, "/p\u0000open")?.runs).toEqual(runs);
    const artifacts = [{ path: "/p/.scratch/login/r.html", title: "r", feature: "login" }];
    h.controller.setArtifacts(artifacts);
    expect(h.snapshot().artifacts).toEqual(artifacts);
    expect(h.snapshot().result?.artifacts).toEqual(artifacts);
    expect(workListCacheGet(h.owner, "/p\u0000open")?.artifacts).toEqual(artifacts);
  });

  it("dispose stops late replies from emitting", async () => {
    const d = deferred<WorkListResult>();
    const h = setup(() => d.promise);
    const onChange = vi.fn();
    const c = createWorkListController({ request: () => d.promise, onChange });
    c.sync({ cwd: "/p", filter: "open", visible: true });
    onChange.mockClear();
    c.dispose();
    d.resolve(list("late"));
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });
});

describe("workWatchPaths", () => {
  it("lists the Project root, .scratch dirs, scratch specs/tickets/artifacts and active grilling artifacts", () => {
    const r: WorkListResult = {
      specs: [{ source: "scratch", slug: "login", title: "Login", path: "/p/.scratch/login/spec.md", status: "open" }, { source: "github", id: "1", title: "GH", status: "open" }],
      tickets: [
        { id: "login/01", title: "T", source: "scratch", status: "open", labels: [], blockers: [], blocked: false, claimed: false, completed: false, frontier: false, path: "/p/.scratch/login/issues/01-x.md" },
        { id: "2", title: "G", source: "github", status: "open", labels: [], blockers: [], blocked: false, claimed: false, completed: false, frontier: false },
      ],
      artifacts: [{ path: "/p/.scratch/login/report.html", title: "Report", feature: "login" }],
      tracker: { kind: "local", available: true },
      source: "scratch",
      fallback: false,
    };
    const paths = workWatchPaths("/p", r, [
      { sessionId: "s1", cwd: "/p", action: "grill-with-docs", status: "waiting", expected: "none", actions: [], title: "Run", sessionState: "idle", slug: "login" },
    ]);
    expect(paths).toEqual(expect.arrayContaining(["/p", "/p/.scratch", "/p/.scratch/login", "/p/.scratch/login/spec.md", "/p/.scratch/login/issues/01-x.md", "/p/.scratch/login/issues", "/p/.scratch/login/report.html", "/p/.scratch/login/grilling.html"]));
    expect(paths).toHaveLength(8);
  });

  it("cache helpers drop a cwd and keep an LRU of 16", () => {
    const owner = {};
    for (let i = 0; i < 20; i++) workListCacheSet(owner, `/p${i}\u0000open`, list(`l${i}`));
    expect(workListCacheGet(owner, "/p0\u0000open")).toBeUndefined();
    expect(workListCacheGet(owner, "/p19\u0000open")).toBeDefined();
    workListCacheDropCwd(owner, "/p19");
    expect(workListCacheGet(owner, "/p19\u0000open")).toBeUndefined();
    expect(workListCacheGet(owner, "/p18\u0000open")).toBeDefined();
  });
});

describe("User Timing instrumentation", () => {
  it("records ensure/refresh measures and skips unloaded-key/disposed paths", async () => {
    performance.clearMarks();
    performance.clearMeasures();
    const ensure = () => performance.getEntriesByName("agent-deck:work-list:ensure", "measure");
    const refresh = () => performance.getEntriesByName("agent-deck:work-list:refresh", "measure");
    const h = setup();
    h.controller.sync({ cwd: "/p", filter: "open", visible: true });
    await flush();
    expect(ensure()).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:work-list:ensure-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:work-list:ensure-end")).toHaveLength(1);
    expect(ensure()[0]!.duration).toBeGreaterThanOrEqual(0);
    expect(refresh()).toHaveLength(0);

    // Reloading a key that is not loaded is an edge no-op with no refresh measure.
    expect(h.controller.reload({ cwd: "/q", filter: "open" })).toBe(false);
    expect(refresh()).toHaveLength(0);
    expect(h.controller.reload({ cwd: "/p", filter: "open", fresh: true })).toBe(true);
    await flush();
    expect(refresh()).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:work-list:refresh-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:work-list:refresh-end")).toHaveLength(1);
    expect(refresh()[0]!.duration).toBeGreaterThanOrEqual(0);

    // Disposed controller records nothing for later sync/reload.
    h.controller.dispose();
    expect(h.controller.sync({ cwd: "/p", filter: "open", visible: true }).requested).toBe(false);
    expect(h.controller.reload({ cwd: "/p", filter: "open" })).toBe(false);
    expect(ensure()).toHaveLength(1);
    expect(refresh()).toHaveLength(1);
  });
});
