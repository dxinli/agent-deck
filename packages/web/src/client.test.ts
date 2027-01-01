// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, type ConnectionStatus } from "./client.ts";

/** A WebSocket stand-in: the test fires open/close by hand (the browser's own socket is never dialed). */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: Record<string, unknown>[] = [];
  private listeners = new Map<string, ((ev: unknown) => void)[]>();
  constructor(public url: string, public protocols?: string | string[]) {}
  addEventListener(type: string, fn: (ev: unknown) => void) {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  fire(type: "open" | "close" | "error" | "message", ev: Record<string, unknown> = {}) {
    if (type === "open") this.readyState = FakeSocket.OPEN;
    if (type === "close") this.readyState = FakeSocket.CLOSED;
    for (const fn of this.listeners.get(type) ?? []) fn({ type, ...ev });
  }
}

/** Dial `connect()` over the fake sockets; returns the sockets created so far. */
function dial(opts: Partial<Parameters<typeof connect>[0]> = {}) {
  const sockets: FakeSocket[] = [];
  class Socket extends FakeSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const c = connect({ url: "ws://127.0.0.1:4280/ws", token: "", wakeEvents: () => () => {}, ...opts });
  return { c, sockets };
}

afterEach(() => vi.unstubAllGlobals());

describe("the wake of a page restored from the back/forward cache", () => {
  it("announces reconnecting before the new dial when the frozen socket is already closed", { tags: ["regression"] }, () => {
    const sockets: FakeSocket[] = [];
    class Socket extends FakeSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    let wake: ((force?: boolean) => void) | undefined;
    const statuses: ConnectionStatus[] = [];
    const c = connect({
      url: "ws://127.0.0.1:4280/ws",
      token: "",
      onStatus: (s) => void statuses.push(s),
      wakeEvents: (onWake) => ((wake = onWake), () => {}),
    });
    expect(sockets).toHaveLength(1);
    sockets[0]!.fire("open");
    expect(statuses).toEqual(["connected"]);
    // The page entered the back/forward cache: the socket is closed, but no close event ever reaches the page.
    // The status still says connected; without an explicit reconnecting, the new socket's open sets the same
    // value and every view depending on `status` stays attached to the dead socket.
    sockets[0]!.readyState = FakeSocket.CLOSED;
    wake!(true);
    expect(statuses).toEqual(["connected", "reconnecting"]);
    expect(sockets).toHaveLength(2);
    sockets[1]!.fire("open");
    expect(statuses).toEqual(["connected", "reconnecting", "connected"]);
    c.close();
  });
});

describe("machine.terminal events (ADR 0015)", () => {
  it("routes HOME Terminal frames to their own listeners and ignores events this build does not know", async () => {
    const sockets: FakeSocket[] = [];
    class Socket extends FakeSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    const fromOption: unknown[] = [];
    const fromListener: unknown[] = [];
    const c = connect({
      url: "ws://127.0.0.1:4280/ws",
      token: "",
      onMachineTerminal: (m) => void fromOption.push(m),
      wakeEvents: () => () => {},
    });
    c.onMachineTerminal((m) => void fromListener.push(m));
    sockets[0]!.fire("open");
    const send = (m: unknown) => sockets[0]!.fire("message", { data: JSON.stringify(m) });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const req = c.request({ type: "machine.terminal.list" });
    // An event this build does not know carries an open request's reqId: it neither settles the request nor logs.
    send({ type: "future.event", reqId: "1" });
    send({ type: "machine.terminal.output", terminalId: "t1", data: "hi" });
    send({ type: "machine.terminal.exit", terminalId: "t1", exitCode: 7 });
    send({ type: "machine.terminal.geometry", terminalId: "t1", cols: 80, rows: 24 });
    send({ type: "reply", reqId: "1", result: { terminals: [] } });
    await expect(req).resolves.toEqual({ terminals: [] });
    await vi.waitFor(() => expect(fromListener).toHaveLength(3));
    expect(fromOption).toEqual(fromListener);
    expect(fromListener).toEqual([
      { type: "machine.terminal.output", terminalId: "t1", data: "hi" },
      { type: "machine.terminal.exit", terminalId: "t1", exitCode: 7 },
      { type: "machine.terminal.geometry", terminalId: "t1", cols: 80, rows: 24 },
    ]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
    c.close();
  });
});

describe("terminal frames indexed by terminalId", () => {
  const send = (sockets: FakeSocket[], m: unknown) => sockets[0]!.fire("message", { data: JSON.stringify(m) });

  it("delivers terminal.output/exit/geometry only to listeners of that terminal, while global listeners still receive every frame", async () => {
    const { c, sockets } = dial();
    try {
      sockets[0]!.fire("open");
      const all: unknown[] = [];
      const t1: unknown[] = [];
      const t2: unknown[] = [];
      const offAll = c.onTerminal((m) => void all.push(m));
      const off1 = c.onTerminal((m) => void t1.push(m), "t1");
      const off2 = c.onTerminal((m) => void t2.push(m), "t2");
      send(sockets, { type: "terminal.output", terminalId: "t1", data: "a" });
      send(sockets, { type: "terminal.geometry", terminalId: "t1", cols: 100, rows: 40 });
      send(sockets, { type: "terminal.exit", terminalId: "t2", exitCode: 3 });
      send(sockets, { type: "terminal.output", terminalId: "t2", data: "b" });
      await vi.waitFor(() => expect(all).toHaveLength(4));
      await vi.waitFor(() => expect(t1).toHaveLength(2));
      await vi.waitFor(() => expect(t2).toHaveLength(2));
      expect(all).toEqual([
        { type: "terminal.output", terminalId: "t1", data: "a" },
        { type: "terminal.geometry", terminalId: "t1", cols: 100, rows: 40 },
        { type: "terminal.exit", terminalId: "t2", exitCode: 3 },
        { type: "terminal.output", terminalId: "t2", data: "b" },
      ]);
      expect(t1).toEqual(all.slice(0, 2));
      expect(t2).toEqual(all.slice(2));
      offAll();
      off1();
      off2();
    } finally {
      c.close();
    }
  });

  it("keeps other listeners of a terminal working after one unsubscribes, stops delivery after the last unsubscribes, and accepts a fresh registration", async () => {
    const { c, sockets } = dial();
    try {
      sockets[0]!.fire("open");
      const a: unknown[] = [];
      const b: unknown[] = [];
      const other: unknown[] = [];
      const offA = c.onTerminal((m) => void a.push(m), "t1");
      const offB = c.onTerminal((m) => void b.push(m), "t1");
      const offOther = c.onTerminal((m) => void other.push(m), "t2");
      send(sockets, { type: "terminal.output", terminalId: "t1", data: "1" });
      await vi.waitFor(() => expect(b).toHaveLength(1));
      expect(a).toHaveLength(1);
      offA();
      offA(); // idempotent: never drops B's listener
      send(sockets, { type: "terminal.output", terminalId: "t1", data: "2" });
      await vi.waitFor(() => expect(b).toHaveLength(2));
      expect(a).toEqual([{ type: "terminal.output", terminalId: "t1", data: "1" }]);
      offB();
      send(sockets, { type: "terminal.output", terminalId: "t1", data: "3" });
      send(sockets, { type: "terminal.output", terminalId: "t2", data: "marker" });
      await vi.waitFor(() => expect(other).toHaveLength(1));
      expect(b).toHaveLength(2); // the last unsubscribe cleaned the t1 entry: no delivery
      expect(other).toEqual([{ type: "terminal.output", terminalId: "t2", data: "marker" }]);
      // A later registration for the same terminal works again (the deleted key is recreated).
      const fresh: unknown[] = [];
      const offFresh = c.onTerminal((m) => void fresh.push(m), "t1");
      send(sockets, { type: "terminal.output", terminalId: "t1", data: "4" });
      await vi.waitFor(() => expect(fresh).toHaveLength(1));
      expect(b).toHaveLength(2);
      expect(other).toHaveLength(1);
      offFresh();
      offOther();
    } finally {
      c.close();
    }
  });
});

describe("offline request semantics and key read timeouts", () => {
  it("rejects input, resize and default requests immediately when disconnected and replays no input after reconnect (TUI and HOME)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { c, sockets } = dial();
    try {
      sockets[0]!.fire("open");
      // Opening the connection sends no ping (no previous drop).
      sockets[0]!.fire("close");
      const rejected = [
        c.request({ type: "terminal.input", terminalId: "tui:s1", data: "x" }),
        c.request({ type: "machine.terminal.input", terminalId: "t1", data: "y" }),
        c.request({ type: "terminal.resize", terminalId: "tui:s1", cols: 80, rows: 24 }),
        c.request({ type: "machine.terminal.resize", terminalId: "t1", cols: 80, rows: 24 }),
        c.request({ type: "tui.attach", sessionId: "s1" }),
        c.request({ type: "fs.write", path: "/p/a", content: "x" }),
      ];
      await Promise.all(rejected.map((p) => expect(p).rejects.toThrow("disconnected")));
      // The reconnect opens a fresh socket; nothing typed while offline is replayed on it.
      await vi.advanceTimersByTimeAsync(600);
      expect(sockets).toHaveLength(2);
      sockets[1]!.fire("open");
      await Promise.resolve();
      const replayed = sockets[1]!.sent.filter((m) => ["terminal.input", "machine.terminal.input", "terminal.resize", "machine.terminal.resize"].includes(String(m.type)));
      expect(replayed).toEqual([]);
    } finally {
      c.close();
      vi.useRealTimers();
    }
  });

  it("queues an explicit queueOffline write until the socket is open and replays it on reconnect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { c, sockets } = dial();
    try {
      // Before the first open: waits for ready instead of rejecting.
      const first = c.request<{ ok: boolean }>({ type: "settings.set", patch: { power: { keepAwake: true } } as never }, { queueOffline: true });
      expect(sockets[0]!.sent).toEqual([]);
      sockets[0]!.fire("open");
      await Promise.resolve();
      const sent0 = sockets[0]!.sent.find((m) => m.type === "settings.set")!;
      expect(sent0).toBeDefined();
      sockets[0]!.fire("message", { data: JSON.stringify({ type: "reply", reqId: sent0.reqId, result: { ok: true } }) });
      await expect(first).resolves.toEqual({ ok: true });
      // After a drop: the queued request waits for the next connection and is written there.
      sockets[0]!.fire("close");
      const queued = c.request<{ ok: boolean }>({ type: "push.subscribe", subscription: {} as never }, { queueOffline: true });
      await Promise.resolve();
      expect(sockets[0]!.sent.filter((m) => m.type === "push.subscribe")).toEqual([]);
      await vi.advanceTimersByTimeAsync(600);
      expect(sockets).toHaveLength(2);
      sockets[1]!.fire("open");
      await Promise.resolve();
      const sent1 = sockets[1]!.sent.find((m) => m.type === "push.subscribe")!;
      expect(sent1).toBeDefined();
      sockets[1]!.fire("message", { data: JSON.stringify({ type: "reply", reqId: sent1.reqId, result: { ok: false } }) });
      await expect(queued).resolves.toEqual({ ok: false });
    } finally {
      c.close();
      vi.useRealTimers();
    }
  });

  it("flips the status to reconnecting synchronously on down before the async token probe finishes", async () => {
    const statuses: ConnectionStatus[] = [];
    let finishFetch!: (r: { status: number }) => void;
    const fetchPromise = new Promise<{ status: number }>((r) => (finishFetch = r));
    vi.stubGlobal("fetch", () => fetchPromise);
    const { c, sockets } = dial({ onStatus: (s) => void statuses.push(s) });
    try {
      // A failed first dial: the status must already say reconnecting while the HTTP probe is still in flight.
      sockets[0]!.fire("close");
      expect(statuses).toEqual(["reconnecting"]);
      finishFetch({ status: 401 });
      await vi.waitFor(() => expect(statuses).toEqual(["reconnecting", "unauthorized"]));
    } finally {
      c.close();
    }
  });

  it("gives key interactive reads a default 15 s timeout, keeps explicit timeoutMs, and ignores a late reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { c, sockets } = dial();
    try {
      sockets[0]!.fire("open");
      const late = c.request({ type: "tui.attach", sessionId: "s1" });
      const timedOut = late.then(
        () => "resolved",
        (e: Error) => e.message,
      );
      await vi.advanceTimersByTimeAsync(14_999);
      expect(sockets[0]!.sent.filter((m) => m.type === "tui.attach")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(timedOut).resolves.toBe("timed out");
      const reqId = sockets[0]!.sent.find((m) => m.type === "tui.attach")!.reqId;
      // A reply arriving after the timeout is ignored silently (not a protocol error).
      sockets[0]!.fire("message", { data: JSON.stringify({ type: "tui.attach.result", reqId, sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 80, rows: 24 }) });
      await Promise.resolve();
      expect(errors).not.toHaveBeenCalled();
      // An explicit timeout wins over the default.
      const explicit = c.request({ type: "tui.attach", sessionId: "s1" }, { timeoutMs: 1_000 });
      const explicitResult = explicit.then(
        () => "resolved",
        (e: Error) => e.message,
      );
      await vi.advanceTimersByTimeAsync(999);
      await vi.advanceTimersByTimeAsync(1);
      await expect(explicitResult).resolves.toBe("timed out");
      // The default also covers git/machine/work/databases reads.
      for (const msg of [
        { type: "git.status", cwd: "/p" },
        { type: "machine.info", side: "a" },
        { type: "work.list", cwd: "/p" },
        { type: "databases.list" },
      ] as const) {
        const p = c.request(msg as never).then(
          () => "resolved",
          (e: Error) => e.message,
        );
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(p).resolves.toBe("timed out");
      }
    } finally {
      errors.mockRestore();
      c.close();
      vi.useRealTimers();
    }
  });

  it("shares an in-flight promise by dedupeKey, clears it on settle, and cancels locally with AbortSignal without a cancel frame", async () => {
    const { c, sockets } = dial();
    try {
      sockets[0]!.fire("open");
      const p1 = c.request<{ sessionId: string }>({ type: "tui.attach", sessionId: "s1" }, { dedupeKey: "attach:s1" });
      const p2 = c.request<{ sessionId: string }>({ type: "tui.attach", sessionId: "s1" }, { dedupeKey: "attach:s1" });
      expect(p2).toBe(p1);
      const sent = sockets[0]!.sent.filter((m) => m.type === "tui.attach");
      expect(sent).toHaveLength(1);
      sockets[0]!.fire("message", { data: JSON.stringify({ type: "tui.attach.result", reqId: sent[0]!.reqId, sessionId: "s1", terminalId: "tui:s1", scrollback: "", cols: 80, rows: 24 }) });
      await expect(p1).resolves.toMatchObject({ sessionId: "s1" });
      // The key is free again after settling.
      const p3 = c.request({ type: "tui.attach", sessionId: "s1" }, { dedupeKey: "attach:s1" });
      expect(sockets[0]!.sent.filter((m) => m.type === "tui.attach")).toHaveLength(2);
      const ac = new AbortController();
      const cancelled = c.request({ type: "git.status", cwd: "/p" }, { dedupeKey: "status:/p", signal: ac.signal });
      const sentBefore = sockets[0]!.sent.length;
      ac.abort();
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      expect(sockets[0]!.sent).toHaveLength(sentBefore);
      // The late reply after a local cancel is ignored and the dedupe key can be used again.
      const statusReq = sockets[0]!.sent.find((m) => m.type === "git.status")!;
      sockets[0]!.fire("message", { data: JSON.stringify({ type: "reply", reqId: statusReq.reqId, result: { status: {} } }) });
      await Promise.resolve();
      const again = c.request({ type: "git.status", cwd: "/p" }, { dedupeKey: "status:/p" });
      expect(sockets[0]!.sent.filter((m) => m.type === "git.status")).toHaveLength(2);
      void p3.catch(() => {});
      void again.catch(() => {});
    } finally {
      c.close();
    }
  });
});

describe("fs.changed 100 ms frame coalescing", () => {
  function setup() {
    const sockets: FakeSocket[] = [];
    class Socket extends FakeSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    const received: unknown[] = [];
    const c = connect({
      url: "ws://127.0.0.1:4280/ws",
      token: "",
      wakeEvents: () => () => {},
      fsChangedWindowMs: 100,
    });
    c.onFsChanged((m) => void received.push(m));
    sockets[0]!.fire("open");
    const send = (m: unknown) => sockets[0]!.fire("message", { data: JSON.stringify(m) });
    return { c, send, received };
  }
  const tick = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };

  it("dedupes the same path within one 100 ms window and dispatches the latest mtime once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = setup();
    try {
      for (let i = 1; i <= 5; i++) h.send({ type: "fs.changed", path: "/p/a.ts", mtime: i });
      await tick();
      expect(h.received).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);
      expect(h.received).toEqual([{ type: "fs.changed", path: "/p/a.ts", mtime: 5 }]);
      // The next window dispatches again (a new change) and keeps side-stamped events apart from local ones.
      h.send({ type: "fs.changed", path: "/p/a.ts", mtime: 6, side: "wsl:Ubuntu" });
      h.send({ type: "fs.changed", path: "/p/a.ts", mtime: 7 });
      await tick();
      await vi.advanceTimersByTimeAsync(100);
      expect(h.received).toHaveLength(3);
      expect(h.received.slice(1)).toEqual([
        { type: "fs.changed", path: "/p/a.ts", mtime: 6, side: "wsl:Ubuntu" },
        { type: "fs.changed", path: "/p/a.ts", mtime: 7 },
      ]);
    } finally {
      h.c.close();
      vi.useRealTimers();
    }
  });

  it("50 fs.changed frames within 1s are merged into bounded 100 ms dispatches and the latest disk state is delivered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = setup();
    try {
      for (let i = 1; i <= 50; i++) {
        h.send({ type: "fs.changed", path: "/p/a.ts", mtime: i });
        if (i % 5 === 0) {
          await tick();
          await vi.advanceTimersByTimeAsync(100);
        }
      }
      expect(h.received.length).toBeGreaterThan(0);
      expect(h.received.length).toBeLessThanOrEqual(10);
      expect(h.received.at(-1)).toEqual({ type: "fs.changed", path: "/p/a.ts", mtime: 50 });
    } finally {
      h.c.close();
      vi.useRealTimers();
    }
  });
});
