// @module-tag regression
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, type ConnectionStatus } from "./client.ts";

/** A WebSocket stand-in: the test fires open/close by hand (the browser's own socket is never dialed). */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  private listeners = new Map<string, ((ev: unknown) => void)[]>();
  constructor(public url: string, public protocols?: string | string[]) {}
  addEventListener(type: string, fn: (ev: unknown) => void) {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  send() {}
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  fire(type: "open" | "close" | "error" | "message", ev: Record<string, unknown> = {}) {
    if (type === "open") this.readyState = FakeSocket.OPEN;
    if (type === "close") this.readyState = FakeSocket.CLOSED;
    for (const fn of this.listeners.get(type) ?? []) fn({ type, ...ev });
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("the wake of a page restored from the back/forward cache", () => {
  it("announces reconnecting before the new dial when the frozen socket is already closed", () => {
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
