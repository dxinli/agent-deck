// @module-tag contract
import { describe, expect, it } from "vitest";
import { CLI_CAPABILITY_KEYS, CLI_NAMES, type CliCapabilities } from "../src/cli.ts";
import { MAX_TERMINAL_INPUT_BYTES, MAX_TUI_FRAME_BYTES, TUI_RING_BUFFER_BYTES, type ClientMessage, type ListResult, type ProjectOverrides, type ServerMessage, type SessionInfo, type SessionListItem, type Settings } from "../src/wire.ts";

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

  it("carries tui.create / tui.attach / tui.detach and the TUI server messages in the unions", () => {
    const client: ClientMessage = { reqId: "1", type: "tui.create", name: "n", cwd: "/p", resume: "new" };
    expect(client.type).toBe("tui.create");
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
    expect(resolved.decision).toBe("allow");
  });
});

describe("TUI CLI wire contract (GH-50)", () => {
  const caps = Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as CliCapabilities;

  it("names the CLI values and capability keys the daemon, adapter and web share", () => {
    expect([...CLI_NAMES]).toEqual(["claude", "codex"]);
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
    ]);
  });

  it("tui.create carries an optional cli; Settings.sessions.defaultCli and ProjectOverrides.cli are typed", () => {
    const create: ClientMessage = { reqId: "8", type: "tui.create", name: "n", cwd: "/p", cli: "codex" };
    expect(create).toMatchObject({ type: "tui.create", cli: "codex" });
    const sessions: Settings["sessions"] = { defaultCli: "codex" };
    const override: ProjectOverrides = { cli: "claude" };
    expect(sessions.defaultCli).toBe("codex");
    expect(override.cli).toBe("claude");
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
