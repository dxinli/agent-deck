// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createCodexAdapter } from "../../src/cli/codex.ts";
import { createTuiManager } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { runCliAdapterContract, type CliContractFixture, type CliContractSetup } from "./adapter-contract.ts";

// The Codex CLI implementation through the shared CliAdapter contract suite (GH-51): binary/version baseline
// preflight, create (`codex --no-daemon` in tmux), resume (`codex --no-daemon resume -C <cwd> <id>`), capabilities, ownership/holders,
// the env-guarded hooks.json + marker injection and Codex hook payloads (GH-52), and the read-only rollout
// transcript/title flow (GH-53). Everything is exercised against a temporary CODEX_HOME with no real codex.

const setup = (o: CliContractSetup = {}): CliContractFixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "codex-contract-"));
  const cwd = mkdtempSync(join(tmpdir(), "codex-contract-cwd-"));
  const codexHome = join(stateDir, "codex-home");
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  mkdirSync(join(codexHome, "thread-writer-locks"), { recursive: true });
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
  let codexClock = 0;
  const adapter = createCodexAdapter({
    codexHome,
    codexBin: () => (o.missingBinary ? join(stateDir, "no-such-codex") : process.execPath),
    versionRun: async () => ({ status: 0, stdout: `${o.versionOutput ?? "codex-cli 0.179.0"}\n`, stderr: "" }),
    featuresRun: async () => ({ status: 0, stdout: "hooks stable true\n", stderr: "" }),
    liveHolders: () => held,
    // Contract tests write their transcript right after creating a Session; jump past the locate negative-cache window.
    now: () => (codexClock += 10_000),
  });
  const manager = createTuiManager({
    socket: join(stateDir, "tmux.sock"),
    configFile: join(stateDir, "tmux.conf"),
    stateDir,
    cli: adapter,
    defaultCli: "codex",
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
  const writeTranscript = (cliSessionId: string, firstPrompt: string, opts?: { cwd?: string }) => {
    seq++;
    const at = opts?.cwd ?? cwd;
    const file = join(codexHome, "sessions", "2026", "12", "18", `rollout-2026-12-18T00-00-0${seq}-${cliSessionId}.jsonl`);
    mkdirSync(join(codexHome, "sessions", "2026", "12", "18"), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id: cliSessionId, cwd: at, thread_source: "user", source: "cli" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: firstPrompt }] } } }),
      ].join("\n") + "\n",
    );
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
    hold: (cliSessionId, status = "busy") => void held.set(cliSessionId, { sdk: false, status }),
    hook: (event) => {
      const base = { session_id: event.cliSessionId, cwd, turn_id: "turn-1" };
      switch (event.kind) {
        case "session-start":
          return { ...base, hook_event_name: "SessionStart", source: "startup", ...(event.transcriptPath && { transcript_path: event.transcriptPath }) };
        case "prompt":
          return { ...base, hook_event_name: "UserPromptSubmit", prompt: event.prompt ?? "hello" };
        case "permission":
          return { ...base, hook_event_name: "PermissionRequest", tool_name: event.tool, tool_input: event.input ?? {} };
        case "tool-done":
          return { ...base, hook_event_name: "PostToolUse", tool_name: event.tool, tool_input: event.input ?? {}, tool_use_id: "t1" };
        case "stop":
          return { ...base, hook_event_name: "Stop" };
        case "session-end":
          return { ...base, hook_event_name: "SessionEnd", reason: "other" };
      }
    },
    hooksInstalled: (sessionId) => {
      if (!existsSync(join(stateDir, "hooks", `codex-${sessionId}.json`))) return false;
      const raw = readFileSync(join(codexHome, "hooks.json"), "utf8");
      return raw.includes("codex-hook.mjs") && raw.includes("SessionStart");
    },
    launchedNew: () => newSessionCommand((cmd) => cmd.includes(process.execPath) && cmd.includes("--no-daemon") && !cmd.includes(" resume ")),
    launchedResume: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--no-daemon") && cmd.includes(" resume -C ") && cmd.includes(cliSessionId)),
    close: () => {
      manager.close();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
};

runCliAdapterContract({ name: "Codex CLI", setup });

describe("Codex adapter capabilities", () => {
  it("supports every capability except startup prompt delivery and ignores Claude commit-message model aliases", () => {
    const adapter = createCodexAdapter({ codexHome: join(tmpdir(), "codex-capabilities") });
    for (const [key, cap] of Object.entries(adapter.capabilities)) {
      if (key === "promptDelivery") continue;
      expect(cap.supported, key).toBe(true);
      expect(cap.reason, key).toBeUndefined();
    }
    // Codex emits SessionStart only on the first prompt, so the daemon cannot know when startup is ready to type.
    expect(adapter.capabilities.promptDelivery).toEqual({ supported: false, reason: expect.any(String) });
    expect(adapter.capabilities.commitMessage.commitMessageModelAliases).toBe(false);
    expect(adapter.capabilities.imagePaste).toEqual({ supported: true, daemonImageAttach: true });
    expect(adapter.capabilities.contextMeter).toEqual({ supported: true, contextMeterQuery: true });
    expect(adapter.capabilities.skillInvocation).toEqual({ supported: true, skillInvocationPrefix: "$" });
  });
});
