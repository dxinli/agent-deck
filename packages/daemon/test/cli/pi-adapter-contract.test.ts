// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_UPLOAD_BYTES, type ServerMessage } from "@claude-ui/protocol";
import { describe, expect, it, vi } from "vitest";
import { createPiAdapter, meetsPiBaseline, piStartCommand } from "../../src/cli/pi.ts";
import { createTuiManager } from "../../src/tui-session/manager.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { runCliAdapterContract, type CliContractFixture, type CliContractSetup } from "./adapter-contract.ts";

// The Pi CLI implementation through the shared CliAdapter contract suite (ADR-0014): binary/version preflight, create
// (`pi --extension <file> --session-id <uuid>`), resume (`pi --extension <file> --session <uuid>`), capabilities/gaps,
// the per-session extension hook path, and the read-only v3 tree transcript/title flow. No real pi binary is used.

type PiFixture = CliContractFixture & { uploadRoot: string; writes: string[] };

const setup = (o: CliContractSetup = {}): PiFixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-contract-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-contract-cwd-"));
  const uploadRoot = mkdtempSync(join(tmpdir(), "pi-contract-uploads-"));
  const agentDir = join(stateDir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  const broadcasts: ServerMessage[] = [];
  const tmuxCalls: string[][] = [];
  const writes: string[] = [];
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
    writeMaster: (_fd, chunk) => (writes.push(chunk.toString("utf8")), chunk.length),
    makeSource: () => ({ start: () => {}, stop: () => {} }) as never,
    hookBase: () => "http://127.0.0.1:4401",
    hooksDir: join(stateDir, "hooks"),
    uploadRoot,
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
    uploadRoot,
    writes,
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
      return raw.includes("session_start") && raw.includes("tool_execution_end") && raw.includes("/api/hooks/");
    },
    launchedNew: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--extension") && cmd.includes("--session-id") && cmd.includes(cliSessionId)),
    launchedResume: (cliSessionId) => newSessionCommand((cmd) => cmd.includes("--extension") && cmd.includes("--session ") && !cmd.includes("--session-id") && cmd.includes(cliSessionId)),
    close: () => {
      manager.close();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
      rmSync(uploadRoot, { recursive: true, force: true });
    },
  };
};

runCliAdapterContract({ name: "Pi CLI", setup });

const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

describe("Pi adapter capabilities and launch", () => {
  it("declares its gaps and supported capabilities", () => {
    const adapter = createPiAdapter({ agentDir: join(tmpdir(), "pi-capabilities") });
    for (const key of ["accountSwitch", "permissionCard", "continueInTui", "subagents"] as const) {
      expect(adapter.capabilities[key].supported, key).toBe(false);
      expect(adapter.capabilities[key].reason, key).toEqual(expect.any(String));
    }
    for (const key of ["create", "resume", "hooks", "transcript", "titles", "externalConversations", "configDialogs", "interactiveCommands"] as const) {
      expect(adapter.capabilities[key].supported, key).toBe(true);
    }
    expect(adapter.capabilities.commitMessage).toEqual({ supported: true, commitMessageModelAliases: false });
    expect(adapter.capabilities.contextMeter).toEqual({ supported: true, contextMeterQuery: true });
    expect(adapter.capabilities.imagePaste).toEqual({ supported: true, daemonImageAttach: true });
    expect(adapter.login).toEqual({ args: ["--no-session"], title: "Pi login" });
  });

  it("validates uploaded images and returns single-quoted Pi input only for supported image files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-attach-"));
    try {
      const png = join(dir, "shot.png");
      const spaced = join(dir, "Screenshot 2026 'x'.png");
      const jpeg = join(dir, "photo.jpeg");
      const gif = join(dir, "anim.gif");
      const webp = join(dir, "photo.webp");
      const text = join(dir, "notes.txt");
      const bmp = join(dir, "image.bmp");
      const fake = join(dir, "fake.png");
      const large = join(dir, "large.png");
      const linked = join(dir, "link.png");
      writeFileSync(png, PNG_BYTES);
      writeFileSync(spaced, PNG_BYTES);
      writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]));
      writeFileSync(gif, Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1"));
      writeFileSync(webp, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]));
      writeFileSync(text, "not an image");
      writeFileSync(bmp, PNG_BYTES);
      writeFileSync(fake, "not an image");
      writeFileSync(large, PNG_BYTES);
      truncateSync(large, MAX_UPLOAD_BYTES + 1);
      try {
        symlinkSync(png, linked);
      } catch {}
      const adapter = createPiAdapter({ agentDir: join(tmpdir(), "pi-capabilities") });
      const attach = adapter.attachImage!;
      expect(attach(png)).toEqual({ input: `'${png}' ` });
      expect(attach(spaced)).toEqual({ input: `'${spaced.replaceAll("'", "'\\''")}' ` });
      expect(attach(jpeg)).toEqual({ input: `'${jpeg}' ` });
      expect(attach(gif)).toEqual({ input: `'${gif}' ` });
      expect(attach(webp)).toEqual({ input: `'${webp}' ` });
      for (const bad of [text, bmp, fake, large, linked]) {
        expect(attach(bad), bad).toMatchObject({ code: "image_unsupported" });
        expect("message" in attach(bad) && (attach(bad) as { message: string }).message).toMatch(/PNG, JPEG, GIF or WebP|image/i);
      }
      expect(attach(join(dir, "missing.png"))).toMatchObject({ code: "image_unsupported" });
      expect(attach("relative.png")).toMatchObject({ code: "bad_request" });
      expect(attach(join(dir, "line\nbreak.png"))).toMatchObject({ code: "bad_request" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("attaches an uploaded image through the manager only when validation passes, and scopes the extension to the Session uploads", async () => {
    const f = setup();
    try {
      const out = await f.manager.create({ cwd: f.cwd, name: "paste" });
      const sessionId = (out as { session: { id: string } }).session.id;
      const hookFile = join(f.stateDir, "hooks", `pi-${sessionId}.ts`);
      expect(readFileSync(hookFile, "utf8")).toContain(JSON.stringify(join(f.uploadRoot, sessionId)));
      const files = join(f.uploadRoot, sessionId, "u-AbCdEf");
      mkdirSync(files, { recursive: true });
      const png = join(files, "Screenshot 2026.png");
      const fake = join(files, "fake.png");
      const txt = join(files, "notes.txt");
      writeFileSync(png, PNG_BYTES);
      writeFileSync(fake, "not an image");
      writeFileSync(txt, "hello");
      const outsideDir = mkdtempSync(join(tmpdir(), "pi-attach-outside-"));
      const outside = join(outsideDir, "outside.png");
      writeFileSync(outside, PNG_BYTES);
      try {
        expect(f.manager.attachImage(sessionId, outside)).toMatchObject({ code: "path_not_allowed" });
        expect(f.writes).toEqual([]);
        const linked = join(files, "link.png");
        try {
          symlinkSync(outside, linked);
          expect(f.manager.attachImage(sessionId, linked)).toMatchObject({ code: "path_not_allowed" });
        } catch {}
        for (const bad of [fake, txt]) {
          expect(f.manager.attachImage(sessionId, bad)).toMatchObject({ code: "image_unsupported" });
        }
        expect(f.writes).toEqual([]);
        expect(f.manager.attachImage(sessionId, png)).toBeUndefined();
        expect(f.writes.join("")).toBe(`'${png}' `);
        // The extension file of a second Session names its own uploads folder, never the first's.
        const second = await f.manager.create({ cwd: f.cwd, name: "paste-2" });
        const secondId = (second as { session: { id: string } }).session.id;
        const secondHook = readFileSync(join(f.stateDir, "hooks", `pi-${secondId}.ts`), "utf8");
        expect(secondHook).toContain(JSON.stringify(join(f.uploadRoot, secondId)));
        expect(secondHook).not.toContain(JSON.stringify(join(f.uploadRoot, sessionId)));
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      f.close();
    }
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
});