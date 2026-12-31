// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect } from "./client.ts";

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

describe("workflow.runs broadcasts", () => {
  it("routes the Project's run summaries to the connect option and onWorkflowRuns listeners", async () => {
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
      onWorkflowRuns: (m) => void fromOption.push(m),
      wakeEvents: () => () => {},
    });
    c.onWorkflowRuns((m) => void fromListener.push(m));
    sockets[0]!.fire("open");
    const run = {
      sessionId: "s",
      cwd: "/p",
      action: "to-tickets",
      target: { kind: "spec", key: "scratch:login" },
      targetKey: "scratch:login",
      status: "complete",
      expected: "new-ticket",
      actions: [],
      title: "to-tickets login",
      sessionState: "idle",
    };
    sockets[0]!.fire("message", { data: JSON.stringify({ type: "workflow.runs", cwd: "/p", runs: [run] }) });
    await vi.waitFor(() => expect(fromListener).toHaveLength(1));
    expect(fromOption).toEqual(fromListener);
    expect(fromListener[0]).toEqual({ type: "workflow.runs", cwd: "/p", runs: [run] });
    c.close();
  });
});
