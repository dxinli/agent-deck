// @module-tag contract
// The SDK path's access rule (invariant I2): a history owned by a terminal is never driven by the SDK. One pure predicate
// over the persisted kind and the live holders, plus the daemon boundary that uses it for restore, subscribe and prompt.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage } from "@claude-ui/protocol";
import { createDaemon } from "../../src/server.ts";
import { createTranscriptKinds } from "../../src/tui-session/transcript-kind.ts";
import type { LiveHolder } from "../../src/tui-session/list-link.ts";
import { sdkAccessRefusal } from "../../src/tui-session/access-guard.ts";
import { fakeQuery, inputs } from "../fake-query.ts";

const ID = "11111111-2222-3333-4444-555555555555";
const terminal = (): LiveHolder => ({ sdk: false });
const sdkHolder = (): LiveHolder => ({ sdk: true });
const lookups = (kind: "tui" | "sdk" | undefined, holder?: LiveHolder) => ({ kind: () => kind, holder: () => holder });

describe("sdkAccessRefusal", () => {
  it("refuses a persisted tui history with one readable refusal that names both exits", () => {
    const refusal = sdkAccessRefusal(ID, lookups("tui"));
    expect(refusal).toMatchObject({ code: "terminal_owned" });
    expect(refusal!.message).toMatch(/terminal/i);
    expect(refusal!.message).toMatch(/hand the conversation to the SDK/i);
  });

  it("allows an SDK-owned history, live SDK holder included", () => {
    expect(sdkAccessRefusal(ID, lookups("sdk"))).toBeUndefined();
    expect(sdkAccessRefusal(ID, lookups("sdk", sdkHolder()))).toBeUndefined();
  });

  it("allows an unclassified history with no holder or an SDK holder", () => {
    expect(sdkAccessRefusal(ID, lookups(undefined))).toBeUndefined();
    expect(sdkAccessRefusal(ID, lookups(undefined, sdkHolder()))).toBeUndefined();
  });

  it.each([undefined, "sdk"] as const)("refuses a kind=%s history while a live terminal CLI holds it", (kind) => {
    expect(sdkAccessRefusal(ID, lookups(kind, terminal()))).toMatchObject({ code: "terminal_owned" });
  });
});

const webRoot = mkdtempSync(join(tmpdir(), "access-guard-web-"));
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const message = (uuid: string) => ({ type: "user", uuid, session_id: ID, parent_tool_use_id: null, message: { role: "user", content: "hi" } });
const history = {
  listSessions: (async () => []) as never,
  getSessionInfo: (async (sid: string) => (sid === ID ? { sessionId: ID, cwd: webRoot, summary: "Demo" } : undefined)) as never,
  getSessionMessages: (async () => [message("u1")]) as never,
};
const daemons: { close: () => unknown }[] = [];
afterAll(() => daemons.forEach((d) => d.close()));

const start = async (o: { kinds?: ReturnType<typeof createTranscriptKinds>; claudeDir?: string } = {}) => {
  const claudeDir = o.claudeDir ?? mkdtempSync(join(tmpdir(), "access-guard-claude-"));
  const d = createDaemon({
    webRoot,
    roots: [webRoot],
    token,
    query: fakeQuery as never,
    history,
    claudeDir,
    transcriptKinds: o.kinds ?? createTranscriptKinds(),
    modelListWaitMs: 0,
    opencode: { listWaitMs: 50 },
  });
  daemons.push(d);
  await new Promise<void>((r) => d.listen(0, "127.0.0.1", r));
  const port = (d.address() as AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${port}` });
  daemons.push(ws);
  const inbox: ServerMessage[] = [];
  ws.on("message", (m) => inbox.push(JSON.parse(String(m))));
  await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
  const request = async (msg: object) => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    for (let i = 0; i < 400; i++) {
      const m = inbox.find((x) => (x.type === "reply" || x.type === "error") && (x as { reqId?: string }).reqId === reqId);
      if (m) return m as { type: string; result?: any; code?: string; message?: string };
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no reply to ${(msg as { type: string }).type}`);
  };
  return { d, request, claudeDir };
};

describe("SDK access over the wire", () => {
  it("refuses restore and subscribe of a persisted tui history", async () => {
    const kinds = createTranscriptKinds();
    kinds.remember(ID, "tui");
    const t = await start({ kinds });
    const sub = await t.request({ type: "session.subscribe", sessionId: ID, sinceSeq: 0 });
    expect(sub).toMatchObject({ type: "error", code: "terminal_owned" });
    expect(sub.message).toMatch(/hand the conversation to the SDK/i);
    // The same refusal is the one restoreRefusal reports, not "unknown_session".
    expect(sub.code).not.toBe("unknown_session");
    // A prompt that would have restored it is refused at the same boundary.
    expect(await t.request({ type: "session.prompt", sessionId: ID, text: "hello" })).toMatchObject({ type: "error", code: "terminal_owned" });
  });

  it("refuses a history a live terminal CLI holds, even when its kind is not yet recorded", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "access-guard-holders-"));
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    writeFileSync(join(claudeDir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: ID, entrypoint: "cli", status: "idle" }));
    const t = await start({ claudeDir });
    expect(await t.request({ type: "session.subscribe", sessionId: ID, sinceSeq: 0 })).toMatchObject({ type: "error", code: "terminal_owned" });
  });

  it("does not affect an ordinary SDK session: subscribe and prompt restore and run it", async () => {
    const t = await start();
    expect(await t.request({ type: "session.subscribe", sessionId: ID, sinceSeq: 0 })).toMatchObject({ type: "reply" });
    expect(await t.request({ type: "session.prompt", sessionId: ID, text: "hello" })).toMatchObject({ type: "reply" });
  });

  it("refuses the prompt at execution time once a live SDK session's history becomes terminal-owned", async () => {
    const kinds = createTranscriptKinds();
    const t = await start({ kinds });
    expect(await t.request({ type: "session.subscribe", sessionId: ID, sinceSeq: 0 })).toMatchObject({ type: "reply" });
    expect(await t.request({ type: "session.prompt", sessionId: ID, text: "before" })).toMatchObject({ type: "reply" });
    const sent = inputs.length;
    // The terminal takes the conversation over while the SDK session is still loaded: the next prompt must not run.
    kinds.remember(ID, "tui");
    const r = await t.request({ type: "session.prompt", sessionId: ID, text: "after" });
    expect(r).toMatchObject({ type: "error", code: "terminal_owned" });
    expect(inputs.length).toBe(sent);
  });
});