// @module-tag user-visible
// GH-278: a side is another process; a bad stdout line must not crash the hub.
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushPayload, ServerMessage } from "@agent-deck/protocol";
import { createPush } from "../src/push.ts";
import { createSides, forwardSidePush, MAX_SIDE_LINE_CHARS, runSide, wslSide } from "../src/sides.ts";

const valid = { sessionId: "s1", title: "Done", body: "finished" };

async function setup(o: { before?: string; maxLineChars?: number } = {}) {
  const stdout = new PassThrough();
  const exit = new EventEmitter();
  const proc = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e: "exit", l: (c: number | null) => void) => exit.on(e, l) };
  const shown: PushPayload[] = [];
  // Wired as main.ts does: a push that fails must only be logged.
  const push = createPush({ dir: mkdtempSync(join(tmpdir(), "side-frames-")), notify: async (p) => void shown.push(p) });
  const sides = createSides({
    targets: [wslSide("Ubuntu")],
    spawn: async () => proc,
    onPush: forwardSidePush(push),
    ...(o.maxLineChars && { maxLineChars: o.maxLineChars }),
  });
  if (o.before) stdout.write(o.before);
  stdout.write('{"ready":true,"schema":[2,2],"version":"1.0.0"}\n');
  await sides.start("wsl:Ubuntu");
  const got: ServerMessage[] = [];
  const conn = sides.open("wsl:Ubuntu", (m) => got.push(m))!;
  const c = 1;
  /** Writes the text and waits until it was processed. */
  const feed = async (text: string | Buffer) => (stdout.write(text), await new Promise((r) => setTimeout(r, 20)));
  /** A good frame after the bad one: the side still works. */
  const proves = async () => {
    const before = got.length;
    await feed(JSON.stringify({ c, m: { type: "reply", reqId: "ok", result: 1 } }) + "\n");
    expect(got.length).toBe(before + 1);
  };
  return { sides, feed, got, shown, proves, conn, stdout };
}

describe("side frames (GH-278)", { tags: ["regression"] }, () => {
  let err: ReturnType<typeof vi.spyOn>;
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  beforeEach(() => {
    err = vi.spyOn(console, "error").mockImplementation(() => {});
    process.on("unhandledRejection", onRejection);
  });
  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    err.mockRestore();
    rejections.length = 0;
  });
  const logged = () => err.mock.calls.map((a: unknown[]) => a.join(" ")).join("\n");

  it.each([
    ["null", "null"],
    ["number", "42"],
    ["string", '"x"'],
    ["array", '[{"c":1,"m":{}}]'],
    ["empty push", '{"push":{}}'],
    ["push without body", '{"push":{"sessionId":"s","title":"t"}}'],
    ["push of wrong types", '{"push":{"sessionId":1,"title":2,"body":3}}'],
    ["push null", '{"push":null}'],
    ["string c", '{"c":"x"}'],
    ["c without m", '{"c":1}'],
    ["null m", '{"c":1,"m":null}'],
    ["array m", '{"c":1,"m":[1]}'],
    ["fractional c", '{"c":1.5,"m":{}}'],
    ["ready false-like", '{"ready":"yes"}'],
    ["running non-boolean", '{"running":"yes"}'],
    ["unknown key", '{"zzz":1}'],
    ["deeply nested", "[".repeat(100_000) + "]".repeat(100_000)],
  ])("drops %s, logs it, keeps working", async (_n, line) => {
    const t = await setup();
    await t.feed(line + "\n");
    expect(t.got).toEqual([]);
    expect(t.shown).toEqual([]);
    expect(logged()).toMatch(/side wsl:Ubuntu/);
    expect(rejections).toEqual([]);
    await t.proves();
  });

  it("drops a non-JSON line after ready and logs a short prefix only", async () => {
    const t = await setup();
    await t.feed("Welcome to the shell " + "x".repeat(500) + "\n");
    expect(logged()).toMatch(/not JSON/);
    expect(logged().length).toBeLessThan(300);
    await t.proves();
  });

  it("does not log the content of a dropped frame beyond a short prefix", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ c: "x", secret: "PROMPT-" + "s".repeat(200) }) + "\n");
    expect(logged()).not.toContain("s".repeat(60));
  });

  it("delivers a valid push, also after a bad one", async () => {
    const t = await setup();
    await t.feed('{"push":{}}\n');
    await t.feed(JSON.stringify({ push: valid }) + "\n");
    expect(t.shown).toEqual([{ ...valid, side: "wsl:Ubuntu" }]);
  });

  it("keeps optional push fields", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ push: { ...valid, tag: "t", silent: true, replace: false } }) + "\n");
    expect(t.shown).toEqual([{ ...valid, tag: "t", silent: true, replace: false, side: "wsl:Ubuntu" }]);
  });

  it("keeps the optional source side of a push payload and drops a non-string side", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ push: { ...valid, side: "wsl:Ubuntu" } }) + "\n");
    expect(t.shown).toEqual([{ ...valid, side: "wsl:Ubuntu" }]);
    await t.feed(JSON.stringify({ push: { ...valid, side: 7 } }) + "\n");
    expect(t.shown).toHaveLength(1);
  });

  it("covers the largest legitimate frame: the cap is at least 128 MiB", () => {
    expect(MAX_SIDE_LINE_CHARS).toBeGreaterThanOrEqual(128 * 1024 * 1024);
  });

  it("accepts a 66 MiB frame (a prompt with images echoed as one event)", async () => {
    const t = await setup();
    await t.feed(JSON.stringify({ c: 1, m: { type: "event", part: { type: "user_text", images: ["x".repeat(66 * 1024 * 1024)] } } }) + "\n");
    expect(t.got).toHaveLength(1);
    expect(logged()).toBe("");
  });

  it("drops a line over the cap, logs it once and disconnects the Side as a protocol error", { tags: ["regression"] }, async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed(JSON.stringify({ c: 1, m: { type: "reply", reqId: "big", result: "x".repeat(5000) } }) + "\n");
    expect(t.got).toEqual([]);
    expect(logged()).toMatch(/too long/);
    expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).not.toBe("ready");
    // Late frames from the broken pipe are ignored, never parsed as a frame.
    t.stdout.write(JSON.stringify({ c: 1, m: { type: "reply", reqId: "late", result: 1 } }) + "\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.got).toEqual([]);
  });

  it("stops buffering at the cap while a line is still arriving, logs once and disconnects", { tags: ["regression"] }, async () => {
    const t = await setup({ maxLineChars: 1000 });
    for (let i = 0; i < 12; i++) await t.feed("y".repeat(400));
    expect(logged().match(/too long/g)).toHaveLength(1);
    expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).not.toBe("ready");
    await t.feed("tail\n");
  });

  it("does not parse the tail of a dropped long line as a frame", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed("z".repeat(2000)); // over the cap, no newline yet
    await t.feed(JSON.stringify({ push: valid }) + "\n"); // the end of the same line
    expect(t.shown).toEqual([]);
    expect(t.sides.list().find((x) => x.id === "wsl:Ubuntu")?.state).not.toBe("ready");
  });

  it("does not parse the tail of a dropped long line sent in one chunk with the next line", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed("z".repeat(2000));
    await t.feed(JSON.stringify({ push: valid }) + "\n" + JSON.stringify({ push: { ...valid, title: "second" } }) + "\n");
    expect(t.shown).toEqual([]);
  });

  it("logs a dropped line with at most 32 characters of it", async () => {
    const t = await setup();
    await t.feed("A".repeat(10) + "B".repeat(100) + "\n");
    expect(logged()).toContain("A".repeat(10) + "B".repeat(22) + '"…');
    expect(logged()).not.toContain("B".repeat(23));
  });

  it("logs an over-long line once, not again when its newline arrives", async () => {
    const t = await setup({ maxLineChars: 1000 });
    await t.feed("q".repeat(1500));
    await t.feed("q".repeat(500) + "\n");
    expect(logged().match(/dropped a line/g)).toHaveLength(1);
  });

  it("does not log shell start-up output before ready", async () => {
    const t = await setup({ before: "Welcome to Ubuntu\nlast login: today\n" });
    expect(logged()).toBe("");
    await t.feed("still not a frame\n");
    expect(logged()).toMatch(/not JSON/);
  });

  it("logs at most 20 dropped lines per run", async () => {
    const t = await setup();
    for (let i = 0; i < 30; i++) t.stdout.write("garbage " + i + "\n");
    await t.feed("");
    expect(logged().match(/dropped a line/g)).toHaveLength(20);
  });

  it("logs control characters escaped, never raw", async () => {
    const t = await setup();
    await t.feed("\x1b[31mred\x07\r\u0000 text\n");
    expect(logged()).toContain("dropped a line");
    expect(logged()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });

  it("a push that fails is logged, never an unhandled rejection (hub wiring)", async () => {
    const forward = forwardSidePush({ send: async () => Promise.reject(new Error("boom")) });
    forward(valid);
    await new Promise((r) => setTimeout(r, 20));
    expect(rejections).toEqual([]);
    expect(logged()).toMatch(/push from a side failed: boom/);
  });

  it("runSide (side process) ignores a null, number or array line from the hub", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const accepted: unknown[] = [];
    runSide({ ready: { schema: [2, 2], version: "1.0.0" },  input, output, accept: (ws) => accepted.push(ws) });
    expect(() => input.write('null\n42\n[1]\n"s"\n{"c":1,"o":1}\n')).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(accepted).toHaveLength(1);
  });

  it("joins a valid frame split across chunks", async () => {
    const t = await setup();
    const line = JSON.stringify({ c: 1, m: { type: "reply", reqId: "split", result: "é€😀" } }) + "\n";
    const b = Buffer.from(line);
    await t.feed(b.subarray(0, 20));
    await t.feed(b.subarray(20, 47));
    await t.feed(b.subarray(47));
    expect(t.got).toHaveLength(1);
  });
});

it("runSide ends the pipe when a line from the Hub exceeds maxLineChars", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const accepted: { readyState: number }[] = [];
  let ended = 0;
  runSide({ ready: { schema: [2, 2], version: "1.0.0" }, input, output, accept: (ws) => accepted.push(ws), maxLineChars: 100, onEnd: () => ended++ });
  input.write('{"c":1,"o":1}\n');
  await new Promise((r) => setTimeout(r, 20));
  expect(accepted).toHaveLength(1);
  input.write("y".repeat(500) + "\n");
  await new Promise((r) => setTimeout(r, 20));
  expect(ended).toBe(1);
  expect(accepted[0]!.readyState).toBe(3);
});

it("runSide().running(true) writes a running frame (GH-523)", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const io = runSide({ input, output, accept: () => {} });
  output.read();
  io.running(true);
  expect(String(output.read())).toBe('{"running":true}\n');
});


describe("runSide output backpressure", () => {
  function gatedStream() {
    const chunks: string[] = [];
    const pending: (() => void)[] = [];
    let auto = true;
    const stream = new Writable({
      highWaterMark: 64,
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        if (auto) cb();
        else pending.push(() => cb());
      },
    });
    return {
      stream,
      chunks,
      hold() {
        auto = false;
      },
      release() {
        auto = true;
        for (const cb of pending.splice(0)) cb();
      },
    };
  }

  it("bounds output buffering, lets small control frames pass and resumes data frames in order on drain", async () => {
    const gated = gatedStream();
    const input = new PassThrough();
    const io = runSide({
      ready: { schema: [2, 2], version: "1.0.0" },
      input,
      output: gated.stream,
      accept: () => {},
      git: async (o) => ({ stdout: Buffer.from("a".repeat(400)), stderr: "" }),
      pipeMaxBufferedBytes: 1800,
      pipeNoDrainMs: 60_000,
    });
    gated.hold();
    for (let g = 1; g <= 4; g++) {
      input.write(JSON.stringify({ g, git: { cwd: "/r", args: ["A"], env: {} } }) + "\n");
      await new Promise((r) => setTimeout(r, 15));
    }
    io.running(true);
    expect(gated.stream.writableLength).toBeLessThanOrEqual(1800);
    gated.release();
    await vi.waitFor(() => {
      const lines = gated.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const gs = lines.filter((f) => typeof f.g === "number");
      expect(gs.map((f) => f.g)).toEqual([1, 2, 3, 4]);
      const runningAt = lines.findIndex((f) => f.running === true);
      const secondGitAt = lines.findIndex((f) => f.g === 2);
      expect(runningAt).toBeGreaterThanOrEqual(0);
      expect(runningAt).toBeLessThan(secondGitAt);
    });
  });

  it("ends the pipe after the no-drain timeout when output never drains", async () => {
    vi.useFakeTimers();
    const gated = gatedStream();
    const input = new PassThrough();
    let ended = 0;
    runSide({
      ready: { schema: [2, 2], version: "1.0.0" },
      input,
      output: gated.stream,
      accept: () => {},
      git: async () => ({ stdout: Buffer.from("x".repeat(1000)), stderr: "" }),
      pipeMaxBufferedBytes: 512,
      pipeNoDrainMs: 100,
      onEnd: () => ended++,
    });
    try {
      gated.hold();
      input.write(JSON.stringify({ g: 1, git: { cwd: "/r", args: ["A"], env: {} } }) + "\n");
      await vi.advanceTimersByTimeAsync(20);
      expect(ended).toBe(0);
      await vi.advanceTimersByTimeAsync(120);
      expect(ended).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
