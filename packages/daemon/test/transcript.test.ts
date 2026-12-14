// @module-tag user-visible
import { appendFileSync, mkdirSync, mkdtempSync, openSync, writeSync, closeSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionMessages, getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { cliTurnRunning, JsonlTail, parseJsonl, transcriptEnd, tuiHolders } from "../src/transcript.ts";

const line = (o: object) => JSON.stringify(o) + "\n";

describe("parseJsonl", () => {
  it("parses each line, skips blank and unparsable lines, and a last line without newline", { tags: ["regression"] }, async () => {
    expect(await parseJsonl(Buffer.from('{"a":1}\n\nnot json\n{"b":2}'))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("reads CRLF lines, a cut last line only when it ends at `end`, and a very long line", { tags: ["regression"] }, async () => {
    expect(await parseJsonl(Buffer.from('{"a":1}\r\n{"b":2}\r\n'))).toEqual([{ a: 1 }, { b: 2 }]);
    const long = "x".repeat(3_000_000);
    expect(await parseJsonl(Buffer.from(`{"long":"${long}"}\n{"cut":`), 3_000_012)).toEqual([{ long }]);
    expect(await parseJsonl(Buffer.from('{"a":1}\n{"cut":'))).toEqual([{ a: 1 }]);
  });

  it("stops at end, and yields to the event loop between slices", { tags: ["regression"] }, async () => {
    const buf = Buffer.from(Array.from({ length: 2000 }, (_, i) => JSON.stringify({ i })).join("\n") + "\n");
    const order: string[] = [];
    setImmediate(() => order.push("immediate"));
    const parsed = await parseJsonl(buf, buf.length, 0);
    order.push("done");
    expect(parsed).toHaveLength(2000);
    expect(order).toEqual(["immediate", "done"]);
    expect(await parseJsonl(Buffer.from('{"a":1}\n{"b":2}\n'), 8)).toEqual([{ a: 1 }]);
  });
});

describe("JsonlTail", () => {
  it("a multi-byte character split across two reads is whole in the entry; a cut last line waits", { tags: ["regression"] }, async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    const bytes = Buffer.from(line({ uuid: "a", text: "é€😀 ok" }) + line({ uuid: "b" }));
    const cut = bytes.indexOf(Buffer.from("€")) + 1; // inside the 3-byte character
    writeFileSync(file, bytes.subarray(0, cut));
    const tail = new JsonlTail();
    await tail.read(file);
    expect(tail.entries).toEqual([]);
    appendFileSync(file, bytes.subarray(cut));
    await tail.read(file);
    expect(tail.entries).toEqual([{ uuid: "a", text: "é€😀 ok" }, { uuid: "b" }]);
  });

  it("overlapping reads run one after another: no entry twice", { tags: ["regression"] }, async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    writeFileSync(file, line({ uuid: "a" }) + line({ uuid: "b" }) + line({ uuid: "c" }));
    const tail = new JsonlTail();
    await Promise.all([tail.read(file), tail.read(file)]);
    appendFileSync(file, line({ uuid: "d" }));
    await Promise.all([tail.read(file), tail.read(file)]);
    expect(tail.entries.map((e) => e.uuid)).toEqual(["a", "b", "c", "d"]);
  });

  it("reads only the bytes added since the last read, leaves a cut last line for the next read, starts over on a shorter file", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    writeFileSync(file, line({ uuid: "a" }) + line({ uuid: "b" }));
    const tail = new JsonlTail();
    await tail.read(file);
    expect(tail.entries).toEqual([{ uuid: "a" }, { uuid: "b" }]);
    // Overwrite line "a" in place (same length): a reader that starts over would see "x"; this one reads on from its offset.
    const fd = openSync(file, "r+");
    writeSync(fd, line({ uuid: "x" }), 0);
    closeSync(fd);
    appendFileSync(file, line({ uuid: "c" }) + '{"uuid":"d"');
    await tail.read(file);
    expect(tail.entries.map((e) => e.uuid)).toEqual(["a", "b", "c"]);
    appendFileSync(file, "}\nnot json\n");
    await tail.read(file);
    expect(tail.entries.map((e) => e.uuid)).toEqual(["a", "b", "c", "d"]);
    writeFileSync(file, line({ uuid: "z" }));
    await tail.read(file);
    expect(tail.entries).toEqual([{ uuid: "z" }]);
  });

  it("keeps the newest entries, and a later append parses after a trim", { tags: ["regression"] }, async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    writeFileSync(file, ["e1", "e2", "e3", "e4", "e5"].map((uuid) => line({ uuid })).join(""));
    const tail = new JsonlTail({ maxEntries: 2 });
    await tail.read(file);
    tail.trim();
    expect(tail.entries.map((e) => e.uuid)).toEqual(["e4", "e5"]);
    // The offset bookkeeping survived the trim: the next read still starts after the last line read.
    appendFileSync(file, line({ uuid: "e6" }));
    await tail.read(file);
    tail.trim();
    expect(tail.entries.map((e) => e.uuid)).toEqual(["e5", "e6"]);
  });

  it("survives repeated trim and append cycles", { tags: ["regression"] }, async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    writeFileSync(file, line({ uuid: "e0" }));
    const tail = new JsonlTail({ maxEntries: 2 });
    await tail.read(file);
    tail.trim();
    for (let n = 1; n <= 6; n++) {
      appendFileSync(file, line({ uuid: `e${n}` }));
      await tail.read(file);
      tail.trim();
      expect(tail.entries.map((e) => e.uuid)).toEqual(n > 1 ? [`e${n - 1}`, `e${n}`] : ["e0", "e1"]);
    }
  });

  it("a reset re-read returns every entry, as an untrimmed tail does", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    writeFileSync(file, ["a", "b", "c"].map((uuid) => line({ uuid })).join(""));
    const untrimmed = new JsonlTail();
    await untrimmed.read(file);
    const windowed = new JsonlTail({ maxEntries: 1 });
    await windowed.read(file);
    windowed.trim();
    expect(windowed.entries.map((e) => e.uuid)).toEqual(["c"]);
    // The sync's fallback: forget the window and read the file from its start.
    windowed.reset();
    await windowed.read(file);
    expect(windowed.entries).toEqual(untrimmed.entries);
  });

  it("knows where a retained entry starts and forgets a trimmed one", { tags: ["regression"] }, async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "t.jsonl");
    const text = line({ uuid: "a" }) + line({ uuid: "b" }) + line({ uuid: "c" });
    writeFileSync(file, text);
    const tail = new JsonlTail({ maxEntries: 2 });
    await tail.read(file);
    expect(tail.offsetOf("a")).toBe(0);
    expect(tail.offsetOf("c")).toBe(Buffer.byteLength(line({ uuid: "a" }) + line({ uuid: "b" })));
    tail.trim();
    expect(tail.offsetOf("a")).toBeUndefined();
    expect(tail.windowStart).toBe(Buffer.byteLength(line({ uuid: "a" })));
    expect(tail.retainedBytes()).toBe(Buffer.byteLength(text) - tail.windowStart);
  });

  it("as an SDK session store, gives getSessionMessages() the main chain the CLI's file holds", async () => {
    const id = "6f1d2c3b-4a5e-4f60-8a7b-9c8d7e6f5a4b";
    const at = "2026-10-04T10:00:00.000Z";
    const base = { sessionId: id, isSidechain: false, timestamp: at, cwd: "/p", userType: "external" };
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), `${id}.jsonl`);
    writeFileSync(
      file,
      line({ ...base, type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "hi" } }) +
        line({ ...base, type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" } }),
    );
    const tail = new JsonlTail();
    await tail.read(file);
    const chain = await getSessionMessages(id, { dir: "/p", sessionStore: tail.store() });
    expect(chain.map((m) => m.uuid)).toEqual(["u1", "a1"]);
  });

  it("as a subagent run store, gives getSubagentMessages() the run's chain from the retained window", { tags: ["contract"] }, async () => {
    const id = "6f1d2c3b-4a5e-4f60-8a7b-9c8d7e6f5a4b";
    const base = { sessionId: id, isSidechain: true, timestamp: "2026-10-04T10:00:00.000Z", cwd: "/p" };
    const file = join(mkdtempSync(join(tmpdir(), "tail-")), "agent-ab12.jsonl");
    writeFileSync(
      file,
      line({ ...base, type: "user", uuid: "su1", parentUuid: null, message: { role: "user", content: "do it" } }) +
        line({ ...base, type: "assistant", uuid: "sa1", parentUuid: "su1", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } }) +
        line({ type: "agent_metadata", uuid: "meta", sessionId: id, toolUseId: "toolu_x", parentAgentId: null }),
    );
    const tail = new JsonlTail({ maxEntries: 2 });
    await tail.read(file);
    tail.trim();
    // The window keeps the newest two lines (the reply and the metadata): the chain it yields starts there.
    const chain = await getSubagentMessages(id, "ab12", { sessionStore: tail.store() });
    expect(chain.map((m) => m.uuid)).toEqual(["sa1"]);
  });
});

describe("cliTurnRunning", () => {
  it("true only for a live CLI process whose session file names the session as busy or waiting", () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "claude-"));
    expect(cliTurnRunning(claudeDir, "s1")).toBe(false);
    mkdirSync(join(claudeDir, "sessions"));
    const write = (pid: number, o: object) => writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ pid, ...o }));
    write(process.pid, { sessionId: "s1", status: "idle" });
    expect(cliTurnRunning(claudeDir, "s1")).toBe(false);
    write(process.pid, { sessionId: "s1", status: "waiting" });
    expect(cliTurnRunning(claudeDir, "s1")).toBe(true);
    expect(cliTurnRunning(claudeDir, "s2")).toBe(false);
    write(process.pid, { sessionId: "s1", status: "busy" });
    expect(cliTurnRunning(claudeDir, "s1")).toBe(true);
    // An exited process left its file behind.
    write(process.pid, { sessionId: "other" });
    write(2 ** 22 + 1, { sessionId: "s1", status: "busy" });
    expect(cliTurnRunning(claudeDir, "s1")).toBe(false);
    writeFileSync(join(claudeDir, "sessions", "7.json"), "{not json");
    expect(cliTurnRunning(claudeDir, "s1")).toBe(false);
  });
});

describe("transcriptEnd (GH-239)", () => {
  const rec = (type: string, extra = {}) => line({ type, uuid: `${type}-${Math.random()}`, ...extra });
  it("gives the size and the last main-chain user or assistant record; skips subagent records, other types and a cut last line", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "end-")), "t.jsonl");
    const text = rec("user") + rec("assistant", { message: { stop_reason: "end_turn" } }) + rec("assistant", { isSidechain: true }) + rec("artifact-autoreact-ledger") + '{"type":"user","cut';
    writeFileSync(file, text);
    const end = await transcriptEnd(file);
    expect(end.size).toBe(Buffer.byteLength(text));
    expect(end.last).toMatchObject({ type: "assistant", message: { stop_reason: "end_turn" }, parent_tool_use_id: null });
  });

  it("reads only the tail: a record before it is not found, a cut first line is skipped", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "end-")), "t.jsonl");
    writeFileSync(file, rec("assistant") + rec("summary", { pad: "x".repeat(200) }));
    expect((await transcriptEnd(file, 100)).last).toBeUndefined();
    expect((await transcriptEnd(file)).last?.type).toBe("assistant");
  });
});

describe("tuiHolders", () => {
  it("maps conversations a live terminal CLI holds, skipping SDK CLIs and dead pids", () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "claude-"));
    mkdirSync(join(claudeDir, "sessions"));
    const write = (pid: number, o: object) => writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ pid, ...o }));
    write(process.pid, { sessionId: "tui-1", entrypoint: "cli", status: "busy" });
    write(process.ppid, { sessionId: "sdk-1", entrypoint: "sdk-ts", status: "busy" });
    write(2 ** 22 + 1, { sessionId: "dead-1", entrypoint: "cli", status: "busy" });
    const held = tuiHolders(claudeDir);
    expect(held.get("tui-1")).toBe("busy");
    expect(held.has("dead-1")).toBe(false);
    expect(held.has("sdk-1")).toBe(false);
  });

  it("an absent sessions folder is an empty map", () => {
    expect(tuiHolders(mkdtempSync(join(tmpdir(), "claude-"))).size).toBe(0);
  });
});
