// @module-tag user-visible
// Provider apply (ADR-0049): the narrow preview/apply message family over the real Hub WebSocket, Claude's settings.json env
// replacement, redacted field-level diff, safe atomic writes with a timestamp backup, and the Hub-only / Remote-browser boundary.
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { MAX_PROVIDER_APPLY_BYTES, TOKEN_PROTOCOL_PREFIX, WS_PROTOCOL, type ServerMessage } from "@agent-deck/protocol";
import { createClaudeAdapter } from "../src/cli/claude.ts";
import { createCodexAdapter } from "../src/cli/codex.ts";
import { createDaemon } from "../src/server.ts";
import { createSettings } from "../src/settings.ts";

const token = "t0ken-for-tests_abcdefghijklmnopqrstuvwxyz0";
const base = mkdtempSync(join(tmpdir(), "provider-apply-"));
const workspace = join(base, "workspace");
const claudeDir = join(base, "claude");
const codexHome = join(base, "codex");
const piAgentDir = join(base, "pi-agent");
const appSettingsFile = join(base, "agent-deck-settings.json");
for (const dir of [workspace, claudeDir, codexHome, piAgentDir]) mkdirSync(dir, { recursive: true });

const cliAdapters = [createClaudeAdapter({ claudeBin: () => process.execPath, claudeDir }), createCodexAdapter({ codexBin: () => process.execPath, codexHome })];
const daemon = createDaemon({
  webRoot: base,
  roots: [workspace],
  token,
  hostnames: ["box.tail1234.ts.net"],
  appSettings: createSettings({ file: appSettingsFile }),
  claudeDir,
  codexHome,
  piAgentDir,
  cliAdapters,
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => daemon.listen(0, "127.0.0.1", r));
  port = (daemon.address() as AddressInfo).port;
});
afterAll(() => {
  void daemon.close();
  rmSync(base, { recursive: true, force: true });
});
beforeEach(() => {
  for (const dir of [claudeDir, codexHome, piAgentDir]) {
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
  }
});

async function client(host?: string) {
  const headers = host ? { host, origin: `http://${host}` } : { origin: `http://127.0.0.1:${port}` };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`], { headers });
  const inbox: ServerMessage[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  const req = async (msg: object): Promise<any> => {
    const reqId = Math.random().toString(36);
    ws.send(JSON.stringify({ ...msg, reqId }));
    return new Promise((resolve, reject) => {
      const t = setInterval(() => {
        const m = inbox.find((x) => (x.type === "reply" || x.type === "error") && x.reqId === reqId);
        if (m) {
          clearInterval(t);
          resolve(m);
        }
      }, 5);
      setTimeout(() => (clearInterval(t), reject(new Error(`no reply for ${(msg as { type?: string }).type ?? "request"}`))), 5000);
    });
  };
  return { req, close: () => ws.close() };
}

const claudeTarget = () => join(claudeDir, "settings.json");
const claudeBackups = () => readdirSync(claudeDir).filter((n) => n !== "settings.json");
const posix = process.platform !== "win32";

describe("Provider apply: Claude", () => {
  it("previews the env diff without writing, then applies env and keeps other top-level fields", async () => {
    const c = await client();
    try {
      writeFileSync(claudeTarget(), JSON.stringify({ theme: "dark", enabledPlugins: { "a@b": true }, env: { ANTHROPIC_BASE_URL: "https://old.example", OLD: "1" } }, null, 2));
      const uploaded = JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1", ANTHROPIC_AUTH_TOKEN: "sk-ant-secret-token-123" },
        theme: "light",
      });
      const preview = await c.req({ type: "provider.preview", input: { cli: "claude", settings: uploaded } });
      expect(preview.type, JSON.stringify(preview)).toBe("reply");
      expect(preview.result.cli).toBe("claude");
      expect(preview.result.summary).toMatchObject({ cli: "claude", files: ["settings.json"], fields: 2 });
      expect(preview.result.summary.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "env.ANTHROPIC_BASE_URL", value: "https://proxy.example/v1" }),
          expect.objectContaining({ key: "env.ANTHROPIC_AUTH_TOKEN", value: "***", secret: true }),
        ]),
      );
      expect(preview.result.diff).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "env.ANTHROPIC_BASE_URL", change: "update", before: "https://old.example", after: "https://proxy.example/v1" }),
          expect.objectContaining({ path: "env.ANTHROPIC_AUTH_TOKEN", change: "add", after: "***", secret: true }),
          expect.objectContaining({ path: "env.OLD", change: "remove", before: "1" }),
        ]),
      );
      expect(preview.result.diff).toHaveLength(3);
      expect(preview.result.changed).toBe(true);
      expect(JSON.stringify(preview)).not.toContain("sk-ant-secret-token-123");
      expect(JSON.parse(readFileSync(claudeTarget(), "utf8")).env).toEqual({ ANTHROPIC_BASE_URL: "https://old.example", OLD: "1" });
      expect(claudeBackups()).toEqual([]);

      const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings: uploaded } });
      expect(applied).toMatchObject({ type: "reply", result: { cli: "claude", changed: true } });
      expect(applied.result.backups).toHaveLength(1);
      expect(JSON.parse(readFileSync(claudeTarget(), "utf8"))).toEqual({
        theme: "dark",
        enabledPlugins: { "a@b": true },
        env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1", ANTHROPIC_AUTH_TOKEN: "sk-ant-secret-token-123" },
      });
      expect(JSON.stringify(applied)).not.toContain("sk-ant-secret-token-123");
      const settingsText = existsSync(appSettingsFile) ? readFileSync(appSettingsFile, "utf8") : "";
      expect(settingsText).not.toContain("sk-ant-secret-token-123");
    } finally {
      c.close();
    }
  });

  it("creates a missing target (0600) and is idempotent on repeat: no write, no backup", async () => {
    const c = await client();
    try {
      const uploaded = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
      const first = await c.req({ type: "provider.apply", input: { cli: "claude", settings: uploaded } });
      expect(first).toMatchObject({ type: "reply", result: { changed: true, backups: [] } });
      expect(JSON.parse(readFileSync(claudeTarget(), "utf8"))).toEqual({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
      if (posix) expect(statSync(claudeTarget()).mode & 0o777).toBe(0o600);

      const old = new Date("2020-01-01T00:00:00.000Z");
      utimesSync(claudeTarget(), old, old);
      const mtime = statSync(claudeTarget()).mtimeMs;
      const second = await c.req({ type: "provider.apply", input: { cli: "claude", settings: uploaded } });
      expect(second).toMatchObject({ type: "reply", result: { cli: "claude", changed: false, backups: [] } });
      expect(statSync(claudeTarget()).mtimeMs).toBe(mtime);
      expect(claudeBackups()).toEqual([]);
    } finally {
      c.close();
    }
  });

  it("replaces env wholesale and accepts an empty env object to clear the Hub env while keeping other fields", async () => {
    const c = await client();
    try {
      writeFileSync(claudeTarget(), JSON.stringify({ theme: "dark", permissions: { allow: ["Read"] }, env: { ANTHROPIC_BASE_URL: "https://old.example", KEY: "x" } }, null, 2));
      const preview = await c.req({ type: "provider.preview", input: { cli: "claude", settings: JSON.stringify({ env: {} }) } });
      expect(preview).toMatchObject({ type: "reply", result: { changed: true, summary: { fields: 0, items: [] } } });
      expect(preview.result.diff).toEqual([
        expect.objectContaining({ path: "env.ANTHROPIC_BASE_URL", change: "remove" }),
        expect.objectContaining({ path: "env.KEY", change: "remove", before: "***", secret: true }),
      ]);
      const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: {} }) } });
      expect(applied).toMatchObject({ type: "reply", result: { changed: true } });
      expect(JSON.parse(readFileSync(claudeTarget(), "utf8"))).toEqual({ theme: "dark", permissions: { allow: ["Read"] }, env: {} });
      expect(claudeBackups()).toHaveLength(1);

      // Empty env against a target without env is a no-op.
      rmSync(claudeTarget());
      writeFileSync(claudeTarget(), JSON.stringify({ theme: "dark" }));
      const empty = await c.req({ type: "provider.preview", input: { cli: "claude", settings: JSON.stringify({ env: {} }) } });
      expect(empty).toMatchObject({ type: "reply", result: { diff: [], changed: false } });
      const noop = await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: {} }) } });
      expect(noop).toMatchObject({ type: "reply", result: { changed: false, backups: [] } });
      expect(readFileSync(claudeTarget(), "utf8")).toBe(JSON.stringify({ theme: "dark" }));
    } finally {
      c.close();
    }
  });

  it("backs up the existing target in the same directory (timestamped, 0600) and leaves no temp file", async () => {
    const c = await client();
    try {
      const old = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://old.example" } }, null, 2) + "\n";
      writeFileSync(claudeTarget(), old);
      if (posix) chmodSync(claudeTarget(), 0o644);
      const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://new.example" } }) } });
      expect(applied).toMatchObject({ type: "reply", result: { changed: true } });
      const names = claudeBackups();
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^settings\.json\.\d{4}-\d{2}-\d{2}T.*\.bak$/);
      expect(applied.result.backups).toEqual(names);
      expect(readFileSync(join(claudeDir, names[0]!), "utf8")).toBe(old);
      expect(readdirSync(claudeDir).some((n) => n.endsWith(".tmp"))).toBe(false);
      if (posix) {
        expect(statSync(claudeTarget()).mode & 0o777).toBe(0o600);
        expect(statSync(join(claudeDir, names[0]!)).mode & 0o777).toBe(0o600);
      }
    } finally {
      c.close();
    }
  });

  it.each([
    ["invalid JSON", "{not json sk-ant-secret-999"],
    ["a non-object JSON value", JSON.stringify([{ env: {} }])],
    ["a missing env", JSON.stringify({ theme: "dark" })],
    ["a null env", JSON.stringify({ env: null })],
    ["an array env", JSON.stringify({ env: [] })],
    ["a string env", JSON.stringify({ env: "sk-ant-secret-999" })],
  ])("rejects %s without touching the target or echoing upload content", async (_label, settings) => {
    const c = await client();
    try {
      const old = JSON.stringify({ theme: "dark", env: { KEEP: "1" } });
      writeFileSync(claudeTarget(), old);
      const preview = await c.req({ type: "provider.preview", input: { cli: "claude", settings } });
      expect(preview).toMatchObject({ type: "error", code: "bad_provider" });
      expect(JSON.stringify(preview)).not.toContain("sk-ant-secret-999");
      const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings } });
      expect(applied).toMatchObject({ type: "error", code: "bad_provider" });
      expect(JSON.stringify(applied)).not.toContain("sk-ant-secret-999");
      expect(readFileSync(claudeTarget(), "utf8")).toBe(old);
      expect(claudeBackups()).toEqual([]);
    } finally {
      c.close();
    }
  });

  it("refuses a malformed Hub target and leaves it unchanged", async () => {
    const c = await client();
    try {
      writeFileSync(claudeTarget(), "{broken");
      const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: { A: "1" } }) } });
      expect(applied).toMatchObject({ type: "error", code: "target_invalid" });
      expect(readFileSync(claudeTarget(), "utf8")).toBe("{broken");
      writeFileSync(claudeTarget(), JSON.stringify({ env: "not-an-object" }));
      const applied2 = await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: { A: "1" } }) } });
      expect(applied2).toMatchObject({ type: "error", code: "target_invalid" });
      expect(readFileSync(claudeTarget(), "utf8")).toBe(JSON.stringify({ env: "not-an-object" }));
      expect(claudeBackups()).toEqual([]);
    } finally {
      c.close();
    }
  });

  it("rejects malformed request fields and oversized uploads with too_large before parsing", async () => {
    const c = await client();
    try {
      for (const input of [undefined, null, [], { cli: "nope", settings: "{}" }, { cli: "claude" }, { cli: "claude", settings: 7 }]) {
        const r = await c.req({ type: "provider.preview", input });
        expect(r, JSON.stringify(input)).toMatchObject({ type: "error", code: "bad_request" });
      }
      const huge = JSON.stringify({ env: { BIG: "x".repeat(MAX_PROVIDER_APPLY_BYTES) } });
      const r = await c.req({ type: "provider.preview", input: { cli: "claude", settings: huge } });
      expect(r).toMatchObject({ type: "error", code: "too_large" });
      const a = await c.req({ type: "provider.apply", input: { cli: "claude", settings: huge } });
      expect(a).toMatchObject({ type: "error", code: "too_large" });
      expect(existsSync(claudeTarget())).toBe(false);
    } finally {
      c.close();
    }
  });

  it.skipIf(!posix || process.getuid?.() === 0)("keeps the original file and cleans temp files when writing fails", async () => {
    const c = await client();
    try {
      const old = JSON.stringify({ env: { OLD: "1" } });
      writeFileSync(claudeTarget(), old);
      chmodSync(claudeDir, 0o500);
      try {
        const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: { NEW: "1" } }) } });
        expect(applied).toMatchObject({ type: "error", code: "write_failed" });
        expect(readFileSync(claudeTarget(), "utf8")).toBe(old);
        expect(readdirSync(claudeDir)).toEqual(["settings.json"]);
      } finally {
        chmodSync(claudeDir, 0o700);
      }
    } finally {
      c.close();
    }
  });

  it("lets an authenticated Remote browser preview and apply but ignores client paths and adds no generic fs access", async () => {
    const c = await client("box.tail1234.ts.net");
    try {
      const uploaded = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
      const extra = { path: join(base, "evil.json"), target: join(base, "evil2.json") };
      expect(await c.req({ type: "fs.read", path: claudeTarget() })).toMatchObject({ type: "error", code: "path_not_allowed" });
      const preview = await c.req({ type: "provider.preview", input: { cli: "claude", settings: uploaded }, ...extra });
      expect(preview.type).toBe("reply");
      const applied = await c.req({ type: "provider.apply", input: { cli: "claude", settings: uploaded }, ...extra });
      expect(applied).toMatchObject({ type: "reply", result: { changed: true } });
      expect(JSON.parse(readFileSync(claudeTarget(), "utf8"))).toEqual({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } });
      expect(existsSync(join(base, "evil.json"))).toBe(false);
      expect(existsSync(join(base, "evil2.json"))).toBe(false);
    } finally {
      c.close();
    }
  });

  it("is reflected by External provider detection on the next settings.get (and clearing env turns it off)", async () => {
    const c = await client();
    try {
      expect((await c.req({ type: "settings.get" })).result.daemon.externalProvider).toEqual({ claude: false, codex: false });
      await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" } }) } });
      expect((await c.req({ type: "settings.get" })).result.daemon.externalProvider).toEqual({ claude: true, codex: false });
      await c.req({ type: "provider.apply", input: { cli: "claude", settings: JSON.stringify({ env: {} }) } });
      expect((await c.req({ type: "settings.get" })).result.daemon.externalProvider).toEqual({ claude: false, codex: false });
    } finally {
      c.close();
    }
  });
});

describe("Provider apply: does not restart running sessions", () => {
  it("applies to the config on disk without calling any session lifecycle method", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-apply-tui-"));
    const restart = vi.fn();
    const closeSession = vi.fn();
    const create = vi.fn();
    const del = vi.fn();
    const fakeTui = {
      create,
      attach: async () => ({ scrollback: "", cols: 80, rows: 24, flush: () => {} }),
      detach: () => {},
      detachAll: () => {},
      terminal: () => undefined,
      list: () => [{ id: "s1", cli: "claude", cliSessionId: "c1", cwd: workspace, state: "running", name: "s", createdAt: 0, updatedAt: 0, external: false }],
      conversationIds: () => new Set(),
      dismissedConversationIds: () => new Set(),
      hook: () => "ok",
      transcript: async () => ({ parts: [] }),
      prompts: async () => ({ prompts: [] }),
      context: async () => ({}),
      transcriptMedia: async () => ({ code: "not_found", message: "no image" }),
      image: () => ({ code: "not_found", message: "no image" }),
      attachImage: () => undefined,
      hooksReady: () => {},
      sessionCwd: () => workspace,
      start: async () => {},
      ready: Promise.resolve(),
      restart,
      closeSession,
      rename: () => {},
      sendPrompt: () => undefined,
      setWorkflow: () => false,
      workflowRuns: () => [],
      delete: del,
      onFifoChunk: () => {},
      close: () => {},
      closeProcess: () => {},
      adapter: {},
    } as never;
    const d = createDaemon({
      webRoot: base,
      roots: [workspace],
      token,
      privateDir: join(dir, "state"),
      claudeDir: join(dir, "claude"),
      codexHome,
      piAgentDir,
      cliAdapters,
      tui: fakeTui,
      appSettings: createSettings({ file: join(dir, "settings.json") }),
    });
    const sent: any[] = [];
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: (data: string) => void sent.push(JSON.parse(data)),
      close: () => {},
      ping: () => {},
      terminate: () => {},
    });
    try {
      d.accept(ws as never);
      const reqId = "apply-1";
      ws.emit("message", Buffer.from(JSON.stringify({ type: "provider.apply", reqId, input: { cli: "claude", settings: JSON.stringify({ env: { A: "1" } }) } })));
      await vi.waitFor(() => expect(sent.some((m) => m.reqId === reqId)).toBe(true), { timeout: 5000 });
      expect(sent.find((m) => m.reqId === reqId)).toMatchObject({ type: "reply", result: { changed: true } });
      expect(JSON.parse(readFileSync(join(dir, "claude", "settings.json"), "utf8"))).toEqual({ env: { A: "1" } });
      expect(restart).not.toHaveBeenCalled();
      expect(closeSession).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(del).not.toHaveBeenCalled();
    } finally {
      await d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
