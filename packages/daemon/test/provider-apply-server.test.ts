// @module-tag user-visible
// Provider apply (ADR-0049): the narrow preview/apply message family over the real Hub WebSocket, Claude's settings.json env
// replacement, redacted field-level diff, safe atomic writes with a timestamp backup, and the Hub-only / Remote-browser boundary.
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseToml } from "smol-toml";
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

const codexTarget = () => join(codexHome, "config.toml");
const codexFileNames = () => readdirSync(codexHome);
const plainToml = (text: string): unknown => JSON.parse(JSON.stringify(parseToml(text)));

const CODEX_TARGET = `# top comment
model_provider = "openai" # provider line comment
model = "gpt-5" # model comment
approval_policy = "on-request"

# profiles comment
[profiles.fast]
model = "gpt-5-mini" # fast comment

[projects."/repo"]
trust_level = "trusted"

[hooks.state."abc"]
trusted_hash = "hash"

[mcp_servers.demo]
command = "node" # mcp comment

# old provider comment
[model_providers.openai]
name = "OpenAI"
base_url = "https://api.openai.example/v1"
`;

const CODEX_UPLOAD = `model_provider = "deepseek"
model = "deepseek-chat"
model_reasoning_effort = "high"
model_context_window = 128000
model_auto_compact_token_limit = 64000
default_subagent_model = "deepseek-mini"
model_catalog_json = "catalog.json"

[model_providers.deepseek]
name = "DeepSeek"
base_url = "https://api.deepseek.example/v1"
wire_api = "responses"
experimental_bearer_token = "sk-codex-secret-token-999"
http_headers = { Authorization = "Bearer codex-header-secret-999" }
env_key = "DEEPSEEK_API_KEY"

[agents]
max_threads = 4

[agents.review]
description = "Review subagent"
`;

describe("Provider apply: Codex", () => {
  it("previews and merges provider keys, the pointed provider table and agents, keeping other tables and comments", async () => {
    const c = await client();
    try {
      writeFileSync(codexTarget(), CODEX_TARGET);
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config: CODEX_UPLOAD } });
      expect(preview.type, JSON.stringify(preview)).toBe("reply");
      expect(preview.result.cli).toBe("codex");
      expect(preview.result.summary).toMatchObject({ cli: "codex", files: ["config.toml"] });
      expect(preview.result.summary.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "model_provider", value: "deepseek" }),
          expect.objectContaining({ key: "model_context_window", value: "128000" }),
          expect.objectContaining({ key: "model_providers.deepseek.base_url", value: "https://api.deepseek.example/v1" }),
          expect.objectContaining({ key: "model_providers.deepseek.experimental_bearer_token", value: "***", secret: true }),
          expect.objectContaining({ key: "model_providers.deepseek.http_headers.Authorization", value: "***", secret: true }),
          expect.objectContaining({ key: "agents.max_threads", value: "4" }),
          expect.objectContaining({ key: "agents.review.description", value: "Review subagent" }),
        ]),
      );
      expect(preview.result.diff).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "model_provider", change: "update", before: "openai", after: "deepseek" }),
          expect.objectContaining({ path: "model", change: "update", before: "gpt-5", after: "deepseek-chat" }),
          expect.objectContaining({ path: "model_context_window", change: "add", after: "128000" }),
          expect.objectContaining({ path: "model_catalog_json", change: "add", after: "catalog.json" }),
          expect.objectContaining({ path: "model_providers.deepseek.base_url", change: "add", after: "https://api.deepseek.example/v1" }),
          expect.objectContaining({ path: "model_providers.deepseek.experimental_bearer_token", change: "add", after: "***", secret: true }),
          expect.objectContaining({ path: "agents.max_threads", change: "add", after: "4" }),
        ]),
      );
      expect(preview.result.diff.some((d: { path: string }) => d.path.includes("openai") || d.path.includes("profiles") || d.path.includes("approval_policy"))).toBe(false);
      expect(preview.result.changed).toBe(true);
      expect(JSON.stringify(preview)).not.toContain("sk-codex-secret-token-999");
      expect(JSON.stringify(preview)).not.toContain("codex-header-secret-999");
      expect(readFileSync(codexTarget(), "utf8")).toBe(CODEX_TARGET);
      expect(codexFileNames()).toEqual(["config.toml"]);

      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config: CODEX_UPLOAD } });
      expect(applied).toMatchObject({ type: "reply", result: { cli: "codex", changed: true } });
      expect(applied.result.backups).toHaveLength(1);
      expect(JSON.stringify(applied)).not.toContain("sk-codex-secret-token-999");
      const text = readFileSync(codexTarget(), "utf8");
      for (const comment of ["# top comment", "# provider line comment", "# model comment", "# profiles comment", "# fast comment", "# mcp comment", "# old provider comment"]) {
        expect(text).toContain(comment);
      }
      expect(plainToml(text)).toEqual({
        model_provider: "deepseek",
        model: "deepseek-chat",
        model_reasoning_effort: "high",
        model_context_window: 128000,
        model_auto_compact_token_limit: 64000,
        default_subagent_model: "deepseek-mini",
        model_catalog_json: "catalog.json",
        approval_policy: "on-request",
        profiles: { fast: { model: "gpt-5-mini" } },
        projects: { "/repo": { trust_level: "trusted" } },
        hooks: { state: { abc: { trusted_hash: "hash" } } },
        mcp_servers: { demo: { command: "node" } },
        model_providers: {
          openai: { name: "OpenAI", base_url: "https://api.openai.example/v1" },
          deepseek: {
            name: "DeepSeek",
            base_url: "https://api.deepseek.example/v1",
            wire_api: "responses",
            experimental_bearer_token: "sk-codex-secret-token-999",
            http_headers: { Authorization: "Bearer codex-header-secret-999" },
            env_key: "DEEPSEEK_API_KEY",
          },
        },
        agents: { max_threads: 4, review: { description: "Review subagent" } },
      });
      if (posix) expect(statSync(codexTarget()).mode & 0o777).toBe(0o600);
      const backup = applied.result.backups[0] as string;
      expect(readFileSync(join(codexHome, backup), "utf8")).toBe(CODEX_TARGET);
      if (posix) expect(statSync(join(codexHome, backup)).mode & 0o777).toBe(0o600);
      expect(codexFileNames().some((n) => n.endsWith(".tmp"))).toBe(false);
      expect(existsSync(appSettingsFile) ? readFileSync(appSettingsFile, "utf8") : "").not.toContain("sk-codex-secret-token-999");
    } finally {
      c.close();
    }
  });

  it.each([
    ["invalid TOML", 'model_provider = "openai" # sk-codex-secret-999\n[model_providers.openai'],
    ["no provider fields", 'theme = "dark"\n[profiles.fast]\nmodel = "gpt-5-mini"\n'],
    ["model_provider with no pointed table", 'model_provider = "missing"\n'],
    ["a non-string model_provider", "model_provider = 7\n"],
    ["an empty model_provider", 'model_provider = ""\n'],
    ["a non-table model_providers", 'model_provider = "x"\nmodel_providers = "bad"\n'],
    ["a non-table pointed provider section", 'model_provider = "x"\nmodel_providers = { x = "bad" }\n'],
    ["a non-table agents", 'model = "gpt-5"\nagents = "bad"\n'],
    ["a non-integer model_context_window", 'model_context_window = "many"\n'],
    ["a non-string model_catalog_json", "model_catalog_json = 7\n"],
    ["a non-string provider base_url", 'model_provider = "x"\n[model_providers.x]\nbase_url = 7\n'],
    ["non-table provider http_headers", 'model_provider = "x"\n[model_providers.x]\nhttp_headers = "bad"\n'],
    ["non-string provider http_headers values", 'model_provider = "x"\n[model_providers.x]\nhttp_headers = { Authorization = 7 }\n'],
  ])("rejects %s without touching the target or echoing upload content", async (_label, config) => {
    const c = await client();
    try {
      const old = 'model = "gpt-5"\n# keep\n[profiles.fast]\nmodel = "gpt-5-mini"\n';
      writeFileSync(codexTarget(), old);
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config } });
      expect(preview).toMatchObject({ type: "error", code: "bad_provider" });
      expect(JSON.stringify(preview)).not.toContain("sk-codex-secret-999");
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config } });
      expect(applied).toMatchObject({ type: "error", code: "bad_provider" });
      expect(JSON.stringify(applied)).not.toContain("sk-codex-secret-999");
      expect(readFileSync(codexTarget(), "utf8")).toBe(old);
      expect(codexFileNames()).toEqual(["config.toml"]);
    } finally {
      c.close();
    }
  });

  it.each(["../evil.json", "sub/catalog.json", "/tmp/evil.json", "..\\evil.json", "C:\\evil.json", "C:evil.json", ".", "..", "", "bad\u0001.json", "a..b.json", "config.toml", "CONFIG.TOML", "   "])(
    "rejects dangerous model_catalog_json basename %j at preview and apply without writing outside codexHome",
    async (name) => {
      const c = await client();
      try {
        const old = 'model = "gpt-5"\n';
        writeFileSync(codexTarget(), old);
        const config = `model_catalog_json = ${JSON.stringify(name)}\nmodel_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n`;
        const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog: "{\"models\":[]}" } });
        expect(preview, name).toMatchObject({ type: "error", code: "bad_provider" });
        const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: "{\"models\":[]}" } });
        expect(applied, name).toMatchObject({ type: "error", code: "bad_provider" });
        expect(readFileSync(codexTarget(), "utf8")).toBe(old);
        expect(codexFileNames()).toEqual(["config.toml"]);
        expect(existsSync(join(base, "evil.json"))).toBe(false);
        expect(existsSync(join(base, "sub"))).toBe(false);
        expect(existsSync("/tmp/evil.json")).toBe(false);
      } finally {
        c.close();
      }
    },
  );

  it("rejects a dangerous model_catalog_json basename even without an uploaded catalog", async () => {
    const c = await client();
    try {
      const old = 'model = "gpt-5"\n';
      writeFileSync(codexTarget(), old);
      const config = 'model_catalog_json = "../evil.json"\nmodel_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      expect(await c.req({ type: "provider.preview", input: { cli: "codex", config } })).toMatchObject({ type: "error", code: "bad_provider" });
      expect(await c.req({ type: "provider.apply", input: { cli: "codex", config } })).toMatchObject({ type: "error", code: "bad_provider" });
      expect(readFileSync(codexTarget(), "utf8")).toBe(old);
      expect(codexFileNames()).toEqual(["config.toml"]);
      expect(existsSync(join(base, "evil.json"))).toBe(false);
    } finally {
      c.close();
    }
  });

  it("rejects a catalog upload when config.toml does not name model_catalog_json", async () => {
    const c = await client();
    try {
      const config = 'model_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog: "{}" } });
      expect(preview).toMatchObject({ type: "error", code: "bad_provider" });
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: "{}" } });
      expect(applied).toMatchObject({ type: "error", code: "bad_provider" });
      expect(codexFileNames()).toEqual([]);
    } finally {
      c.close();
    }
  });

  it("rejects malformed Hub config.toml or invalid target structures without altering the target", async () => {
    const c = await client();
    try {
      const upload = 'model_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      for (const old of ['model = "old"\n[model_providers.x\n', 'model_providers = "bad"\n', 'model_provider = "x"\nmodel_providers = { x = "bad" }\n']) {
        writeFileSync(codexTarget(), old);
        const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config: upload } });
        expect(preview, old).toMatchObject({ type: "error", code: "target_invalid" });
        const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config: upload } });
        expect(applied, old).toMatchObject({ type: "error", code: "target_invalid" });
        expect(readFileSync(codexTarget(), "utf8")).toBe(old);
        expect(codexFileNames()).toEqual(["config.toml"]);
      }
      writeFileSync(codexTarget(), 'model = "old"\nagents = "bad"\n');
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config: 'model = "new"\n\n[agents]\nmax_threads = 2\n' } });
      expect(applied).toMatchObject({ type: "error", code: "target_invalid" });
      expect(readFileSync(codexTarget(), "utf8")).toBe('model = "old"\nagents = "bad"\n');
    } finally {
      c.close();
    }
  });

  it("enforces the upload size cap for config.toml and the catalog before parsing", async () => {
    const c = await client();
    try {
      const huge = "x".repeat(MAX_PROVIDER_APPLY_BYTES + 1);
      expect(await c.req({ type: "provider.preview", input: { cli: "codex", config: huge } })).toMatchObject({ type: "error", code: "too_large" });
      const config = 'model_catalog_json = "catalog.json"\nmodel_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      expect(await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog: huge } })).toMatchObject({ type: "error", code: "too_large" });
      expect(await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: huge } })).toMatchObject({ type: "error", code: "too_large" });
      expect(codexFileNames()).toEqual([]);
    } finally {
      c.close();
    }
  });

  it("creates missing config.toml and model catalog with 0600 and is idempotent on repeat", async () => {
    const c = await client();
    try {
      const config = `model_provider = "deepseek"
model = "deepseek-chat"
model_catalog_json = "cc-switch-model-catalog.json"

[model_providers.deepseek]
name = "DeepSeek"
base_url = "https://api.deepseek.example/v1"

[agents]
max_threads = 3
`;
      const catalog = '{"models":[{"id":"deepseek-chat"}]}\n';
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog } });
      expect(preview.type, JSON.stringify(preview)).toBe("reply");
      expect(preview.result.summary).toMatchObject({ cli: "codex", files: ["config.toml", "cc-switch-model-catalog.json"] });
      expect(preview.result.summary.items).toEqual(expect.arrayContaining([expect.objectContaining({ key: "catalog", value: "cc-switch-model-catalog.json" })]));
      expect(preview.result.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: "catalog.cc-switch-model-catalog.json", change: "add" })]));
      expect(codexFileNames()).toEqual([]);

      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog } });
      expect(applied).toMatchObject({ type: "reply", result: { cli: "codex", changed: true, backups: [] } });
      expect(codexFileNames().sort()).toEqual(["cc-switch-model-catalog.json", "config.toml"]);
      expect(readFileSync(join(codexHome, "cc-switch-model-catalog.json"), "utf8")).toBe(catalog);
      expect(plainToml(readFileSync(codexTarget(), "utf8"))).toEqual({
        model_provider: "deepseek",
        model: "deepseek-chat",
        model_catalog_json: "cc-switch-model-catalog.json",
        model_providers: { deepseek: { name: "DeepSeek", base_url: "https://api.deepseek.example/v1" } },
        agents: { max_threads: 3 },
      });
      if (posix) {
        expect(statSync(codexTarget()).mode & 0o777).toBe(0o600);
        expect(statSync(join(codexHome, "cc-switch-model-catalog.json")).mode & 0o777).toBe(0o600);
      }

      const old = new Date("2020-01-01T00:00:00.000Z");
      utimesSync(codexTarget(), old, old);
      utimesSync(join(codexHome, "cc-switch-model-catalog.json"), old, old);
      const configMtime = statSync(codexTarget()).mtimeMs;
      const catalogMtime = statSync(join(codexHome, "cc-switch-model-catalog.json")).mtimeMs;
      const again = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog } });
      expect(again).toMatchObject({ type: "reply", result: { diff: [], changed: false } });
      const noop = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog } });
      expect(noop).toMatchObject({ type: "reply", result: { cli: "codex", changed: false, backups: [] } });
      expect(statSync(codexTarget()).mtimeMs).toBe(configMtime);
      expect(statSync(join(codexHome, "cc-switch-model-catalog.json")).mtimeMs).toBe(catalogMtime);
      expect(codexFileNames().sort()).toEqual(["cc-switch-model-catalog.json", "config.toml"]);
    } finally {
      c.close();
    }
  });

  it("backs up and replaces an existing provider table and catalog, keeping comments before other tables", async () => {
    const c = await client();
    try {
      const oldConfig = `# keep root
model = "old-model"
model_provider = "deepseek"

[model_providers.deepseek]
name = "Old"
base_url = "https://old.example"
wire_api = "old"

# profiles comment stays
[profiles.fast]
model = "gpt-5-mini"
`;
      const oldCatalog = '{"models":["old"]}\n';
      const newCatalog = '{"models":["new"]}\n';
      const config = `model_provider = "deepseek"
model = "new-model"
model_catalog_json = "cc-switch-model-catalog.json"

[model_providers.deepseek]
name = "New"
base_url = "https://new.example"
`;
      writeFileSync(codexTarget(), oldConfig);
      writeFileSync(join(codexHome, "cc-switch-model-catalog.json"), oldCatalog);
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog: newCatalog } });
      expect(preview.type, JSON.stringify(preview)).toBe("reply");
      expect(preview.result.diff).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "model", change: "update", before: "old-model", after: "new-model" }),
          expect.objectContaining({ path: "model_providers.deepseek.name", change: "update", before: "Old", after: "New" }),
          expect.objectContaining({ path: "model_providers.deepseek.base_url", change: "update", before: "https://old.example", after: "https://new.example" }),
          expect.objectContaining({ path: "model_providers.deepseek.wire_api", change: "remove", before: "old" }),
          expect.objectContaining({ path: "catalog.cc-switch-model-catalog.json", change: "update" }),
        ]),
      );
      expect(readFileSync(codexTarget(), "utf8")).toBe(oldConfig);
      expect(readFileSync(join(codexHome, "cc-switch-model-catalog.json"), "utf8")).toBe(oldCatalog);
      expect(codexFileNames().sort()).toEqual(["cc-switch-model-catalog.json", "config.toml"]);

      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: newCatalog } });
      expect(applied).toMatchObject({ type: "reply", result: { cli: "codex", changed: true } });
      expect(applied.result.backups).toHaveLength(2);
      const backups = applied.result.backups as string[];
      const configBackup = backups.find((n) => n.startsWith("config.toml."))!;
      const catalogBackup = backups.find((n) => n.startsWith("cc-switch-model-catalog.json."))!;
      expect(configBackup).toMatch(/^config\.toml\.\d{4}-\d{2}-\d{2}T.*\.bak$/);
      expect(catalogBackup).toMatch(/^cc-switch-model-catalog\.json\.\d{4}-\d{2}-\d{2}T.*\.bak$/);
      expect(readFileSync(join(codexHome, configBackup), "utf8")).toBe(oldConfig);
      expect(readFileSync(join(codexHome, catalogBackup), "utf8")).toBe(oldCatalog);
      const text = readFileSync(codexTarget(), "utf8");
      expect(text).toContain("# keep root");
      expect(text).toContain("# profiles comment stays");
      expect(plainToml(text)).toEqual({
        model: "new-model",
        model_provider: "deepseek",
        model_catalog_json: "cc-switch-model-catalog.json",
        model_providers: { deepseek: { name: "New", base_url: "https://new.example" } },
        profiles: { fast: { model: "gpt-5-mini" } },
      });
      expect(readFileSync(join(codexHome, "cc-switch-model-catalog.json"), "utf8")).toBe(newCatalog);
      expect(codexFileNames().some((n) => n.endsWith(".tmp"))).toBe(false);
      if (posix) {
        for (const n of ["config.toml", "cc-switch-model-catalog.json", configBackup, catalogBackup]) expect(statSync(join(codexHome, n)).mode & 0o777).toBe(0o600);
      }
    } finally {
      c.close();
    }
  });

  it("writes and backs up only the catalog when only the catalog content changes", async () => {
    const c = await client();
    try {
      const config = 'model_catalog_json = "cc-switch-model-catalog.json"\nmodel_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      const first = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: "{\"v\":1}" } });
      expect(first).toMatchObject({ type: "reply", result: { changed: true } });
      const old = new Date("2020-01-01T00:00:00.000Z");
      utimesSync(codexTarget(), old, old);
      const configMtime = statSync(codexTarget()).mtimeMs;
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog: "{\"v\":2}" } });
      expect(preview.result.diff).toEqual([expect.objectContaining({ path: "catalog.cc-switch-model-catalog.json", change: "update" })]);
      expect(preview.result.changed).toBe(true);
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: "{\"v\":2}" } });
      expect(applied).toMatchObject({ type: "reply", result: { changed: true } });
      expect(applied.result.backups).toHaveLength(1);
      expect(applied.result.backups[0]).toMatch(/^cc-switch-model-catalog\.json\./);
      expect(statSync(codexTarget()).mtimeMs).toBe(configMtime);
      expect(readFileSync(join(codexHome, "cc-switch-model-catalog.json"), "utf8")).toBe('{"v":2}');
    } finally {
      c.close();
    }
  });

  it("replaces all [agents] subtables while keeping comments and tables after them", async () => {
    const c = await client();
    try {
      const old = `# root comment
model = "gpt-5"

[agents]
max_threads = 2

[agents.old]
description = "old"

# keep next comment
[profiles.fast]
model = "gpt-5-mini"
`;
      writeFileSync(codexTarget(), old);
      const config = 'model = "gpt-5"\n\n[agents]\nmax_threads = 4\n\n[agents.review]\ndescription = "new"\n';
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config } });
      expect(preview.result.diff).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "agents.max_threads", change: "update", before: "2", after: "4" }),
          expect.objectContaining({ path: "agents.old.description", change: "remove", before: "old" }),
          expect.objectContaining({ path: "agents.review.description", change: "add", after: "new" }),
        ]),
      );
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config } });
      expect(applied).toMatchObject({ type: "reply", result: { changed: true } });
      const text = readFileSync(codexTarget(), "utf8");
      expect(text).toContain("# root comment");
      expect(text).toContain("# keep next comment");
      expect(plainToml(text)).toEqual({
        model: "gpt-5",
        agents: { max_threads: 4, review: { description: "new" } },
        profiles: { fast: { model: "gpt-5-mini" } },
      });
    } finally {
      c.close();
    }
  });

  it("lets an authenticated Remote browser preview and apply Codex files while ignoring client paths", async () => {
    const c = await client("box.tail1234.ts.net");
    try {
      const config = 'model_catalog_json = "cc-switch-model-catalog.json"\nmodel_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      const catalog = '{"models":[]}';
      const extra = { path: join(base, "evil.json"), target: join(base, "evil2.json") };
      expect(await c.req({ type: "fs.read", path: codexTarget() })).toMatchObject({ type: "error", code: "path_not_allowed" });
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config, catalog }, ...extra });
      expect(preview.type).toBe("reply");
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog }, ...extra });
      expect(applied).toMatchObject({ type: "reply", result: { cli: "codex", changed: true } });
      expect(readFileSync(codexTarget(), "utf8")).toContain('model_provider = "x"');
      expect(readFileSync(join(codexHome, "cc-switch-model-catalog.json"), "utf8")).toBe(catalog);
      expect(existsSync(join(base, "evil.json"))).toBe(false);
      expect(existsSync(join(base, "evil2.json"))).toBe(false);
    } finally {
      c.close();
    }
  });

  it("leaves Codex External provider detection reading the applied config on the next settings.get", async () => {
    const c = await client();
    try {
      expect((await c.req({ type: "settings.get" })).result.daemon.externalProvider).toEqual({ claude: false, codex: false });
      const withUrl = 'model_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n';
      await c.req({ type: "provider.apply", input: { cli: "codex", config: withUrl } });
      expect((await c.req({ type: "settings.get" })).result.daemon.externalProvider).toEqual({ claude: false, codex: true });
      const withoutUrl = 'model_provider = "x"\n[model_providers.x]\nbase_url = ""\n';
      await c.req({ type: "provider.apply", input: { cli: "codex", config: withoutUrl } });
      expect((await c.req({ type: "settings.get" })).result.daemon.externalProvider).toEqual({ claude: false, codex: false });
    } finally {
      c.close();
    }
  });

  it("keeps uploaded credentials out of previews, replies, errors and logs", async () => {
    const c = await client();
    const spies = [vi.spyOn(console, "error"), vi.spyOn(console, "log"), vi.spyOn(console, "warn")].map((s) => s.mockImplementation(() => {}));
    try {
      const config = 'model_provider = "x"\nexperimental = 1\n[model_providers.x]\nbase_url = "https://user:sk-codex-secret-777@x.example/v1?token=sk-codex-secret-777"\nexperimental_bearer_token = "sk-codex-secret-777"\nhttp_headers = { Authorization = "Bearer sk-codex-secret-777" }\n';
      const preview = await c.req({ type: "provider.preview", input: { cli: "codex", config } });
      expect(preview.type).toBe("reply");
      expect(JSON.stringify(preview)).not.toContain("sk-codex-secret-777");
      const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config } });
      expect(applied).toMatchObject({ type: "reply", result: { changed: true } });
      expect(JSON.stringify(applied)).not.toContain("sk-codex-secret-777");
      const bad = await c.req({ type: "provider.preview", input: { cli: "codex", config: 'model = "sk-codex-secret-777\n' } });
      expect(bad).toMatchObject({ type: "error", code: "bad_provider" });
      expect(JSON.stringify(bad)).not.toContain("sk-codex-secret-777");
      for (const spy of spies) expect(spy.mock.calls.flat().map(String).join(" ")).not.toContain("sk-codex-secret-777");
      expect(existsSync(appSettingsFile) ? readFileSync(appSettingsFile, "utf8") : "").not.toContain("sk-codex-secret-777");
    } finally {
      for (const spy of spies) spy.mockRestore();
      c.close();
    }
  });

  it.skipIf(!posix || process.getuid?.() === 0)("keeps config.toml and catalog unchanged and cleans temp files when writing fails", async () => {
    const c = await client();
    try {
      const oldConfig = 'model = "old"\n';
      const oldCatalog = '{"v":0}';
      writeFileSync(codexTarget(), oldConfig);
      writeFileSync(join(codexHome, "cc-switch-model-catalog.json"), oldCatalog);
      chmodSync(codexHome, 0o500);
      try {
        const config = 'model_catalog_json = "cc-switch-model-catalog.json"\nmodel = "new"\n';
        const applied = await c.req({ type: "provider.apply", input: { cli: "codex", config, catalog: '{"v":1}' } });
        expect(applied).toMatchObject({ type: "error", code: "write_failed" });
        expect(readFileSync(codexTarget(), "utf8")).toBe(oldConfig);
        expect(readFileSync(join(codexHome, "cc-switch-model-catalog.json"), "utf8")).toBe(oldCatalog);
        expect(codexFileNames().sort()).toEqual(["cc-switch-model-catalog.json", "config.toml"]);
      } finally {
        chmodSync(codexHome, 0o700);
      }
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
      codexHome: join(dir, "codex"),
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
      const codexReq = "apply-codex-1";
      ws.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "provider.apply",
            reqId: codexReq,
            input: { cli: "codex", config: 'model_provider = "x"\n[model_providers.x]\nbase_url = "https://x.example"\n\n[agents]\nmax_threads = 2\n' },
          }),
        ),
      );
      await vi.waitFor(() => expect(sent.some((m) => m.reqId === codexReq)).toBe(true), { timeout: 5000 });
      expect(sent.find((m) => m.reqId === codexReq)).toMatchObject({ type: "reply", result: { cli: "codex", changed: true } });
      expect(plainToml(readFileSync(join(dir, "codex", "config.toml"), "utf8"))).toMatchObject({ model_provider: "x", agents: { max_threads: 2 } });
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
