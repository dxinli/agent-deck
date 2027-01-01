// @module-tag contract
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, type Dirent } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_UPLOAD_BYTES, type ServerMessage } from "@agent-deck/protocol";
import { describe, expect, it, vi } from "vitest";
import { createPiAdapter, meetsPiBaseline, piStartCommand } from "../../src/cli/pi.ts";
import { piContextUsage } from "../../src/cli/pi-hooks.ts";
import { createPiContextStore } from "../../src/pi-context-store.ts";
import { PI_HOLDER_SESSION_ENV, PI_HOLDER_TUI_SESSION_ENV, type PiHolderProbe, type PiLiveProcess } from "../../src/cli/pi-holders.ts";
import type { CliVersionRun } from "../../src/cli/adapter.ts";
import { createTuiManager, type TuiManager } from "../../src/tui-session/manager.ts";
import { createProjects } from "../../src/projects.ts";
import { createDaemon } from "../../src/server.ts";
import type { TmuxRunner } from "../../src/tui-session/tmux.ts";
import { runCliAdapterContract, type CliContractFixture, type CliContractSetup } from "./adapter-contract.ts";

// The Pi CLI implementation through the shared CliAdapter contract suite (ADR-0014): binary/version preflight, create
// (`pi --extension <file> --session-id <uuid>`), resume (`pi --extension <file> --session <uuid>`), capabilities/gaps,
// the per-session extension hook path, and the read-only v3 tree transcript/title flow. No real pi binary is used.

/** The `pi --offline --list-models` table fixture with a built-in model (`mock/mock-1`). */
const MODELS_TABLE = [
  "provider  model    context  max-out  thinking  images",
  "mock      mock-1   200K     64K      yes       yes",
].join("\n") + "\n";

type PiSetupOptions = CliContractSetup & { holderProbe?: PiHolderProbe; procRoot?: string; tmuxSessions?: string[]; panePid?: number };
type PiFixture = CliContractFixture & {
  uploadRoot: string;
  writes: string[];
  setProcesses(processes: PiLiveProcess[]): void;
  setUncertain(uncertain: boolean): void;
};

const setup = (o: PiSetupOptions = {}): PiFixture => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-contract-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-contract-cwd-"));
  const uploadRoot = mkdtempSync(join(tmpdir(), "pi-contract-uploads-"));
  const agentDir = join(stateDir, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  const broadcasts: ServerMessage[] = [];
  const tmuxCalls: string[][] = [];
  const writes: string[] = [];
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
    if (argv.includes("display-message")) {
      const tpl = argv[argv.length - 1] ?? "";
      if (tpl === "#{pane_pid}") return { status: 0, stdout: `${o.panePid ?? 0}\n`, stderr: "" };
      if (tpl.includes("pane_current_path")) return { status: 0, stdout: `0  ${cwd} pi\n`, stderr: "" };
      return { status: 0, stdout: `120 36 0 0 ${cwd}\n`, stderr: "" };
    }
    if (argv.includes("list-sessions")) return { status: 0, stdout: (o.tmuxSessions ?? []).map((name) => `${name}\n`).join(""), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const pty = { fd: 3, _socket: { destroyed: false }, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {} };
  const adapter = createPiAdapter({
    agentDir,
    contextFile: join(stateDir, "pi-context.json"),
    piBin: () => (o.missingBinary ? join(stateDir, "no-such-pi") : process.execPath),
    versionRun: async () => ({ status: 0, stdout: `${o.versionOutput ?? "1.11.0"}\n`, stderr: "" }),
    listModelsRun: async () => ({ status: 0, stdout: MODELS_TABLE, stderr: "" }),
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
  const writeTranscript = (cliSessionId: string, firstPrompt: string, opts?: { cwd?: string }) => {
    seq++;
    const at = opts?.cwd ?? cwd;
    const file = join(agentDir, "sessions", `--${at.replace(/[\\/:]/g, "-")}--`, `2026-12-22T00-00-0${seq}Z_${cliSessionId}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const lines = [
      { type: "session", version: 3, id: cliSessionId, timestamp: "2026-12-22T00:00:00.000Z", cwd: at },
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
      return raw.includes("session_start") && raw.includes("tool_execution_end") && raw.includes("session_tree") && raw.includes("/api/hooks/");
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

const hookTokenOf = (f: CliContractFixture, sessionId: string): string => {
  const data = JSON.parse(readFileSync(join(f.stateDir, "tui-sessions.json"), "utf8")) as { sessions: { sessionId: string; hookToken?: string }[] };
  const token = data.sessions.find((s) => s.sessionId === sessionId)?.hookToken;
  if (!token) throw new Error(`no hook token for ${sessionId}`);
  return token;
};

const treeLines = (cliSessionId: string, cwd: string, extra: Record<string, unknown>[] = []): Record<string, unknown>[] => [
  { type: "session", version: 3, id: cliSessionId, timestamp: "2026-12-22T00:00:00.000Z", cwd },
  { type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-22T00:00:00.001Z", provider: "mock", modelId: "mock-1" },
  // A branch with a different first prompt: switching to it must not rename the session.
  { type: "message", id: "uOther", parentId: "m1", message: { role: "user", content: [{ type: "text", text: "Other root prompt" }] } },
  { type: "message", id: "aOther", parentId: "uOther", message: { role: "assistant", content: [{ type: "text", text: "Other root reply" }], stopReason: "stop" } },
  { type: "message", id: "u1", parentId: "m1", message: { role: "user", content: [{ type: "text", text: "Root prompt" }] } },
  { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Root reply" }], stopReason: "stop" } },
  { type: "message", id: "uAlt", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "Alt prompt" }] } },
  { type: "message", id: "aAlt", parentId: "uAlt", message: { role: "assistant", content: [{ type: "text", text: "Alt reply" }], stopReason: "stop" } },
  { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "Main follow-up" }] } },
  { type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: "Main reply" }], stopReason: "stop" } },
  ...extra,
];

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
    for (const key of ["accountSwitch", "permissionCard", "subagents"] as const) {
      expect(supported.capabilities[key].supported, key).toBe(false);
      expect(supported.capabilities[key].reason, key).toEqual(expect.any(String));
    }
    expect(supported.capabilities.continueInTui).toEqual({ supported: true });
    for (const key of ["create", "resume", "hooks", "transcript", "titles", "externalConversations", "continueInTui", "configDialogs", "interactiveCommands"] as const) {
      expect(supported.capabilities[key].supported, key).toBe(true);
    }
    expect(supported.capabilities.commitMessage).toEqual({ supported: true, commitMessageModelAliases: false });
    expect(supported.capabilities.contextMeter).toEqual({ supported: true, contextMeterQuery: true });
    expect(supported.capabilities.imagePaste).toEqual({ supported: true, daemonImageAttach: true });
    expect(supported.capabilities.skillInvocation).toEqual({ supported: true, skillInvocationPrefix: "/skill:" });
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
      const session = { sessionId: "s1", cliSessionId: "cli-1", uploadDir: dir };
      // An older running Pi extension never sent the marker handshake: keep the quoted upload-path input.
      expect(attach(png, { ...session, cliSessionId: "old" })).toEqual({ input: `'${png}' ` });
      adapter.hooks.parse({ type: "session_start", reason: "startup", imageMarkers: true, sessionId: "cli-1", cwd: dir });
      expect(attach(png, session)).toEqual({ input: "[Image #1] " });
      expect(attach(spaced, session)).toEqual({ input: "[Image #2] " });
      expect(attach(jpeg, session)).toEqual({ input: "[Image #3] " });
      expect(attach(gif, session)).toEqual({ input: "[Image #4] " });
      expect(attach(webp, session)).toEqual({ input: "[Image #5] " });
      expect(adapter.findImage(dir, "cli-1", 1, undefined, { sessionId: "s1", uploadDir: dir })).toEqual({ path: realpathSync(png), root: realpathSync(dir) });
      for (const bad of [text, bmp, fake, large, linked]) {
        expect(attach(bad, session), bad).toMatchObject({ code: "image_unsupported" });
        expect("message" in attach(bad, session) && (attach(bad, session) as { message: string }).message).toMatch(/PNG, JPEG, GIF or WebP|image/i);
      }
      expect(attach(join(dir, "missing.png"), session)).toMatchObject({ code: "image_unsupported" });
      expect(attach("relative.png", session)).toMatchObject({ code: "bad_request" });
      expect(attach(join(dir, "line\nbreak.png"), session)).toMatchObject({ code: "bad_request" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("remembers Pi marker support across daemon restarts and forgets it on a legacy session_start", { tags: ["regression"] }, () => {
    const root = mkdtempSync(join(tmpdir(), "pi-markers-"));
    try {
      const contextFile = join(root, "pi-context.json");
      const uploadDir = join(root, "uploads");
      mkdirSync(uploadDir, { recursive: true });
      const png = join(uploadDir, "shot.png");
      writeFileSync(png, PNG_BYTES);
      const session = { sessionId: "s1", cliSessionId: "cli-persisted", uploadDir };
      const first = createPiAdapter({ agentDir: join(root, "agent"), contextFile });
      expect(first.attachImage!(png, session)).toEqual({ input: `'${png}' ` });
      expect(first.hooks.parse({ type: "session_start", reason: "startup", imageMarkers: true, sessionId: "cli-persisted", cwd: uploadDir })).toMatchObject({ kind: "SessionStart" });
      expect(first.attachImage!(png, session)).toEqual({ input: "[Image #1] " });
      const restarted = createPiAdapter({ agentDir: join(root, "agent"), contextFile });
      expect(restarted.attachImage!(png, session)).toEqual({ input: "[Image #2] " });
      expect(restarted.hooks.parse({ type: "session_start", reason: "resume", sessionId: "cli-persisted", cwd: uploadDir })).toMatchObject({ kind: "SessionStart" });
      const legacy = createPiAdapter({ agentDir: join(root, "agent"), contextFile });
      expect(legacy.attachImage!(png, session)).toEqual({ input: `'${png}' ` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("attaches an uploaded image through the manager only when validation passes, and scopes the extension to the Session uploads", async () => {
    const f = setup();
    try {
      const out = await f.manager.create({ cwd: f.cwd, name: "paste" });
      const sessionId = (out as { session: { id: string } }).session.id;
      const hookFile = join(f.stateDir, "hooks", `pi-${sessionId}.ts`);
      expect(readFileSync(hookFile, "utf8")).toContain(JSON.stringify(join(f.uploadRoot, sessionId)));
      const cliSessionId = (out as { session: { cliSessionId: string } }).session.cliSessionId;
      expect(f.manager.hook(sessionId, hookTokenOf(f, sessionId), { type: "session_start", reason: "startup", imageMarkers: true, sessionId: cliSessionId, cwd: f.cwd })).toBe("ok");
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
        expect(f.writes.join("")).toBe("[Image #1] ");
        expect(f.manager.image(sessionId, 1)).toEqual({ path: realpathSync(png), root: realpathSync(join(f.uploadRoot, sessionId)) });
        expect(f.manager.image(sessionId, 2)).toMatchObject({ code: "not_found" });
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

  it("delivers a tui.create prompt after Pi's startup session_start readiness, waiting out a project trust prompt first", async () => {
    const f = setup();
    try {
      const created = await f.manager.create({ cwd: f.cwd, name: "implement #1", prompt: "/skill:implement #1" });
      const session = (created as { session: { id: string; cliSessionId: string } }).session;
      const token = hookTokenOf(f, session.id);
      expect(f.writes).toEqual([]);
      // A trust prompt blocks startup: no prompt bytes are written while the user answers it.
      expect(f.manager.hook(session.id, token, { type: "project_trust", cwd: f.cwd })).toBe("ok");
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("needs_input");
      expect(f.writes).toEqual([]);
      // session_start is Pi's readiness signal: once the CLI sits idle at its prompt, the prompt is typed once with Enter.
      expect(f.manager.hook(session.id, token, { type: "session_start", reason: "startup", sessionId: session.cliSessionId, cwd: f.cwd })).toBe("ok");
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
      expect(f.writes).toEqual(["/skill:implement #1\r"]);
      expect(f.manager.hook(session.id, token, { type: "agent_settled", aborted: false, sessionId: session.cliSessionId, cwd: f.cwd })).toBe("ok");
      expect(f.writes).toEqual(["/skill:implement #1\r"]);
    } finally {
      f.close();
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
    // A relocated Resume passes the transcript's absolute jsonl path to Pi's native Continue / Fork / Cancel choice;
    // the managed-process marker still names the conversation id.
    const transcriptFile = "/agent/sessions/--old-project--/2026-12-22T00-00-00Z_" + ID + ".jsonl";
    const relocated = piStartCommand({ cwd: "/work/app", bin: "/usr/bin/pi", cliSessionId: ID, resume: true, sessionFile: transcriptFile, extensionFile: "/state/hooks/pi-x.ts" });
    expect(relocated).toContain(transcriptFile);
    expect(relocated).toContain("--session");
    expect(relocated).not.toContain("--session-id");
    expect(relocated).toContain(`export ${PI_HOLDER_SESSION_ENV}='${ID}'`);
    const TUI = "22222222-2222-4222-8222-222222222222";
    const withRecord = piStartCommand({ cwd: "/work/app", bin: "/usr/bin/pi", cliSessionId: ID, sessionId: TUI });
    expect(withRecord).toContain(`export ${PI_HOLDER_TUI_SESSION_ENV}='${TUI}'`);
    // A normal-cwd resume keeps the conversation id (no jsonl path).
    expect(resumed).not.toContain(transcriptFile);
  });

  it("a /new switch keeps the old conversation as previous and resolves the managed holder to the new conversation", async () => {
    const f = setup();
    try {
      const created = await f.manager.create({ cwd: f.cwd, name: "switch" });
      const session = (created as { session: { id: string; cliSessionId: string } }).session;
      const first = session.cliSessionId;
      const token = hookTokenOf(f, session.id);
      const next = f.adapter.newSessionId();
      const nextFile = await f.writeTranscript(next, "after new");
      expect(
        f.manager.hook(session.id, token, {
          type: "session_start",
          reason: "new",
          sessionId: next,
          sessionFile: nextFile.file,
          cwd: f.cwd,
        }),
      ).toBe("ok");
      expect(f.manager.list().find((r) => r.id === session.id)?.cliSessionId).toBe(next);
      expect(f.manager.conversationIds().has(first)).toBe(true);
      expect(f.manager.conversationIds().has(next)).toBe(true);
      await vi.waitFor(() => {
        const saved = JSON.parse(readFileSync(join(f.stateDir, "tui-sessions.json"), "utf8")) as { sessions: { sessionId: string; previousCliSessionIds?: string[] }[] };
        expect(saved.sessions.find((r) => r.sessionId === session.id)?.previousCliSessionIds).toEqual([first]);
      });
      expect(await f.manager.create({ cwd: f.cwd, name: "old", cli: "pi", resumeSessionId: first })).toMatchObject({ code: "session_owned" });

      // The managed process still carries the launch conversation marker (first), but its stable TUI Session marker
      // resolves to the record's current conversation (next): only next is held, and the old launch id is not revived.
      f.setProcesses([{ pid: 4242, cwd: f.cwd, managedSessionId: first, managedTuiSessionId: session.id }]);
      expect(f.adapter.liveHolders().get(next)).toBeDefined();
      expect(f.adapter.liveHolders().get(first)).toBeUndefined();
      const probe = f.adapter.transcript.probe!;
      expect(await probe.heldByAny(f.cwd, next)).toBe(true);
      expect(await probe.heldByAny(f.cwd, first)).toBe(false);
      // The record's own managed process is not an external holder when the lifecycle check excludes it by TUI Session
      // id or pane pid (a just-closed session may still be visible in /proc for a moment).
      expect(await probe.heldByAny(f.cwd, next, { tuiSessionId: session.id })).toBe(false);
      expect(await probe.heldByAny(f.cwd, next, { pid: 4242 })).toBe(false);
      expect(await probe.heldByAny(f.cwd, next, { tuiSessionId: "other" })).toBe(true);
      expect(f.adapter.launchedConversationOfPid?.(4242)).toBe(first);

      // Legacy process without the stable TUI marker: the manager's pane-pid lookup resolves its current conversation too.
      f.setProcesses([{ pid: 4242, cwd: f.cwd, managedSessionId: first }]);
      f.adapter.setTuiConversationLookup?.(({ pid }) => (pid === 4242 ? next : undefined));
      expect(f.adapter.liveHolders().get(next)).toBeDefined();
      expect(f.adapter.liveHolders().get(first)).toBeUndefined();
      expect(await probe.heldByAny(f.cwd, next, { pid: 4242 })).toBe(false);
    } finally {
      f.close();
    }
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
      const row = listed.find((x) => x.sessionId === id && x.summary === "External Pi chat");
      expect(row).toBeTruthy();
      // The session header's timestamp is the conversation start (the file birth time is the first prompt, possibly later).
      expect(row?.createdAt).toBe(Date.parse("2026-12-22T00:00:00.000Z"));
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

      // A managed Pi process launched by agent-deck for another conversation does not block this free one.
      f.setProcesses([{ pid: 7101, cwd: f.cwd, managedSessionId: f.adapter.newSessionId() }]);
      expect(f.adapter.liveHolders().get(id)).toBeUndefined();
      const adopted = await f.manager.create({ cwd: f.cwd, name: "External Pi chat", cli: "pi", resumeSessionId: id });
      expect(adopted).toMatchObject({ session: { cli: "pi", cliSessionId: id, state: "idle" } });
      expect(f.launchedResume(id)).toBe(true);
    } finally {
      f.close();
    }
  });

  it("adopts an External Pi conversation from another directory with the absolute transcript jsonl path, keeping same-cwd adoption on the id", async () => {
    const f = setup();
    try {
      const id = f.adapter.newSessionId();
      const { file } = await f.writeTranscript(id, "External elsewhere", { cwd: join(f.cwd, "gone") });
      const adopted = await f.manager.create({ cwd: f.cwd, name: "External elsewhere", cli: "pi", resumeSessionId: id });
      expect(adopted).toMatchObject({ session: { cli: "pi", cliSessionId: id, cwd: f.cwd } });
      const relocatedCmd = f.tmuxCalls.filter((c) => c.includes("new-session")).at(-1)!.at(-1)!;
      expect(relocatedCmd).toContain("--session ");
      expect(relocatedCmd).toContain(file);
      expect(relocatedCmd).not.toContain("--session-id");

      // Same-cwd adoption keeps passing the conversation id (no jsonl path, no Continue/Fork/Cancel prompt).
      const sameId = f.adapter.newSessionId();
      const same = await f.writeTranscript(sameId, "External here");
      const normal = await f.manager.create({ cwd: f.cwd, name: "External here", cli: "pi", resumeSessionId: sameId });
      expect(normal).toMatchObject({ session: { cli: "pi", cliSessionId: sameId, cwd: f.cwd } });
      const normalCmd = f.tmuxCalls.filter((c) => c.includes("new-session")).at(-1)!.at(-1)!;
      expect(normalCmd).toContain("--session ");
      expect(normalCmd).toContain(sameId);
      expect(normalCmd).not.toContain(same.file);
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
      expect(await probe.heldByAny(f.cwd, id, { pid: 7300 })).toBe(false);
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

  it("reconcile records a legacy managed process's launch conversation as previous and resolves the holder by pane pid", async () => {
    const R = "33333333-3333-4333-8333-333333333333";
    const f = setup({ tmuxSessions: [`adeck_${R}`], panePid: 4242 });
    try {
      const A = f.adapter.newSessionId();
      const B = f.adapter.newSessionId();
      f.writeTranscript(A, "old branch");
      f.writeTranscript(B, "new branch");
      writeFileSync(
        join(f.stateDir, "tui-sessions.json"),
        JSON.stringify({ version: 1, sessions: [{ sessionId: R, cli: "pi", cliSessionId: B, name: "legacy", cwd: f.cwd, createdAt: 1_000_000, state: "running" }] }),
        { mode: 0o600 },
      );
      // A process launched before the stable TUI Session marker existed: only its launch conversation id is visible.
      f.setProcesses([{ pid: 4242, cwd: f.cwd, managedSessionId: A }]);
      await f.manager.start();
      expect(f.manager.list().find((r) => r.id === R)?.cliSessionId).toBe(B);
      expect(f.manager.conversationIds().has(A)).toBe(true);
      const saved = JSON.parse(readFileSync(join(f.stateDir, "tui-sessions.json"), "utf8")) as { sessions: { sessionId: string; previousCliSessionIds?: string[] }[] };
      expect(saved.sessions.find((r) => r.sessionId === R)?.previousCliSessionIds).toEqual([A]);
      expect(f.adapter.liveHolders().get(B)).toBeDefined();
      expect(f.adapter.liveHolders().get(A)).toBeUndefined();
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
      await vi.waitFor(() => expect(f.broadcasts).toContainEqual({ type: "transcript.changed", sessionId: session.id }), { timeout: 500 });
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Alt prompt", "Alt reply"]);
      expect(f.manager.list().find((r) => r.id === session.id)?.state).toBe("idle");
      expect(f.broadcasts.some((m) => m.type === "permission" || m.type === "tui.state")).toBe(false);
      expect(readFileSync(file)).toEqual(beforeBytes);
      expect(statSync(file).mtimeMs).toBe(beforeStat.mtimeMs);
      const branchPage = (await f.manager.transcript(session.id)) as { branchKey?: string };
      expect(typeof branchPage.branchKey).toBe("string");

      // A branch with a different first prompt shows its own parts but keeps the file-last-branch title.
      expect(f.manager.hook(session.id, token, { type: "session_tree", sessionId: cliId, sessionFile: file, cwd: f.cwd, newLeafId: "aOther", oldLeafId: "aAlt" })).toBe("ok");
      expect(await texts()).toEqual(["Other root prompt", "Other root reply"]);
      const otherPage = (await f.manager.transcript(session.id)) as { title?: string };
      expect(otherPage.title).toBe("Root prompt");
      expect(f.manager.list().find((r) => r.id === session.id)?.title).toBe("Root prompt");
      expect(f.manager.hook(session.id, token, { type: "session_tree", sessionId: cliId, sessionFile: file, cwd: f.cwd, newLeafId: "aAlt", oldLeafId: "aOther" })).toBe("ok");
      expect(await texts()).toEqual(["Root prompt", "Root reply", "Alt prompt", "Alt reply"]);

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

  it("carries an extension image attachment failure in tui.state and clears it on the next prompt or session start", async () => {
    const f = setup();
    try {
      const created = await f.manager.create({ cwd: f.cwd, name: "attach" });
      expect(created).not.toHaveProperty("code");
      const session = (created as { session: { id: string; cliSessionId: string } }).session;
      const cliId = session.cliSessionId;
      const token = hookTokenOf(f, session.id);
      // Mark the channel healthy first so the error frame is not confused with the baseline frame.
      f.manager.hook(session.id, token, { type: "session_info_changed", name: "attach" });
      f.broadcasts.length = 0;
      const message = "Pi image attachment failed: image file is no longer available: shot.png";
      expect(f.manager.hook(session.id, token, { type: "image_attach_failed", message, sessionId: cliId, cwd: f.cwd, sessionFile: join(f.stateDir, "missing.jsonl") })).toBe("ok");
      const withError = f.broadcasts.filter((m) => m.type === "tui.state").at(-1);
      expect(withError).toMatchObject({ type: "tui.state", sessionId: session.id, error: message });
      expect(JSON.stringify(f.broadcasts)).not.toContain("missing.jsonl");

      f.broadcasts.length = 0;
      expect(f.manager.hook(session.id, token, { type: "before_agent_start", prompt: "next", sessionId: cliId, cwd: f.cwd })).toBe("ok");
      const cleared = f.broadcasts.filter((m) => m.type === "tui.state").at(-1);
      expect(cleared).toMatchObject({ type: "tui.state", sessionId: session.id, state: "running" });
      expect(cleared).not.toHaveProperty("error");

      f.manager.hook(session.id, token, { type: "image_attach_failed", message, sessionId: cliId, cwd: f.cwd });
      f.broadcasts.length = 0;
      expect(f.manager.hook(session.id, token, { type: "session_start", reason: "resume", sessionId: cliId, cwd: f.cwd })).toBe("ok");
      const restarted = f.broadcasts.filter((m) => m.type === "tui.state").at(-1);
      expect(restarted).not.toHaveProperty("error");
    } finally {
      f.close();
    }
  });
});

const contextRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-"));
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "sessions"), { recursive: true });
  return { root, agentDir, contextFile: join(root, "pi-context.json") };
};

const writePiTranscript = (agentDir: string, cliSessionId: string, cwd: string, o: { provider?: string; model?: string } = {}) => {
  const file = join(agentDir, "sessions", `--${cwd.replace(/[\\/:]/g, "-")}--`, `2026-12-22T00-00-00Z_${cliSessionId}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const lines = [
    { type: "session", version: 3, id: cliSessionId, timestamp: "2026-12-22T00:00:00.000Z", cwd },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-12-22T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "context prompt" }], timestamp: 1 } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-22T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hi" }],
        api: "openai-completions",
        provider: o.provider ?? "mock",
        model: o.model ?? "mock-1",
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: 2,
      },
    },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
};

const snapshotTree = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string, prefix: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, rel);
      else out[rel] = readFileSync(p, "utf8");
    }
  };
  walk(dir, "");
  return out;
};

const piAdapter = (o: { agentDir: string; contextFile?: string; listModelsRun?: (bin: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<CliVersionRun> }) =>
  createPiAdapter({
    agentDir: o.agentDir,
    ...(o.contextFile && { contextFile: o.contextFile }),
    piBin: () => process.execPath,
    versionRun: async () => ({ status: 0, stdout: "1.11.0\n", stderr: "" }),
    listModelsRun: o.listModelsRun ?? (async () => ({ status: 0, stdout: MODELS_TABLE, stderr: "" })),
    holderProbe: { supported: true, snapshot: () => ({ processes: [], uncertain: false }) },
  });

describe("Pi context meter (GH-94)", () => {
  it("flushes a pending Pi context sidecar write before graceful daemon stop returns", async () => {
    const t = contextRoot();
    const webRoot = join(t.root, "web");
    mkdirSync(webRoot);
    const adapter = piAdapter({ agentDir: t.agentDir, contextFile: t.contextFile });
    const tui = {
      list: () => [],
      hook: (_sessionId: string, _token: string, payload: unknown) => (adapter.hooks.parse(payload), "ok"),
      start: async () => {},
      ready: Promise.resolve(),
      hooksReady: () => {},
      sessionCwd: () => undefined,
      conversationIds: () => new Set(),
      dismissedConversationIds: () => new Set(),
      detachAll: () => {},
      close: () => {},
    } as unknown as TuiManager;
    const daemon = createDaemon({
      webRoot,
      roots: [t.root],
      token: "pi-shutdown-test-token-abcdefghij",
      cliAdapters: [adapter],
      tui,
      projects: createProjects(),
      claudeDir: join(t.root, "claude"),
      codexHome: join(t.root, "codex"),
      piAgentDir: t.agentDir,
      privateDir: join(t.root, "private"),
      historyDir: join(t.root, "history"),
      uploadDir: join(t.root, "uploads"),
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    try {
      const port = (daemon.address() as AddressInfo).port;
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/hooks/faad1111-2222-3333-4444-555555555555/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", method: "POST" }, (res) => {
          res.resume();
          res.on("end", () => resolve());
        });
        req.on("error", reject);
        req.end(JSON.stringify({ type: "agent_settled", aborted: false, sessionId: "sess-shutdown", cwd: t.root, contextUsage: { tokens: 4200, contextWindow: 10000 } }));
      });
      expect(existsSync(t.contextFile)).toBe(false);
      await daemon.stopAll();
      expect(existsSync(t.contextFile)).toBe(true);
      const doc = JSON.parse(readFileSync(t.contextFile, "utf8")) as { sessions: Record<string, { usage: { totalTokens: number } }> };
      expect(doc.sessions["sess-shutdown"]?.usage.totalTokens).toBe(4200);
    } finally {
      await daemon.close();
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("updates memory synchronously and debounces the atomic sidecar write by 500ms, flushing pending updates before returning", async () => {
    const t = contextRoot();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const waitForFile = async (file: string) => {
      for (let i = 0; i < 200; i++) {
        if (existsSync(file)) return;
        await new Promise<void>((r) => realSetTimeout(r, 5));
      }
      throw new Error("context sidecar was not written");
    };
    try {
      const store = createPiContextStore(t.contextFile);
      const first = piContextUsage({ tokens: 1000, contextWindow: 10000 })!;
      const second = piContextUsage({ tokens: 2500, contextWindow: 10000 })!;
      const third = piContextUsage({ tokens: 3000, contextWindow: 10000 })!;
      store.set("sess-1", first);
      expect(store.get("sess-1")).toEqual(first);
      expect(existsSync(t.contextFile)).toBe(false);
      vi.advanceTimersByTime(400);
      store.set("sess-1", second);
      vi.advanceTimersByTime(400);
      expect(existsSync(t.contextFile)).toBe(false);
      vi.advanceTimersByTime(99);
      expect(existsSync(t.contextFile)).toBe(false);
      vi.advanceTimersByTime(1);
      await waitForFile(t.contextFile);
      const doc = JSON.parse(readFileSync(t.contextFile, "utf8")) as { sessions: Record<string, { usage: { totalTokens: number } }> };
      expect(doc.sessions["sess-1"]?.usage.totalTokens).toBe(2500);
      if (process.platform !== "win32") expect(statSync(t.contextFile).mode & 0o777).toBe(0o600);

      store.set("sess-2", third);
      await store.flush();
      const flushed = JSON.parse(readFileSync(t.contextFile, "utf8")) as { sessions: Record<string, { usage: { totalTokens: number } }> };
      expect(flushed.sessions["sess-2"]?.usage.totalTokens).toBe(3000);
      if (process.platform !== "win32") expect(statSync(t.contextFile).mode & 0o777).toBe(0o600);
    } finally {
      vi.useRealTimers();
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("resolves built-in model context windows through --offline --list-models, caches them, and uses an isolated agent dir", async () => {
    const t = contextRoot();
    try {
      const calls: string[][] = [];
      const envs: (NodeJS.ProcessEnv | undefined)[] = [];
      const adapter = piAdapter({
        agentDir: t.agentDir,
        contextFile: t.contextFile,
        listModelsRun: async (_bin, args, env) => {
          calls.push(args);
          envs.push(env);
          return { status: 0, stdout: MODELS_TABLE, stderr: "" };
        },
      });
      const file = writePiTranscript(t.agentDir, "sess-builtin", t.root);
      const ref = { file, id: "sess-builtin", cwd: t.root };
      const ctx = await adapter.transcript.reader!.context!(ref);
      expect(ctx).toMatchObject({ totalTokens: 12, maxTokens: 200_000, percentage: 0 });
      expect((await adapter.transcript.reader!.page(ref)).contextUsage).toMatchObject({ totalTokens: 12, maxTokens: 200_000 });
      expect(calls).toEqual([["--offline", "--list-models"]]);
      // The CLI catalog probe runs against a throwaway agent dir, never the user's Pi state dir (C5), and cleans it up.
      const isolated = envs[0]?.PI_CODING_AGENT_DIR;
      expect(isolated).toBeTruthy();
      expect(isolated).not.toBe(t.agentDir);
      expect(existsSync(isolated!)).toBe(false);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("keeps models.json/model-store.json precedence over the built-in catalog", async () => {
    const t = contextRoot();
    try {
      writeFileSync(join(t.agentDir, "models.json"), JSON.stringify({ providers: { mock: { models: [{ id: "mock-1", contextWindow: 100_000 }] } } }));
      let calls = 0;
      const adapter = piAdapter({
        agentDir: t.agentDir,
        contextFile: t.contextFile,
        listModelsRun: async () => {
          calls++;
          return { status: 0, stdout: MODELS_TABLE, stderr: "" };
        },
      });
      const file = writePiTranscript(t.agentDir, "sess-custom", t.root);
      const ctx = await adapter.transcript.reader!.context!({ file, id: "sess-custom", cwd: t.root });
      expect(ctx).toMatchObject({ totalTokens: 12, maxTokens: 100_000, percentage: 0 });
      expect(calls).toBe(0);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("leaves the meter hidden when a model's context window is unresolved (never a fabricated zero)", async () => {
    const t = contextRoot();
    try {
      const adapter = piAdapter({
        agentDir: t.agentDir,
        contextFile: t.contextFile,
        listModelsRun: async () => ({ status: 0, stdout: "provider  model  context  max-out  thinking  images\n", stderr: "" }),
      });
      const file = writePiTranscript(t.agentDir, "sess-unresolved", t.root, { model: "not-in-catalog" });
      const ref = { file, id: "sess-unresolved", cwd: t.root };
      expect(await adapter.transcript.reader!.context!(ref)).toBeUndefined();
      expect((await adapter.transcript.reader!.page(ref)).contextUsage).toBeUndefined();
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("persists the last settled usage in a daemon-owned sidecar across adapter restarts and leaves Pi files untouched", async () => {
    const t = contextRoot();
    try {
      const id = "sess-persist";
      const file = writePiTranscript(t.agentDir, id, t.root);
      const before = readFileSync(file, "utf8");
      const stBefore = statSync(file);
      const treeBefore = snapshotTree(t.agentDir);
      let catalogCalls = 0;
      const make = () =>
        piAdapter({
          agentDir: t.agentDir,
          contextFile: t.contextFile,
          listModelsRun: async () => {
            catalogCalls++;
            return { status: 0, stdout: MODELS_TABLE, stderr: "" };
          },
        });
      const first = make();
      expect(first.hooks.parse({ type: "agent_settled", aborted: false, sessionId: id, cwd: t.root, contextUsage: { tokens: 5500, contextWindow: 10000 } })).toMatchObject({ kind: "Stop" });
      expect(existsSync(t.contextFile)).toBe(false);
      await first.flush();
      expect(existsSync(t.contextFile)).toBe(true);
      expect(readFileSync(t.contextFile, "utf8")).toContain(id);

      // A restarted adapter loads the sidecar at startup: the idle conversation keeps its settled meter without the transcript fallback.
      const second = make();
      const ctx = await second.transcript.reader!.context!({ file, id, cwd: t.root });
      expect(ctx).toMatchObject({ totalTokens: 5500, maxTokens: 10000, percentage: 55 });
      expect(catalogCalls).toBe(0);
      expect(snapshotTree(t.agentDir)).toEqual(treeBefore);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(statSync(file).mtimeMs).toBe(stBefore.mtimeMs);
      expect(existsSync(join(t.agentDir, "auth.json"))).toBe(false);
      expect(existsSync(join(t.agentDir, "models-store.json"))).toBe(false);
      expect(statSync(t.contextFile).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("never replaces the settled value with an intermediate turn estimate; the next settled boundary updates it", async () => {
    const t = contextRoot();
    try {
      const id = "sess-intermediate";
      const file = writePiTranscript(t.agentDir, id, t.root);
      const adapter = piAdapter({ agentDir: t.agentDir, contextFile: t.contextFile });
      const ref = { file, id, cwd: t.root };
      adapter.hooks.parse({ type: "agent_settled", aborted: false, sessionId: id, cwd: t.root, contextUsage: { tokens: 5000, contextWindow: 10000 } });
      expect((await adapter.transcript.reader!.context!(ref))?.totalTokens).toBe(5000);
      await adapter.flush();

      // Intermediate mid-turn estimates (the old message_end context_usage payload) never overwrite the settled cache.
      adapter.hooks.parse({ type: "context_usage", sessionId: id, cwd: t.root, tokens: 100, contextWindow: 10000 });
      adapter.hooks.parse({ type: "context_usage", sessionId: id, cwd: t.root, tokens: 9900, contextWindow: 10000 });
      expect((await adapter.transcript.reader!.context!(ref))?.totalTokens).toBe(5000);
      expect(readFileSync(t.contextFile, "utf8")).toContain("5000");
      expect(readFileSync(t.contextFile, "utf8")).not.toContain("9900");

      // A settled session_compact event updates both memory and sidecar.
      adapter.hooks.parse({ type: "session_compact", sessionId: id, cwd: t.root, contextUsage: { tokens: 7000, contextWindow: 10000 } });
      expect((await adapter.transcript.reader!.context!(ref))?.totalTokens).toBe(7000);
      await adapter.flush();
      const restarted = piAdapter({ agentDir: t.agentDir, contextFile: t.contextFile });
      expect((await restarted.transcript.reader!.context!(ref))?.totalTokens).toBe(7000);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("tolerates a corrupt or missing context sidecar and rewrites it on the next settled update", async () => {
    const t = contextRoot();
    try {
      writeFileSync(t.contextFile, "{not json");
      const adapter = piAdapter({
        agentDir: t.agentDir,
        contextFile: t.contextFile,
        listModelsRun: async () => ({ status: 0, stdout: "provider  model  context  max-out  thinking  images\n", stderr: "" }),
      });
      const id = "sess-corrupt";
      const file = writePiTranscript(t.agentDir, id, t.root, { model: "unknown" });
      const ref = { file, id, cwd: t.root };
      expect(await adapter.transcript.reader!.context!(ref)).toBeUndefined();
      adapter.hooks.parse({ type: "session_start", reason: "resume", sessionId: id, cwd: t.root, contextUsage: { tokens: 500, contextWindow: 1000 } });
      expect((await adapter.transcript.reader!.context!(ref))?.totalTokens).toBe(500);
      await adapter.flush();
      expect(() => JSON.parse(readFileSync(t.contextFile, "utf8"))).not.toThrow();
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  });

  it("answers tui.context from the settled extension value and ignores intermediate payloads through the manager", async () => {
    const f = setup();
    try {
      const created = await f.manager.create({ cwd: f.cwd, name: "context" });
      const session = (created as { session: { id: string; cliSessionId: string } }).session;
      const cliId = session.cliSessionId;
      f.writeTranscript(cliId, "context prompt");
      const token = String((JSON.parse(readFileSync(join(f.stateDir, "tui-sessions.json"), "utf8")) as { sessions: { sessionId: string; hookToken?: string }[] }).sessions.find((s) => s.sessionId === session.id)?.hookToken);
      expect(token).toBeTruthy();

      // Before any settled hook, the read-only transcript fallback resolves the built-in model window.
      expect(await f.manager.context(session.id)).toMatchObject({ contextUsage: { totalTokens: 12, maxTokens: 200_000, percentage: 0 } });

      expect(f.manager.hook(session.id, token, { type: "agent_settled", aborted: false, sessionId: cliId, cwd: f.cwd, contextUsage: { tokens: 5000, contextWindow: 10000 } })).toBe("ok");
      expect(await f.manager.context(session.id)).toMatchObject({ contextUsage: { totalTokens: 5000, maxTokens: 10000, percentage: 50 } });

      expect(f.manager.hook(session.id, token, { type: "context_usage", sessionId: cliId, cwd: f.cwd, tokens: 9900, contextWindow: 10000 })).toBe("ok");
      expect(await f.manager.context(session.id)).toMatchObject({ contextUsage: { totalTokens: 5000, maxTokens: 10000, percentage: 50 } });

      // No trustworthy usage at all: the query replies empty so the header and panel hide the meter.
      const empty = await f.manager.context("unknown-session");
      expect(empty).toMatchObject({ code: "session_not_found" });
    } finally {
      f.close();
    }
  });
});