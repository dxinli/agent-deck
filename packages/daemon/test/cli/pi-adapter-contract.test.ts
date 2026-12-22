// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createPiAdapter, meetsPiBaseline, piStartCommand } from "../../src/cli/pi.ts";
import { PI_HOLDER_SESSION_ENV, type PiHolderProbe, type PiLiveProcess } from "../../src/cli/pi-holders.ts";
import { createTuiManager } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { runCliAdapterContract, type CliContractFixture, type CliContractSetup } from "./adapter-contract.ts";

// The Pi CLI implementation through the shared CliAdapter contract suite (ADR-0014): binary/version preflight, create
// (`pi --extension <file> --session-id <uuid>`), resume (`pi --extension <file> --session <uuid>`), capabilities/gaps,
// the per-session extension hook path, the read-only v3 tree transcript/title flow and the live-holder probe/Continue
// in TUI gate. No real pi binary or live process is used: the probe seam feeds fake process snapshots.

type PiSetupOptions = CliContractSetup & { holderProbe?: PiHolderProbe; procRoot?: string };
type PiContractFixture = CliContractFixture & {
  setProcesses(processes: PiLiveProcess[]): void;
  setUncertain(uncertain: boolean): void;
};

const setup = (o: PiSetupOptions = {}): PiContractFixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-contract-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-contract-cwd-"));
  const agentDir = join(stateDir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  const broadcasts: ServerMessage[] = [];
  const tmuxCalls: string[][] = [];
  const probeState = { processes: [] as PiLiveProcess[], uncertain: false };
  const holderProbe: PiHolderProbe | undefined =
    o.holderProbe ??
    (o.procRoot
      ? undefined
      : { supported: true, snapshot: () => ({ processes: probeState.processes.map((p) => ({ ...p })), uncertain: probeState.uncertain }) });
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
    ...(holderProbe ? { holderProbe } : { procRoot: o.procRoot! }),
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
    hold: (cliSessionId) => {
      probeState.processes = [
        ...probeState.processes.filter((p) => p.managedSessionId !== cliSessionId),
        { pid: 9000 + probeState.processes.length, cwd, managedSessionId: cliSessionId },
      ];
    },
    setProcesses: (processes) => {
      probeState.processes = processes.map((p) => ({ ...p }));
    },
    setUncertain: (uncertain) => {
      probeState.uncertain = uncertain;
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
      return raw.includes("session_start") && raw.includes("tool_execution_end") && raw.includes("/api/hooks/");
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

describe("Pi adapter capabilities and launch", () => {
  const filesUnder = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        out.push(p);
        if (e.isDirectory()) walk(p);
      }
    };
    walk(dir);
    return out.sort();
  };

  it("declares its fixed gaps and computes continueInTui from the holder probe availability", () => {
    const supported = createPiAdapter({
      agentDir: join(tmpdir(), "pi-capabilities"),
      holderProbe: { supported: true, snapshot: () => ({ processes: [], uncertain: false }) },
    });
    for (const key of ["accountSwitch", "permissionCard", "subagents", "imagePaste"] as const) {
      expect(supported.capabilities[key].supported, key).toBe(false);
      expect(supported.capabilities[key].reason, key).toEqual(expect.any(String));
    }
    expect(supported.capabilities.continueInTui).toEqual({ supported: true });
    for (const key of ["create", "resume", "hooks", "transcript", "titles", "externalConversations", "continueInTui", "configDialogs", "interactiveCommands"] as const) {
      expect(supported.capabilities[key].supported, key).toBe(true);
    }
    expect(supported.capabilities.commitMessage).toEqual({ supported: true, commitMessageModelAliases: false });
    expect(supported.capabilities.contextMeter).toEqual({ supported: true, contextMeterQuery: true });
    expect(supported.login).toEqual({ args: ["--no-session"], title: "Pi login" });

    const temp = mkdtempSync(join(tmpdir(), "pi-no-proc-"));
    try {
      const unavailable = createPiAdapter({ agentDir: join(tmpdir(), "pi-capabilities"), procRoot: join(temp, "missing") });
      expect(unavailable.capabilities.continueInTui.supported).toBe(false);
      expect(unavailable.capabilities.continueInTui.reason).toMatch(/proc|Linux/i);
      expect(unavailable.capabilities.permissionCard.supported).toBe(false);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("builds the new-session and resume commands without non-TUI drivers and marks the managed conversation", () => {
    const ID = "11111111-1111-4111-8111-111111111111";
    const fresh = piStartCommand({ cwd: "/work/app", bin: "/usr/bin/pi", cliSessionId: ID, extensionFile: "/state/hooks/pi-x.ts" });
    expect(fresh).toContain("--extension");
    expect(fresh).toContain("--session-id");
    expect(fresh).not.toContain("--mode");
    expect(fresh).toContain(`export ${PI_HOLDER_SESSION_ENV}='${ID}'`);
    const resumed = piStartCommand({ cwd: "/work/app", bin: "/usr/bin/pi", cliSessionId: ID, resume: true, extensionFile: "/state/hooks/pi-x.ts" });
    expect(resumed).toContain("--session");
    expect(resumed).toContain(ID);
    expect(resumed).not.toContain("--session-id");
    expect(resumed).toContain(`export ${PI_HOLDER_SESSION_ENV}='${ID}'`);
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

  it("keeps Continue in TUI a capability gap with a platform reason when the holder probe is unavailable", async () => {
    const f = setup({ holderProbe: { supported: false, snapshot: () => ({ processes: [], uncertain: false }) } });
    try {
      expect(f.adapter.capabilities.continueInTui.supported).toBe(false);
      expect(f.adapter.capabilities.continueInTui.reason).toMatch(/proc|Linux/i);
      const id = f.adapter.newSessionId();
      f.writeTranscript(id, "External Pi chat");
      const refused = await f.manager.create({ cwd: f.cwd, name: "External Pi chat", cli: "pi", resumeSessionId: id });
      expect(refused).toMatchObject({ code: "not_supported", message: expect.stringContaining(f.adapter.capabilities.continueInTui.reason!) });
      const listed = await f.adapter.transcript.list();
      expect(listed.some((x) => x.sessionId === id && x.summary === "External Pi chat")).toBe(true);
    } finally {
      f.close();
    }
  });

  it("fails closed while an unmarked terminal pi process may hold the conversation, and adopts once it exits", async () => {
    const f = setup();
    try {
      const id = f.adapter.newSessionId();
      f.writeTranscript(id, "External Pi chat");
      // Any user-terminal pi process could have opened this conversation through hidden --session args, even from
      // another launch directory (Pi does not chdir on --session/--resume): all Pi rows stay live/held and adoption refuses.
      f.setProcesses([{ pid: 7100, cwd: join(f.cwd, "elsewhere") }]);
      expect(f.adapter.liveHolders().get(id)).toBeDefined();
      const blocked = await f.manager.create({ cwd: f.cwd, name: "External Pi chat", cli: "pi", resumeSessionId: id });
      expect(blocked).toMatchObject({ code: "session_running" });
      expect(f.tmuxCalls.some((c) => c.includes("new-session"))).toBe(false);

      // A managed Pi process launched by claude-ui for another conversation does not block this free one.
      f.setProcesses([{ pid: 7101, cwd: f.cwd, managedSessionId: f.adapter.newSessionId() }]);
      expect(f.adapter.liveHolders().get(id)).toBeUndefined();
      const adopted = await f.manager.create({ cwd: f.cwd, name: "External Pi chat", cli: "pi", resumeSessionId: id });
      expect(adopted).toMatchObject({ session: { cli: "pi", cliSessionId: id, state: "idle" } });
      expect(f.launchedResume(id)).toBe(true);
    } finally {
      f.close();
    }
  });

  it("fails closed when a visible Pi process cannot be inspected", async () => {
    const f = setup();
    try {
      const id = f.adapter.newSessionId();
      f.writeTranscript(id, "Uncertain Pi chat");
      f.setUncertain(true);
      expect(f.adapter.liveHolders().get(id)).toBeDefined();
      expect(await f.manager.create({ cwd: f.cwd, name: "Uncertain", cli: "pi", resumeSessionId: id })).toMatchObject({ code: "session_running" });
      f.setProcesses([{ pid: 7200, cwd: f.cwd, managedSessionId: id }]);
      f.setUncertain(false);
      expect(f.adapter.liveHolders().get(id)).toBeDefined();
      expect(await f.manager.create({ cwd: f.cwd, name: "Held", cli: "pi", resumeSessionId: id })).toMatchObject({ code: "session_running" });
    } finally {
      f.close();
    }
  });

  it("probe, holder listing and refused adoption never create, lock or modify any Pi file", async () => {
    const f = setup();
    try {
      const id = f.adapter.newSessionId();
      const { file } = await f.writeTranscript(id, "Read-only probe");
      const agentDir = join(f.stateDir, "agent");
      const beforeTree = filesUnder(agentDir);
      const before = statSync(file);
      f.setProcesses([{ pid: 7300, cwd: f.cwd }]);
      const probe = f.adapter.transcript.probe!;
      expect(await probe.heldByAny(f.cwd, id)).toBe(true);
      expect(await probe.mayHoldAny?.(f.cwd, id)).toBe(true);
      expect(f.adapter.liveHolders().get(id)).toBeDefined();
      const refused = await f.manager.create({ cwd: f.cwd, name: "Read-only", cli: "pi", resumeSessionId: id });
      expect(refused).toMatchObject({ code: "session_running" });
      expect(filesUnder(agentDir)).toEqual(beforeTree);
      const after = statSync(file);
      expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
      expect(existsSync(join(agentDir, "trust.json"))).toBe(false);
    } finally {
      f.close();
    }
  });
});