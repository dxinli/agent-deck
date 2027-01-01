// @module-tag contract
// GH-549 / ADR 0023: the Side wire protocol. The frame lines below are pinned: a Hub reads every frame an attach server writes, and an attach server understands every line a Hub writes.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { parseSideFrame, schemaOverlap } from "../src/side-frame.ts";
import { createSides, mismatchMessage, runSide, type SideProcess } from "../src/sides.ts";
import { sideTarget } from "../src/side-kinds.ts";

/** Daemon -> Hub lines of the previous build. */
const OLD_TO_HUB: [string, string][] = [
  ['{"ready":true,"killTree":true,"hb":true}', "ready"],
  ['{"ready":true}', "ready"],
  ['{"hb":1}', "hb"],
  ['{"running":true}', "running"],
  ['{"push":{"sessionId":"s","title":"t","body":"b"}}', "push"],
  ['{"c":1,"m":{"type":"x"}}', "message"],
  ['{"g":1,"out":"","err":""}', "git"],
  ['{"g":2,"out":"","err":"x","error":{"message":"m","code":1,"killed":false,"signal":null}}', "git"],
];

describe("frames stay readable", () => {
  it("a Hub parses every pinned Daemon line; a ready without build names none", () => {
    for (const [line, kind] of OLD_TO_HUB) {
      const r = parseSideFrame(line);
      expect(r, line).toMatchObject({ frame: { kind } });
    }
    expect(parseSideFrame('{"ready":true,"killTree":true,"hb":true}')).toMatchObject({ frame: { build: undefined } });
    expect(parseSideFrame('{"running":true}')).toEqual({ frame: { kind: "running", running: true } });
  });
  it("a Daemon line of the next build that this build does not know is dropped, not fatal; so are the frames of the old protocol (terminals, taken)", () => {
    for (const line of ['{"future":1}', '{"terminals":2}', '{"taken":1}']) expect(parseSideFrame(line), line).toEqual({ error: "unknown frame" });
  });
  it("ready with schema, version and startedBy parses; ready without schema parses too (the Hub then shows a mismatch)", () => {
    expect(parseSideFrame('{"ready":true,"killTree":true,"hb":true,"build":"1.2-3","schema":[1,2],"version":"1.1.0","startedBy":"attach"}')).toMatchObject({ frame: { kind: "ready", build: "1.2-3", schema: [1, 2], version: "1.1.0", startedBy: "attach" } });
    expect(parseSideFrame('{"ready":true}')).toMatchObject({ frame: { kind: "ready", schema: undefined, version: undefined, startedBy: undefined } });
  });
});

describe("an attach server serves the lines a Hub writes", () => {
  it("open, message, close, git, grace and heartbeat", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const opened: string[] = [];
    const msgs: unknown[] = [];
    const closed: string[] = [];
    let grace = 0;
    const git = vi.fn().mockResolvedValue({ stdout: Buffer.from("ok"), stderr: "" });
    const out: string[] = [];
    output.on("data", (b) => out.push(String(b)));
    runSide({ input, output, accept: (ws) => (opened.push("o"), ws.on("message", (m: unknown) => msgs.push(m)), ws.on("close", () => closed.push("x"))), git, onGrace: (ms) => (grace = ms) });
    for (const l of ['{"c":1,"o":1}', '{"c":1,"m":{"type":"ping"}}', '{"hb":1}', '{"grace":1800000}', '{"g":1,"git":{"cwd":"/r","args":["status"],"env":{}}}', '{"c":1,"x":1}']) input.write(l + "\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toEqual(["o"]);
    expect(msgs).toEqual([{ type: "ping" }]);
    expect(closed).toEqual(["x"]);
    expect(grace).toBe(1_800_000);
    expect(git).toHaveBeenCalledTimes(1);
    expect(out.join("")).toContain('{"g":1,"out":"b2s=","err":""}');
  });

  it("every line a Hub writes (hello, open, send, close, git, grace, heartbeat) has a pinned shape; the hello names the schema range", async () => {
    const SHAPES = ['["c","o"]', '["c","m"]', '["c","x"]', '["g","git"]', '["hb"]', '["grace"]', '["hello"]'];
    const stdin = new PassThrough();
    const sent: string[] = [];
    stdin.on("data", (b) => sent.push(...String(b).split("\n").filter(Boolean)));
    const stdout = new PassThrough();
    stdout.write('{"ready":true,"killTree":true,"hb":true,"build":"old","schema":[2,2],"version":"1.1.0"}\n{"running":false}\n');
    const proc: SideProcess = { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: () => {} };
    vi.useFakeTimers();
    try {
      const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: () => proc, key: () => "new", heartbeatMs: 1_000 });
      await sides.start("ssh:box");
      const c = sides.open("ssh:box", () => {})!;
      c.send({ type: "session.list" } as never);
      c.close();
      void sides.git("ssh:box", { cwd: "/r", args: ["status"], env: {} } as never).catch(() => {});
      await vi.advanceTimersByTimeAsync(2_000); // heartbeats
      const shapes = new Set(sent.map((l) => JSON.stringify(Object.keys(JSON.parse(l)).sort())));
      expect([...shapes].every((x) => SHAPES.includes(x)), [...shapes].join(" ")).toBe(true);
      expect(sent[0]).toBe('{"hello":{"schema":[2,2]}}');
      sides.close();
    } finally {
      vi.useRealTimers();
    }
  });

});

// ADR 0023: the range of side frame schemas decides whether two Hubs can attach; a mismatch row names which side updates.
it("schemaOverlap: ranges that share a number overlap", () => {
  expect(schemaOverlap([1, 1], [1, 1])).toBe(true);
  expect(schemaOverlap([1, 2], [2, 3])).toBe(true);
  expect(schemaOverlap([1, 1], [2, 2])).toBe(false);
  expect(schemaOverlap([3, 4], [1, 2])).toBe(false);
});

describe("schema [2, 2] baseline (ADR-0048)", () => {
  function readyProc(schema: [number, number], version: string): SideProcess {
    const exit = new EventEmitter();
    const stdout = new PassThrough();
    const proc = { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: () => exit.emit("exit", 0), on: (e: "exit", l: (c: number | null) => void) => exit.on(e, l) } as SideProcess;
    setTimeout(() => stdout.write(JSON.stringify({ ready: true, schema, version }) + "\n"), 1);
    return proc;
  }
  it("an old [1, x] Side shows the update-there mismatch; a newer Side means updating this Hub", async () => {
    for (const [schema, version, remoteOlder] of [
      [[1, 1], "1.1.0", true],
      [[3, 3], "3.0.0", false],
    ] as const) {
      const sides = createSides({ targets: [sideTarget("ssh", "box")], spawn: () => readyProc([...schema] as [number, number], version), key: () => "2.0.0", version: "2.0.0" });
      await expect(sides.start("ssh:box")).rejects.toThrow(remoteOlder ? "Update it there; it attaches by itself afterwards." : "Update this Agent Deck.");
      const row = sides.list().find((s) => s.id === "ssh:box")!;
      expect(row).toMatchObject({ state: "error", mismatch: { local: "2.0.0", remote: version, localSchema: [2, 2], remoteSchema: [...schema], remoteOlder } });
      sides.close();
    }
  });
});

describe("database relay frames (ADR-0048)", () => {
  it("pins the Side -> Hub relay frames and rejects malformed ones", () => {
    for (const [line, expected] of [
      ['{"db":{"r":1,"ok":true}}', { kind: "db", r: 1, ok: true }],
      ['{"db":{"r":2,"close":true}}', { kind: "db", r: 2, close: true }],
      ['{"db":{"r":3,"error":"source unavailable"}}', { kind: "db", r: 3, error: "source unavailable" }],
      ['{"db":{"r":4,"data":"aGk="}}', { kind: "db", r: 4, data: "aGk=" }],
    ] as const)
      expect(parseSideFrame(line), line).toEqual({ frame: expected });
    expect(parseSideFrame('{"db":{"r":1,"data":"not base64!"}}')).toEqual({ error: "unknown frame" });
    expect(parseSideFrame('{"db":{"r":1}}')).toEqual({ error: "unknown frame" });
  });

  it("accepts Hub -> Side relay open/data/close lines and answers an unavailable target with an error frame", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const out: string[] = [];
    output.on("data", (b) => out.push(String(b)));
    runSide({ input, output, accept: () => {}, databaseTarget: async () => undefined });
    input.write('{"db":{"r":7,"op":"open","sourceKey":"host:postgres:5432"}}\n');
    await vi.waitFor(() => expect(out.join("")).toContain('{"db":{"r":7,"error":"source unavailable"}}'));
    input.write('{"db":{"r":8,"data":"bad!"}}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(out.join("")).not.toContain('"r":8');
  });
});

const mismatch = (remoteOlder: boolean) => ({ local: "1.2.0", remote: "1.0.0", localSchema: [2, 2] as [number, number], remoteOlder });
it("mismatchMessage: an older remote is updated there, a newer remote means updating this Hub", () => {
  expect(mismatchMessage("SSH: box", mismatch(true))).toBe("SSH: box runs Agent Deck 1.0.0, this is 1.2.0: they cannot work together. Update it there; it attaches by itself afterwards.");
  expect(mismatchMessage("SSH: box", mismatch(false))).toBe("SSH: box runs Agent Deck 1.0.0, newer than this 1.2.0: they cannot work together. Update this Agent Deck.");
});
