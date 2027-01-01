// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import {
  createFsWatchRegistry,
  FALLBACK_WATCH_TIMEOUT_MS,
  fsWatchRegistryFor,
  MAX_WATCH_PATHS,
  selectWatchPaths,
  WATCH_PRIORITY,
  type FsWatchRequest,
} from "./fs-watch-registry.ts";

function recorder() {
  const sent: FsWatchRequest[] = [];
  const registry = createFsWatchRegistry({ sendWatch: (req) => void sent.push(req) });
  return { registry, sent };
}

describe("fs-watch registry", () => {
  it("merges subscriptions per Side and never lets one unsubscribe the other's watches", () => {
    const { registry, sent } = recorder();
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts", "/p/b.ts"], priority: WATCH_PRIORITY.editor });
    registry.subscribe("work", { side: "local", paths: ["/p/.scratch/login/spec.md"], priority: WATCH_PRIORITY.scratch });
    expect(sent).toEqual([
      { side: "local", paths: ["/p/a.ts", "/p/b.ts"] },
      { side: "local", paths: ["/p/a.ts", "/p/b.ts", "/p/.scratch/login/spec.md"] },
    ]);
    registry.unsubscribe("editor");
    expect(sent.at(-1)).toEqual({ side: "local", paths: ["/p/.scratch/login/spec.md"] });
    registry.unsubscribe("work");
    expect(sent.at(-1)).toEqual({ side: "local", paths: [] });
  });

  it("keeps a path while any other subscription still holds it, and sends [] only when the last one leaves", () => {
    const { registry, sent } = recorder();
    registry.subscribe("a", { side: "local", paths: ["/p/shared", "/p/a"] });
    registry.subscribe("b", { side: "local", paths: ["/p/shared", "/p/b"] });
    sent.length = 0;
    registry.unsubscribe("a");
    expect(sent.at(-1)).toEqual({ side: "local", paths: ["/p/shared", "/p/b"] });
    registry.unsubscribe("b");
    expect(sent.at(-1)).toEqual({ side: "local", paths: [] });
  });

  it("does not resend when the path set content is unchanged", () => {
    const { registry, sent } = recorder();
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts"], priority: 3 });
    expect(sent).toHaveLength(1);
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts"], priority: 3 });
    expect(sent).toHaveLength(1);
    registry.subscribe("work", { side: "local", paths: ["/p/.scratch"], priority: 1 });
    expect(sent).toHaveLength(2);
    registry.subscribe("work", { side: "local", paths: ["/p/.scratch"], priority: 1 });
    expect(sent).toHaveLength(2);
  });

  it("groups by explicit Side: local targets stay local, remote targets carry their Side id", () => {
    const { registry, sent } = recorder();
    registry.subscribe("editor:local", { side: "local", paths: ["/p/a.ts"] });
    registry.subscribe("editor:wsl", { side: "wsl:Ubuntu", paths: ["/q/b.ts"] });
    expect(sent).toEqual([
      { side: "local", paths: ["/p/a.ts"] },
      { side: "wsl:Ubuntu", paths: ["/q/b.ts"] },
    ]);
  });

  it("a remote Side that never answers does not block the local watch request", () => {
    const sent: FsWatchRequest[] = [];
    const registry = createFsWatchRegistry({
      sendWatch: (req) => {
        sent.push(req);
        return req.side === "wsl:Ubuntu" ? new Promise(() => {}) : Promise.resolve({ watching: req.paths });
      },
    });
    registry.subscribe("editor:local", { side: "local", paths: ["/p/a.ts"] });
    registry.subscribe("editor:wsl", { side: "wsl:Ubuntu", paths: ["/q/b.ts"] });
    expect(sent).toEqual([
      { side: "local", paths: ["/p/a.ts"] },
      { side: "wsl:Ubuntu", paths: ["/q/b.ts"] },
    ]);
  });

  it("caps each target at 200 paths and keeps the highest-priority ones", () => {
    const { registry, sent } = recorder();
    const changed = Array.from({ length: 2000 }, (_, i) => `/p/.scratch/file-${i}.md`);
    registry.subscribe("work", { side: "local", paths: changed, priority: WATCH_PRIORITY.scratch });
    expect(sent.at(-1)!.paths.length).toBeLessThanOrEqual(MAX_WATCH_PATHS);
    expect(sent.at(-1)!.paths).toHaveLength(200);
    const editors = ["/p/a.ts", "/p/b.ts", "/p/c.ts"];
    registry.subscribe("editor", { side: "local", paths: editors, priority: WATCH_PRIORITY.editor });
    const last = sent.at(-1)!.paths;
    expect(last).toHaveLength(200);
    expect(last.slice(0, 3)).toEqual(editors);
    expect(last).not.toContain("/p/.scratch/file-1999.md");
  });

  it("keeps editor > visible/focused file > active scratch priority order under the cap", () => {
    const paths = selectWatchPaths(
      [
        { paths: ["/p/scratch.md"], priority: WATCH_PRIORITY.scratch },
        { paths: ["/p/selected.diff"], priority: WATCH_PRIORITY.visible },
        { paths: ["/p/open.ts"], priority: WATCH_PRIORITY.editor },
      ],
      2,
    );
    expect(paths).toEqual(["/p/open.ts", "/p/selected.diff"]);
    expect(selectWatchPaths([{ paths: ["/p/x"], priority: WATCH_PRIORITY.scratch }, { paths: ["/p/x"], priority: WATCH_PRIORITY.visible }], 1)).toEqual(["/p/x"]);
  });

  it("selectWatchPaths dedupes by path, keeps max priority per path and is deterministic", () => {
    const paths = selectWatchPaths(
      [
        { paths: ["/p/low", "/p/shared"], priority: 1 },
        { paths: ["/p/high", "/p/shared"], priority: 3 },
      ],
      2,
    );
    expect(paths).toEqual(["/p/shared", "/p/high"]);
  });

  it("unattributed fallback paths send without a side and with the 5s timeout", () => {
    const { registry, sent } = recorder();
    registry.subscribe("fallback", { paths: ["/mystery/x.ts"] });
    expect(sent).toEqual([{ paths: ["/mystery/x.ts"], timeoutMs: FALLBACK_WATCH_TIMEOUT_MS }]);
  });

  it("calls onArmed only with newly added paths after the request succeeds; reset/sync resend on reconnect", async () => {
    const sent: FsWatchRequest[] = [];
    let resolveFirst!: () => void;
    const first = new Promise<void>((r) => (resolveFirst = r));
    const registry = createFsWatchRegistry({
      sendWatch: (req) => {
        sent.push(req);
        if (sent.length === 1) return first;
        return Promise.resolve();
      },
    });
    const armed = vi.fn();
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts"], onArmed: armed });
    expect(armed).not.toHaveBeenCalled();
    resolveFirst();
    await Promise.resolve();
    expect(armed).toHaveBeenCalledWith(["/p/a.ts"]);
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts", "/p/b.ts"], onArmed: armed });
    await Promise.resolve();
    expect(armed).toHaveBeenLastCalledWith(["/p/b.ts"]);
    sent.length = 0;
    registry.reset();
    registry.sync();
    expect(sent).toEqual([{ side: "local", paths: ["/p/a.ts", "/p/b.ts"] }]);
  });

  it("a failed send is retried by the next sync", async () => {
    const sent: FsWatchRequest[] = [];
    let fail = true;
    const registry = createFsWatchRegistry({
      sendWatch: (req) => {
        sent.push(req);
        return fail ? Promise.reject(new Error("disconnected")) : Promise.resolve();
      },
    });
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    fail = false;
    registry.sync();
    expect(sent).toHaveLength(2);
  });
});


describe("fsWatchRegistryFor", () => {
  it("wires explicit Side requests and the 5s timeout for unattributed fallback paths through the connection", async () => {
    const calls: { msg: { type: string; side?: string; paths: string[] }; opts?: { timeoutMs?: number } }[] = [];
    const client = {
      request: async (msg: { type: "fs.watch"; side?: string; paths: string[] }, opts?: { timeoutMs?: number }) => {
        calls.push({ msg, opts });
        return {};
      },
    };
    const registry = fsWatchRegistryFor(client);
    registry.subscribe("local", { side: "local", paths: ["/p/a.ts"] });
    registry.subscribe("side", { side: "wsl:Ubuntu", paths: ["/q/b.ts"] });
    registry.subscribe("fallback", { paths: ["/unknown/c.ts"] });
    expect(calls).toEqual([
      { msg: { type: "fs.watch", side: "local", paths: ["/p/a.ts"] }, opts: undefined },
      { msg: { type: "fs.watch", side: "wsl:Ubuntu", paths: ["/q/b.ts"] }, opts: undefined },
      { msg: { type: "fs.watch", paths: ["/unknown/c.ts"] }, opts: { timeoutMs: FALLBACK_WATCH_TIMEOUT_MS } },
    ]);
  });
});

describe("User Timing instrumentation", () => {
  it("records sync/send measures and skips sends on a no-op sync", () => {
    performance.clearMarks();
    performance.clearMeasures();
    const { registry } = recorder();
    registry.subscribe("editor", { side: "local", paths: ["/p/a.ts"] });
    const send = () => performance.getEntriesByName("agent-deck:fs-watch:send", "measure");
    const sync = () => performance.getEntriesByName("agent-deck:fs-watch:sync", "measure");
    expect(send()).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:fs-watch:send-start")).toHaveLength(1);
    expect(performance.getEntriesByName("agent-deck:fs-watch:send-end")).toHaveLength(1);

    registry.sync();
    expect(sync()).toHaveLength(1);
    expect(send()).toHaveLength(1);

    registry.reset();
    registry.sync();
    expect(sync()).toHaveLength(2);
    expect(send()).toHaveLength(2);
    expect(performance.getEntriesByName("agent-deck:fs-watch:sync-start")).toHaveLength(2);
    expect(performance.getEntriesByName("agent-deck:fs-watch:sync-end")).toHaveLength(2);
    for (const entry of [...send(), ...sync()]) expect(entry.duration).toBeGreaterThanOrEqual(0);
  });
});
