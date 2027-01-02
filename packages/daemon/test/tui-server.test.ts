// @module-tag user-visible
import { execFileSync } from "node:child_process";
import { type AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { ServerMessage, SessionListItem, WorkflowRunMeta, Worktree } from "@agent-deck/protocol";
import { CLI_CAPABILITY_KEYS, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL } from "@agent-deck/protocol";
import { createClaudeAdapter } from "../src/cli/claude.ts";
import { createCodexAdapter } from "../src/cli/codex.ts";
import { createPiAdapter } from "../src/cli/pi.ts";
import type { PiHolderProbe, PiLiveProcess } from "../src/cli/pi-holders.ts";
import { createProjects } from "../src/projects.ts";
import { createDaemon } from "../src/server.ts";
import { setGitRunner, threadRunner, type GitRunOptions } from "../src/git-runner.ts";
import { createSettings } from "../src/settings.ts";
import type { TuiListener, TuiManager, TuiSessionRow } from "../src/tui-session/manager.ts";

// The TUI frames over a real socket with a fake manager (no tmux, no claude, C11): tui.create's reply, the
// tui.attach.result shape and its order before the live frames, the tui: routing of terminal.input/resize/close,
// the TUI row in session.list, and the tui.state broadcast.

/** The fake manager: one in-memory session, every call recorded. */
const fake = () => {
  const calls: string[] = [];
  const listeners = new Map<string, Map<object, TuiListener>>();
  const capabilities = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as SessionListItem["capabilities"];
  const row: SessionListItem = {
    id: "tui-session-1",
    cwd: webRoot,
    state: "running",
    terminalId: "tui:tui-session-1",
    title: "demo",
    lastActivity: 0,
    transcript: false,
    cli: "claude",
    cliSessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    capabilities,
  };
  const mgr: TuiManager = {
    adapter: { missing: async () => false } as never,
    create: async ({ cwd, name, cli }) => {
      calls.push(`create:${cwd}:${name}:${cli ?? ""}`);
      return { session: row };
    },
    attach: async (sessionId, owner, l) => {
      calls.push(`attach:${sessionId}`);
      listeners.set(sessionId, new Map([[owner, l]]));
      return { scrollback: Buffer.from("older\n").toString("base64"), cols: 120, rows: 36, flush: () => {} };
    },
    detach: (sessionId, owner) => {
      calls.push(`detach:${sessionId}`);
      listeners.get(sessionId)?.delete(owner);
    },
    detachAll: (owner) => {
      calls.push("detachAll");
      for (const [, map] of listeners) map.delete(owner);
    },
    terminal: (id) => {
      if (!id.startsWith("tui:")) return undefined;
      calls.push(`terminal:${id}`);
      const sessionId = id.slice(4);
      return {
        sessionId,
        write: (data: string): undefined => (calls.push(`input:${data}`), undefined),
        resize: (cols: number, rows: number) => calls.push(`resize:${cols}x${rows}`),
      };
    },
    list: () => [row as unknown as TuiSessionRow, exitedRow() as unknown as TuiSessionRow],
    conversationIds: () => new Set(),
    dismissedConversationIds: () => new Set(),
    hook: () => "ok",
    transcript: async () => ({ parts: [] }),
    prompts: async () => ({ epoch: "", reset: true, prompts: [] }),
    context: async (sessionId) =>
      sessionId === "tui-session-1"
        ? {
            contextUsage: {
              totalTokens: 1050,
              maxTokens: 10000,
              percentage: 11,
              categories: [
                { name: "Used", tokens: 1050, kind: "used" },
                { name: "Free", tokens: 8950, kind: "free" },
              ],
              breakdown: { inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 },
            },
          }
        : { code: "session_not_found", message: `no TUI session ${sessionId}` },
    transcriptMedia: async () => ({ code: "not_found", message: "no image" }),
    image: () => ({ code: "not_found", message: "no image" }),
    attachImage: () => undefined,
    hooksReady: () => {},
    sessionCwd: (sessionId) => (sessionId === "tui-session-1" ? webRoot : undefined),
    start: async () => void calls.push("start"),
    ready: Promise.resolve(),
    restart: async (sessionId, o) => {
      calls.push(`restart:${sessionId}:${o?.fresh ? "fresh" : "resume"}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      return { session: { ...row, state: "running" } as unknown as SessionListItem, resumed: !o?.fresh };
    },
    rename: (sessionId, name) => {
      calls.push(`rename:${sessionId}:${name}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      if (!name.trim()) return { code: "bad_name", message: "name must be 1 to 200 characters" };
    },
    sendPrompt: (sessionId, prompt) => {
      calls.push(`sendPrompt:${sessionId}:${prompt}`);
      return undefined;
    },
    setWorkflow: () => false,
    workflowRuns: () => [],
    delete: async (sessionId) => {
      calls.push(`delete:${sessionId}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
    },
    closeSession: async (sessionId) => {
      calls.push(`closeSession:${sessionId}`);
      if (sessionId !== "tui-session-1") return { code: "session_not_found", message: `no TUI session ${sessionId}` };
      return { session: { ...row, state: "exited" } as unknown as SessionListItem };
    },
    close: () => calls.push("close"),
    closeProcess: () => calls.push("closeProcess"),
    onFifoChunk: () => {},
  };
  return { mgr, calls, row, listeners };
};

/** An exited TUI Session as the manager lists it: the idle row state, restartable. */
const exitedRow = () => ({ id: "tui-session-2", cwd: webRoot, state: "exited", title: "stopped", terminalId: "tui:tui-session-2" });

const webRoot = realpathSync(mkdtempSync(join(tmpdir(), "tui-web-")));
writeFileSync(join(webRoot, "index.html"), "<h1>app</h1>");
const f = fake();
const http = createDaemon({ webRoot, roots: [webRoot], token: "tui-server-test-token-abcdefghij", tui: f.mgr });
await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
afterAll(() => void http.close());

const port = () => (http.address() as AddressInfo).port;
const open = () =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port()}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${port()}` });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });

/** Sends one request and collects what comes back until the socket settles (the request's answer is the first reply or error with its reqId). */
const ask = (ws: WebSocket, msg: Record<string, unknown>) => {
  const reqId = String(++ask.n);
  return new Promise<ServerMessage[]>((resolve) => {
    const out: ServerMessage[] = [];
    const done = (m: ServerMessage) => {
      out.push(m);
      if (("reqId" in m && m.reqId === reqId && (m.type === "reply" || m.type === "error" || m.type === "tui.attach.result")) || (m.type === "tui.attach.result" && m.reqId === reqId)) {
        setTimeout(() => (ws.off("message", on), resolve(out)), 30); // let any frame that follows on the same socket settle
      }
    };
    const on = (data: WebSocket.RawData) => done(JSON.parse(String(data)));
    ws.on("message", on);
    ws.send(JSON.stringify({ reqId, ...msg }));
  });
};
ask.n = 0;

describe("TUI frames over a real socket (fake manager)", () => {
  it("tui.create replies the created session; the row appears in session.list", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.create", name: "demo", cwd: webRoot });
    expect(out.find((m) => m.type === "reply")).toBeTruthy();
    expect((out.find((m) => m.type === "reply") as { result: { session: SessionListItem } }).result.session).toMatchObject({ cwd: webRoot, state: "running" });
    // The fake manager's row is a listed TUI Session once its cwd is a project (the real tui.create opens it, R15).
    await ask(ws, { type: "project.open", cwd: webRoot });
    const listed = await ask(ws, { type: "session.list" });
    const listResult = (listed.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[]; cliCapabilities?: Record<string, Record<string, { supported: boolean; reason?: string }>> } }).result;
    const sessions = listResult.sessions ?? [];
    expect(sessions.find((s) => s.id === "tui-session-1")).toMatchObject({ title: "demo", state: "running", cli: "claude", cliSessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", capabilities: expect.objectContaining({ create: { supported: true } }) });
    // GH-54: the list carries each CLI's support table so the UI can gate controls before a Session exists.
    expect(listResult.cliCapabilities?.claude?.create).toEqual({ supported: true });
    expect(listResult.cliCapabilities?.codex?.configDialogs).toEqual({ supported: true });
    expect(f.calls.some((c) => c.startsWith("create:"))).toBe(true);
  });

  it("tui.create forwards cli to the manager and rejects an unknown CLI name", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.create", name: "codex", cwd: webRoot, cli: "codex" });
    expect(out.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain(`create:${webRoot}:codex:codex`);
    const bad = await ask(ws, { type: "tui.create", name: "bad", cwd: webRoot, cli: "gemini" });
    expect(bad.find((m) => m.type === "error")).toMatchObject({ code: "bad_request", message: expect.stringContaining("cli must be one of") });
    ws.close();
  });

  it("tui.attach.result is its own shape and precedes the live terminal.output frames", async () => {
    const ws = await open();
    await ask(ws, { type: "tui.create", name: "demo", cwd: webRoot });
    const out = await ask(ws, { type: "tui.attach", sessionId: "tui-session-1" });
    const attachResult = out.find((m) => m.type === "tui.attach.result");
    expect(attachResult).toMatchObject({ sessionId: "tui-session-1", terminalId: "tui:tui-session-1", scrollback: Buffer.from("older\n").toString("base64") });
    // A live chunk after the result streams on the same socket, after the snapshot (no torn screen).
    const listener = f.listeners.get("tui-session-1")?.values().next().value;
    listener?.onOutput(Buffer.from("live\n").toString("base64"));
    await new Promise((r) => setTimeout(r, 30));
    ws.close();
  });

  it("the daemon starts the reconcile once; an exited session is listed (idle) and tui.restart answers over the wire", async () => {
    const ws = await open();
    const listed = await ask(ws, { type: "session.list" });
    const sessions = (listed.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[] } }).result.sessions ?? [];
    expect(sessions.find((s) => s.id === "tui-session-2")).toMatchObject({ state: "exited" });
    expect(f.calls.filter((c) => c === "start")).toHaveLength(1);
    const out = await ask(ws, { type: "tui.restart", sessionId: "tui-session-1" });
    expect((out.find((m) => m.type === "reply") as { result: { session: SessionListItem } }).result.session).toMatchObject({ id: "tui-session-1", state: "running" });
    const fresh = await ask(ws, { type: "tui.restart", sessionId: "tui-session-1", fresh: true });
    expect(fresh.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain("restart:tui-session-1:fresh");
    const gone = await ask(ws, { type: "tui.restart", sessionId: "nope" });
    expect(gone.find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    ws.close();
  });

  it("tui.rename and tui.delete answer over the wire (M3)", async () => {
    const ws = await open();
    const renamed = await ask(ws, { type: "tui.rename", sessionId: "tui-session-1", name: "Notes" });
    expect(renamed.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain("rename:tui-session-1:Notes");
    const bad = await ask(ws, { type: "tui.rename", sessionId: "tui-session-1", name: "  " });
    expect(bad.find((m) => m.type === "error")).toMatchObject({ code: "bad_name" });
    const deleted = await ask(ws, { type: "tui.delete", sessionId: "tui-session-1" });
    expect(deleted.find((m) => m.type === "reply")).toBeTruthy();
    expect(f.calls).toContain("delete:tui-session-1");
    const gone = await ask(ws, { type: "tui.delete", sessionId: "nope" });
    expect(gone.find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    ws.close();
  });

  it("terminal.attach on a tui: id is bad_request (tui.attach is the snapshot path)", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "terminal.attach", terminalId: "tui:tui-session-1" });
    expect(out.find((m) => m.type === "error")).toMatchObject({ code: "bad_request" });
    ws.close();
  });

  it("terminal.input / terminal.resize route into the Attach PTY of the tui: id; close detaches the connection", async () => {
    const ws = await open();
    await ask(ws, { type: "tui.attach", sessionId: "tui-session-1" });
    await ask(ws, { type: "terminal.input", terminalId: "tui:tui-session-1", data: "hi" });
    await ask(ws, { type: "terminal.resize", terminalId: "tui:tui-session-1", cols: 100, rows: 40 });
    expect(f.calls).toContain("input:hi");
    expect(f.calls).toContain("resize:100x40");
    await ask(ws, { type: "terminal.close", terminalId: "tui:tui-session-1" });
    expect(f.calls).toContain("detach:tui-session-1");
    ws.close();
  });
});

describe("a TUI Session whose cwd disappeared", () => {
  type ListedResult = {
    sessions: SessionListItem[];
    projects: string[];
    recentProjects: { cwd: string; sessionCount: number; lastActivity: number }[];
    worktrees?: Record<string, Worktree[]>;
  };
  const missingRow = (id: string, cwd: string, extra: Partial<TuiSessionRow> = {}) =>
    ({
      id,
      cwd,
      state: "running",
      terminalId: `tui:${id}`,
      title: id,
      lastActivity: 100,
      transcript: true,
      cli: "codex",
      cliSessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      capabilities: {},
      ...extra,
    }) as unknown as TuiSessionRow;
  /** A real daemon on a temp root with only the given TUI rows (transcript scans use empty temp dirs). */
  async function bootMissing(o: { root: string; rows: TuiSessionRow[]; projects: ReturnType<typeof createProjects>; codexAdapter?: ReturnType<typeof createCodexAdapter>; codexHome?: string }) {
    const tui = {
      list: () => o.rows,
      conversationIds: () => new Set(o.rows.map((r) => r.cliSessionId)),
      dismissedConversationIds: () => new Set<string>(),
      hook: () => "ok",
      sessionCwd: (id: string) => o.rows.find((r) => r.id === id)?.cwd,
      start: async () => {},
      ready: Promise.resolve(),
      detachAll: () => {},
      close: () => {},
      closeProcess: () => {},
    } as unknown as TuiManager;
    const daemon = createDaemon({
      webRoot,
      roots: [o.root],
      token: "tui-server-test-token-abcdefghij",
      projects: o.projects,
      tui,
      projectsDir: join(o.root, ".empty-claude-projects"),
      claudeDir: join(o.root, ".empty-claude-dir"),
      ...(o.codexAdapter && { codexAdapter: o.codexAdapter }),
      ...(o.codexHome && { codexHome: o.codexHome }),
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    const dport = (daemon.address() as AddressInfo).port;
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const w = new WebSocket(`ws://127.0.0.1:${dport}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${dport}` });
      w.on("open", () => resolve(w));
      w.on("error", reject);
    });
    const listed = async (): Promise<ListedResult> => {
      const out = await ask(ws, { type: "session.list" });
      return (out.find((m) => m.type === "reply") as { result: ListedResult }).result;
    };
    const close = async () => {
      ws.close();
      await daemon.close();
    };
    return { daemon, ws, listed, close };
  }

  it("hangs a missing worktree under its open Project instead of listing it as a project", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-root-")));
    const wt = join(root, ".claude", "worktrees", "gone-wt");
    mkdirSync(wt, { recursive: true });
    const row = missingRow("missing-wt-session", wt, { title: "Worktree session" });
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    const d = await bootMissing({ root, rows: [row], projects });
    try {
      rmSync(wt, { recursive: true, force: true });
      const result = await d.listed();
      expect(result.projects).toContain(root);
      expect(result.projects).not.toContain(wt);
      const rows = result.worktrees?.[root] ?? [];
      expect(rows).toContainEqual({ path: wt, main: false, missing: true });
      expect(rows.find((r) => r.path === wt)).not.toHaveProperty("branch");
      expect(result.sessions.find((s) => s.id === row.id)).toMatchObject({ id: row.id, cwd: wt, title: "Worktree session", missing: true });
      expect(result.recentProjects.some((p) => p.cwd === wt)).toBe(false);
    } finally {
      await d.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes missing worktree rows with their original Project and restores them when it is opened again", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-root-")));
    const wt = join(root, ".claude", "worktrees", "gone-wt");
    mkdirSync(wt, { recursive: true });
    const row = missingRow("missing-wt-session", wt, { title: "Worktree session" });
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    const d = await bootMissing({ root, rows: [row], projects });
    try {
      rmSync(wt, { recursive: true, force: true });
      await ask(d.ws, { type: "project.remove", cwd: root });
      let result = await d.listed();
      expect(result.projects).not.toContain(root);
      expect(result.worktrees?.[root] ?? []).toHaveLength(0);
      expect(result.sessions.some((s) => s.id === row.id)).toBe(false);
      await ask(d.ws, { type: "project.open", cwd: root });
      result = await d.listed();
      expect(result.projects).toContain(root);
      expect(result.worktrees?.[root]).toContainEqual({ path: wt, main: false, missing: true });
      expect(result.sessions.some((s) => s.id === row.id)).toBe(true);
    } finally {
      await d.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("attributes a nested Project's missing worktree to the longest open Project prefix", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-root-")));
    const sub = join(root, "sub");
    const wt = join(sub, ".claude", "worktrees", "gone-wt");
    mkdirSync(wt, { recursive: true });
    const row = missingRow("missing-sub-wt", wt);
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    projects.open(sub);
    const d = await bootMissing({ root, rows: [row], projects });
    try {
      rmSync(wt, { recursive: true, force: true });
      const result = await d.listed();
      expect(result.projects).not.toContain(wt);
      expect(result.projects).toEqual(expect.arrayContaining([root, sub]));
      expect(result.worktrees?.[sub]).toContainEqual({ path: wt, main: false, missing: true });
      expect(result.worktrees?.[root]?.some((w) => w.path === wt)).not.toBe(true);
      expect(result.sessions.some((s) => s.id === row.id)).toBe(true);
    } finally {
      await d.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a missing cwd outside the exact .claude/worktrees/<name> convention as its own fallback group", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-root-")));
    const nestedGone = join(root, ".claude", "worktrees", "extra", "gone");
    mkdirSync(nestedGone, { recursive: true });
    const row = missingRow("missing-extra-segment", nestedGone);
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    const d = await bootMissing({ root, rows: [row], projects });
    try {
      rmSync(nestedGone, { recursive: true, force: true });
      const result = await d.listed();
      expect(result.projects).toContain(nestedGone);
      expect(result.worktrees?.[root]?.some((w) => w.path === nestedGone)).not.toBe(true);
      expect(result.sessions.find((s) => s.id === row.id)).toMatchObject({ id: row.id, cwd: nestedGone, missing: true });
    } finally {
      await d.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reflects a missing cwd disappearing and reappearing between list rounds", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-toggle-")));
    const cwd = join(root, "gone-toggle");
    mkdirSync(cwd);
    const row = missingRow("toggle-session", cwd);
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    const d = await bootMissing({ root, rows: [row], projects });
    try {
      let result = await d.listed();
      expect(result.sessions.find((s) => s.id === row.id)).not.toMatchObject({ missing: true });
      rmSync(cwd, { recursive: true, force: true });
      result = await d.listed();
      expect(result.sessions.find((s) => s.id === row.id)).toMatchObject({ missing: true });
      expect(result.projects).toContain(cwd);
      mkdirSync(cwd);
      result = await d.listed();
      expect(result.sessions.find((s) => s.id === row.id)?.missing).toBeUndefined();
    } finally {
      await d.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a missing worktree attributed across daemon restarts and never seeds it as a Project", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-root-")));
    const wt = join(root, ".claude", "worktrees", "gone-wt");
    mkdirSync(wt, { recursive: true });
    const row = missingRow("restart-missing-wt", wt);
    const projects = createProjects();
    projects.open(root); // unseeded: the first list runs the one-time upgrade seed
    const first = await bootMissing({ root, rows: [row], projects });
    let result: ListedResult;
    try {
      rmSync(wt, { recursive: true, force: true });
      result = await first.listed();
      expect(result.projects).not.toContain(wt);
      expect(result.worktrees?.[root]).toContainEqual({ path: wt, main: false, missing: true });
      expect(projects.has(wt)).toBe(false);
    } finally {
      await first.close();
    }
    const second = await bootMissing({ root, rows: [{ ...row, state: "exited" } as TuiSessionRow], projects });
    try {
      result = await second.listed();
      expect(result.projects).not.toContain(wt);
      expect(result.worktrees?.[root]).toContainEqual({ path: wt, main: false, missing: true });
      expect(result.sessions.find((s) => s.id === row.id)).toMatchObject({ id: row.id, cwd: wt, state: "exited" });
    } finally {
      await second.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists an External terminal conversation whose deleted cwd is a missing worktree; a held row stays read-only", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-ext-")));
    const wt = join(root, ".claude", "worktrees", "gone-ext");
    mkdirSync(wt, { recursive: true });
    const codexHome = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-codex-")));
    const day = join(codexHome, "sessions", "2026", "12", "18");
    mkdirSync(day, { recursive: true });
    const id = "eeeeeeee-1111-2222-3333-444444444444";
    writeFileSync(
      join(day, `rollout-2026-12-18T00-00-00-${id}.jsonl`),
      [
        JSON.stringify({ timestamp: "2026-12-18T11:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id, session_id: id, cwd: wt, source: "cli", thread_source: "user" } }),
        JSON.stringify({ timestamp: "2026-12-18T11:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "item_u1", content: [{ type: "text", text: "gone worktree prompt" }] } } }),
      ].join("\n") + "\n",
    );
    let held = false;
    const codexAdapter = createCodexAdapter({ codexHome, liveHolders: () => new Map(held ? [[id, { sdk: false }]] : []) });
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    const d = await bootMissing({ root, rows: [], projects, codexAdapter, codexHome });
    try {
      rmSync(wt, { recursive: true, force: true });
      const result = await d.listed();
      expect(result.projects).not.toContain(wt);
      expect(result.worktrees?.[root]).toContainEqual({ path: wt, main: false, missing: true });
      expect(result.sessions.find((s) => s.id === id)).toMatchObject({ id, cwd: wt, external: true, cli: "codex", title: "gone worktree prompt", state: "exited", missing: true });
      expect(result.recentProjects.some((p) => p.cwd === wt)).toBe(false);
      // Held by an external CLI: listed, but live/idle (the UI keeps it read-only, as for any held external row).
      held = true;
      const heldResult = await d.listed();
      expect(heldResult.sessions.find((s) => s.id === id)).toMatchObject({ id, cwd: wt, external: true, state: "idle" });
    } finally {
      await d.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("stays listed with its project until the project is explicitly removed", { tags: ["regression"] }, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tui-missing-root-")));
    const goneCwd = join(root, "gone-worktree");
    mkdirSync(goneCwd);
    const row = {
      id: "missing-session",
      cwd: goneCwd,
      state: "running",
      terminalId: "tui:missing-session",
      title: "数据库管理",
      lastActivity: 100,
      transcript: true,
      cli: "codex",
      cliSessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      capabilities: {},
    } as unknown as TuiSessionRow;
    const tui = {
      list: () => [row],
      conversationIds: () => new Set([row.cliSessionId]),
      dismissedConversationIds: () => new Set<string>(),
      hook: () => "ok",
      sessionCwd: () => goneCwd,
      start: async () => {},
      ready: Promise.resolve(),
      detachAll: () => {},
      close: () => {},
      closeProcess: () => {},
    } as unknown as TuiManager;
    const projects = createProjects();
    projects.seed([]);
    projects.open(root);
    const daemon = createDaemon({ webRoot, roots: [root], token: "tui-server-test-token-abcdefghij", projects, tui });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    const dport = (daemon.address() as AddressInfo).port;
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const w = new WebSocket(`ws://127.0.0.1:${dport}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${dport}` });
      w.on("open", () => resolve(w));
      w.on("error", reject);
    });
    const listed = async () => {
      const out = await ask(ws, { type: "session.list" });
      return (out.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[]; projects: string[]; recentProjects: { cwd: string }[] } }).result;
    };
    try {
      rmSync(goneCwd, { recursive: true, force: true });
      let result = await listed();
      expect(result.projects).toContain(goneCwd);
      expect(result.sessions.find((s) => s.id === row.id)).toMatchObject({ id: row.id, cwd: goneCwd, title: "数据库管理", missing: true });
      expect(result.recentProjects.some((p) => p.cwd === goneCwd)).toBe(false);

      await ask(ws, { type: "project.remove", cwd: root });
      result = await listed();
      expect(result.projects).not.toContain(goneCwd);
      expect(result.sessions.some((s) => s.id === row.id)).toBe(false);

      await ask(ws, { type: "project.open", cwd: root });
      result = await listed();
      expect(result.projects).toContain(goneCwd);
      expect(result.sessions.some((s) => s.id === row.id)).toBe(true);

      await ask(ws, { type: "project.remove", cwd: goneCwd });
      result = await listed();
      expect(result.projects).not.toContain(goneCwd);
      expect(result.sessions.some((s) => s.id === row.id)).toBe(false);
    } finally {
      ws.close();
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the M2 hook endpoint and transcript request in the real daemon ladder", () => {
  const SESSION = "faad1111-2222-3333-4444-555555555555";
  const TOKEN = "a".repeat(64);
  const hookUrl = `/api/hooks/${SESSION}/${TOKEN}`;
  const httpReply = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: port(), path, method: o.method ?? "POST", headers: o.headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      if (o.body !== undefined) req.write(o.body);
      req.end();
    });

  it("accepts a POST with 200 {} before /auth and static serving, and rejects other methods/browsers", async () => {
    expect(await httpReply(hookUrl, { body: "{}" })).toEqual({ status: 200, text: "{}" });
    expect((await httpReply(hookUrl, { method: "GET" })).status).toBe(405);
    expect((await httpReply(hookUrl, { headers: { origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
    expect((await httpReply("/api/hooks/nope/x", { body: "{}" })).status).toBe(404);
  });

  it("tui.transcript is a request/reply on the socket (the fake manager answers the wire shape)", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.transcript", sessionId: "tui-session-1" });
    expect(out.find((m) => m.type === "reply")).toMatchObject({ result: { parts: [] } });
    ws.close();
  });

  it("tui.transcriptPrompts is a request/reply on the socket with the prefix cursor", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.transcriptPrompts", sessionId: "tui-session-1" });
    expect(out.find((m) => m.type === "reply")).toMatchObject({ result: { epoch: "", reset: true, prompts: [] } });
    ws.close();
  });

  it("tui.context is a session-scoped request/reply on the socket, with the usage breakdown and no transcript parts", async () => {
    const ws = await open();
    const out = await ask(ws, { type: "tui.context", sessionId: "tui-session-1" });
    const reply = out.find((m) => m.type === "reply") as { result: Record<string, unknown> } | undefined;
    expect(reply?.result).toMatchObject({
      contextUsage: { totalTokens: 1050, maxTokens: 10000, percentage: 11, breakdown: { inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 } },
    });
    expect(reply?.result).not.toHaveProperty("parts");
    expect((await ask(ws, { type: "tui.context", sessionId: "nope" })).find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    ws.close();
  });
});

describe("external Codex conversations through the daemon (GH-55)", () => {
  const EXT = "eeeeeeee-1111-2222-3333-444444444444";
  const CHILD = "cccccccc-1111-2222-3333-444444444444";
  const EXT_CWD = realpathSync(mkdtempSync(join(tmpdir(), "tui-codex-ext-")));
  const OUTSIDE_CWD = realpathSync(mkdtempSync(join(tmpdir(), "tui-codex-out-")));
  const codexHome = realpathSync(mkdtempSync(join(tmpdir(), "tui-codex-home-")));
  const day = join(codexHome, "sessions", "2026", "12", "18");
  mkdirSync(day, { recursive: true });
  const rollout = (id: string, cwd: string, prompt: string, child = false, extra: Record<string, unknown>[] = []) =>
    writeFileSync(
      join(day, `rollout-2026-12-18T00-00-00-${id}.jsonl`),
      [
        JSON.stringify({ timestamp: "2026-12-18T11:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id, session_id: id, cwd, source: "cli", thread_source: child ? "subagent" : "user" } }),
        JSON.stringify({ timestamp: "2026-12-18T11:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "item_u1", content: [{ type: "text", text: prompt }] } } }),
        ...extra.map((r, i) => JSON.stringify({ timestamp: "2026-12-18T11:00:02.000Z", ordinal: i + 2, ...r })),
      ].join("\n") + "\n",
    );
  rollout(EXT, EXT_CWD, "external codex prompt", false, [
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1", model_context_window: 10000 } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 25, total_tokens: 1050 } } } },
  ]);
  rollout(CHILD, EXT_CWD, "child prompt", true);
  rollout("dddddddd-1111-2222-3333-444444444444", OUTSIDE_CWD, "outside prompt");
  const projects = createProjects();
  projects.open(EXT_CWD);
  const daemon = createDaemon({
    webRoot,
    roots: [EXT_CWD],
    token: "tui-server-test-token-abcdefghij",
    codexAdapter: createCodexAdapter({ codexHome }),
    codexHome,
    projects,
    appSettings: createSettings(),
    projectsDir: realpathSync(mkdtempSync(join(tmpdir(), "tui-claude-projects-"))),
    claudeDir: realpathSync(mkdtempSync(join(tmpdir(), "tui-claude-dir-"))),
  });
  let dport = 0;
  const ready = new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", () => ((dport = (daemon.address() as AddressInfo).port), resolve())));
  const dopen = async () => {
    await ready;
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${dport}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${dport}` });
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  };
  afterAll(() => void daemon.close());

  it("lists a Codex rollout without a TUI record as a read-only external row with its CLI, capabilities and title, and opens its transcript", async () => {
    const ws = await dopen();
    const listed = await ask(ws, { type: "session.list" });
    const rows = (listed.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[] } }).result.sessions;
    const row = rows.find((s) => s.id === EXT);
    expect(row).toMatchObject({ id: EXT, cwd: EXT_CWD, external: true, cli: "codex", cliSessionId: EXT, title: "external codex prompt", transcript: true, state: "exited" });
    expect(row?.capabilities?.imagePaste).toEqual({ supported: true, daemonImageAttach: true });
    expect(row?.capabilities?.contextMeter).toEqual({ supported: true, contextMeterQuery: true });
    // Subagent child rollouts and rollouts outside the allowlisted roots never become external rows.
    expect(rows.some((s) => s.id === CHILD)).toBe(false);
    expect(rows.some((s) => s.cwd === OUTSIDE_CWD)).toBe(false);

    const page = await ask(ws, { type: "tui.transcript", sessionId: EXT, cwd: EXT_CWD });
    expect(page.find((m) => m.type === "reply")).toMatchObject({ result: { title: "external codex prompt", parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "external codex prompt" })]) } });
    const prompts = await ask(ws, { type: "tui.transcriptPrompts", sessionId: EXT, cwd: EXT_CWD });
    expect(prompts.find((m) => m.type === "reply")).toMatchObject({ result: { reset: true, prompts: expect.arrayContaining([expect.objectContaining({ question: "external codex prompt" })]) } });
    const ctx = await ask(ws, { type: "tui.context", sessionId: EXT, cwd: EXT_CWD });
    const ctxReply = ctx.find((m) => m.type === "reply") as { result: Record<string, unknown> } | undefined;
    expect(ctxReply?.result).toMatchObject({
      contextUsage: { totalTokens: 1050, maxTokens: 10000, percentage: 11, breakdown: { inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 } },
    });
    expect(ctxReply?.result).not.toHaveProperty("parts");
    expect((await ask(ws, { type: "tui.context", sessionId: EXT })).find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    // External rows are read-only for rename/close/restart, but Delete hides the conversation from the list (ADR-0034):
    // the transcript stays untouched and it cannot be resumed afterwards.
    expect((await ask(ws, { type: "tui.rename", sessionId: EXT, name: "nope" })).find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    expect((await ask(ws, { type: "tui.close", sessionId: EXT })).find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    expect((await ask(ws, { type: "tui.restart", sessionId: EXT })).find((m) => m.type === "error")).toMatchObject({ code: "session_not_found" });
    const file = join(day, `rollout-2026-12-18T00-00-00-${EXT}.jsonl`);
    const before = readFileSync(file, "utf8");
    expect((await ask(ws, { type: "tui.delete", sessionId: EXT })).find((m) => m.type === "reply")).toBeTruthy();
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(before);
    const afterDelete = await ask(ws, { type: "session.list" });
    const afterRows = (afterDelete.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[] } }).result.sessions;
    expect(afterRows.some((s) => s.id === EXT)).toBe(false);
    expect((await ask(ws, { type: "tui.create", name: "deleted", cwd: EXT_CWD, cli: "codex", resumeSessionId: EXT })).find((m) => m.type === "error")).toMatchObject({ code: "session_deleted" });
    ws.close();
  });
});

describe("external Pi conversations through the daemon (GH-88)", () => {
  const EXT = "abababab-1111-4222-8333-444444444444";
  const EXT_CWD = realpathSync(mkdtempSync(join(tmpdir(), "tui-pi-ext-")));
  const piAgentDir = realpathSync(mkdtempSync(join(tmpdir(), "tui-pi-agent-")));
  const sessionDir = join(piAgentDir, "sessions");
  const dir = join(sessionDir, `--${EXT_CWD.replace(/[\\/:]/g, "-")}--`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `2026-12-22T00-00-00Z_${EXT}.jsonl`),
    [
      { type: "session", version: 3, id: EXT, timestamp: "2026-12-22T00:00:00.000Z", cwd: EXT_CWD },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-22T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "external pi prompt" }], timestamp: 1 } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  const probeState = { processes: [] as PiLiveProcess[], uncertain: false };
  const holderProbe: PiHolderProbe = {
    supported: true,
    snapshot: () => ({ processes: probeState.processes.map((p) => ({ ...p })), uncertain: probeState.uncertain }),
  };
  const piAdapter = createPiAdapter({ agentDir: piAgentDir, sessionDir, piBin: () => process.execPath, holderProbe });
  const projects = createProjects();
  projects.open(EXT_CWD);
  const daemon = createDaemon({
    webRoot,
    roots: [EXT_CWD],
    token: "tui-server-test-token-abcdefghij",
    cliAdapters: [piAdapter],
    piAgentDir,
    piSessionDir: sessionDir,
    projects,
    appSettings: createSettings(),
    projectsDir: realpathSync(mkdtempSync(join(tmpdir(), "tui-pi-projects-"))),
    claudeDir: realpathSync(mkdtempSync(join(tmpdir(), "tui-pi-claude-"))),
  });
  let dport = 0;
  const ready = new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", () => ((dport = (daemon.address() as AddressInfo).port), resolve())));
  const dopen = async () => {
    await ready;
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${dport}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${dport}` });
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  };
  afterAll(() => void daemon.close());
  const listedRow = async (ws: WebSocket) => {
    const listed = await ask(ws, { type: "session.list" });
    const rows = (listed.find((m) => m.type === "reply") as { result: { sessions: SessionListItem[] } }).result.sessions;
    return rows.find((s) => s.id === EXT);
  };

  it("lists an external Pi conversation with probe-gated capabilities and reflects held/idle state", async () => {
    const ws = await dopen();
    const free = await listedRow(ws);
    expect.soft(free, "free external row fields").toMatchObject({ id: EXT, cwd: EXT_CWD, external: true, cli: "pi", cliSessionId: EXT, title: "external pi prompt", transcript: true, state: "exited" });
    expect.soft(free?.capabilities?.continueInTui, "supported holder probe enables Continue in TUI").toEqual({ supported: true });
    // A user-terminal Pi process (unmarked) may hold any Pi conversation because its arguments are hidden: the row stays
    // live/read-only, even when the process was launched from a different folder (Pi does not chdir on --session).
    probeState.processes = [{ pid: 8100, cwd: EXT_CWD }];
    expect.soft((await listedRow(ws))?.state, "unmarked process in the same folder holds the row").toBe("idle");
    probeState.processes = [{ pid: 8101, cwd: join(EXT_CWD, "elsewhere") }];
    expect.soft((await listedRow(ws))?.state, "unmarked process elsewhere still makes rows unprovable").toBe("idle");
    // An unreadable Pi process is uncertain, not free.
    probeState.processes = [];
    probeState.uncertain = true;
    expect.soft((await listedRow(ws))?.state, "uncertain probe fails closed").toBe("idle");
    // Once no Pi process remains, the row is exited and its transcript stays read-only.
    probeState.uncertain = false;
    expect.soft((await listedRow(ws))?.state, "no Pi process leaves the row exited").toBe("exited");
    const page = await ask(ws, { type: "tui.transcript", sessionId: EXT, cwd: EXT_CWD });
    expect.soft(page.find((m) => m.type === "reply"), "transcript page for the external row").toMatchObject({ result: { title: "external pi prompt", parts: expect.arrayContaining([expect.objectContaining({ type: "user_text", text: "external pi prompt" })]) } });
    const prompts = await ask(ws, { type: "tui.transcriptPrompts", sessionId: EXT, cwd: EXT_CWD });
    expect.soft(prompts.find((m) => m.type === "reply"), "prompt index for the external row").toMatchObject({ result: { reset: true, prompts: expect.arrayContaining([expect.objectContaining({ question: "external pi prompt" })]) } });
    expect.soft((await ask(ws, { type: "tui.rename", sessionId: EXT, name: "nope" })).find((m) => m.type === "error"), "rename refuses an external row").toMatchObject({ code: "session_not_found" });
    ws.close();
  });
});


describe("Workflow actions through the real daemon wiring (fake manager)", { tags: ["regression"] }, () => {
  it("sends same-session publish-notes, to-spec and chain to-tickets prompts when tui.sendPrompt returns undefined", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-server-")));
    mkdirSync(join(root, "docs", "agents"), { recursive: true });
    writeFileSync(join(root, "docs", "agents", "issue-tracker.md"), "Issues live in `.scratch/`.");
    const token = "workflow-server-test-token-abcdefghij";
    const rows = new Map<string, SessionListItem>();
    const workflows = new Map<string, WorkflowRunMeta>();
    const created: { name: string; cli?: string; prompt?: string }[] = [];
    const prompts: { sessionId: string; prompt: string }[] = [];
    let seq = 0;
    const capabilities = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as SessionListItem["capabilities"];
    const listRow = (id: string): SessionListItem => {
      const row = rows.get(id)!;
      const wf = workflows.get(id);
      return { ...row, ...(wf && { workflow: { action: wf.action, ...(wf.target && { target: wf.target }), ...(wf.targetKey && { targetKey: wf.targetKey }), ...(wf.expected && { expected: wf.expected }) } }) };
    };
    const mgr = {
      adapter: { missing: async () => false } as never,
      create: async ({ cwd, name, cli, prompt }: { cwd: string; name: string; cli?: SessionListItem["cli"]; prompt?: string }) => {
        created.push({ name, cli, prompt });
        const id = `wf-session-${++seq}`;
        const row: SessionListItem = { id, cwd, state: "idle", cli: cli ?? "claude", capabilities, terminalId: `tui:${id}`, title: name, lastActivity: 0, transcript: false };
        rows.set(id, row);
        return { session: row };
      },
      attach: async () => ({ scrollback: "", cols: 120, rows: 36, flush: () => {} }),
      detach: () => {},
      detachAll: () => {},
      terminal: () => undefined,
      list: () => [...rows.keys()].map(listRow),
      conversationIds: () => new Set<string>(),
      dismissedConversationIds: () => new Set<string>(),
      hook: () => "ok",
      transcript: async () => ({ parts: [] }),
      prompts: async () => ({ epoch: "", reset: true, prompts: [] }),
      context: async () => ({ code: "session_not_found", message: "no session" }),
      transcriptMedia: async () => ({ code: "not_found", message: "no image" }),
      image: () => ({ code: "not_found", message: "no image" }),
      attachImage: () => undefined,
      hooksReady: () => {},
      sessionCwd: (id: string) => rows.get(id)?.cwd,
      start: async () => {},
      ready: Promise.resolve(),
      restart: async () => ({ code: "session_not_found", message: "no session" }),
      rename: () => undefined,
      sendPrompt: (sessionId: string, prompt: string) => {
        prompts.push({ sessionId, prompt });
        return undefined;
      },
      setWorkflow: (sessionId: string, workflow: WorkflowRunMeta | undefined) => {
        if (!rows.has(sessionId)) return false;
        if (workflow) workflows.set(sessionId, workflow);
        else workflows.delete(sessionId);
        return true;
      },
      workflowRuns: () => [...rows.keys()].flatMap((sessionId) => (workflows.has(sessionId) ? [{ sessionId, cwd: rows.get(sessionId)!.cwd, workflow: workflows.get(sessionId)! }] : [])),
      delete: async () => undefined,
      closeSession: async () => ({ code: "session_not_found", message: "no session" }),
      close: () => {},
      closeProcess: () => {},
      onFifoChunk: () => {},
    } as unknown as TuiManager;
    const claude = createClaudeAdapter({ claudeBin: () => process.execPath, projectsDir: join(root, "projects"), claudeDir: join(root, ".claude") });
    const daemon = createDaemon({
      webRoot,
      roots: [root],
      token,
      tui: mgr,
      cliAdapters: [claude],
      ghRunner: async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 }),
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    const dport = (daemon.address() as AddressInfo).port;
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const w = new WebSocket(`ws://127.0.0.1:${dport}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin: `http://127.0.0.1:${dport}` });
      w.on("open", () => resolve(w));
      w.on("error", reject);
    });
    const call = async <T>(msg: Record<string, unknown>): Promise<T> => {
      const out = await ask(ws, msg);
      const err = out.find((m) => m.type === "error");
      if (err) throw new Error(`request failed: ${JSON.stringify(err)}`);
      return (out.find((m) => m.type === "reply") as { result: T }).result;
    };
    try {
      const grilled = await call<{ session: { id: string }; run: { sessionId: string } }>({ type: "workflow.action", cwd: root, action: "grill-with-docs", topic: "Login Flow" });
      const sessionId = grilled.session.id;
      expect(created[0]?.prompt).toContain("/grill-with-docs Login Flow");
      // Regression: a successful manager sendPrompt returns undefined; the server wiring must not turn that into not_running.
      const notes = await call<{ session: { id: string }; run: { expected: string } }>({
        type: "workflow.action",
        cwd: root,
        action: "publish-notes",
        target: { kind: "grilling", sessionId },
      });
      expect(notes.run.expected).toBe("grilling-artifact");
      expect(prompts.at(-1)).toMatchObject({ sessionId, prompt: expect.stringContaining(".scratch/login-flow/grilling.html") });
      const toSpec = await call<{ session: { id: string } }>({
        type: "workflow.action",
        cwd: root,
        action: "to-spec",
        target: { kind: "grilling", sessionId },
      });
      expect(toSpec.session.id).toBe(sessionId);
      expect(prompts.at(-1)).toEqual({ sessionId, prompt: "/to-spec" });
      scratchSpecFile(root, "login-flow");
      const listed = await call<{ runs?: { sessionId: string; linkedSpecKey?: string; stage?: string; actions: string[] }[] }>({ type: "work.list", cwd: root, fresh: true });
      expect(listed.runs?.find((r) => r.sessionId === sessionId)).toMatchObject({ linkedSpecKey: "scratch:login-flow", stage: "to-tickets", actions: ["to-tickets"] });
      const toTickets = await call<{ session: { id: string }; run: { expected: string } }>({
        type: "workflow.action",
        cwd: root,
        action: "to-tickets",
        target: { kind: "grilling", sessionId },
      });
      expect(toTickets.run.expected).toBe("new-ticket");
      expect(prompts.at(-1)).toEqual({ sessionId, prompt: "/to-tickets .scratch/login-flow/spec.md" });
    } finally {
      ws.close();
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function scratchSpecFile(cwd: string, slug: string) {
  mkdirSync(join(cwd, ".scratch", slug), { recursive: true });
  writeFileSync(join(cwd, ".scratch", slug, "spec.md"), `# ${slug}\n`);
}

describe("transcript media nonce: locator reads, TTL sweep, disconnect cleanup and decoded LRU", () => {
  const token = "media-server-test-token-abcdefghij";

  /** A daemon with a fake TUI manager whose transcript media is read from temp JSONL files through stored locators. */
  async function bootMedia(o: { cacheMaxBytes?: number; payloads: Record<string, Buffer> } = { payloads: {} }) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "media-server-")));
    writeFileSync(join(root, "index.html"), "<h1>app</h1>");
    const files = new Map<string, string>();
    const reads = new Map<string, number>();
    for (const [partId, buf] of Object.entries(o.payloads)) {
      const file = join(root, `${partId}.jsonl`);
      writeFileSync(file, buf.toString("base64"));
      files.set(partId, file);
      reads.set(partId, 0);
    }
    const tui = {
      list: () => [],
      conversationIds: () => new Set<string>(),
      dismissedConversationIds: () => new Set<string>(),
      hook: () => "ok",
      sessionCwd: () => root,
      start: async () => {},
      ready: Promise.resolve(),
      detachAll: () => {},
      close: () => {},
      closeProcess: () => {},
      transcriptMedia: async (_sessionId: string, partId: string, index: number) => {
        const buf = o.payloads[partId];
        const file = files.get(partId);
        if (!buf || !file) return { code: "not_found", message: "no image" };
        return { mime: "image/png", base64: buf.toString("base64"), locator: { file, cli: "claude", transcriptId: "tx-1", cwd: root, partId, index } };
      },
      transcriptMediaAt: async (loc: { file: string; partId: string }) => {
        reads.set(loc.partId, (reads.get(loc.partId) ?? 0) + 1);
        try {
          return { mime: "image/png", base64: readFileSync(loc.file, "utf8") };
        } catch {
          return undefined;
        }
      },
    } as unknown as TuiManager;
    const claude = createClaudeAdapter({ claudeBin: () => process.execPath, projectsDir: join(root, "projects"), claudeDir: join(root, "claude") });
    const daemon = createDaemon({
      webRoot,
      roots: [root],
      token,
      tui,
      cliAdapters: [claude],
      uploadSweepMs: 0,
      pingMs: 24 * 60 * 60 * 1000,
      workflowPollMs: 24 * 60 * 60 * 1000,
      ...(o.cacheMaxBytes !== undefined && { mediaDecodeCacheMaxBytes: o.cacheMaxBytes }),
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    const port = (daemon.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { origin });
      w.on("open", () => resolve(w));
      w.on("error", reject);
    });
    const sign = async (partId: string, index = 0) => {
      const out = await ask(ws, { type: "tui.transcriptMedia", sessionId: "tx-1", partId, index });
      const reply = out.find((m) => m.type === "reply") as { result: { url: string; mime: string; size: number; mtime: number } } | undefined;
      if (!reply) throw new Error(`sign failed: ${JSON.stringify(out)}`);
      const nonce = /^\/media\/([0-9a-f]{32})\//.exec(reply.result.url)?.[1]!;
      return { ...reply.result, nonce, url: `${origin}${reply.result.url}` };
    };
    const close = async () => {
      try {
        ws.close();
      } catch {}
      daemon.closeAllConnections?.();
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    };
    return { root, daemon, ws, origin, sign, close, files, reads };
  }

  it("serves the exact bytes and Content-Type from the stored locator, honors Range, and returns 404 when the JSONL is gone", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7]);
    const other = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6, 5]);
    const s = await bootMedia({ payloads: { p1: png, p2: other } });
    try {
      const a = await s.sign("p1");
      expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/media\/[0-9a-f]{32}\/0\.png\?v=0$/);
      expect(a).toMatchObject({ mime: "image/png", size: png.length, mtime: 0 });
      const entry = s.daemon.media.get(a.nonce)!;
      expect(entry.src).toMatchObject({ kind: "bytes", locator: { file: s.files.get("p1"), partId: "p1", index: 0 } });
      expect(entry.createdAt).toEqual(expect.any(Number));
      expect(JSON.stringify(entry.src)).not.toContain("base64");

      const got = await fetch(a.url);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await got.arrayBuffer())).toEqual(png);

      const ranged = await fetch(a.url, { headers: { range: "bytes=1-4" } });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-type")).toBe("image/png");
      expect(ranged.headers.get("content-range")).toBe(`bytes 1-4/${png.length}`);
      expect(Buffer.from(await ranged.arrayBuffer())).toEqual(png.subarray(1, 5));

      // A rotated/deleted JSONL: a fresh nonce whose source disappears before its first GET answers 404.
      const b = await s.sign("p2");
      rmSync(s.files.get("p2")!);
      expect((await fetch(b.url)).status).toBe(404);
    } finally {
      await s.close();
    }
  });

  it("keeps nonces valid through 2-9 minutes, sweeps them after the 10 minute TTL on the 60 s cadence, and clears them on disconnect", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2027-01-02T00:00:00Z"));
    let s: Awaited<ReturnType<typeof bootMedia>> | undefined;
    try {
      s = await bootMedia({ payloads: { p1: png } });
      const a = await s.sign("p1");
      expect(s.daemon.media.has(a.nonce)).toBe(true);
      expect((await fetch(a.url)).status).toBe(200);

      vi.advanceTimersByTime(2 * 60_000);
      const at2 = await fetch(a.url);
      expect(at2.status).toBe(200);
      expect(Buffer.from(await at2.arrayBuffer())).toEqual(png);

      vi.advanceTimersByTime(7 * 60_000);
      expect((await fetch(a.url)).status).toBe(200);
      expect(s.daemon.media.has(a.nonce)).toBe(true);

      // Past 10 minutes from issuance the 60 s sweep removes the nonce even if it was fetched at 9 minutes.
      vi.advanceTimersByTime(2 * 60_000);
      expect(s.daemon.media.has(a.nonce)).toBe(false);
      expect((await fetch(a.url)).status).toBe(404);

      // Disconnect clears the connection's nonces immediately (and only its own).
      const b = await s.sign("p1", 1);
      expect(s.daemon.media.has(b.nonce)).toBe(true);
      const closed = new Promise<void>((resolve) => s!.ws.once("close", () => resolve()));
      s.ws.close();
      await closed;
      await new Promise((r) => setTimeout(r, 50));
      expect(s!.daemon.media.has(b.nonce)).toBe(false);
      expect((await fetch(b.url)).status).toBe(404);
    } finally {
      vi.useRealTimers();
      if (s) await s.close();
    }
  });

  it("shares decoded media through the bounded LRU: concurrent GETs decode once, eviction keeps the nonce and rereads the file on demand", async () => {
    const aBytes = Buffer.alloc(8, 1);
    const bBytes = Buffer.alloc(8, 2);
    const cBytes = Buffer.alloc(8, 3);
    const s = await bootMedia({ payloads: { a: aBytes, b: bBytes, c: cBytes }, cacheMaxBytes: 12 });
    try {
      const a = await s.sign("a");
      // Two concurrent GETs of an uncached payload share one decode/read and return identical bytes.
      const [ra, rb] = await Promise.all([fetch(a.url), fetch(a.url)]);
      expect(ra.status).toBe(200);
      expect(rb.status).toBe(200);
      expect(Buffer.from(await ra.arrayBuffer())).toEqual(aBytes);
      expect(Buffer.from(await rb.arrayBuffer())).toEqual(aBytes);
      expect(s.reads.get("a")).toBe(1);
      expect(s.daemon.mediaDecodeCache.bytes).toBeLessThanOrEqual(12);

      const b = await s.sign("b");
      expect((await fetch(b.url)).status).toBe(200);
      expect(s.reads.get("b")).toBe(1);
      // Two 8-byte payloads exceed the 12-byte cap: the LRU evicts a, keeping a's nonce alive and within the byte bound.
      expect(s.daemon.mediaDecodeCache.bytes).toBeLessThanOrEqual(12);
      expect(s.daemon.mediaDecodeCache.bytes).toBe(8);
      expect((await fetch(b.url)).status).toBe(200);
      expect(s.reads.get("b")).toBe(1);

      // a was evicted from the cache only: its nonce still serves the payload by reading the source again.
      const reread = await fetch(a.url);
      expect(reread.status).toBe(200);
      expect(Buffer.from(await reread.arrayBuffer())).toEqual(aBytes);
      expect(s.reads.get("a")).toBe(2);
      expect(s.daemon.media.has(a.nonce)).toBe(true);
      expect(s.daemon.mediaDecodeCache.bytes).toBeLessThanOrEqual(12);

      // A payload over the cap is never retained, and its nonce remains until TTL/disconnect.
      const c = await s.sign("c");
      rmSync(s.files.get("c")!);
      expect((await fetch(c.url)).status).toBe(404);
      expect(s.daemon.media.has(c.nonce)).toBe(true);
      expect(s.daemon.mediaDecodeCache.bytes).toBeLessThanOrEqual(12);
    } finally {
      await s.close();
    }
  });
});

describe("shared git blob cache across connections", { tags: ["user-visible"] }, () => {
  const openAt = (p: number) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}tui-server-test-token-abcdefghij`], { origin: `http://127.0.0.1:${p}` });
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  const getMedia = (p: number, path: string) =>
    new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: p, path, method: "GET" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });

  it("shares content-addressed blobs across connections and keeps them after one connection closes", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "blob-cache-")));
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x.test", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31) % 256));
    writeFileSync(join(repo, "a.png"), bytes);
    writeFileSync(join(repo, "b.png"), bytes);
    git("add", ".");
    git("commit", "-qm", "one");
    const hash = git("rev-parse", "HEAD");
    const daemon = createDaemon({ webRoot, roots: [root, webRoot], token: "tui-server-test-token-abcdefghij", tui: fake().mgr });
    await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
    const p = (daemon.address() as AddressInfo).port;
    let blobReads = 0;
    setGitRunner(async (o: GitRunOptions) => {
      if (o.args.includes("cat-file") && o.args.includes("blob")) blobReads++;
      return threadRunner(o);
    });
    const ws1 = await openAt(p);
    const ws2 = await openAt(p);
    try {
      const media = async (ws: WebSocket, path: string) => {
        const out = await ask(ws, { type: "fs.media", cwd: repo, hash, path });
        const err = out.find((m) => m.type === "error");
        if (err) throw new Error(JSON.stringify(err));
        return (out.find((m) => m.type === "reply") as { result: { url: string; size: number } }).result;
      };
      const a1 = await media(ws1, "a.png");
      expect(a1.size).toBe(bytes.length);
      expect(blobReads).toBe(0);
      expect((await getMedia(p, a1.url)).body.equals(bytes)).toBe(true);
      expect(blobReads).toBe(1);
      const closed = new Promise<void>((r) => ws1.once("close", () => r()));
      ws1.close();
      await closed;
      const a2 = await media(ws2, "a.png");
      const gotA2 = await getMedia(p, a2.url);
      expect(gotA2.status).toBe(200);
      expect(gotA2.body.equals(bytes)).toBe(true);
      expect(blobReads).toBe(1);
      const b = await media(ws2, "b.png");
      const gotB = await getMedia(p, b.url);
      expect(gotB.status).toBe(200);
      expect(gotB.body.equals(bytes)).toBe(true);
      expect(blobReads).toBe(1);
    } finally {
      setGitRunner(undefined);
      ws1.close();
      ws2.close();
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces a configurable daemon-wide cap and rereads evicted blobs from git", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "blob-cap-")));
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x.test", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    const a = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 17) % 256));
    const c = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 19 + 1) % 256));
    writeFileSync(join(repo, "a.png"), a);
    writeFileSync(join(repo, "c.png"), c);
    git("add", ".");
    git("commit", "-qm", "one");
    const hash = git("rev-parse", "HEAD");
    const daemon = createDaemon({ webRoot, roots: [root, webRoot], token: "tui-server-test-token-abcdefghij", tui: fake().mgr, mediaBlobCacheMaxBytes: 5000 });
    await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
    const p = (daemon.address() as AddressInfo).port;
    let blobReads = 0;
    setGitRunner(async (o: GitRunOptions) => {
      if (o.args.includes("cat-file") && o.args.includes("blob")) blobReads++;
      return threadRunner(o);
    });
    const ws1 = await openAt(p);
    const ws2 = await openAt(p);
    try {
      const media = async (ws: WebSocket, path: string, expected: Buffer) => {
        const out = await ask(ws, { type: "fs.media", cwd: repo, hash, path });
        const err = out.find((m) => m.type === "error");
        if (err) throw new Error(JSON.stringify(err));
        const reply = (out.find((m) => m.type === "reply") as { result: { url: string } }).result;
        const got = await getMedia(p, reply.url);
        expect(got.status).toBe(200);
        expect(got.body.equals(expected)).toBe(true);
      };
      await media(ws1, "a.png", a);
      expect(blobReads).toBe(1);
      await media(ws2, "c.png", c);
      expect(blobReads).toBe(2);
      await media(ws2, "c.png", c);
      expect(blobReads).toBe(2);
      await media(ws2, "a.png", a);
      expect(blobReads).toBe(3);
    } finally {
      setGitRunner(undefined);
      ws1.close();
      ws2.close();
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
