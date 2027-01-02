// @module-tag contract
import { describe, expect, it } from "vitest";
import { CLI_CAPABILITY_KEYS, CLI_NAMES, type CliCapabilities } from "../src/cli.ts";
import { MAX_TERMINAL_INPUT_BYTES, MAX_TUI_FRAME_BYTES, TUI_RING_BUFFER_BYTES, type ClientMessage, type ListResult, type ProjectOverrides, type ServerMessage, type SessionInfo, type SessionListItem, type Settings, type TuiContextResult } from "../src/wire.ts";

// The TUI wire surface (ticket #4, DESIGN section 4.2): the numbers below are the protocol constants the daemon and the web
// must agree on; the message shapes themselves are pinned by the daemon typecheck (areas.ts satisfies Handlers<DispatchedType>).
describe("TUI wire surface (DESIGN section 4.2, ADR-0007)", () => {
  it("caps one output frame at 256 KiB and the RingBuffer replay at 1 MiB; input keeps the terminal cap", () => {
    expect(MAX_TUI_FRAME_BYTES).toBe(256 * 1024);
    expect(TUI_RING_BUFFER_BYTES).toBe(1024 * 1024);
    expect(MAX_TERMINAL_INPUT_BYTES).toBe(64 * 1024);
  });

  it("carries tui.rename / tui.delete in the client union (reply `{}`)", () => {
    const rename: ClientMessage = { reqId: "4", type: "tui.rename", sessionId: "s", name: "Notes" };
    const remove: ClientMessage = { reqId: "5", type: "tui.delete", sessionId: "s" };
    expect([rename.type, remove.type]).toEqual(["tui.rename", "tui.delete"]);
    expect(rename.name).toBe("Notes");
  });

  it("carries tui.context and the optional ContextUsage token breakdown", () => {
    const ctx: ClientMessage = { reqId: "9", type: "tui.context", sessionId: "s" };
    const external: ClientMessage = { reqId: "10", type: "tui.context", sessionId: "e", cwd: "/p" };
    const result: TuiContextResult = {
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
    };
    expect([ctx.type, external.type]).toEqual(["tui.context", "tui.context"]);
    expect(external).toMatchObject({ cwd: "/p" });
    expect(result.contextUsage?.breakdown).toEqual({ inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 });
    // Additive: an older daemon or a CLI without usage answers an empty result, and the breakdown fields are optional.
    expect(({} as TuiContextResult).contextUsage).toBeUndefined();
    expect(result.contextUsage?.breakdown).not.toHaveProperty("totalTokens");
  });

  it("carries tui.create / tui.attach / tui.detach and the TUI server messages in the unions", () => {
    const client: ClientMessage = { reqId: "1", type: "tui.create", name: "n", cwd: "/p", resume: "new" };
    expect(client.type).toBe("tui.create");
    const prompted: ClientMessage = { reqId: "11", type: "tui.create", name: "n", cwd: "/p", prompt: "/to-tickets #125" };
    expect(prompted).toMatchObject({ type: "tui.create", prompt: "/to-tickets #125" });
    // A resumed conversation carries no client-side title provenance: the daemon derives its title from the transcript.
    const reverse: ClientMessage = { reqId: "7", type: "tui.create", name: "n", cwd: "/p", resumeSessionId: "claude-id" };
    expect(reverse).toMatchObject({ type: "tui.create", resumeSessionId: "claude-id" });
    const attach: ClientMessage = { reqId: "2", type: "tui.attach", sessionId: "s" };
    const detach: ClientMessage = { reqId: "3", type: "tui.detach", sessionId: "s" };
    expect([attach.type, detach.type]).toEqual(["tui.attach", "tui.detach"]);

    const result: ServerMessage = { type: "tui.attach.result", reqId: "2", sessionId: "s", terminalId: "t", scrollback: "", cols: 120, rows: 36 };
    const geometry: ServerMessage = { type: "terminal.geometry", terminalId: "t", cols: 100, rows: 40 };
    const state: ServerMessage = { type: "tui.state", sessionId: "s", state: "running", attached: true, activity: "SessionStart" };
    const trust: ServerMessage = { type: "tui.state", sessionId: "s2", state: "idle", hooks: "degraded", hookTrust: "pending" };
    const failure: ServerMessage = { type: "tui.state", sessionId: "s3", state: "idle", error: "Pi image attachment failed: not a valid image" };
    const permission: ServerMessage = { type: "permission", sessionId: "s", card: { cardId: "c", tool: "Bash", summary: "ls" } };
    const resolved: ServerMessage = { type: "permission.resolved", sessionId: "s", cardId: "c", decision: "allow" };
    const changed: ServerMessage = { type: "transcript.changed", sessionId: "s" };
    expect([result.type, state.type, permission.type, resolved.type, changed.type, geometry.type]).toEqual([
      "tui.attach.result",
      "tui.state",
      "permission",
      "permission.resolved",
      "transcript.changed",
      "terminal.geometry",
    ]);
    expect(result.cols).toBe(120);
    expect(geometry).toMatchObject({ cols: 100, rows: 40 });
    expect(state.attached).toBe(true);
    expect(trust).toMatchObject({ hookTrust: "pending", hooks: "degraded" });
    expect(failure).toMatchObject({ type: "tui.state", error: "Pi image attachment failed: not a valid image" });
    expect(resolved.decision).toBe("allow");
  });

  it("carries terminal.output reset frames with data: \"\" and normal frames without reset", () => {
    const normal = { type: "terminal.output", terminalId: "tui:s", data: "eA==" } satisfies ServerMessage;
    const reset = { type: "terminal.output", terminalId: "tui:s", data: "", reset: true } satisfies ServerMessage;
    const forwarded = { type: "terminal.output", terminalId: "tui:s", data: "", reset: true, side: "wsl:Ubuntu" } satisfies ServerMessage;
    expect(normal).not.toHaveProperty("reset");
    expect(reset).toMatchObject({ type: "terminal.output", terminalId: "tui:s", data: "", reset: true });
    expect(forwarded).toMatchObject({ side: "wsl:Ubuntu", reset: true });
    // data stays required and string even on a reset frame.
    // @ts-expect-error data is required on terminal.output
    const missing: ServerMessage = { type: "terminal.output", terminalId: "tui:s", reset: true };
    expect(missing).toBeDefined();
  });

  it("Side-forwarded streaming frames and attach results carry their source Side (ADR-0048)", () => {
    const output: ServerMessage = { type: "terminal.output", terminalId: "tui:s", data: "eA==", side: "wsl:Ubuntu" };
    const geometry: ServerMessage = { type: "terminal.geometry", terminalId: "tui:s", cols: 100, rows: 40, side: "wsl:Ubuntu" };
    const state: ServerMessage = { type: "tui.state", sessionId: "s", state: "running", side: "wsl:Ubuntu" };
    const attach: ServerMessage = { type: "tui.attach.result", reqId: "2", sessionId: "s", terminalId: "tui:s", scrollback: "", cols: 120, rows: 36, side: "wsl:Ubuntu" };
    const changed: ServerMessage = { type: "sessions.changed", side: "wsl:Ubuntu" };
    expect([output, geometry, state, attach, changed].map((m) => ("side" in m ? m.side : undefined))).toEqual(["wsl:Ubuntu", "wsl:Ubuntu", "wsl:Ubuntu", "wsl:Ubuntu", "wsl:Ubuntu"]);
  });
});

describe("TUI CLI wire contract (GH-50)", () => {
  const caps = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as CliCapabilities;

  it("names the CLI values and capability keys the daemon, adapter and web share", () => {
    expect([...CLI_NAMES]).toEqual(["claude", "codex", "pi"]);
    expect([...CLI_CAPABILITY_KEYS]).toEqual([
      "create",
      "resume",
      "hooks",
      "permissionCard",
      "transcript",
      "titles",
      "externalConversations",
      "continueInTui",
      "subagents",
      "accountSwitch",
      "configDialogs",
      "commitMessage",
      "interactiveCommands",
      "imagePaste",
      "contextMeter",
      "promptDelivery",
      "skillInvocation",
    ]);
  });

  it("carries the Workflow action request, run summary/broadcast and WorkListResult.runs", () => {
    const action: ClientMessage = { reqId: "12", type: "workflow.action", cwd: "/p", action: "to-tickets", target: { kind: "spec", key: "github:125" } };
    expect(action).toMatchObject({ type: "workflow.action", action: "to-tickets", target: { kind: "spec", key: "github:125" } });
    // Same-session follow-ups carry the Grilling Session once, in `target` (no top-level sessionId alias).
    const followup: ClientMessage = { reqId: "13", type: "workflow.action", cwd: "/p", action: "publish-notes", target: { kind: "grilling", sessionId: "s" } };
    expect(followup).toMatchObject({ action: "publish-notes", target: { kind: "grilling", sessionId: "s" } });
    const skill: CliCapabilities["skillInvocation"] = { supported: true, skillInvocationPrefix: "/skill:" };
    expect(skill.skillInvocationPrefix).toBe("/skill:");
    const run = {
      sessionId: "s",
      cwd: "/p",
      action: "to-tickets" as const,
      target: { kind: "spec" as const, key: "github:125" },
      targetKey: "github:125",
      status: "waiting" as const,
      expected: "new-ticket" as const,
      actions: [],
      title: "to-tickets #125",
      sessionState: "idle" as const,
    };
    const broadcast: ServerMessage = { type: "workflow.runs", cwd: "/p", runs: [run] };
    const result: { runs?: typeof run[] } = { runs: [run] };
    expect(broadcast).toMatchObject({ type: "workflow.runs", cwd: "/p" });
    expect(result.runs?.[0]).toMatchObject({ action: "to-tickets", status: "waiting" });
  });

  it("tui.create carries an optional cli; Settings.sessions.defaultCli, Settings.workflow and ProjectOverrides are typed", () => {
    const create: ClientMessage = { reqId: "8", type: "tui.create", name: "n", cwd: "/p", cli: "codex" };
    expect(create).toMatchObject({ type: "tui.create", cli: "codex" });
    const sessions: Settings["sessions"] = { defaultCli: "codex" };
    const override: ProjectOverrides = { cli: "claude" };
    const workflow: Settings["workflow"] = { toTickets: "claude", implementSpec: "pi", implement: "pi" };
    const workflowOverride: ProjectOverrides = { workflow: { implementSpec: "claude" } };
    expect(sessions.defaultCli).toBe("codex");
    expect(override.cli).toBe("claude");
    expect(workflow.implementSpec).toBe("pi");
    expect(workflowOverride.workflow?.implementSpec).toBe("claude");
  });

  it("SessionInfo / SessionListItem carry cli, cliSessionId and generic capability flags with unsupported reasons", () => {
    const row: SessionListItem = {
      id: "s",
      cwd: "/p",
      state: "idle",
      title: "t",
      lastActivity: 0,
      transcript: true,
      cli: "claude",
      cliSessionId: "11111111-2222-3333-4444-555555555555",
      capabilities: caps,
    };
    const info: SessionInfo = {
      id: "c",
      cwd: "/p",
      state: "running",
      cli: "codex",
      capabilities: { ...caps, accountSwitch: { supported: false, reason: "Codex uses its own login" } },
    };
    expect(row).toMatchObject({ cli: "claude", cliSessionId: "11111111-2222-3333-4444-555555555555", capabilities: caps });
    expect(info.cli).toBe("codex");
    expect(Object.keys(info.capabilities).sort()).toEqual([...CLI_CAPABILITY_KEYS].sort());
    expect(info.capabilities.accountSwitch).toEqual({ supported: false, reason: "Codex uses its own login" });
  });

  it("session.list carries the per-CLI capability tables so controls can be gated before a Session exists (GH-54)", () => {
    const list: ListResult = {
      sessions: [],
      projects: [],
      recentProjects: [],
      cliCapabilities: {
        claude: caps,
        codex: { ...caps, configDialogs: { supported: false, reason: "Codex config stays in its own TUI" } },
      },
    };
    expect(list.cliCapabilities?.claude).toEqual(caps);
    expect(list.cliCapabilities?.codex?.configDialogs).toEqual({ supported: false, reason: "Codex config stays in its own TUI" });
    // Absent from an older daemon: the UI reads everything as supported.
    expect(({ sessions: [], projects: [], recentProjects: [] } as ListResult).cliCapabilities).toBeUndefined();
  });
});
