// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ServerMessage } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createClaudeAdapter } from "../../src/cli/claude.ts";
import { createTuiManager } from "../../src/tui-session/manager.ts";
import { transcriptFile } from "../../src/transcript-reader.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { runCliAdapterContract, type CliContractFixture, type CliContractSetup } from "./adapter-contract.ts";

// The Claude Code implementation through the shared CliAdapter contract suite (GH-49): create, attach/input/resize,
// hook-driven state and permission card, read-only transcript, resume, ownership/holders, capabilities, binary/version.

const setup = (o: CliContractSetup = {}): CliContractFixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "cli-contract-"));
  const cwd = mkdtempSync(join(tmpdir(), "cli-contract-cwd-"));
  const projectsDir = join(stateDir, "projects");
  const claudeDir = join(stateDir, "claude");
  const hooksDir = join(stateDir, "settings");
  const broadcasts: ServerMessage[] = [];
  const tmuxCalls: string[][] = [];
  const run: TmuxRunner = async (argv) => {
    tmuxCalls.push(argv);
    if (argv[1] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (argv.includes("capture-pane")) return { status: 0, stdout: "", stderr: "" };
    if (argv.includes("display-message")) return { status: 0, stdout: `120 36 0 0 ${cwd}\n`, stderr: "" };
    if (argv.includes("list-sessions")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const adapter = createClaudeAdapter({
    projectsDir,
    claudeDir,
    incrementalTranscripts: true,
    claudeBin: () => (o.missingBinary ? join(stateDir, "no-such-claude") : process.execPath),
    versionRun: async () => ({ status: 0, stdout: `${o.versionOutput ?? "2.1.285 (Claude Code)"}\n`, stderr: "" }),
  });
  const manager = createTuiManager({
    socket: join(stateDir, "tmux.sock"),
    configFile: join(stateDir, "tmux.conf"),
    stateDir,
    cli: adapter,
    allowed: () => cwd,
    run,
    broadcast: (m) => broadcasts.push(m),
    spawnPty: vi.fn(() => pty) as never,
    writeMaster: (_fd, chunk) => chunk.length,
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    hookBase: () => "http://127.0.0.1:4401",
    hooksDir,
    hookHealthMs: 50_000,
    driftMs: 60_000,
    now: () => 1_000_000,
  });
  const newSessionCommand = (pred: (cmd: string) => boolean) =>
    tmuxCalls.some((c) => c.includes("new-session") && pred(c[c.length - 1] ?? ""));
  return {
    adapter,
    manager,
    cwd,
    stateDir,
    broadcasts,
    tmuxCalls,
    writeTranscript: (cliSessionId, firstPrompt, opts) => {
      const at = opts?.cwd ?? cwd;
      const file = transcriptFile(projectsDir, at, cliSessionId);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, sessionId: cliSessionId, cwd: at, message: { role: "user", content: firstPrompt } }),
          JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", sessionId: cliSessionId, cwd: at, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }] } }),
        ].join("\n") + "\n",
        { mode: 0o600 },
      );
      return { file, title: firstPrompt };
    },
    hold: (cliSessionId, status = "busy") => {
      mkdirSync(join(claudeDir, "sessions"), { recursive: true });
      writeFileSync(join(claudeDir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: cliSessionId, entrypoint: "cli", status }));
    },
    hook: (event) => {
      const base = { session_id: event.cliSessionId, cwd, prompt_id: "p1" };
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
    hooksInstalled: (sessionId) => existsSync(join(hooksDir, `${sessionId}.json`)),
    launchedNew: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--session-id") && cmd.includes(cliSessionId)),
    launchedResume: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--resume") && cmd.includes(cliSessionId)),
    close: () => {
      manager.close();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
};

runCliAdapterContract({ name: "Claude Code", setup });

// Claude-only capability facts: every current feature is supported (the UI hides controls by these flags).
describe("Claude adapter capabilities", () => {
  it("declares every current capability supported and accepts Claude commit-message model aliases", () => {
    const adapter = createClaudeAdapter({ claudeBin: () => process.execPath });
    for (const [name, cap] of Object.entries(adapter.capabilities)) {
      expect(cap.supported, name).toBe(true);
      expect(cap.reason, name).toBeUndefined();
    }
    expect(adapter.capabilities.imagePaste).toEqual({ supported: true, daemonImageAttach: true });
    expect(adapter.capabilities.commitMessage.commitMessageModelAliases).toBe(true);
    // Claude has no session-scoped tui.context source (the UI must not query it).
    expect(adapter.capabilities.contextMeter.contextMeterQuery).toBeUndefined();
    expect(adapter.capabilities.skillInvocation).toEqual({ supported: true, skillInvocationPrefix: "/" });
  });
});

const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

describe("Claude image attach", () => {
  it("bracketed-pastes a validated uploaded image path so Claude Code attaches it as [Image #N]", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-attach-"));
    try {
      const png = join(dir, "shot.png");
      const spaced = join(dir, "Screenshot 2026 'x'.png");
      const jpeg = join(dir, "photo.jpeg");
      const gif = join(dir, "anim.gif");
      const webp = join(dir, "photo.webp");
      const text = join(dir, "notes.txt");
      const fake = join(dir, "fake.png");
      const bmp = join(dir, "image.bmp");
      writeFileSync(png, PNG_BYTES);
      writeFileSync(spaced, PNG_BYTES);
      writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]));
      writeFileSync(gif, Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1"));
      writeFileSync(webp, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]));
      writeFileSync(text, "not an image");
      writeFileSync(fake, "not an image");
      writeFileSync(bmp, PNG_BYTES);
      const adapter = createClaudeAdapter({ claudeBin: () => process.execPath });
      const attach = adapter.attachImage!;
      expect(attach(png)).toEqual({ input: `\x1b[200~${png}\x1b[201~ ` });
      expect(attach(spaced)).toEqual({ input: `\x1b[200~${spaced}\x1b[201~ ` });
      expect(attach(jpeg)).toEqual({ input: `\x1b[200~${jpeg}\x1b[201~ ` });
      expect(attach(gif)).toEqual({ input: `\x1b[200~${gif}\x1b[201~ ` });
      expect(attach(webp)).toEqual({ input: `\x1b[200~${webp}\x1b[201~ ` });
      for (const bad of [text, bmp, fake]) {
        expect(attach(bad), bad).toMatchObject({ code: "image_unsupported" });
      }
      expect(attach(join(dir, "missing.png"))).toMatchObject({ code: "image_unsupported" });
      expect(attach("relative.png")).toMatchObject({ code: "bad_request" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});