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
  fire(type: "open" | "close" | "error", ev: Record<string, unknown> = {}) {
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
