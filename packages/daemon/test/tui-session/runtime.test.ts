// @module-tag user-visible
import { Buffer } from "node:buffer";
import type { IPty } from "node-pty";
import { describe, expect, it, vi } from "vitest";
import { createTuiRuntime, RESIZE_TRAILING_MS, type TuiRuntimeOptions } from "../../src/tui-session/runtime.ts";
import { TuiRingBuffer } from "../../src/tui-session/ring-buffer.ts";
import type { FifoSource } from "../../src/tui-session/fifo.ts";

/** The fake Attach PTY (no real tmux, C11): records writes/resizes/kills, reports data and exit through callbacks. */
const fakePty = () => {
  const pty = {
    fd: 9,
    _socket: { destroyed: false },
    dataCbs: new Set<(d: string) => void>(),
    exitCbs: new Set<(code: number) => void>(),
    writes: [] as Buffer[],
    resizes: [] as { cols: number; rows: number }[],
    killed: 0,
    onData(cb: (d: string) => void) {
      pty.dataCbs.add(cb);
    },
    onExit(cb: (code: number) => void) {
      pty.exitCbs.add(cb);
    },
    write: (d: Buffer) => pty.writes.push(d),
    resize(cols: number, rows: number) {
      pty.resizes.push({ cols, rows });
    },
    kill() {
      pty.killed++;
      pty._socket.destroyed = true;
      for (const cb of pty.exitCbs) cb(0);
    },
  };
  return pty as unknown as IPty & typeof pty;
};

type Listener = { onOutput: (data: string) => void; backlog?: () => number };

/** Lets pending promise continuations (the async liveness probes and repairs) run. */
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A runtime over fakes: one fake Attach PTY and a FIFO source the test drives directly. */
const setup = (o: Partial<TuiRuntimeOptions> = {}) => {
  const timers: { fn: () => void; ms: number }[] = [];
  const pty = (o.pty ?? fakePty()) as unknown as ReturnType<typeof fakePty>;
  const source: FifoSource & { feed?: (b: Buffer) => void; end?: (w: string) => void } = {
    start(onChunk, onEnd) {
      source.feed = onChunk;
      source.end = onEnd;
    },
    stop: () => {},
  };
  const states: string[] = [];
  const rt = createTuiRuntime({
    sessionId: "s1",
    tmuxName: "adeck_s1",
    attachArgv: ["tmux", "-S", "/sock", "attach-session", "-t", "adeck_s1"],
    cwd: "/repo",
    fifoPath: "/state/tui/s1.fifo",
    ring: new TuiRingBuffer(1024),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: (fd, chunk) => {
        expect(fd).toBe(pty.fd);
        pty.writes.push(chunk);
        return chunk.length;
      },
    makeSource: () => source,
    schedule: (fn: () => void, ms: number) => ((timers.push({ fn, ms }), { ref: () => {}, unref: () => {} }) as unknown as NodeJS.Timeout),
    onState: (s) => states.push(s),
    ...o,
  });
  rt.start();
  return { rt, pty, states, source, timers };
};

describe("the Attach PTY of a TUI Session (fake PTY, fake FIFO)", () => {
  it("spawns the Attach PTY at the initial size and drains (never forwards) its own output", () => {
    const { pty } = setup();
    expect(pty.resizes).toEqual([{ cols: 120, rows: 36 }]);
    // The Attach PTY's own output is tmux's redraw stream: drained, never semantic, never forwarded.
    pty.dataCbs.forEach((cb) => cb("\x1b[?2004h"));
  });

  it("attach is atomic: the snapshot comes back before any live chunk is delivered", () => {
    const ring = new TuiRingBuffer(1024);
    ring.append(Buffer.from("older output\n"));
    const { rt, source } = setup({ ring });
    const seen: string[] = [];
    const { scrollback, detach } = rt.attach((d) => seen.push(d), () => 0);
    expect(scrollback).toBe(Buffer.from("older output\n").toString("base64"));
    // A live chunk after the attach reaches the live path, after the snapshot the caller already holds.
    source.feed!(Buffer.from("live chunk\n"));
    // Live frames are base64 on the wire (the tui: output convention), the snapshot above was too.
    expect(seen).toEqual([Buffer.from("live chunk\n").toString("base64")]);
    detach();
    source.feed!(Buffer.from("late chunk\n"));
    expect(seen).toEqual([Buffer.from("live chunk\n").toString("base64")]);
  });

  it("write serializes input through the single Attach PTY queue", () => {
    const { rt, pty } = setup();
    expect(rt.write("abcdef")).toBeUndefined();
    expect(pty.writes).toEqual([Buffer.from("abcdef")]);
  });

  it("a partial write keeps the rest of the chunk for the next flush", () => {
    const pty = fakePty();
    let calls = 0;
    const { rt } = setup({
      pty,
      writeMaster: (fd, chunk) => {
        pty.writes.push(chunk.subarray(0, calls++ === 0 ? 2 : chunk.length));
        return calls === 1 ? 2 : chunk.length;
      },
    });
    expect(rt.write("abcdef")).toBeUndefined();
    expect(pty.writes).toEqual([Buffer.from("ab"), Buffer.from("cdef")]);
  });

  it("EAGAIN retries the queued input on the timer, then the write lands", () => {
    const pty = fakePty();
    let failed = true;
    const { rt, timers } = setup({
      pty,
      writeMaster: (fd, chunk) => {
        if (failed) {
          failed = false;
          throw Object.assign(new Error("again"), { code: "EAGAIN" });
        }
        pty.writes.push(chunk);
        return chunk.length;
      },
    });
    expect(rt.write("xy")).toBeUndefined();
    expect(pty.writes).toHaveLength(0);
    const retry = timers.find((t) => t.ms === 10);
    expect(retry).toBeDefined();
    retry!.fn();
    expect(pty.writes).toEqual([Buffer.from("xy")]);
  });

  it("refuses input beyond the queue cap with input_backlog", () => {
    // A master that never reads (EAGAIN forever): the queue grows until the cap refuses more.
    const { rt } = setup({ writeMaster: () => { throw Object.assign(new Error("again"), { code: "EAGAIN" }); } });
    expect(rt.write("x".repeat(1024 * 1024))).toBeUndefined(); // queued, retry scheduled
    expect(rt.write("ok")).toBe("input_backlog"); // over the cap now
    expect(rt.write("more")).toBe("input_backlog");
  });

  it("answers unknown_terminal once the master closed (fd reuse guard)", () => {
    const { rt, pty } = setup();
    pty._socket.destroyed = true;
    expect(rt.write("k")).toBe("unknown_terminal");
  });

  it("coalesces resize in a 50 ms trailing window and applies/broadcasts only the latest size", () => {
    const { rt, pty, timers } = setup();
    const sizes: string[] = [];
    const { detach } = rt.attach(() => {}, () => 0, (c, r) => sizes.push(`${c}x${r}`));
    const before = pty.resizes.length;
    rt.resize(100, 40);
    rt.resize(110, 42);
    rt.resize(120, 44);
    const pending = timers.filter((t) => t.ms === RESIZE_TRAILING_MS);
    expect(pending).toHaveLength(1);
    // Nothing reaches the Attach PTY until the window ends.
    expect(pty.resizes).toHaveLength(before);
    expect(sizes).toEqual([]);
    pending[0]!.fn();
    expect(pty.resizes.slice(before)).toEqual([{ cols: 120, rows: 44 }]);
    expect(sizes).toEqual(["120x44"]);
    detach();
  });

  it("close flushes the latest pending trailing resize to the Attach PTY before tearing down and ignores the timer", { tags: ["regression"] }, () => {
    const { rt, pty, timers } = setup();
    rt.resize(100, 40);
    rt.resize(110, 42);
    const pending = timers.filter((t) => t.ms === RESIZE_TRAILING_MS);
    expect(pending).toHaveLength(1);
    const before = pty.resizes.length;
    rt.close();
    expect(pty.resizes.slice(before)).toEqual([{ cols: 110, rows: 42 }]);
    expect(rt.geometry()).toEqual({ cols: 110, rows: 42 });
    // The cleared trailing timer must not apply the resize a second time after teardown.
    pending[0]!.fn();
    expect(pty.resizes.slice(before)).toEqual([{ cols: 110, rows: 42 }]);
    expect(pty.killed).toBe(1);
  });

  it("one Attach PTY respawn keeps the session; retry exhaustion with tmux alive degrades and re-attach rebuilds", { tags: ["regression"] }, async () => {
    let spawns = 0;
    let pty = fakePty();
    const { rt, source, states } = setup({
      spawnPty: vi.fn(() => ((spawns++, (pty = fakePty())))) as never,
      hasSession: async () => true,
    });
    const seen: string[] = [];
    rt.attach((d) => seen.push(d), () => 0);
    expect(spawns).toBe(1);
    pty.exitCbs.forEach((cb) => cb(0));
    await tick(); // the respawn awaits hasSession
    expect(spawns).toBe(2); // the runtime respawns instead of dying with it: tmux still holds the session
    expect(states).toEqual([]);
    // A second unexpected exit exhausts the one-shot respawn: tmux still alive -> degraded, never exited, listeners kept.
    pty.exitCbs.forEach((cb) => cb(1));
    await tick();
    expect(spawns).toBe(2);
    expect(states).toEqual([]);
    source.feed!(Buffer.from("while degraded\n"));
    expect(seen).toEqual([Buffer.from("while degraded\n").toString("base64")]);
    seen.length = 0;
    // A client re-attach rebuilds the Attach PTY and output keeps flowing.
    const again = rt.attach(() => {}, () => 0);
    again.detach();
    await tick();
    expect(spawns).toBe(3);
    source.feed!(Buffer.from("after rebuild\n"));
    expect(seen).toEqual([Buffer.from("after rebuild\n").toString("base64")]);
  });

  it("Attach PTY retry exhaustion enters exited only when tmux/pane is confirmed gone", async () => {
    let alive = true;
    let spawns = 0;
    let pty = fakePty();
    const { states } = setup({
      spawnPty: vi.fn(() => ((spawns++, (pty = fakePty())))) as never,
      hasSession: async () => alive,
    });
    expect(spawns).toBe(1);
    pty.exitCbs.forEach((cb) => cb(0));
    await tick();
    expect(spawns).toBe(2);
    expect(states).toEqual([]);
    alive = false;
    pty.exitCbs.forEach((cb) => cb(1));
    await tick();
    expect(states).toEqual(["exited"]);
  });

  it("a slow listener is paused with one reset frame while ring and modes keep updating; re-attach resumes in order", { tags: ["regression"] }, () => {
    const ring = new TuiRingBuffer(1024);
    const { rt } = setup({ ring });
    const fastCalls: string[] = [];
    const slowCalls: string[] = [];
    let resetCalls = 0;
    let backlog = 0;
    rt.attach((d) => fastCalls.push(d), () => 0);
    rt.attach(
      (d) => slowCalls.push(d),
      () => backlog,
      undefined,
      () => resetCalls++,
    );
    rt.onFifoChunk(Buffer.from("one\n"));
    expect(slowCalls).toEqual([Buffer.from("one\n").toString("base64")]);
    // Crossing the default 4 MiB bufferedAmount threshold pauses this listener and sends one reset frame.
    backlog = 4 * 1024 * 1024 + 1;
    rt.onFifoChunk(Buffer.from("\x1b[?2004hburst\n"));
    expect(resetCalls).toBe(1);
    expect(slowCalls).toHaveLength(1);
    expect(fastCalls.at(-1)).toBe(Buffer.from("\x1b[?2004hburst\n").toString("base64"));
    // While paused the listener gets zero frames and no reset storms; the ring and mode tracker still update.
    rt.onFifoChunk(Buffer.from("more\n"));
    rt.onFifoChunk(Buffer.from("more2\n"));
    expect(slowCalls).toHaveLength(1);
    expect(resetCalls).toBe(1);
    expect(rt.modes()).toEqual([2004]);
    // Re-attach creates a fresh listener: the snapshot contains the paused-time bytes and live frames resume in order.
    backlog = 0;
    const resumed: string[] = [];
    const attached = rt.attach(
      (d) => resumed.push(d),
      () => 0,
      undefined,
      () => {
        throw new Error("a drained re-attach must not reset");
      },
    );
    expect(attached.scrollback).toBe(Buffer.from("one\n\x1b[?2004hburst\nmore\nmore2\n").toString("base64"));
    rt.onFifoChunk(Buffer.from("resumed\n"));
    expect(resumed).toEqual([Buffer.from("resumed\n").toString("base64")]);
    expect(slowCalls).toHaveLength(1);
  });

  it("configures the listener backlog threshold and reset callback per runtime", () => {
    let clock = 0;
    const { rt } = setup({ listenerBacklogBytes: 16, resetMinIntervalMs: 1000, now: () => clock });
    const slowCalls: string[] = [];
    const resets: number[] = [];
    rt.attach(
      (d) => slowCalls.push(d),
      () => 17,
      undefined,
      () => resets.push(clock),
    );
    rt.onFifoChunk(Buffer.from("a"));
    clock = 500;
    rt.onFifoChunk(Buffer.from("b"));
    expect(slowCalls).toEqual([]);
    expect(resets).toEqual([0]);
    clock = 1500;
    rt.onFifoChunk(Buffer.from("c"));
    expect(resets).toEqual([0]);
  });

  it("close kills the Attach PTY and stops the reader; tmux is not touched (and no respawn after the close)", () => {
    let spawns = 0;
    const pty = fakePty();
    const rt = createTuiRuntime({
      sessionId: "s3",
      tmuxName: "adeck_s3",
      attachArgv: ["tmux", "attach-session", "-t", "adeck_s3"],
      cwd: "/repo",
      fifoPath: "/state/tui/s3.fifo",
      spawnPty: vi.fn(() => (spawns++, pty)) as never,
      writeMaster: () => 0,
      makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
      hasSession: async () => true,
    });
    rt.start();
    rt.close();
    expect(pty.killed).toBe(1);
    // The killed Attach PTY's exit is the close itself, not a failure: no respawn.
    expect(spawns).toBe(1);
  });

  it("a lost FIFO reconnects once; retry exhaustion with tmux alive degrades and re-attach rebuilds", { tags: ["regression"] }, async () => {
    let repairs = 0;
    const { rt, source, states } = setup({ hasSession: async () => true, repairFifo: async () => void repairs++ });
    expect(repairs).toBe(0);
    const seen: string[] = [];
    const { detach } = rt.attach((d) => seen.push(d), () => 0);
    source.end!("eof");
    await tick(); // the repair is async
    expect(repairs).toBe(1);
    // The reader was re-opened: a live chunk after the reconnect still reaches an attached listener.
    source.feed!(Buffer.from("after reconnect\n"));
    expect(seen).toEqual([Buffer.from("after reconnect\n").toString("base64")]);
    seen.length = 0;
    // The second loss exhausts the one-shot repair: tmux still alive -> degraded, never exited, listeners kept.
    source.end!("eof");
    await tick();
    expect(repairs).toBe(1);
    expect(states).toEqual([]);
    rt.onFifoChunk(Buffer.from("while degraded\n"));
    expect(seen).toEqual([Buffer.from("while degraded\n").toString("base64")]);
    seen.length = 0;
    // A client re-attach re-runs the repair and re-opens the reader; output keeps flowing.
    const again = rt.attach(() => {}, () => 0);
    again.detach();
    await tick();
    expect(repairs).toBe(2);
    source.feed!(Buffer.from("recovered\n"));
    expect(seen).toEqual([Buffer.from("recovered\n").toString("base64")]);
    detach();
  });

  it("a second FIFO loss enters exited once tmux/pane is confirmed gone", async () => {
    let alive = true;
    const { source, states } = setup({ hasSession: async () => alive, repairFifo: async () => {} });
    source.end!("eof");
    await tick();
    expect(states).toEqual([]);
    alive = false;
    source.end!("eof");
    await tick();
    expect(states).toEqual(["exited"]);
  });

  it("a failed FIFO repair with tmux alive degrades instead of exiting and keeps the listener", { tags: ["regression"] }, async () => {
    const { rt, source, states } = setup({ hasSession: async () => true, repairFifo: async () => Promise.reject(new Error("tmux busy")) });
    const seen: string[] = [];
    rt.attach((d) => seen.push(d));
    source.end!("eof");
    await tick();
    expect(states).toEqual([]);
    rt.onFifoChunk(Buffer.from("still streaming\n"));
    expect(seen).toEqual([Buffer.from("still streaming\n").toString("base64")]);
  });

  it("a failed FIFO repair enters exited when tmux confirms the pane is gone", async () => {
    const { source, states } = setup({ hasSession: async () => false, repairFifo: async () => Promise.reject(new Error("tmux gone")) });
    source.end!("eof");
    await tick();
    expect(states).toEqual(["exited"]);
  });

  it("the capture backfill lands in the ring before the first attach's snapshot", () => {
    const ring = new TuiRingBuffer(1024);
    const { rt } = setup({ ring });
    rt.seedRing(Buffer.from("backfill\n"));
    const seen: string[] = [];
    const { scrollback } = rt.attach((d) => seen.push(d), () => 0);
    expect(scrollback).toBe(Buffer.from("backfill\n").toString("base64"));
  });

  it("tracks the app's DEC private modes (split chunks included) for a fresh attach snapshot", () => {
    const { rt } = setup();
    rt.onFifoChunk(Buffer.from("\x1b[?1049h\x1b[?1000;"));
    rt.onFifoChunk(Buffer.from("1006h\x1b[?2004h"));
    rt.onFifoChunk(Buffer.from("\x1b[?1000l"));
    expect(rt.modes()).toEqual([1006, 1049, 2004]);
  });
});
