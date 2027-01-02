// @module-tag contract
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_HOOK_EVENTS,
  CODEX_HOOK_SCRIPT_NAME,
  CODEX_HOOK_SESSION_ENV,
  codexHookCommand,
  expireCodexCard,
  initialCodexHookState,
  parseCodexHook,
  reduceCodexHook,
  summarizeCodexTool,
} from "../../src/cli/codex-hooks.ts";
import { createCodexAdapter } from "../../src/cli/codex.ts";
import type { CliHookEvent, CliHookEventKind, CliHookState } from "../../src/cli/adapter.ts";

// Codex hook configuration contract (GH-52, ADR-0012 fallback): a shared env-guarded bridge script, a per-session 0600
// URL/token marker, and an idempotent merge of one static async command per Codex event into `$CODEX_HOME/hooks.json`.
// Ordinary terminal `codex` runs without the session env var, so the bridge exits without reading files or posting.
// Everything uses temporary CODEX_HOME folders; no real codex/tmux/claude runs (C11).

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const ID2 = "bbbbbbbb-1111-2222-3333-444444444444";
const ORPHAN = "cccccccc-1111-2222-3333-444444444444";
const TOKEN = "a".repeat(64);
const TOKEN2 = "b".repeat(64);
const BASE = "http://127.0.0.1:4401";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const servers: (() => void)[] = [];
afterEach(() => {
  for (const close of servers.splice(0)) close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const setup = () => {
  const home = temp("codex-hooks-home-");
  const hooksDir = join(temp("codex-hooks-dir-"), "settings");
  const adapter = createCodexAdapter({ codexHome: home });
  return { home, hooksDir, adapter };
};

/** Runs the bridge asynchronously (the recording server lives in this process, so a sync child would deadlock it). */
const runBridge = (script: string, input: string, env: Record<string, string | undefined>) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) merged[k] = v;
    delete merged[CODEX_HOOK_SESSION_ENV];
    for (const [k, v] of Object.entries(env)) if (v !== undefined) merged[k] = v;
    const child = spawn(process.execPath, [script], { env: merged, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 6_000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input);
  });

const recordingServer = async (status = 200): Promise<{ base: string; requests: { url: string; body: string }[] }> => {
  const requests: { url: string; body: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(status, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  servers.push(() => server.close());
  return { base: `http://127.0.0.1:${port}`, requests };
};

describe("Codex hook configuration contract", () => {
  it("writes a 0600 per-session marker, a 0600 shared bridge script and a 0700 folder; hooks.json holds one static command per event within Codex's timeout and async limits", () => {
    const s = setup();
    const installed = s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    expect(installed).toEqual({ ok: true, settingsFile: join(s.home, "hooks.json"), env: { [CODEX_HOOK_SESSION_ENV]: ID } });
    expect(statSync(s.hooksDir).mode & 0o777).toBe(0o700);
    const marker = join(s.hooksDir, `codex-${ID}.json`);
    const script = join(s.hooksDir, CODEX_HOOK_SCRIPT_NAME);
    expect(statSync(marker).mode & 0o777).toBe(0o600);
    expect(statSync(script).mode & 0o777).toBe(0o600);
    expect(statSync(join(s.home, "hooks.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ url: `${BASE}/api/hooks/${ID}/${TOKEN}` });
    // The token stays in the 0600 marker, never in the user's hooks.json or the shared command.
    const raw = readFileSync(join(s.home, "hooks.json"), "utf8");
    expect(raw).not.toContain(TOKEN);
    const doc = JSON.parse(raw) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
    expect(Object.keys(doc.hooks).sort()).toEqual([...CODEX_HOOK_EVENTS].sort());
    expect(CODEX_HOOK_EVENTS).toHaveLength(12);
    const command = codexHookCommand(process.execPath, script);
    for (const event of CODEX_HOOK_EVENTS) {
      expect(doc.hooks[event], event).toHaveLength(1);
      const expected =
        event === "SessionEnd"
          ? { type: "command", command, async: false, timeout: 3 }
          : event === "Interrupt"
            ? { type: "command", command, async: true, timeout: 3 }
            : { type: "command", command, async: true, timeout: 10 };
      expect(doc.hooks[event]![0]!.hooks, event).toEqual([expected]);
      expect(command).not.toContain(TOKEN);
    }
    expect(command).toContain(script);
    expect(command).toContain(process.execPath);
  });

  it("merges idempotently, preserves the user's own hooks and keys, and re-installs with the current URL", () => {
    const s = setup();
    const user = {
      model: "keep-me",
      hooks: {
        SessionStart: [{ matcher: "user", hooks: [{ type: "command", command: "/bin/true" }] }],
        CustomEvent: [{ hooks: [] }],
      },
    };
    writeFileSync(join(s.home, "hooks.json"), JSON.stringify(user, null, 2));
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    const once = readFileSync(join(s.home, "hooks.json"), "utf8");
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    expect(readFileSync(join(s.home, "hooks.json"), "utf8")).toBe(once);
    const doc = JSON.parse(once) as { model: string; hooks: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> };
    expect(doc.model).toBe("keep-me");
    expect(doc.hooks.CustomEvent).toEqual([{ hooks: [] }]);
    expect(doc.hooks.SessionStart!.some((g) => g.matcher === "user" && g.hooks[0]!.command === "/bin/true")).toBe(true);
    const ours = doc.hooks.SessionStart!.filter((g) => g.hooks.some((h) => String(h.command).includes(CODEX_HOOK_SCRIPT_NAME)));
    expect(ours).toHaveLength(1);

    // A new daemon port/token rewrites the marker; the static command (and so the trust hash) stays unchanged.
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN2, baseUrl: "http://127.0.0.1:4402", hooksDir: s.hooksDir });
    expect(JSON.parse(readFileSync(join(s.hooksDir, `codex-${ID}.json`), "utf8"))).toEqual({ url: `http://127.0.0.1:4402/api/hooks/${ID}/${TOKEN2}` });
    expect(readFileSync(join(s.home, "hooks.json"), "utf8")).toBe(once);
  });

  it("refreshes our existing handlers' timeout and async settings in place without touching user hooks", () => {
    const s = setup();
    const file = join(s.home, "hooks.json");
    const script = join(s.hooksDir, CODEX_HOOK_SCRIPT_NAME);
    const oldCommand = codexHookCommand("/old/node", script);
    const oldHooks = Object.fromEntries(
      CODEX_HOOK_EVENTS.map((event) => [
        event,
        [
          { hooks: [{ type: "command", command: `/bin/user-${event}` }] },
          { matcher: "user", hooks: [{ type: "command", command: oldCommand, async: true, timeout: 10, statusMessage: "keep" }] },
        ],
      ]),
    );
    writeFileSync(file, JSON.stringify({ hooks: oldHooks }, null, 2));
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    const doc = JSON.parse(readFileSync(file, "utf8")) as { hooks: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> };
    for (const event of CODEX_HOOK_EVENTS) {
      expect(doc.hooks[event], event).toHaveLength(2);
      expect(doc.hooks[event]![0]!.hooks, event).toEqual([{ type: "command", command: `/bin/user-${event}` }]);
      const ours = doc.hooks[event]!.find((g) => g.hooks.some((h) => h.command === oldCommand))!;
      expect(ours.matcher, event).toBe("user");
      expect(ours.hooks, event).toEqual([
        {
          type: "command",
          command: oldCommand,
          async: event !== "SessionEnd",
          timeout: event === "SessionEnd" || event === "Interrupt" ? 3 : 10,
          statusMessage: "keep",
        },
      ]);
    }
    const once = readFileSync(file, "utf8");
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    expect(readFileSync(file, "utf8")).toBe(once);
  });

  it("a malformed hooks.json degrades without clobbering it and leaves no marker behind", () => {
    const s = setup();
    const file = join(s.home, "hooks.json");
    writeFileSync(file, "{ not json");
    expect(() => s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir })).toThrow();
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(existsSync(join(s.hooksDir, `codex-${ID}.json`))).toBe(false);
  });

  it("removes the per-session marker and strips only our handlers when the last Codex session goes", () => {
    const s = setup();
    const file = join(s.home, "hooks.json");
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "/bin/user-hook" }] }] } }));
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    s.adapter.hooks.install({ sessionId: ID2, token: TOKEN2, baseUrl: BASE, hooksDir: s.hooksDir });
    s.adapter.hooks.remove(s.hooksDir, ID);
    expect(existsSync(join(s.hooksDir, `codex-${ID}.json`))).toBe(false);
    expect(existsSync(join(s.hooksDir, `codex-${ID2}.json`))).toBe(true);
    const still = JSON.parse(readFileSync(file, "utf8")) as { hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
    expect(still.hooks.SessionStart!.some((g) => g.hooks.some((h) => String(h.command).includes(CODEX_HOOK_SCRIPT_NAME)))).toBe(true);

    s.adapter.hooks.remove(s.hooksDir, ID2);
    const after = JSON.parse(readFileSync(file, "utf8")) as { hooks: Record<string, unknown> };
    expect(Object.keys(after.hooks)).toEqual(["Stop"]);
    expect(after.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "/bin/user-hook" }] }]);
    // Idempotent.
    expect(() => s.adapter.hooks.remove(s.hooksDir, ID2)).not.toThrow();
  });

  it("removes hooks.json itself when it only ever held our handlers", () => {
    const s = setup();
    const file = join(s.home, "hooks.json");
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    expect(existsSync(file)).toBe(true);
    s.adapter.hooks.remove(s.hooksDir, ID);
    expect(existsSync(file)).toBe(false);
  });

  it("reports pending hook trust until config.toml trusts every installed handler, reading it read-only", () => {
    const s = setup();
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    const trust = () => s.adapter.hooks.trustPending!({ hooksDir: s.hooksDir });
    expect(trust()).toBe(true);
    const snake = (event: string) => event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const key = (event: string, group = 0, index = 0) => `[hooks.state."${join(s.home, "hooks.json")}:${snake(event)}:${group}:${index}"]\ntrusted_hash = "sha256:test"`;
    const config = join(s.home, "config.toml");
    writeFileSync(config, `${CODEX_HOOK_EVENTS.map((e) => key(e)).join("\n")}\n`);
    const before = readFileSync(config, "utf8");
    const mtime = statSync(config).mtimeMs;
    expect(trust()).toBe(false);
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(statSync(config).mtimeMs).toBe(mtime);
    // One missing trust entry (a new or changed hook) is still pending.
    writeFileSync(config, `${CODEX_HOOK_EVENTS.slice(1).map((e) => key(e)).join("\n")}\n`);
    expect(trust()).toBe(true);
  });

  it("maps trust keys to our group/handler index after user hook groups and falls back to not pending when unreadable", () => {
    const s = setup();
    writeFileSync(join(s.home, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "user", hooks: [{ type: "command", command: "/bin/true" }] }] } }));
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    const trust = () => s.adapter.hooks.trustPending!({ hooksDir: s.hooksDir });
    const snake = (event: string) => event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const key = (event: string, group: number) => `[hooks.state."${join(s.home, "hooks.json")}:${snake(event)}:${group}:0"]\ntrusted_hash = "sha256:test"`;
    const config = join(s.home, "config.toml");
    // SessionStart's user group comes first: trusting index 0 must not trust our handler at index 1.
    writeFileSync(config, `${CODEX_HOOK_EVENTS.map((e) => key(e, 0)).join("\n")}\n`);
    expect(trust()).toBe(true);
    writeFileSync(config, `${CODEX_HOOK_EVENTS.map((e) => key(e, e === "SessionStart" ? 1 : 0)).join("\n")}\n`);
    expect(trust()).toBe(false);

    // Unreadable/malformed trust inputs are not pending (fall back to generic degraded guidance).
    const unreadable = setup();
    unreadable.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: unreadable.hooksDir });
    mkdirSync(join(unreadable.home, "config.toml"));
    expect(unreadable.adapter.hooks.trustPending!({ hooksDir: unreadable.hooksDir })).toBe(false);
    rmSync(join(s.home, "hooks.json"));
    expect(trust()).toBe(false);
    writeFileSync(join(s.home, "hooks.json"), "{ not json");
    expect(trust()).toBe(false);
  });

  it("sweeps orphan Codex markers only, leaving Claude files and active sessions alone", () => {
    const s = setup();
    const file = join(s.home, "hooks.json");
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: BASE, hooksDir: s.hooksDir });
    writeFileSync(join(s.hooksDir, `codex-${ORPHAN}.json`), "{}", { mode: 0o600 });
    // Claude's own per-session settings and shared script in the same folder are not ours to touch.
    writeFileSync(join(s.hooksDir, `${ORPHAN}.json`), "{}", { mode: 0o600 });
    writeFileSync(join(s.hooksDir, "hook-post.mjs"), "// claude", { mode: 0o600 });
    s.adapter.hooks.sweep(s.hooksDir, (id) => id === ID);
    expect(readdirSync(s.hooksDir).sort()).toEqual([CODEX_HOOK_SCRIPT_NAME, `${ORPHAN}.json`, `codex-${ID}.json`, "hook-post.mjs"].sort());
    expect(existsSync(file)).toBe(true);
    // Sweeping the last active session too strips our handlers and removes the file we created.
    s.adapter.hooks.sweep(s.hooksDir, () => false);
    expect(existsSync(join(s.hooksDir, `codex-${ID}.json`))).toBe(false);
    expect(existsSync(join(s.hooksDir, `${ORPHAN}.json`))).toBe(true);
    expect(existsSync(join(s.hooksDir, "hook-post.mjs"))).toBe(true);
    expect(existsSync(file)).toBe(false);
  });
});

describe("Codex bridge environment guard and timeout behaviour", () => {
  it("does nothing without the session env var: ordinary terminal codex skips it, no request, no output", async () => {
    const s = setup();
    const server = await recordingServer();
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: server.base, hooksDir: s.hooksDir });
    const script = join(s.hooksDir, CODEX_HOOK_SCRIPT_NAME);
    const payload = JSON.stringify({ hook_event_name: "Stop", session_id: ID });
    const r = await runBridge(script, payload, { [CODEX_HOOK_SESSION_ENV]: undefined });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(server.requests).toEqual([]);
  });

  it("posts the stdin payload to the session's loopback URL when the env var names a valid session", async () => {
    const s = setup();
    const server = await recordingServer();
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: server.base, hooksDir: s.hooksDir });
    const script = join(s.hooksDir, CODEX_HOOK_SCRIPT_NAME);
    const payload = { hook_event_name: "UserPromptSubmit", session_id: ID, turn_id: "t1", prompt: "hi" };
    const r = await runBridge(script, JSON.stringify(payload), { [CODEX_HOOK_SESSION_ENV]: ID });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(server.requests).toEqual([{ url: `/api/hooks/${ID}/${TOKEN}`, body: JSON.stringify(payload) }]);
  });

  it("ignores an invalid session id (path traversal), a missing marker and a refused/failed endpoint; always exits 0 silently", async () => {
    const s = setup();
    const server = await recordingServer(401);
    s.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: server.base, hooksDir: s.hooksDir });
    const script = join(s.hooksDir, CODEX_HOOK_SCRIPT_NAME);
    const payload = JSON.stringify({ hook_event_name: "Stop", session_id: ID });
    for (const session of ["../codex-" + ID, "not-a-uuid", ID2]) {
      const r = await runBridge(script, payload, { [CODEX_HOOK_SESSION_ENV]: session });
      expect(r.status, session).toBe(0);
      expect(r.stdout, session).toBe("");
      expect(r.stderr, session).toBe("");
    }
    expect(server.requests).toEqual([]);

    // Endpoint answering 401: the bridge swallows the status and exits 0 (the sidebar degrades, the TUI is unaffected).
    const unauth = await runBridge(script, payload, { [CODEX_HOOK_SESSION_ENV]: ID });
    expect(unauth.status).toBe(0);
    expect(unauth.stdout).toBe("");
    expect(unauth.stderr).toBe("");
    expect(server.requests).toHaveLength(1);

    // Closed loopback port: a refused connection is swallowed within the hard bound.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const closedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const dead = setup();
    dead.adapter.hooks.install({ sessionId: ID, token: TOKEN, baseUrl: `http://127.0.0.1:${closedPort}`, hooksDir: dead.hooksDir });
    const started = Date.now();
    const refused = await runBridge(join(dead.hooksDir, CODEX_HOOK_SCRIPT_NAME), payload, { [CODEX_HOOK_SESSION_ENV]: ID });
    expect(refused.status).toBe(0);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toBe("");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("Codex hook payload parsing", () => {
  const base = { session_id: ID, transcript_path: `/home/u/.codex/sessions/2026/12/18/rollout-${ID}.jsonl`, cwd: "/repo", turn_id: "turn-1" };
  const samples = [
    { ...base, hook_event_name: "SessionStart", source: "startup" },
    { ...base, hook_event_name: "SessionEnd", reason: "other" },
    { ...base, hook_event_name: "UserPromptSubmit", prompt: "hello" },
    { ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo hi" }, tool_use_id: "call_1" },
    { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo hi" }, tool_response: "hi\n", tool_use_id: "call_1" },
    { ...base, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "touch /tmp/x", sandbox_permissions: "require_escalated" } },
    { ...base, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "done" },
    { ...base, hook_event_name: "Interrupt" },
    { ...base, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "default", transcript_path: "/child.jsonl" },
    { ...base, hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "default" },
    { ...base, hook_event_name: "PreCompact", trigger: "manual" },
    { ...base, hook_event_name: "PostCompact", trigger: "manual" },
  ];

  it("parses all twelve Codex events with their identifying fields (turn_id as promptId, no tool_use_id on PermissionRequest)", () => {
    for (const raw of samples) {
      const ev = parseCodexHook(raw);
      expect(ev, raw.hook_event_name).toBeDefined();
      expect(ev!.kind).toBe(raw.hook_event_name);
      expect(ev!.sessionId).toBe(ID);
      expect(ev!.transcriptPath).toBe(raw.transcript_path);
      expect(ev!.cwd).toBe("/repo");
      expect(ev!.promptId).toBe("turn-1");
    }
    expect(parseCodexHook(samples[0]!)!.source).toBe("startup");
    expect(parseCodexHook(samples[1]!)!.reason).toBe("other");
    expect(parseCodexHook(samples[3]!)!.summary).toBe("Bash: echo hi");
    expect(parseCodexHook(samples[3]!)!.toolUseId).toBe("call_1");
    const perm = parseCodexHook(samples[5]!)!;
    expect(perm.toolName).toBe("Bash");
    expect(perm.summary).toBe("Bash: touch /tmp/x");
    expect(perm.toolInput).toEqual({ command: "touch /tmp/x", sandbox_permissions: "require_escalated" });
    expect(perm.toolUseId).toBeUndefined();
  });

  it("returns undefined for non-objects, unknown event names and Claude-only event names", () => {
    for (const raw of [null, undefined, "x", 7, [], {}, { hook_event_name: "NotAHook" }, { hook_event_name: 1 }]) expect(parseCodexHook(raw)).toBeUndefined();
    // No Notification/PostToolUseFailure/PermissionDenied in Codex: they must not leak in.
    for (const kind of ["Notification", "PostToolUseFailure", "PermissionDenied"]) expect(parseCodexHook({ hook_event_name: kind })).toBeUndefined();
  });

  it("tolerates missing/extra fields and caps strings and the summary", () => {
    expect(parseCodexHook({ hook_event_name: "Stop", future: { a: 1 } })!.kind).toBe("Stop");
    const ev = parseCodexHook({ hook_event_name: "PreToolUse", tool_name: "T".repeat(10_000), cwd: "/" + "a".repeat(10_000), tool_input: { command: "x".repeat(10_000) } })!;
    expect(ev.toolName!.length).toBeLessThanOrEqual(512);
    expect(ev.cwd!.length).toBeLessThanOrEqual(512);
    expect(ev.summary!.length).toBeLessThanOrEqual(200);
    expect(summarizeCodexTool("Bash", { command: "a\nb\nc" })).toBe("Bash: a b c");
    expect(summarizeCodexTool("Unknown", { nope: true })).toBe("Unknown");
  });
});

describe("Codex hook state reducer", () => {
  const now = 1_000;
  const ctx = { now, newId: () => "card-1" };
  const ev = (kind: CliHookEventKind, extra: Partial<CliHookEvent> = {}): CliHookEvent => ({ kind, promptId: "turn-1", ...extra });
  const run = (prev: CliHookState, e: CliHookEvent) => reduceCodexHook(prev, e, ctx);

  it("SessionStart is idle at the prompt, adopts the session/transcript and a /clear resets the title", () => {
    const start = run(initialCodexHookState(), ev("SessionStart", { source: "startup", sessionId: ID, transcriptPath: "/t.jsonl" }));
    expect(start.next).toMatchObject({ live: "idle", activity: "started" });
    expect(start.effect).toMatchObject({ adopt: { cliSessionId: ID, transcriptPath: "/t.jsonl" } });
    const clear = run(initialCodexHookState(), ev("SessionStart", { source: "clear", sessionId: ID2, cwd: "/repo/slug" }));
    expect(clear.next).toMatchObject({ live: "idle", activity: "cleared" });
    expect(clear.effect).toMatchObject({ adopt: { cliSessionId: ID2 }, titleReset: "slug", transcriptChanged: true });
    // Real Codex 0.179 /new (spike §5) reuses source "startup" with the new thread's id/transcript (not "clear").
    const renewed = run(initialCodexHookState(), ev("SessionStart", { source: "startup", sessionId: ID2, transcriptPath: "/t2.jsonl" }));
    expect(renewed.effect.adopt).toEqual({ cliSessionId: ID2, transcriptPath: "/t2.jsonl" });
    // A late SessionStart must not hide a turn already running.
    const running = run({ live: "running", turn: true }, ev("SessionStart", { source: "startup", sessionId: ID }));
    expect(running.next.live).toBe("running");
  });

  it("UserPromptSubmit starts a turn; PreToolUse shows tool activity; PostToolUse finishes it", () => {
    const prompt = run(initialCodexHookState(), ev("UserPromptSubmit"));
    expect(prompt.next).toMatchObject({ live: "running", turn: true, activity: "prompt", promptId: "turn-1" });
    const pre = run(prompt.next, ev("PreToolUse", { toolName: "Bash", summary: "Bash: echo hi" }));
    expect(pre.next).toMatchObject({ live: "running", activity: "Bash: echo hi" });
    const post = run(pre.next, ev("PostToolUse", { toolName: "Bash", summary: "Bash: echo hi" }));
    expect(post.next).toMatchObject({ live: "running", activity: "Bash: echo hi done" });
  });

  it("PermissionRequest opens the read-only card and needs_input; PreToolUse arriving late keeps it; PostToolUse allows it", () => {
    const prompt = run(initialCodexHookState(), ev("UserPromptSubmit")).next;
    const open = run(prompt, ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x", toolInput: { command: "touch /tmp/x" } }));
    expect(open.next.live).toBe("needs_input");
    expect(open.next.card).toMatchObject({ cardId: "card-1", tool: "Bash", summary: "Bash: touch /tmp/x", requestedAt: now, input: { command: "touch /tmp/x" } });
    expect(open.effect.openCard).toEqual(open.next.card);
    // A PreToolUse for the same call while the dialog is open must not leave needs_input.
    const pre = run(open.next, ev("PreToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(pre.next).toBe(open.next);
    expect(pre.next).toBe(open.next);
    // A PostToolUse of another tool leaves the card; the same tool+input resolves it as allow.
    expect(run(open.next, ev("PostToolUse", { toolName: "Read", summary: "Read: /x" })).next).toBe(open.next);
    const done = run(open.next, ev("PostToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(done.next.live).toBe("running");
    expect(done.next.card).toBeUndefined();
    expect(done.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
  });

  it("Stop is idle and remembers the interrupted turn for the late-hook guard; Interrupt closes a card as timeout and is idle", () => {
    const open = run(initialCodexHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const stop = run(open, ev("Stop"));
    expect(stop.next).toMatchObject({ live: "idle", turn: false, stoppedPromptId: "turn-1" });
    expect(stop.next.activity).toBeUndefined();
    expect(stop.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    const late = run(stop.next, ev("PreToolUse", { toolName: "Bash", summary: "late" }));
    expect(late.next).toBe(stop.next);
    expect(late.next).toBe(stop.next);

    const open2 = run(initialCodexHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const interrupted = run(open2, ev("Interrupt"));
    expect(interrupted.next).toMatchObject({ live: "idle", turn: false, activity: "interrupted", stoppedPromptId: "turn-1" });
    expect(interrupted.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
  });

  it("subagents, compaction and SessionEnd map to state/activity; only a real exit reason exits", () => {
    const prompt = run(initialCodexHookState(), ev("UserPromptSubmit")).next;
    const sub = run(prompt, ev("SubagentStart"));
    expect(sub.next).toMatchObject({ live: "running", activity: "subagent" });
    const subStop = run(sub.next, ev("SubagentStop"));
    // A subagent finishing during the parent turn keeps running/turn so live and turn never contradict.
    expect(subStop.next).toMatchObject({ live: "running", turn: true, activity: "subagent done" });
    // An open permission card is not cleared by a subagent finishing.
    const cardOpen = run(initialCodexHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const cardAfterSubStop = run(cardOpen, ev("SubagentStop"));
    expect(cardAfterSubStop.next).toBe(cardOpen);
    // At rest, SubagentStop settles to idle with the turn flag cleared.
    const restStop = run(initialCodexHookState(), ev("SubagentStop"));
    expect(restStop.next).toMatchObject({ live: "idle", activity: "subagent done" });
    expect(restStop.next.turn).toBeFalsy();

    const compacting = run(prompt, ev("PreCompact"));
    expect(compacting.next).toMatchObject({ live: "running", turn: true, activity: "compacting" });
    const compacted = run(compacting.next, ev("PostCompact"));
    expect(compacted.next).toMatchObject({ live: "running", turn: true, activity: "compacted" });
    // A manual /compact from idle compacts and settles back to idle instead of staying running.
    const manualStart = run(initialCodexHookState(), ev("PreCompact"));
    expect(manualStart.next).toMatchObject({ live: "running", activity: "compacting" });
    const manual = run(manualStart.next, ev("PostCompact"));
    expect(manual.next).toMatchObject({ live: "idle", activity: "compacted" });
    expect(manual.next.turn).toBeFalsy();

    const open = run(initialCodexHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const exit = run(open, ev("SessionEnd", { reason: "other" }));
    expect(exit.effect).toMatchObject({ exited: true, resolveCard: { cardId: "card-1", decision: "timeout" } });
    for (const reason of ["clear", "resume", undefined, ""]) {
      const r = run(prompt, ev("SessionEnd", { reason }));
      expect(r.next).toBe(prompt);
      expect(r.effect.exited).toBeUndefined();
    }
  });

  it("the card TTL closes the card as timeout but keeps needs_input; repeated events are idempotent", () => {
    const open = run(initialCodexHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const expired = expireCodexCard(open);
    expect(expired.next.card).toBeUndefined();
    expect(expired.next.live).toBe("needs_input");
    expect(expired.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(expireCodexCard(expired.next).effect.resolveCard).toBeUndefined();
    const stop = run(open, ev("Stop")).next;
    expect(run(stop, ev("Stop")).next).toBe(stop);
  });
});
