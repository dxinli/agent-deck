// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createPiAdapter, meetsPiBaseline, piStartCommand } from "../../src/cli/pi.ts";
import { createTuiManager } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { runCliAdapterContract, type CliContractFixture, type CliContractSetup } from "./adapter-contract.ts";

// The Pi CLI implementation through the shared CliAdapter contract suite (ADR-0014): binary/version preflight, create
// (`pi --extension <file> --session-id <uuid>`), resume (`pi --extension <file> --session <uuid>`), capabilities/gaps,
// the per-session extension hook path, and the read-only v3 tree transcript/title flow. No real pi binary is used.

const setup = (o: CliContractSetup = {}): CliContractFixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-contract-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-contract-cwd-"));
  const agentDir = join(stateDir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  const broadcasts: ServerMessage[] = [];
  const tmuxCalls: string[][] = [];
  const held = new Map<string, { sdk: boolean; status?: string }>();
  const run: TmuxRunner = async (argv) => {
    tmuxCalls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("capture-pane")) return { status: 0, stdout: "", stderr: "" };
    if (argv.includes("display-message")) return { status: 0, stdout: `120 36 0 0 ${cwd}\n`, stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const adapter = createPiAdapter({
    agentDir,
    piBin: () => (o.missingBinary ? join(stateDir, "no-such-pi") : process.execPath),
    versionRun: async () => ({ status: 0, stdout: `${o.versionOutput ?? "1.11.0"}\n`, stderr: "" }),
    liveHolders: () => held,
  });
  const manager = createTuiManager({
    socket: join(stateDir, "tmux.sock"),
    configFile: join(stateDir, "tmux.conf"),
    stateDir,
    cli: adapter,
    defaultCli: "pi",
    allowed: () => cwd,
    run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: (_fd, chunk) => chunk.length,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    hookBase: () => "http://127.0.0.1:4401",
    hooksDir: join(stateDir, "hooks"),
    hookHealthMs: 50_000,
    driftMs: 60_000,
    transcriptPollMs: 20,
    now: () => 1_000_000,
  });
  const newSessionCommand = (pred: (cmd: string) => boolean) => tmuxCalls.some((c) => c.includes("new-session") && pred(c[c.length - 1] ?? ""));
  let seq = 0;
  const writeTranscript = (cliSessionId: string, firstPrompt: string) => {
    seq++;
    const file = join(agentDir, "sessions", `--${cwd.replace(/[\\/:]/g, "-")}--`, `2026-12-22T00-00-0${seq}Z_${cliSessionId}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const lines = [
      { type: "session", version: 3, id: cliSessionId, timestamp: "2026-12-22T00:00:00.000Z", cwd },
      { type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" },
      { type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-12-22T00:00:00.002Z", thinkingLevel: "off" },
      { type: "message", id: "u1", parentId: "t1", timestamp: "2026-12-22T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: firstPrompt }], timestamp: 1 } },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-22T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hi" }],
          api: "openai-completions",
          provider: "mock",
          model: "mock-1",
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 2,
        },
      },
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return { file, title: firstPrompt };
  };
  return {
    adapter,
    manager,
    cwd,
    stateDir,
    broadcasts,
    tmuxCalls,
    writeTranscript,
    hold: (cliSessionId, status) => {
      held.set(cliSessionId, { sdk: false, ...(status && { status }) });
    },
    hook: (event) => {
      const base = { sessionId: event.cliSessionId, cwd };
      switch (event.kind) {
        case "session-start":
          return { type: "session_start", reason: "startup", ...base, ...(event.transcriptPath && { sessionFile: event.transcriptPath }) };
        case "prompt":
          return { type: "before_agent_start", prompt: event.prompt ?? "hello", ...base };
        case "permission":
          return { type: "ui_prompt_start", kind: "confirm", title: event.tool };
        case "tool-done":
          return { type: "tool_execution_end", toolName: event.tool, toolCallId: "t1", summary: event.tool, isError: false, ...base };
        case "needs-input":
          return { type: "ui_prompt_start", kind: "confirm", title: event.title ?? "Confirm" };
        case "needs-input-done":
          return { type: "ui_prompt_end", kind: "confirm" };
        case "stop":
          return { type: "agent_settled", aborted: false, ...base };
        case "session-end":
          return { type: "session_shutdown", reason: "quit", ...base };
      }
    },
    hooksInstalled: (sessionId) => {
      const file = join(stateDir, "hooks", `pi-${sessionId}.ts`);
      if (!existsSync(file)) return false;
      const raw = readFileSync(file, "utf8");
      return raw.includes("session_start") && raw.includes("tool_execution_end") && raw.includes("session_tree") && raw.includes("/api/hooks/");
    },
    launchedNew: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--extension") && cmd.includes("--session-id") && cmd.includes(cliSessionId)),
    launchedResume: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--extension") && cmd.includes("--session ") && !cmd.includes("--session-id") && cmd.includes(cliSessionId)),
    close: () => {
      manager.close();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
};

runCliAdapterContract({ name: "Pi CLI", setup });

const hookTokenOf = (f: CliContractFixture, sessionId: string): string => {
  const data = JSON.parse(readFileSync(join(f.stateDir, "tui-sessions.json"), "utf8")) as { sessions: { sessionId: string; hookToken?: string }[] };
  const token = data.sessions.find((s) => s.sessionId === sessionId)?.hookToken;
  if (!token) throw new Error(`no hook token for ${sessionId}`);
  return token;
};

const treeLines = (cliSessionId: string, cwd: string, extra: Record<string, unknown>[] = []): Record<string, unknown>[] => [
  { type: "session", version: 3, id: cliSessionId, timestamp: "2026-12-22T00:00:00.000Z", cwd },
  { type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" },
  { type: "message", id: "u1", parentId: "m1", message: { role: "user", content: [{ type: "text", text: "Root prompt" }] } },
  { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Root reply" }], stopReason: "stop" } },
  { type: "message", id: "uAlt", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "Alt prompt" }] } },
  { type: "message", id: "aAlt", parentId: "uAlt", message: { role: "assistant", content: [{ type: "text", text: "Alt reply" }], stopReason: "stop" } },
  { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "Main follow-up" }] } },
  { type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: "Main reply" }], stopReason: "stop" } },
  ...extra,
];

describe("Pi adapter capabilities and launch", () => {
  it("declares its gaps and supported capabilities", () => {
    const adapter = createPiAdapter({ agentDir: join(tmpdir(), "pi-capabilities") });
    for (const key of ["accountSwitch", "permissionCard", "continueInTui", "subagents", "imagePaste"] as const) {
      expect(adapter.capabilities[key].supported, key).toBe(false);
      expect(adapter.capabilities[key].reason, key).toEqual(expect.any(String));
    }
    for (const key of ["create", "resume", "hooks", "transcript", "titles", "externalConversations", "configDialogs", "interactiveCommands"] as const) {
      expect(adapter.capabilities[key].supported, key).toBe(true);
    }
    expect(adapter.capabilities.commitMessage).toEqual({ supported: true, commitMessageModelAliases: false });
    expect(adapter.capabilities.contextMeter).toEqual({ supported: true, contextMeterQuery: true });
    expect(adapter.login).toEqual({ args: ["--no-session"], title: "Pi login" });
  });

  it("builds the new-session and resume commands without non-TUI drivers", () => {
    const fresh = piStartCommand({ cwd: "/work/app", bin: "/usr/bin/pi", cliSessionId: "11111111-1111-4111-8111-111111111111", extensionFile: "/state/hooks/pi-x.ts" });
    expect(fresh).toContain("--extension");
    expect(fresh).toContain("--session-id");
    expect(fresh).not.toContain("--mode");
    const resumed = piStartCommand({ cwd: "/work/app", bin: "/usr/bin/pi", cliSessionId: "11111111-1111-4111-8111-111111111111", resume: true, extensionFile: "/state/hooks/pi-x.ts" });
    expect(resumed).toContain("--session");
    expect(resumed).toContain("11111111-1111-4111-8111-111111111111");
    expect(resumed).not.toContain("--session-id");
  });

  it("enforces the 1.11.0 baseline and refuses older versions at preflight", async () => {
    expect(meetsPiBaseline("1.11.0")).toBe(true);
    expect(meetsPiBaseline("1.10.9")).toBe(false);
    expect(meetsPiBaseline("1.11.0-beta.1")).toBe(false);
    const f = setup({ versionOutput: "1.10.0" });
    try {
      const refused = await f.manager.create({ cwd: f.cwd, name: "old" });
      expect(refused).toMatchObject({ code: "pi_version_unsupported" });
      expect(f.tmuxCalls.some((c) => c.includes("new-session"))).toBe(false);
    } finally {
      f.close();
    }
  });

  it("rejects Continue in TUI for Pi external conversations (no holder probe)", async () => {
    const f = setup();
    try {
      const id = f.adapter.newSessionId();
      f.writeTranscript(id, "External Pi chat");
      const adopted = await f.manager.create({ cwd: f.cwd, name: "External Pi chat", cli: "pi", resumeSessionId: id });
      expect(adopted).toMatchObject({ code: "not_supported", message: expect.stringContaining("no session lock") });
      const listed = await f.adapter.transcript.list();
      expect(listed.some((x) => x.sessionId === id && x.summary === "External Pi chat")).toBe(true);
    } finally {
      f.close();
    }
  });

  it("follows session_tree leaf hints through the manager and invalidates them on new entries", async () => {
    const f = setup();
    try {
      const created = await f.manager.create({ cwd: f.cwd, name: "tree" });
      expect(created).not.toHaveProperty("code");
      const session = (created as { session: { id: string; cliSessionId: string } }).session;
      const cliId = session.cliSessionId;
      const token = hookTokenOf(f, session.id);
      const dir = join(f.stateDir, "agent", "sessions", `--${f.cwd.replace(/[\\/:]/g, "-")}--`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `2026-12-22T00-00-09Z_${cliId}.jsonl`);
      const writeLines = (lines: Record<string, unknown>[]) => writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      writeLines(treeLines(cliId, f.cwd));
      const beforeBytes = readFileSync(file);
      const beforeStat = statSync(file);
      const texts = async (): Promise<string[]> => {
        const page = await f.manager.transcript(session.id);
        expect(page).not.toHaveProperty("code");
        return (page as { parts: { type: string; text?: string }[] }).parts.flatMap((p) => (p.type === "user_text" || p.type === "assistant_text" ? [p.text!] : []));
      };

      expect(await texts()).toEqual(["Root prompt", "Root reply", "Main follow-up", "Main reply"]);

      // The first hook marks the channel healthy (a baseline state frame); the session_tree broadcast itself must only
      // request a transcript refetch, with no state or Permission Card side effects.
      f.manager.hook(session.id, token, { type: "session_info_changed", name: "tree" });
      f.broadcasts.length = 0;
      expect(f.manager.hook(session.id, token, { type: "session_tree", sessionId: cliId, sessionFile: file, cwd: f.cwd, newLeafId: "aAlt", oldLeafId: "a2" })).toBe("ok");
      expect(f.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: session.id });
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Alt prompt", "Alt reply"]);
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
      expect(f.broadcasts.some((m) => m.type === "permission" || m.type === "tui.state")).toBe(false);
      expect(readFileSync(file)).toEqual(beforeBytes);
      expect(statSync(file).mtimeMs).toBe(beforeStat.mtimeMs);
      const branchPage = (await f.manager.transcript(session.id)) as { branchKey?: string };
      expect(typeof branchPage.branchKey).toBe("string");

      // A malformed session_tree payload is ignored without state or branch side effects.
      expect(f.manager.hook(session.id, token, { type: "session_tree", sessionId: cliId, sessionFile: file, newLeafId: 42 })).toBe("ok");
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Alt prompt", "Alt reply"]);
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");

      // A new entry appended after the hint is authoritative; the stale leaf never hides it.
      writeLines(
        treeLines(cliId, f.cwd, [
          { type: "message", id: "u3", parentId: "a2", message: { role: "user", content: [{ type: "text", text: "After tree" }] } },
          { type: "message", id: "a3", parentId: "u3", message: { role: "assistant", content: [{ type: "text", text: "After reply" }], stopReason: "stop" } },
        ]),
      );
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Main follow-up", "Main reply", "After tree", "After reply"]);

      // A new /tree event replaces the hint for the current file and selects its branch again.
      expect(f.manager.hook(session.id, token, { type: "session_tree", sessionId: cliId, sessionFile: file, cwd: f.cwd, newLeafId: "aAlt", oldLeafId: "a3" })).toBe("ok");
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Alt prompt", "Alt reply"]);

      // Exiting the Pi process drops the in-memory hint, so the exited row reads the file's leaf (C5: no file write).
      f.adapter.hooks.parse({ type: "session_shutdown", reason: "quit", sessionId: cliId, sessionFile: file, cwd: f.cwd });
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Main follow-up", "Main reply", "After tree", "After reply"]);

      // A /tree after that selects a new leaf again; starting/resuming the session drops it and Pi's file leaf wins.
      f.manager.hook(session.id, token, { type: "session_tree", sessionId: cliId, sessionFile: file, cwd: f.cwd, newLeafId: "aAlt", oldLeafId: "a3" });
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Alt prompt", "Alt reply"]);
      f.manager.hook(session.id, token, { type: "session_start", reason: "resume", sessionId: cliId, sessionFile: file, cwd: f.cwd });
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Main follow-up", "Main reply", "After tree", "After reply"]);
    } finally {
      f.close();
    }
  });
});