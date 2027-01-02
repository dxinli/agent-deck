// @module-tag contract
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { omittedImage, parseOmitted, type Part } from "@agent-deck/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createCodexAdapter } from "../../src/cli/codex.ts";

// The read-only Codex rollout reader (GH-53, spike §4): hand-written sanitized rollouts in the real
// `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` layout replay through the adapter's
// `transcript.reader` and `tui.transcript`-shaped page/media/title seam. Never writes a rollout file.

const HOME = fileURLToPath(new URL("../fixtures/codex/home", import.meta.url));
const CWD = "/repo/demo";
const META = "11111111-1111-4111-8111-111111111111";
const MULTI = "22222222-2222-4222-8222-222222222222";
const TOOLS = "33333333-3333-4333-8333-333333333333";
const ERR = "44444444-4444-4444-8444-444444444444";
const PARENT = "55555555-5555-4555-8555-555555555555";
const CHILD = "66666666-6666-4666-8666-666666666666";
const TRUNC = "77777777-7777-4777-8777-777777777777";
const EMPTY = "88888888-8888-4888-8888-888888888888";
const IMG = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const GIF = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const FIXTURE_IMAGE_PATH = "/tmp/codex-clipboard-AbC123.png";
const DAY = join("sessions", "2026", "12", "18");
const rolloutPath = (home: string, id: string, stamp: string) => join(home, DAY, `rollout-2026-12-18T${stamp}-${id}.jsonl`);

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const adapterAt = (home: string) => createCodexAdapter({ codexHome: home });
const fileOf = (home: string, id: string, stamp: string) => rolloutPath(home, id, stamp);
const refOf = (home: string, id: string, stamp: string) => ({ file: fileOf(home, id, stamp), id, cwd: CWD });
const hashOf = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const statOf = (file: string) => {
  const s = statSync(file);
  return { size: s.size, mtimeMs: s.mtimeMs, hash: hashOf(file) };
};
const types = (parts: Part[]) => parts.map((p) => p.type);

const copyHome = () => {
  const home = temp("codex-reader-home-");
  cpSync(HOME, home, { recursive: true });
  return home;
};

describe("Codex rollout reader", () => {
  it("is configured on the adapter and reads a metadata-only rollout without inventing parts", async () => {
    const adapter = adapterAt(HOME);
    expect(adapter.transcript.reader).toBeDefined();
    const file = fileOf(HOME, META, "11-00-00");
    const before = statOf(file);
    const page = await adapter.transcript.reader!.page({ file, id: META, cwd: CWD });
    expect(page).toEqual({ parts: [], transcriptId: META, title: "Metadata only title" });
    expect(await adapter.transcript.reader!.title({ file, id: META, cwd: CWD })).toBe("Metadata only title");
    expect(statOf(file)).toEqual(before);
    // The index title is also what the external list row shows; child rollouts are never listed.
    const listed = await adapter.transcript.list();
    expect(listed.find((t) => t.sessionId === META)).toMatchObject({ summary: "Metadata only title", cwd: CWD });
    expect(listed.some((t) => t.sessionId === CHILD)).toBe(false);
    expect(await adapter.transcript.find(CHILD, CWD)).toBeUndefined();
  });

  it("maps multiple turns to user/assistant parts, filters harness messages and dedupes the response_item/item_completed pair", async () => {
    const adapter = adapterAt(HOME);
    const file = fileOf(HOME, MULTI, "11-05-00");
    const before = statOf(file);
    const reader = adapter.transcript.reader!;
    const page = await reader.page({ file, id: MULTI, cwd: CWD });
    expect(page.transcriptId).toBe(MULTI);
    expect(page.title).toBe("say hi");
    expect(types(page.parts)).toEqual(["user_text", "assistant_text", "user_text", "assistant_text"]);
    expect(page.parts).toMatchObject([
      { type: "user_text", id: "item_u1", text: "say hi", images: [] },
      { type: "assistant_text", id: "msg_a1", text: "hello", streaming: false },
      { type: "user_text", id: "item_u2", text: "hello again", images: [] },
      { type: "assistant_text", id: "msg_a2", text: "second answer", streaming: false },
    ]);
    // No developer/skills/environment text leaked in.
    const allText = JSON.stringify(page.parts);
    expect(allText).not.toContain("skills_instructions");
    expect(allText).not.toContain("environment_context");
    expect(await reader.title({ file, id: MULTI, cwd: CWD })).toBe("say hi");
    expect(statOf(file)).toEqual(before);
  });

  it("reads an old anchored page straight from the recorded file offset (beyond the retained window)", async () => {
    const home = temp("codex-range-");
    const day = join(home, DAY);
    mkdirSync(day, { recursive: true });
    const id = "99999999-9999-4999-8999-999999999999";
    const file = join(day, `rollout-2026-12-18T12-00-00-${id}.jsonl`);
    const rows: string[] = [];
    let ordinal = 0;
    for (let i = 0; i < 1100; i++) {
      const user = `question ${i}`;
      const answer = `answer ${i}`;
      rows.push(JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal: ordinal++, type: "response_item", payload: { type: "message", id: `msg_u${i}`, role: "user", content: [{ type: "input_text", text: user }] } }));
      rows.push(JSON.stringify({ timestamp: "2026-12-18T12:00:00.001Z", ordinal: ordinal++, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: `item_u${i}`, content: [{ type: "input_text", text: user }] } } }));
      rows.push(JSON.stringify({ timestamp: "2026-12-18T12:00:00.002Z", ordinal: ordinal++, type: "response_item", payload: { type: "message", id: `msg_a${i}`, role: "assistant", content: [{ type: "output_text", text: answer }] } }));
    }
    writeFileSync(file, rows.join("\n") + "\n");
    const reader = adapterAt(home).transcript.reader!;
    const ref = { file, id, cwd: CWD };
    await reader.page(ref, { limit: 10 });
    const first = await reader.page(ref, { anchor: "item_u0", limit: 4 });
    expect(first.parts.map((p) => p.id)).toEqual(["item_u0", "msg_a0", "item_u1", "msg_a1"]);
    expect(first.newer).toBeTruthy();
    expect(first.older).toBe("item_u0");
    const next = await reader.page(ref, { after: first.newer, limit: 4 });
    expect(next.parts.map((p) => p.id)).toEqual(["item_u2", "msg_a2", "item_u3", "msg_a3"]);
  });

  it("serves the full-session prompt index and anchored forward pages", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const ref = refOf(HOME, MULTI, "11-05-00");
    const index = await reader.prompts!(ref);
    expect(index.reset).toBe(true);
    expect(index.prompts).toEqual([
      { id: "item_u1", question: "say hi", answer: "hello", images: 0 },
      { id: "item_u2", question: "hello again", answer: "second answer", images: 0 },
    ]);
    const first = await reader.page(ref, { anchor: "item_u1", limit: 2 });
    expect(first.parts.map((p) => p.id)).toEqual(["item_u1", "msg_a1"]);
    expect(first.newer).toBeTruthy();
    expect(first.older).toBeUndefined();
    const next = await reader.page(ref, { after: first.newer, limit: 2 });
    expect(next.parts.map((p) => p.id)).toEqual(["item_u2", "msg_a2"]);
    expect(next.newer).toBeUndefined();
    await expect(reader.page(ref, { anchor: "nope" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("pages by part id and rejects an invalid limit or unknown before", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const ref = refOf(HOME, MULTI, "11-05-00");
    const newest = await reader.page(ref, { limit: 2 });
    expect(newest.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["hello again", "second answer"]);
    expect(newest.older).toBe("item_u2");
    const older = await reader.page(ref, { before: newest.older!, limit: 2 });
    expect(older.parts.map((p) => (p.type === "user_text" || p.type === "assistant_text" ? p.text : p.type))).toEqual(["say hi", "hello"]);
    expect(older.older).toBeUndefined();
    expect(older.title).toBe("say hi");
    await expect(reader.page(ref, { limit: 0 })).rejects.toMatchObject({ code: "bad_request" });
    await expect(reader.page(ref, { limit: 301 })).rejects.toMatchObject({ code: "bad_request" });
    await expect(reader.page(ref, { before: "no-such-part" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("maps exec_command calls and results from structured CommandExecution, with function_call_output fallback and failures", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const file = fileOf(HOME, TOOLS, "11-10-00");
    const before = statOf(file);
    const page = await reader.page({ file, id: TOOLS, cwd: CWD });
    expect(page.title).toBe("Tool demo");
    expect(types(page.parts)).toEqual([
      "user_text",
      "tool_call",
      "tool_result",
      "assistant_text",
      "user_text",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "assistant_text",
    ]);
    const byId = (id: string) => page.parts.find((p) => p.id === id)!;
    // Structured success: exec_command is rendered as Bash with a command field.
    expect(byId("call_resp_1")).toMatchObject({ type: "tool_call", toolUseId: "call_resp_1", tool: "Bash", input: { command: "echo hello-from-codex", workdir: CWD }, status: "done" });
    expect(byId("call_resp_1:result")).toMatchObject({ type: "tool_result", toolUseId: "call_resp_1", output: "hello-from-codex\n", isError: false });
    // Structured failure wins over the function_call_output text.
    expect(byId("call_resp_2")).toMatchObject({ type: "tool_call", tool: "Bash", status: "error", exitCode: 1, input: { command: "touch /repo/demo/need-approval.txt", workdir: CWD } });
    expect(byId("call_resp_2:result")).toMatchObject({ output: "Command denied by sandbox", isError: true });
    // Fallback when no CommandExecution item is present.
    expect(byId("call_resp_3")).toMatchObject({ type: "tool_call", tool: "Bash", status: "error", exitCode: 2, input: { command: "exit 2", workdir: CWD } });
    expect(byId("call_resp_3:result")).toMatchObject({ toolUseId: "call_resp_3", isError: true });
    expect(String((byId("call_resp_3:result") as { output?: unknown }).output)).toContain("Process exited with code 2");
    // A failed spawn_agent attempt (not a CollabAgentToolCall) stays an error tool card, not a subagent.
    expect(byId("call_resp_4")).toMatchObject({ type: "tool_call", tool: "spawn_agent", status: "error" });
    expect(byId("call_resp_4:result")).toMatchObject({ output: "unsupported call: spawn_agent", isError: true });
    expect(statOf(file)).toEqual(before);
  });

  it("maps task_complete errors, turn_aborted and compaction to notice/turn_interrupted/compaction parts", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const file = fileOf(HOME, ERR, "11-15-00");
    const page = await reader.page({ file, id: ERR, cwd: CWD });
    expect(page.title).toBe("error turn");
    expect(types(page.parts)).toEqual(["user_text", "notice", "user_text", "turn_interrupted", "compaction"]);
    expect(page.parts[1]).toMatchObject({ type: "notice", level: "warning" });
    expect((page.parts[1] as { text: string }).text).toContain("stream disconnected before completion");
    expect(page.parts[2]).toMatchObject({ type: "user_text", text: "interrupt me" });
    expect(page.parts[4]).toMatchObject({ type: "compaction", summary: "Summary of the earlier conversation." });
    // The harness <turn_aborted> message is not a user bubble, and the compaction pair is one part.
    expect(page.parts.some((p) => p.type === "user_text" && p.text.includes("turn_aborted"))).toBe(false);
    expect(page.parts.filter((p) => p.type === "compaction")).toHaveLength(1);
  });

  it("expresses a CollabAgentToolCall as a subagent run and attaches the child rollout parts under its parentId", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const file = fileOf(HOME, PARENT, "11-20-00");
    const page = await reader.page({ file, id: PARENT, cwd: CWD });
    expect(page.title).toBe("spawn helper"); // blank index thread_name falls back to the first prompt
    const top = page.parts.filter((p) => p.parentId === undefined);
    expect(types(top)).toEqual(["user_text", "subagent", "assistant_text"]);
    expect(top[1]).toMatchObject({ type: "subagent", id: "call_spawn_1", toolUseId: "call_spawn_1", description: "Do a tiny side task and reply with the word subok.", status: "done", startedAt: 1797590000800, endedAt: 1797590000900 });
    const childParts = page.parts.filter((p) => p.parentId === "call_spawn_1");
    expect(types(childParts)).toEqual(["user_text", "tool_call", "tool_result", "assistant_text"]);
    expect(childParts[1]).toMatchObject({ type: "tool_call", id: "call_child_1", tool: "Bash", input: { command: "echo subok", workdir: CWD }, status: "done" });
    expect(childParts[2]).toMatchObject({ type: "tool_result", id: "call_child_1:result", output: "subok\n", isError: false });
    expect(childParts[3]).toMatchObject({ type: "assistant_text", id: "msg_ca1", text: "subok" });
    expect(adapter.transcript.file(CWD, CHILD)).toBeUndefined();
  });

  it("handles a truncated last line, an empty file and missing files without throwing", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const truncated = await reader.page(refOf(HOME, TRUNC, "11-25-00"));
    expect(truncated.title).toBe("partial prompt");
    expect(types(truncated.parts)).toEqual(["user_text", "assistant_text"]);
    expect(truncated.parts).toMatchObject([
      { type: "user_text", text: "partial prompt" },
      { type: "assistant_text", text: "partial answer" },
    ]);
    const empty = await reader.page(refOf(HOME, EMPTY, "11-30-00"));
    expect(empty).toEqual({ parts: [], transcriptId: EMPTY });
    expect(await reader.title(refOf(HOME, EMPTY, "11-30-00"))).toBeUndefined();
    const missing = await reader.page({ file: join(HOME, DAY, "rollout-missing.jsonl"), id: "missing", cwd: CWD });
    expect(missing).toEqual({ parts: [], transcriptId: "missing" });
    expect(await reader.title({ file: join(HOME, DAY, "rollout-missing.jsonl"), id: "missing", cwd: CWD })).toBeUndefined();
    await expect(reader.page({ file: join(HOME, DAY, "rollout-missing.jsonl"), id: "missing", cwd: CWD }, { before: "x" })).rejects.toMatchObject({ code: "bad_request" });
    // A completely unreadable/non-JSON file yields an empty page rather than a crash.
    const home = temp("codex-garbage-");
    const day = join(home, DAY);
    mkdirSync(day, { recursive: true });
    const garbage = join(day, `rollout-2026-12-18T00-00-00-99999999-9999-4999-8999-999999999999.jsonl`);
    writeFileSync(garbage, "not json\n{\"type\":\"session_meta\",\n");
    const bad = adapterAt(home);
    expect(await bad.transcript.reader!.page({ file: garbage, id: "g", cwd: CWD })).toEqual({ parts: [], transcriptId: "g" });
    expect(await bad.transcript.list()).toEqual([]);
  });

  it("degrades on corrupt or non-rollout compressed files without breaking the list or reader", async () => {
    const home = copyHome();
    const multi = fileOf(home, MULTI, "11-05-00");
    const multiZst = `${multi}.zst`;
    writeFileSync(multiZst, zstdCompressSync(readFileSync(multi)));
    rmSync(multi);
    const day = join(home, DAY);
    const GARBAGE = "99999999-9999-4999-8999-999999999999";
    const TRUNC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const NOTJSON = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const garbage = join(day, `rollout-2026-12-18T12-00-00-${GARBAGE}.jsonl.zst`);
    const truncated = join(day, `rollout-2026-12-18T12-01-00-${TRUNC}.jsonl.zst`);
    const notJson = join(day, `rollout-2026-12-18T12-02-00-${NOTJSON}.jsonl.zst`);
    writeFileSync(garbage, "not zstd at all");
    writeFileSync(truncated, zstdCompressSync(Buffer.from(JSON.stringify({ type: "session_meta", payload: { id: TRUNC, cwd: CWD } }) + "\n" + "x".repeat(500) + "\n")).subarray(0, 10));
    writeFileSync(notJson, zstdCompressSync(Buffer.from("not json\n")));

    const adapter = adapterAt(home);
    const listed = await adapter.transcript.list();
    expect(listed.some((t) => t.sessionId === MULTI && t.filePath === multiZst)).toBe(true);
    expect(listed.some((t) => t.sessionId === META)).toBe(true);
    expect(listed.some((t) => t.filePath === garbage || t.filePath === truncated || t.filePath === notJson)).toBe(false);

    const reader = adapter.transcript.reader!;
    for (const [file, id] of [
      [garbage, GARBAGE],
      [truncated, TRUNC],
      [notJson, NOTJSON],
    ] as const) {
      expect(await reader.page({ file, id, cwd: CWD })).toMatchObject({ parts: [], transcriptId: id });
      expect(await reader.title({ file, id, cwd: CWD })).toBeUndefined();
    }
    await expect(reader.page({ file: garbage, id: GARBAGE, cwd: CWD }, { before: "p" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("follows appends incrementally (including a split line), reloads on a rewrite, and reads session_index title changes", async () => {
    const home = copyHome();
    const adapter = adapterAt(home);
    const reader = adapter.transcript.reader!;
    const file = fileOf(home, MULTI, "11-05-00");
    const ref = { file, id: MULTI, cwd: CWD };
    expect(types((await reader.page(ref)).parts)).toHaveLength(4);

    // A complete appended assistant message (response_item only; no duplicate).
    const extra = JSON.stringify({ timestamp: "2026-12-18T11:06:00.000Z", ordinal: 30, type: "response_item", payload: { type: "message", id: "msg_a3", role: "assistant", content: [{ type: "output_text", text: "third answer" }] } });
    appendFileSync(file, extra + "\n");
    let page = await reader.page(ref);
    expect(types(page.parts)).toEqual(["user_text", "assistant_text", "user_text", "assistant_text", "assistant_text"]);
    expect(page.parts.at(-1)).toMatchObject({ id: "msg_a3", text: "third answer" });
    expect(page.title).toBe("say hi");

    // A line cut mid-write is ignored until its newline arrives, then appears once.
    const cut = JSON.stringify({ timestamp: "2026-12-18T11:07:00.000Z", ordinal: 31, type: "response_item", payload: { type: "message", id: "msg_a4", role: "assistant", content: [{ type: "output_text", text: "fourth answer" }] } });
    const half = cut.slice(0, Math.floor(cut.length / 2));
    appendFileSync(file, half);
    page = await reader.page(ref);
    expect(page.parts).toHaveLength(5);
    appendFileSync(file, cut.slice(half.length) + "\n");
    page = await reader.page(ref);
    expect(page.parts).toHaveLength(6);
    expect(page.parts.at(-1)).toMatchObject({ id: "msg_a4", text: "fourth answer" });

    // A rewrite to a shorter file reloads rather than keeping stale parts.
    const one = JSON.stringify({ timestamp: "2026-12-18T11:08:00.000Z", ordinal: 0, type: "session_meta", payload: { id: MULTI, cwd: CWD, source: "cli", thread_source: "user" } }) + "\n" +
      JSON.stringify({ timestamp: "2026-12-18T11:08:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "only_user", content: [{ type: "text", text: "rewritten prompt" }] } } }) + "\n";
    writeFileSync(file, one);
    page = await reader.page(ref);
    expect(types(page.parts)).toEqual(["user_text"]);
    expect(page.parts[0]).toMatchObject({ id: "only_user", text: "rewritten prompt" });

    // session_index title wins over the first prompt and updates when the index changes.
    const index = join(home, "session_index.jsonl");
    writeFileSync(index, JSON.stringify({ id: MULTI, thread_name: "Renamed title", updated_at: "2026-12-18T12:00:00Z" }) + "\n");
    expect(await reader.title(ref)).toBe("Renamed title");
    expect((await reader.page(ref)).title).toBe("Renamed title");
    // A same-size rewrite within one timestamp tick is still detected once its stat fingerprint (mtime) changes.
    writeFileSync(index, JSON.stringify({ id: MULTI, thread_name: "Second rename", updated_at: "2026-12-18T12:01:00Z" }) + "\n");
    utimesSync(index, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
    expect(await reader.title(ref)).toBe("Second rename");
  });

  it("reloads a compressed rollout on stamp change and follows appended rows and rewrites", async () => {
    const home = copyHome();
    const multi = fileOf(home, MULTI, "11-05-00");
    const raw = readFileSync(multi);
    const multiZst = `${multi}.zst`;
    writeFileSync(multiZst, zstdCompressSync(raw));
    rmSync(multi);
    const adapter = adapterAt(home);
    const reader = adapter.transcript.reader!;
    const ref = { file: multiZst, id: MULTI, cwd: CWD };
    const bump = () => utimesSync(multiZst, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));

    let page = await reader.page(ref);
    expect(page.parts).toHaveLength(4);
    expect(page.contextUsage).toMatchObject({ totalTokens: 2, maxTokens: 258400 });

    // Recompress the rollout with a new assistant row and a new context window usage. The stamp change rebuilds the
    // compressed rollout from scratch (no byte-offset append) and the new parts/usage appear.
    const extra = [
      JSON.stringify({ timestamp: "2026-12-18T11:06:00.000Z", ordinal: 30, type: "response_item", payload: { type: "message", id: "msg_a3", role: "assistant", content: [{ type: "output_text", text: "compressed answer" }] } }),
      JSON.stringify({ timestamp: "2026-12-18T11:07:00.000Z", ordinal: 31, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 }, model_context_window: 10000 } } }),
    ].join("\n") + "\n";
    writeFileSync(multiZst, zstdCompressSync(Buffer.concat([raw, Buffer.from(extra)])));
    bump();
    page = await reader.page(ref);
    expect(types(page.parts)).toEqual(["user_text", "assistant_text", "user_text", "assistant_text", "assistant_text"]);
    expect(page.parts.at(-1)).toMatchObject({ id: "msg_a3", text: "compressed answer" });
    expect(page.contextUsage).toMatchObject({ totalTokens: 1050, maxTokens: 10000, percentage: 11 });
    expect(page.title).toBe("say hi");

    // A rewrite to a shorter compressed rollout reloads rather than keeping stale parts.
    const one = [
      JSON.stringify({ type: "session_meta", payload: { id: MULTI, cwd: CWD, source: "cli", thread_source: "user" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "only_user", content: [{ type: "text", text: "rewritten compressed prompt" }] } } }),
    ].join("\n") + "\n";
    writeFileSync(multiZst, zstdCompressSync(one));
    bump();
    page = await reader.page(ref);
    expect(types(page.parts)).toEqual(["user_text"]);
    expect(page.parts[0]).toMatchObject({ id: "only_user", text: "rewritten compressed prompt" });
    expect(page.title).toBe("rewritten compressed prompt");
    expect(page.contextUsage).toBeUndefined();
  });

  it("attaches compressed child rollout parts to a parent subagent run", async () => {
    const plain = adapterAt(HOME);
    const home = copyHome();
    const child = fileOf(home, CHILD, "11-21-00");
    writeFileSync(`${child}.zst`, zstdCompressSync(readFileSync(child)));
    rmSync(child);
    const page = await adapterAt(home).transcript.reader!.page(refOf(home, PARENT, "11-20-00"));
    expect(page).toEqual(await plain.transcript.reader!.page(refOf(HOME, PARENT, "11-20-00")));
    expect(page.parts.filter((p) => p.parentId === "call_spawn_1").map((p) => p.type)).toEqual(["user_text", "tool_call", "tool_result", "assistant_text"]);
  });

  it("reports the newest context window usage from token_count / token_usage_record, and follows appends", async () => {
    const home = copyHome();
    const adapter = adapterAt(home);
    const reader = adapter.transcript.reader!;
    const file = fileOf(home, MULTI, "11-05-00");
    const ref = { file, id: MULTI, cwd: CWD };
    // A rollout with no usable usage or window has no context.
    expect(await reader.context?.(refOf(HOME, META, "11-00-00"))).toBeUndefined();
    // The fixture has a token_usage_record (2 tokens) under the task's model_context_window (258400).
    expect((await reader.page(ref)).contextUsage).toMatchObject({ totalTokens: 2, maxTokens: 258400 });
    const row = JSON.stringify({
      timestamp: "2026-12-18T11:00:30.000Z",
      ordinal: 40,
      type: "event_msg",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050 }, model_context_window: 10000 } },
    });
    appendFileSync(file, row + "\n");
    const page = await reader.page(ref);
    expect(page.contextUsage).toMatchObject({
      totalTokens: 1050,
      maxTokens: 10000,
      percentage: 11,
      categories: [
        { name: "Used", tokens: 1050, kind: "used" },
        { name: "Free", tokens: 8950, kind: "free" },
      ],
    });
    // The lightweight context query reads the same cached usage without returning transcript parts.
    expect(await reader.context?.(ref)).toMatchObject({ totalTokens: 1050, maxTokens: 10000, percentage: 11 });

    // Cached input and reasoning tokens are reported separately (subsets of input/output, not added to the total).
    const withBreakdown = JSON.stringify({
      timestamp: "2026-12-18T11:00:31.000Z",
      ordinal: 41,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 900, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 25, total_tokens: 1050 },
          model_context_window: 10000,
        },
      },
    });
    appendFileSync(file, withBreakdown + "\n");
    expect(await reader.context?.(ref)).toMatchObject({
      totalTokens: 1050,
      maxTokens: 10000,
      percentage: 11,
      breakdown: { inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 },
    });

    // Compaction keeps the last usage until the next usage row; a lower row after compaction replaces it without stale fields.
    appendFileSync(file, JSON.stringify({ timestamp: "2026-12-18T11:00:32.000Z", ordinal: 42, type: "compacted", payload: { message: "summary", window_id: "window-1" } }) + "\n");
    expect(await reader.context?.(ref)).toMatchObject({ totalTokens: 1050, breakdown: { inputTokens: 900, cachedInputTokens: 400 } });
    appendFileSync(
      file,
      JSON.stringify({ timestamp: "2026-12-18T11:00:33.000Z", ordinal: 43, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 300, output_tokens: 20, total_tokens: 320 }, model_context_window: 10000 } } }) + "\n",
    );
    const after = await reader.context?.(ref);
    expect(after).toMatchObject({ totalTokens: 320, maxTokens: 10000, percentage: 3, breakdown: { inputTokens: 300, outputTokens: 20 } });
    expect(after?.breakdown).not.toHaveProperty("cachedInputTokens");
    expect(after?.breakdown).not.toHaveProperty("reasoningTokens");
    expect((await reader.page(ref)).contextUsage).toEqual(after);
  });

it("reads compressed .jsonl.zst rollouts with the same titles, parts and context usage as plain JSONL", async () => {
    const plain = adapterAt(HOME);
    const home = copyHome();
    const multi = fileOf(home, MULTI, "11-05-00");
    const tools = fileOf(home, TOOLS, "11-10-00");
    const multiZst = `${multi}.zst`;
    const toolsZst = `${tools}.zst`;
    writeFileSync(multiZst, zstdCompressSync(readFileSync(multi)));
    writeFileSync(toolsZst, zstdCompressSync(readFileSync(tools)));
    rmSync(multi);
    rmSync(tools);

    const before = statOf(multiZst);
    const adapter = adapterAt(home);
    const reader = adapter.transcript.reader!;
    const multiRef = { file: multiZst, id: MULTI, cwd: CWD };
    const page = await reader.page(multiRef);
    expect(page).toEqual(await plain.transcript.reader!.page(refOf(HOME, MULTI, "11-05-00")));
    expect(page.title).toBe("say hi");
    expect(page.contextUsage).toMatchObject({ totalTokens: 2, maxTokens: 258400 });
    expect(await reader.title(multiRef)).toBe("say hi");

    const toolsRef = { file: toolsZst, id: TOOLS, cwd: CWD };
    expect(await reader.page(toolsRef)).toEqual(await plain.transcript.reader!.page(refOf(HOME, TOOLS, "11-10-00")));

    const listed = await adapter.transcript.list();
    expect(listed.find((t) => t.sessionId === MULTI)).toMatchObject({ summary: "say hi", firstPrompt: "say hi", filePath: multiZst });
    expect(listed.find((t) => t.sessionId === TOOLS)).toMatchObject({ summary: "Tool demo", filePath: toolsZst });
    expect(adapter.transcript.file(CWD, MULTI)).toBe(multiZst);
    expect(adapter.transcript.ownsPath(multiZst, CWD, MULTI)).toBe(true);
    expect(await adapter.transcript.find(MULTI, CWD)).toEqual({ file: multiZst, cwd: CWD });
    expect(statOf(multiZst)).toEqual(before);
  });

  it("serves media as absent for text-only rollouts and drops cached entries", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const ref = refOf(HOME, MULTI, "11-05-00");
    await reader.page(ref);
    expect(await reader.media(ref, "item_u1", 0)).toBeUndefined();
    reader.drop(ref.file);
    expect((await reader.page(ref)).parts).toHaveLength(4);
    reader.drop();
    expect((await reader.page(ref)).parts).toHaveLength(4);
  });

  it("extracts local_image and input_image prompt images and view_image/ImageView Read cards through the media seam", async () => {
    const home = copyHome();
    const imageDir = temp("codex-images-");
    const imagePath = join(imageDir, "codex-clipboard-AbC123.png");
    const imageBytes = Buffer.from(PNG, "base64");
    writeFileSync(imagePath, imageBytes);
    const file = fileOf(home, IMG, "12-00-00");
    // The sanitized fixture carries the observed /tmp/codex-clipboard-* path; point it at this test's fake image folder.
    writeFileSync(file, readFileSync(file, "utf8").replaceAll(FIXTURE_IMAGE_PATH, imagePath));
    const adapter = createCodexAdapter({ codexHome: home, imageBases: [imageDir] });
    const reader = adapter.transcript.reader!;
    const ref = { file, id: IMG, cwd: CWD };
    const before = statOf(file);
    const imageBefore = statOf(imagePath);

    const page = await reader.page(ref);
    expect(page.title).toBe("[Image #1] describe this");
    expect(types(page.parts)).toEqual(["user_text", "assistant_text", "tool_call", "tool_result", "user_text", "assistant_text", "user_text", "user_text"]);
    const byId = (id: string) => page.parts.find((p) => p.id === id)!;
    // The paired response_item input_image and item_completed local_image become one prompt image, backed by the validated file.
    expect(byId("item_img_u1")).toMatchObject({ type: "user_text", text: "[Image #1] describe this", images: [omittedImage("image/png", imageBytes.length)] });
    expect(byId("msg_img_u2")).toMatchObject({ type: "user_text", text: "second look", images: [`data:image/gif;base64,${GIF}`] });
    // A path outside Codex's clipboard folder is ignored.
    expect(byId("item_img_u3")).toMatchObject({ type: "user_text", text: "outside image", images: [] });
    // An image-only prompt is not dropped.
    expect(byId("item_img_u4")).toMatchObject({ type: "user_text", text: "", images: [omittedImage("image/png", imageBytes.length)] });
    // view_image is rendered by the Read tool card with its returned image block, and the paired ImageView item adds no duplicate.
    expect(byId("call_view_1")).toMatchObject({ type: "tool_call", toolUseId: "call_view_1", tool: "Read", input: { file_path: imagePath }, status: "done" });
    expect(byId("call_view_1:result")).toMatchObject({
      type: "tool_result",
      toolUseId: "call_view_1",
      output: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }],
      isError: false,
    });
    expect(page.parts.filter((p) => p.type === "tool_call")).toHaveLength(1);

    expect(await reader.media(ref, "item_img_u1", 0)).toEqual({ mime: "image/png", base64: PNG });
    expect(await reader.media(ref, "item_img_u4", 0)).toEqual({ mime: "image/png", base64: PNG });
    expect(await reader.media(ref, "msg_img_u2", 0)).toEqual({ mime: "image/gif", base64: GIF });
    expect(await reader.media(ref, "call_view_1:result", 0)).toEqual({ mime: "image/png", base64: PNG });
    expect(await reader.media(ref, "item_img_u3", 0)).toBeUndefined();
    expect(await reader.media(ref, "item_img_u1", 1)).toBeUndefined();
    expect(statOf(file)).toEqual(before);
    expect(statOf(imagePath)).toEqual(imageBefore);
  });

  it("serves prompt and Read images from compressed .jsonl.zst rollouts through the same media seam", async () => {
    const home = copyHome();
    const imageDir = temp("codex-images-");
    const imagePath = join(imageDir, "codex-clipboard-AbC123.png");
    const imageBytes = Buffer.from(PNG, "base64");
    writeFileSync(imagePath, imageBytes);
    const plain = fileOf(home, IMG, "12-00-00");
    writeFileSync(plain, readFileSync(plain, "utf8").replaceAll(FIXTURE_IMAGE_PATH, imagePath));
    const zst = `${plain}.zst`;
    writeFileSync(zst, zstdCompressSync(readFileSync(plain)));
    rmSync(plain);
    const adapter = createCodexAdapter({ codexHome: home, imageBases: [imageDir] });
    const reader = adapter.transcript.reader!;
    const ref = { file: zst, id: IMG, cwd: CWD };
    const before = statOf(zst);
    const page = await reader.page(ref);
    expect(page.title).toBe("[Image #1] describe this");
    expect(types(page.parts)).toEqual(["user_text", "assistant_text", "tool_call", "tool_result", "user_text", "assistant_text", "user_text", "user_text"]);
    const first = page.parts.find((p) => p.id === "item_img_u1") as Extract<Part, { type: "user_text" }>;
    expect(first.images).toEqual([omittedImage("image/png", imageBytes.length)]);
    const result = page.parts.find((p) => p.id === "call_view_1:result") as Extract<Part, { type: "tool_result" }>;
    expect(result.output).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
    // Omitted media is re-read through bounded decompression like plain rollouts; the compressed file stays untouched.
    expect(await reader.media(ref, "item_img_u1", 0)).toEqual({ mime: "image/png", base64: PNG });
    expect(await reader.media(ref, "call_view_1:result", 0)).toEqual({ mime: "image/png", base64: PNG });
    expect(statOf(zst)).toEqual(before);
  });

  it("omits large Codex prompt and Read images from pages and serves their original payloads through media()", async () => {
    const home = temp("codex-big-images-");
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const big = "A".repeat(1024 * 1024 + 8);
    const out = "B".repeat(20_000);
    const row = (ordinal: number, type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal, type, payload });
    const file = rolloutPath(home, id, "12-10-00");
    mkdirSync(join(home, DAY), { recursive: true });
    writeFileSync(
      file,
      [
        row(0, "session_meta", { id, cwd: CWD, source: "cli", thread_source: "user" }),
        row(1, "response_item", { type: "message", id: "msg_big_u1", role: "user", content: [{ type: "input_text", text: "big look" }, { type: "input_image", image_url: `data:image/png;base64,${big}`, detail: "high" }] }),
        row(2, "response_item", { type: "message", id: "msg_big_a1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }),
        row(3, "response_item", { type: "function_call", name: "view_image", arguments: JSON.stringify({ path: "/repo/demo/big.png" }), call_id: "call_big_view" }),
        row(4, "response_item", { type: "function_call_output", call_id: "call_big_view", output: [{ type: "input_image", image_url: `data:image/png;base64,${out}`, detail: "high" }] }),
      ].join("\n") + "\n",
    );
    const adapter = createCodexAdapter({ codexHome: home, imageBases: [] });
    const reader = adapter.transcript.reader!;
    const ref = { file, id, cwd: CWD };
    const before = statOf(file);
    const page = await reader.page(ref);
    const user = page.parts.find((p) => p.id === "msg_big_u1") as Extract<Part, { type: "user_text" }>;
    const bigBytes = Math.floor((big.length * 3) / 4);
    expect(parseOmitted(user.images[0]!)).toEqual({ mediaType: "image/png", bytes: bigBytes });
    const result = page.parts.find((p) => p.id === "call_big_view:result") as Extract<Part, { type: "tool_result" }>;
    const outBytes = Math.floor((out.length * 3) / 4);
    expect(result.output).toEqual([{ type: "image", source: { type: "omitted", media_type: "image/png", bytes: outBytes } }]);
    // The page carries markers only; the full payloads come back through the media seam.
    expect(JSON.stringify(page)).not.toContain(big.slice(0, 100));
    expect(await reader.media(ref, "msg_big_u1", 0)).toEqual({ mime: "image/png", base64: big });
    expect(await reader.media(ref, "call_big_view:result", 0)).toEqual({ mime: "image/png", base64: out });
    expect(statOf(file)).toEqual(before);
  });

  it("falls back to a streaming scan for an early anchor after the prompt index cap evicts it", async () => {
    const home = temp("codex-anchor-cap-");
    const id = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const file = rolloutPath(home, id, "12-40-00");
    mkdirSync(join(home, DAY), { recursive: true });
    const rows: string[] = [];
    for (let i = 0; i < 5100; i++) {
      rows.push(JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal: i, type: "response_item", payload: { type: "message", id: `msg_u${i}`, role: "user", content: [{ type: "input_text", text: `question ${i}` }] } }));
    }
    writeFileSync(file, rows.join("\n") + "\n");
    const reader = adapterAt(home).transcript.reader!;
    const ref = { file, id, cwd: CWD };
    const newest = await reader.page(ref, { limit: 5 });
    expect(newest.parts.map((p) => p.id)).toEqual(["msg_u5095", "msg_u5096", "msg_u5097", "msg_u5098", "msg_u5099"]);
    const index = await reader.prompts!(ref);
    expect(index.prompts).toHaveLength(5000);
    expect(index.prompts!.some((p) => p.id === "msg_u0")).toBe(false);
    const first = await reader.page(ref, { anchor: "msg_u0", limit: 4 });
    expect(first.parts.map((p) => p.id)).toEqual(["msg_u0", "msg_u1", "msg_u2", "msg_u3"]);
    expect(first.parts.map((p) => (p.type === "user_text" ? p.text : ""))).toEqual(["question 0", "question 1", "question 2", "question 3"]);
    expect(first.older).toBeUndefined();
    expect(first.newer).toBeTruthy();
  });

  it("salvages an over-limit 20 MiB base64 image line, keeping text and Parts and serving media", async () => {
    const home = temp("codex-huge-line-");
    const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const big = "A".repeat(20 * 1024 * 1024);
    const row = (ordinal: number, type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal, type, payload });
    const file = rolloutPath(home, id, "12-30-00");
    mkdirSync(join(home, DAY), { recursive: true });
    writeFileSync(
      file,
      [
        row(0, "session_meta", { id, cwd: CWD, source: "cli", thread_source: "user" }),
        row(1, "response_item", { type: "message", id: "msg_huge_u1", role: "user", content: [{ type: "input_text", text: "huge look" }, { type: "input_image", image_url: `data:image/png;base64,${big}`, detail: "high" }] }),
        row(2, "response_item", { type: "message", id: "msg_huge_a1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }),
      ].join("\n") + "\n",
    );
    const adapter = createCodexAdapter({ codexHome: home, imageBases: [] });
    const reader = adapter.transcript.reader!;
    const ref = { file, id, cwd: CWD };
    const page = await reader.page(ref);
    expect(types(page.parts)).toEqual(["user_text", "assistant_text"]);
    const user = page.parts[0] as Extract<Part, { type: "user_text" }>;
    expect(user).toMatchObject({ id: "msg_huge_u1", text: "huge look" });
    expect(user.images).toEqual([omittedImage("image/png", Math.floor((big.length * 3) / 4))]);
    expect(JSON.stringify(page).length).toBeLessThan(4096);
    expect(await reader.media(ref, "msg_huge_u1", 0)).toEqual({ mime: "image/png", base64: big });
  });

  it("ignores Codex image paths outside its temp image folder and symlinks that escape it", async () => {
    const home = temp("codex-bad-images-");
    const imageDir = temp("codex-images-");
    const outsideDir = temp("codex-outside-");
    const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const good = join(imageDir, "codex-clipboard-Ok1234.png");
    writeFileSync(good, Buffer.from(PNG, "base64"));
    const secret = join(outsideDir, "secret.png");
    writeFileSync(secret, Buffer.from(GIF, "base64"));
    try {
      symlinkSync(secret, join(imageDir, "codex-clipboard-Link99.png"));
    } catch {}
    const row = (ordinal: number, type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-12-18T12:00:00.000Z", ordinal, type, payload });
    const file = rolloutPath(home, id, "12-20-00");
    mkdirSync(join(home, DAY), { recursive: true });
    writeFileSync(
      file,
      [
        row(0, "session_meta", { id, cwd: CWD, source: "cli", thread_source: "user" }),
        row(1, "event_msg", {
          type: "item_completed",
          item: {
            type: "UserMessage",
            id: "item_checked",
            content: [
              { type: "local_image", path: join(outsideDir, "secret.png") },
              { type: "local_image", path: join(imageDir, "codex-clipboard-Link99.png") },
              { type: "local_image", path: join(imageDir, "other.png") },
              { type: "local_image", path: good },
              { type: "text", text: "checked" },
            ],
          },
        }),
      ].join("\n") + "\n",
    );
    const adapter = createCodexAdapter({ codexHome: home, imageBases: [imageDir] });
    const reader = adapter.transcript.reader!;
    const ref = { file, id, cwd: CWD };
    const page = await reader.page(ref);
    const part = page.parts[0] as Extract<Part, { type: "user_text" }>;
    expect(part.text).toBe("checked");
    expect(part.images).toEqual([omittedImage("image/png", Buffer.from(PNG, "base64").length)]);
    expect(await reader.media(ref, "item_checked", 0)).toEqual({ mime: "image/png", base64: PNG });
    expect(await reader.media(ref, "item_checked", 1)).toBeUndefined();
  });
});

describe("Codex recorded fixture conversion", { tags: ["contract"] }, () => {
  it("converts every recorded rollout fixture to the same complete Part sequence", async () => {
    const adapter = adapterAt(HOME);
    const reader = adapter.transcript.reader!;
    const recorded: Record<string, [string, string][]> = {
      MULTI: [["11-05-00", MULTI]],
      TOOLS: [["11-10-00", TOOLS]],
      ERR: [["11-15-00", ERR]],
      PARENT: [["11-20-00", PARENT]],
    };
    const expected: Record<string, unknown[]> = {
      MULTI: [{"type":"user_text","id":"item_u1","text":"say hi","images":[]},{"type":"assistant_text","id":"msg_a1","text":"hello","streaming":false},{"type":"user_text","id":"item_u2","text":"hello again","images":[]},{"type":"assistant_text","id":"msg_a2","text":"second answer","streaming":false}],
      TOOLS: [{"type":"user_text","id":"item_tu1","text":"run a command","images":[]},{"type":"tool_call","id":"call_resp_1","toolUseId":"call_resp_1","tool":"Bash","input":{"command":"echo hello-from-codex","workdir":"/repo/demo"},"status":"done","exitCode":0},{"type":"tool_result","id":"call_resp_1:result","toolUseId":"call_resp_1","output":"hello-from-codex\n","isError":false},{"type":"assistant_text","id":"msg_ta1","text":"command done","streaming":false},{"type":"user_text","id":"item_tu2","text":"run denied command","images":[]},{"type":"tool_call","id":"call_resp_2","toolUseId":"call_resp_2","tool":"Bash","input":{"command":"touch /repo/demo/need-approval.txt","workdir":"/repo/demo"},"status":"error","exitCode":1},{"type":"tool_result","id":"call_resp_2:result","toolUseId":"call_resp_2","output":"Command denied by sandbox","isError":true},{"type":"tool_call","id":"call_resp_3","toolUseId":"call_resp_3","tool":"Bash","input":{"command":"exit 2","workdir":"/repo/demo"},"status":"error","exitCode":2},{"type":"tool_result","id":"call_resp_3:result","toolUseId":"call_resp_3","output":"Chunk ID: def456\nProcess exited with code 2\nOutput:\nboom","isError":true},{"type":"tool_call","id":"call_resp_4","toolUseId":"call_resp_4","tool":"spawn_agent","input":{"message":"side task"},"status":"error"},{"type":"tool_result","id":"call_resp_4:result","toolUseId":"call_resp_4","output":"unsupported call: spawn_agent","isError":true},{"type":"assistant_text","id":"msg_ta2","text":"done with tools","streaming":false}],
      ERR: [{"type":"user_text","id":"item_eu1","text":"error turn","images":[]},{"type":"notice","id":"error:turn-err-1","level":"warning","text":"stream disconnected before completion: stream closed before response.completed"},{"type":"user_text","id":"item_eu2","text":"interrupt me","images":[]},{"type":"turn_interrupted","id":"turn_interrupted:turn-err-2"},{"type":"compaction","id":"compaction:window-1","summary":"Summary of the earlier conversation."}],
      PARENT: [{"type":"user_text","id":"item_su1","text":"spawn helper","images":[]},{"type":"subagent","id":"call_spawn_1","toolUseId":"call_spawn_1","description":"Do a tiny side task and reply with the word subok.","status":"done","startedAt":1797590000800,"endedAt":1797590000900},{"type":"assistant_text","id":"msg_sa1","text":"spawned helper","streaming":false},{"type":"user_text","id":"item_cu1","text":"Do a tiny side task and reply with the word subok.","images":[],"parentId":"call_spawn_1"},{"type":"tool_call","id":"call_child_1","toolUseId":"call_child_1","tool":"Bash","input":{"command":"echo subok","workdir":"/repo/demo"},"status":"done","exitCode":0,"parentId":"call_spawn_1"},{"type":"tool_result","id":"call_child_1:result","toolUseId":"call_child_1","output":"subok\n","isError":false,"parentId":"call_spawn_1"},{"type":"assistant_text","id":"msg_ca1","text":"subok","streaming":false,"parentId":"call_spawn_1"}],
    };
    for (const name of Object.keys(recorded)) {
      const [stamp, id] = recorded[name]![0]!;
      const page = await reader.page({ file: fileOf(HOME, id, stamp), id, cwd: CWD });
      expect(page.parts, name).toEqual(expected[name]);
    }
  });
});

describe("Codex transcript list stamp and incremental patch", () => {
  it("stamps main rollouts and session_index, patches additions/removals/titles, and ignores child rollouts", async () => {
    const home = copyHome();
    const adapter = adapterAt(home);
    const stamp = async () => {
      const s = await adapter.transcript.stamp();
      expect(s).toBeDefined();
      return s!;
    };
    const s1 = await stamp();
    expect([...s1.keys()]).toContain("session_index.jsonl");
    expect([...s1.keys()]).toContain(`${DAY.replaceAll("\\", "/")}/rollout-2026-12-18T11-05-00-${MULTI}.jsonl`);
    expect([...s1.keys()].some((k) => k.includes(CHILD))).toBe(false);

    const list1 = await adapter.transcript.list();
    expect(await adapter.transcript.patch({ stamp: s1, result: list1 }, s1)).toEqual(list1);

    // A new main rollout appears: patch returns it without dropping the others.
    const NEW = "99999999-9999-4999-8999-999999999999";
    const newFile = fileOf(home, NEW, "11-40-00");
    writeFileSync(
      newFile,
      [
        JSON.stringify({ type: "session_meta", payload: { id: NEW, cwd: CWD, source: "cli", thread_source: "user" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "new_u", content: [{ type: "text", text: "new conversation" }] } } }),
      ].join("\n") + "\n",
    );
    const s2 = await stamp();
    expect(s2.get(`${DAY.replaceAll("\\", "/")}/rollout-2026-12-18T11-40-00-${NEW}.jsonl`)).toBeDefined();
    const patched2 = await adapter.transcript.patch({ stamp: s1, result: list1 }, s2);
    expect(patched2?.find((t) => t.sessionId === NEW)).toMatchObject({ summary: "new conversation", cwd: CWD });
    expect(patched2?.some((t) => t.sessionId === MULTI)).toBe(true);

    // A child rollout change does not add a row (it is not even stamped).
    const childFile = fileOf(home, CHILD, "11-21-00");
    appendFileSync(childFile, JSON.stringify({ timestamp: "2026-12-18T11:50:00Z", ordinal: 99, type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "msg_c2", content: [{ type: "Text", text: "more" }] } } }) + "\n");
    const s3 = await stamp();
    expect(await adapter.transcript.patch({ stamp: s2, result: patched2! }, s3)).toEqual(patched2);

    // Removing a rollout drops its row on the next patch.
    rmSync(newFile);
    const s4 = await stamp();
    const patched4 = await adapter.transcript.patch({ stamp: s3, result: patched2! }, s4);
    expect(patched4?.some((t) => t.sessionId === NEW)).toBe(false);
    expect(patched4?.some((t) => t.sessionId === MULTI)).toBe(true);

    // A session_index title change updates the summary without a full list rescan.
    writeFileSync(join(home, "session_index.jsonl"), JSON.stringify({ id: MULTI, thread_name: "Indexed multi", updated_at: "2026-12-18T12:00:00Z" }) + "\n");
    const s5 = await stamp();
    expect(s5.get("session_index.jsonl")).not.toBe(s4.get("session_index.jsonl"));
    const patched5 = await adapter.transcript.patch({ stamp: s4, result: patched4! }, s5);
    expect(patched5?.find((t) => t.sessionId === MULTI)).toMatchObject({ summary: "Indexed multi", firstPrompt: "say hi" });
    // A metadata-only rollout whose index title is removed falls back to its cwd basename (no prompt).
    expect(patched5?.find((t) => t.sessionId === META)).toMatchObject({ summary: "demo" });
  });
});
