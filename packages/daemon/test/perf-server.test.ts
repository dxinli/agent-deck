// @module-tag user-visible
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type PerfReport, type ServerMessage } from "@agent-deck/protocol";
import { createClaudeAdapter } from "../src/cli/claude.ts";
import type { CliAdapter } from "../src/cli/adapter.ts";
import { createPerf } from "../src/perf.ts";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const root = realpathSync(mkdtempSync(join(tmpdir(), "perf-")));
writeFileSync(join(root, "index.html"), "<h1>app</h1>");
const settings = createSettings();
// worstMs 0: every process and request is kept in the worst list, so the test can read which request a process served.
const perf = createPerf({ worstMs: 0 });
const http = createDaemon({ webRoot: root, roots: [root], token, appSettings: settings, perf });
await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
const port = (http.address() as AddressInfo).port;
afterAll(() => void http.close());

function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${port}` });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  const request = (msg: object) =>
    new Promise<{ result?: unknown; code?: string }>((resolve) => {
      const reqId = Math.random().toString(36);
      ws.send(JSON.stringify({ ...msg, reqId }));
      const t = setInterval(() => {
        const m = inbox.find((x) => (x.type === "reply" || x.type === "error") && x.reqId === reqId);
        if (m) (clearInterval(t), resolve(m as never));
      }, 5);
    });
  return new Promise<{ ws: WebSocket; request: typeof request }>((ok) => ws.once("open", () => ok({ ws, request })));
}
const report = async (c: Awaited<ReturnType<typeof client>>) => ((await c.request({ type: "perf.report" })).result as PerfReport).daemon;

describe("performance monitor in the daemon", () => {
  it("git.status records git processes with the request git.status", async () => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x.test", ...a], { cwd: repo });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "secret-file.txt"), "x");
    git("add", ".");
    git("commit", "-q", "-m", "secret prompt text");
    const c = await client();
    await c.request({ type: "perf.clear" });
    await c.request({ type: "git.status", cwd: repo });
    const d = await report(c);
    const kids = d.worst.filter((w) => w.kind === "child" && w.cmd === "git");
    expect(kids.length).toBeGreaterThan(0);
    expect(kids.every((w) => w.kind === "child" && w.request === "git.status")).toBe(true);
    expect(Object.keys(d.children).some((k) => k.startsWith("git "))).toBe(true);
    // Privacy: no path, file name, branch name or message text anywhere in the report.
    const json = JSON.stringify(d);
    for (const s of ["secret", "/repo", "main", tmpdir(), "perf-"]) expect(json).not.toContain(s);
    c.ws.close();
  });

  it("perf.client marks and the queue time of a request reach perf.report; a bad marks value is refused", async () => {
    const c = await client();
    await c.request({ type: "perf.clear" });
    expect(await c.request({ type: "perf.client", marks: { "firstSend.sent": 12, "firstSend.info": 80, "firstSend.taken": 300, "firstSend.tab": 340, "secret": 1 } })).toMatchObject({ result: {} });
    expect(await c.request({ type: "perf.client", marks: [1] })).toMatchObject({ code: "bad_request" });
    const d = await report(c);
    expect(Object.keys(d.client!).sort()).toEqual(["firstSend.info", "firstSend.sent", "firstSend.tab", "firstSend.taken"]);
    expect(d.queue!["perf.client"]?.n).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(d)).not.toContain("secret");
    c.ws.close();
  });

  it("perf.clear empties the report", async () => {
    const c = await client();
    await c.request({ type: "git.status", cwd: root });
    expect(Object.keys((await report(c)).handlers).length).toBeGreaterThan(0);
    await c.request({ type: "perf.clear" });
    const d = await report(c);
    // Only the perf.clear reply's own request may remain (it ends after the reply is sent).
    expect(Object.keys(d.handlers).filter((k) => k !== "perf.clear")).toEqual([]);
    expect(d.worst.filter((w) => w.kind !== "handler" || w.request !== "perf.clear")).toEqual([]);
    c.ws.close();
  });

  it("ends a scan span when the transcript scan throws instead of leaking the open span", { tags: ["regression"] }, async () => {
    const web = realpathSync(mkdtempSync(join(tmpdir(), "perf-web-")));
    writeFileSync(join(web, "index.html"), "<h1>app</h1>");
    const claudeDir = realpathSync(mkdtempSync(join(tmpdir(), "perf-claude-")));
    const projectsDir = join(claudeDir, "projects");
    mkdirSync(projectsDir, { recursive: true });
    const base = createClaudeAdapter({ claudeBin: () => process.execPath, projectsDir, claudeDir, incrementalTranscripts: true });
    let mode: "throw-list" | "list" | "throw-patch" = "throw-list";
    const adapter: CliAdapter = {
      ...base,
      transcript: {
        ...base.transcript,
        available: true,
        stamp: async () => (mode === "throw-list" ? undefined : new Map([["p/a.jsonl", mode]])),
        list: async () => {
          if (mode === "throw-list") throw new Error("list boom");
          return [];
        },
        patch: async () => {
          if (mode === "throw-patch") throw new Error("patch boom");
          return [];
        },
      },
    };
    const scan = createPerf({});
    const d = createDaemon({ webRoot: web, token, roots: [web], cliAdapters: [adapter], perf: scan, listStamp: { ttlMs: 0 }, appSettings: createSettings(), claudeDir, projectsDir });
    await new Promise<void>((r) => d.listen(0, "127.0.0.1", r));
    const dport = (d.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${dport}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${dport}` });
    const inbox: ServerMessage[] = [];
    ws.on("message", (data) => inbox.push(JSON.parse(String(data))));
    await new Promise<void>((r, j) => (ws.once("open", r), ws.once("error", j)));
    const call = (msg: object) =>
      new Promise<void>((resolve) => {
        const reqId = Math.random().toString(36);
        ws.send(JSON.stringify({ ...msg, reqId }));
        const t = setInterval(() => {
          const hit = inbox.find((m) => (m.type === "reply" || m.type === "error") && m.reqId === reqId);
          if (hit) (clearInterval(t), resolve());
        }, 5);
      });
    try {
      await call({ type: "session.list" });
      mode = "list";
      await call({ type: "session.list" });
      mode = "throw-patch";
      await call({ type: "session.list" });
      const d2 = scan.report();
      expect(d2.spans["session.scanAll"]?.n).toBe(2);
      expect(d2.spans["session.scan"]?.n).toBe(1);
    } finally {
      ws.close();
      await d.close();
    }
  });

  it("settings.set performance.monitor false stops sampling, true starts it again", async () => {
    const c = await client();
    await c.request({ type: "settings.set", patch: { performance: { monitor: false } } });
    expect((await report(c)).monitor).toBe(false);
    expect(perf.enabled).toBe(false);
    await c.request({ type: "perf.clear" });
    await c.request({ type: "git.status", cwd: root });
    expect(Object.keys((await report(c)).handlers)).toEqual([]);
    await c.request({ type: "settings.set", patch: { performance: { monitor: true } } });
    expect((await report(c)).monitor).toBe(true);
    c.ws.close();
  });
});
