// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigKind } from "@agent-deck/protocol";
import { ConfigError } from "../src/config.ts";
import { createCodexConfig, setMcpEnabledInConfig, setPluginEnabledInConfig, skillFrontmatter, upsertPluginEnabledInConfig, type CodexRunResult } from "../src/codex-config.ts";
import { codexLoginAuthUrl, type CodexLoginRunner } from "../src/codex-login.ts";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Call = { args: string[]; cwd: string; timeoutMs?: number };
const setup = (responses: Record<string, unknown | ((args: string[]) => unknown)> = {}, extra: { login?: CodexLoginRunner } = {}) => {
  const calls: Call[] = [];
  const changes: { kind: ConfigKind; cwd: string }[] = [];
  const codexHome = temp("codex-home-");
  const cwd = temp("codex-cwd-");
  const runner = async (args: string[], runCwd: string, timeoutMs?: number): Promise<CodexRunResult> => {
    calls.push({ args, cwd: runCwd, timeoutMs });
    const key = args.slice(0, 3).join(" ");
    const hit = responses[args.slice(0, 2).join(" ") === "mcp list" ? "mcp list" : args.slice(0, 3).join(" ") === "plugin marketplace list" ? "plugin marketplace list" : args.slice(0, 2).join(" ") === "plugin list" ? "plugin list" : key];
    const v = typeof hit === "function" ? (hit as (a: string[]) => unknown)(args) : hit;
    if (v === undefined) return { code: 0, stdout: "{}", stderr: "" };
    if (v && typeof v === "object" && "code" in (v as object)) return v as CodexRunResult;
    return { code: 0, stdout: JSON.stringify(v), stderr: "" };
  };
  const config = createCodexConfig({ codexHome, runner, ...(extra.login && { login: extra.login }), onChanged: (kind, c) => changes.push({ kind, cwd: c }) });
  return { config, calls, changes, codexHome, cwd };
};

type FakeLoginHandle = {
  args: string[];
  cwd: string;
  submitted: string[];
  closed: number;
  resolveUrl(url: string): void;
  rejectUrl(err: Error): void;
  finish(result: CodexRunResult): void;
};
const fakeLogin = () => {
  const handles: FakeLoginHandle[] = [];
  const runner: CodexLoginRunner = (args, cwd) => {
    let resolveUrl!: (u: string) => void;
    let rejectUrl!: (e: Error) => void;
    let resolveDone!: (r: CodexRunResult) => void;
    const authUrl = new Promise<string>((res, rej) => ((resolveUrl = res), (rejectUrl = rej)));
    const done = new Promise<CodexRunResult>((res) => (resolveDone = res));
    let settled = false;
    const h: FakeLoginHandle = {
      args,
      cwd,
      submitted: [],
      closed: 0,
      resolveUrl: (u) => {
        if (!settled) (settled = true), resolveUrl(u);
      },
      rejectUrl: (e) => {
        if (!settled) (settled = true), rejectUrl(e);
      },
      finish: (r) => resolveDone(r),
    };
    handles.push(h);
    return { authUrl, submit: (u: string) => h.submitted.push(u), done, close: () => h.closed++ };
  };
  return { runner, handles };
};
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
describe("Codex config dialogs", () => {
  it("lists Codex MCP servers, redacts URL credentials and adds/removes them through `codex mcp`", async () => {
    const { config, calls, changes, cwd } = setup({
      "mcp list": [
        { name: "local", enabled: true, transport: { type: "stdio", command: "npx", args: ["-y", "tool"], env: { TOKEN: "secret" } }, auth_status: "unsupported" },
        { name: "remote", enabled: false, disabled_reason: "off", transport: { type: "http", url: "https://user:pw@example.com/mcp?key=secret" }, auth_status: "unsupported" },
        { name: "oauth", enabled: true, transport: { type: "streamable_http", url: "https://mcp.example.com/mcp" }, auth_status: "not_logged_in" },
        { name: "signed-in", enabled: true, transport: { type: "streamable_http", url: "https://mcp.example.com/mcp" }, auth_status: "o_auth" },
      ],
    });
    const listed = (await config.mcp({ type: "mcp.list", cwd }, cwd)) as { servers: { name: string; status: string; config?: { type: string; url?: string } }[]; fixedScope?: string };
    expect(listed.fixedScope).toBe("user");
    expect(listed.servers).toEqual([
      { name: "local", status: "connected", scope: "user", source: "codex", config: { type: "stdio", command: "npx" } },
      { name: "remote", status: "disabled", scope: "user", source: "codex", error: "off", config: { type: "http", url: expect.not.stringContaining("secret") } },
      { name: "oauth", status: "needs-auth", scope: "user", source: "codex", config: { type: "http", url: "https://mcp.example.com/mcp" } },
      { name: "signed-in", status: "connected", scope: "user", source: "codex", config: { type: "http", url: "https://mcp.example.com/mcp" } },
    ]);
    expect(JSON.stringify(listed)).not.toContain("TOKEN");
    await config.mcp({ type: "mcp.add", cwd, name: "new", scope: "user", config: { transport: "stdio", command: "node", args: ["server.js"], env: ["A=1"] } }, cwd);
    expect(calls.at(-1)!.args).toEqual(["mcp", "add", "--env", "A=1", "new", "--", "node", "server.js"]);
    await config.mcp({ type: "mcp.add", cwd, name: "web", scope: "local", config: { transport: "http", url: "https://example.com/mcp", headers: [] } }, cwd);
    expect(calls.at(-1)!.args).toEqual(["mcp", "add", "web", "--url", "https://example.com/mcp"]);
    await expect(config.mcp({ type: "mcp.add", cwd, name: "bad", scope: "user", config: { transport: "sse", url: "https://example.com/sse", headers: [] } }, cwd)).rejects.toMatchObject({ code: "not_supported" });
    await config.mcp({ type: "mcp.remove", cwd, name: "new", scope: "user" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["mcp", "remove", "new"]);
    expect(changes).toEqual([
      { kind: "mcp", cwd },
      { kind: "mcp", cwd },
      { kind: "mcp", cwd },
    ]);
    const reconnected = (await config.mcp({ type: "mcp.reconnect", cwd, name: "new" }, cwd)) as { servers: { name: string }[]; fixedScope?: string };
    expect(calls.at(-1)!.args).toEqual(["mcp", "list", "--json"]);
    expect(reconnected.servers.map((s) => s.name)).toEqual(["local", "remote", "oauth", "signed-in"]);
    expect(reconnected.fixedScope).toBe("user");
  });

  it("signs out of a Codex MCP server with mcp logout, reports CLI failures and refreshes on success", async () => {
    const { config, calls, changes, cwd } = setup({ "mcp logout bad": { code: 1, stderr: "Error: failed to delete OAuth credentials\n" } });
    await expect(config.mcp({ type: "mcp.clearAuth", cwd, name: "bad" }, cwd)).rejects.toMatchObject({ code: "cli_failed", message: "Error: failed to delete OAuth credentials" });
    expect(calls.at(-1)!.args).toEqual(["mcp", "logout", "bad"]);
    expect(changes).toEqual([]);
    await config.mcp({ type: "mcp.clearAuth", cwd, name: "remote" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["mcp", "logout", "remote"]);
    expect(changes).toEqual([{ kind: "mcp", cwd }]);
  });

  it("toggles an MCP server by editing enabled in its config.toml table and keeps the rest untouched", async () => {
    const { config, codexHome, cwd, changes } = setup({ "mcp list": [] });
    writeFileSync(
      join(codexHome, "config.toml"),
      '# comment\nmodel = "x"\n\n[mcp_servers.demo]\ncommand = "node"\nargs = ["server.js"]\n\n[mcp_servers.demo.env]\nA = "1"\n\n[other]\ncommand = "keep"\n',
    );
    await config.mcp({ type: "mcp.toggle", cwd, name: "demo", enabled: false }, cwd);
    const off = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(off).toContain('[mcp_servers.demo]\nenabled = false\ncommand = "node"');
    expect(off).toContain('[other]\ncommand = "keep"');
    expect(off).toContain("[mcp_servers.demo.env]\nA = \"1\"");
    await config.mcp({ type: "mcp.toggle", cwd, name: "demo", enabled: true }, cwd);
    const on = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(on).toContain('[mcp_servers.demo]\nenabled = true\ncommand = "node"');
    expect(on.match(/enabled =/g)).toHaveLength(1);
    expect(changes.map((c) => c.kind)).toEqual(["mcp", "mcp"]);
    expect(setMcpEnabledInConfig("[mcp_servers.a]\ncommand = \"x\"\n", "missing", true)).toBeUndefined();
    await expect(config.mcp({ type: "mcp.toggle", cwd, name: "missing", enabled: true }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("signs in to a Codex MCP server through the held `mcp login --no-browser` process and pasted callback", async () => {
    const login = fakeLogin();
    const { config, calls, changes, cwd } = setup({}, { login: login.runner });
    const pending = config.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd) as Promise<{ authUrl?: string; requiresUserAction: boolean }>;
    await tick();
    const h = login.handles[0]!;
    expect(h.args).toEqual(["mcp", "login", "--no-browser", "remote"]);
    expect(h.cwd).toBe(cwd);
    h.resolveUrl("https://auth.example/authorize?state=abc");
    expect(await pending).toEqual({ authUrl: "https://auth.example/authorize?state=abc", requiresUserAction: true });
    expect(changes).toEqual([]);
    const callback = config.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "  http://127.0.0.1:1234/callback?code=abc&state=abc  " }, cwd);
    await tick();
    expect(h.submitted).toEqual(["http://127.0.0.1:1234/callback?code=abc&state=abc"]);
    h.finish({ code: 0, stdout: "Successfully logged in to MCP server 'remote'.\n", stderr: "" });
    expect(await callback).toEqual({});
    expect(changes).toEqual([{ kind: "mcp", cwd }]);
    expect(calls).toEqual([]);
    await expect(config.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("cancels a waiting Codex sign-in through mcp.cancelAuth and clears its flow", async () => {
    const login = fakeLogin();
    const { config, cwd, changes } = setup({}, { login: login.runner });
    const pending = config.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    h.resolveUrl("https://auth.example/authorize?state=abc");
    await pending;
    await expect(config.mcp({ type: "mcp.cancelAuth", cwd, name: "remote" }, cwd)).resolves.toEqual({});
    expect(h.closed).toBe(1);
    await expect(config.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
    await expect(config.mcp({ type: "mcp.cancelAuth", cwd, name: "remote" }, cwd)).resolves.toEqual({});
    expect(changes).toEqual([]);
  });

  it("reports a Codex login failure instead of leaving a waiting sign-in behind", async () => {
    const login = fakeLogin();
    const { config, cwd, changes } = setup({}, { login: login.runner });
    const pending = config.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    h.rejectUrl(new ConfigError("cli_failed", "Error: No MCP server named 'remote' found in configuration."));
    await expect(pending).rejects.toMatchObject({ code: "cli_failed", message: "Error: No MCP server named 'remote' found in configuration." });
    expect(h.closed).toBe(1);
    expect(changes).toEqual([]);
    await expect(config.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("reports a rejected callback and clears the waiting Codex login", async () => {
    const login = fakeLogin();
    const { config, cwd, changes } = setup({}, { login: login.runner });
    const pending = config.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    h.resolveUrl("https://auth.example/authorize?state=abc");
    await pending;
    const callback = config.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "not-a-url" }, cwd);
    await tick();
    expect(h.submitted).toEqual(["not-a-url"]);
    h.finish({ code: 1, stdout: "", stderr: "Error: Invalid OAuth callback URL\n\nCaused by:\n    relative URL without a base\n" });
    await expect(callback).rejects.toMatchObject({ code: "cli_failed", message: "Error: Invalid OAuth callback URL" });
    expect(changes).toEqual([]);
    expect(h.closed).toBe(1);
    await expect(config.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("reads the authorization URL from `codex mcp login --no-browser` output", () => {
    const out =
      "Authorize the MCP server by opening this URL in your browser:\nhttps://auth.example.com/authorize?response_type=code&state=1&redirect_uri=http%3A%2F%2F127.0.0.1%3A4%2Fcb\n\nAfter signing in, copy the full URL from your browser's address bar.\n";
    expect(codexLoginAuthUrl(out)).toBe("https://auth.example.com/authorize?response_type=code&state=1&redirect_uri=http%3A%2F%2F127.0.0.1%3A4%2Fcb");
    // A chunk that ends in the middle of the URL line must wait for the rest, not return a truncated URL.
    expect(codexLoginAuthUrl(out.slice(0, out.indexOf("&redirect_uri")), false)).toBeUndefined();
    expect(codexLoginAuthUrl(out.slice(0, out.indexOf("&redirect_uri")), true)).toBe("https://auth.example.com/authorize?response_type=code&state=1");
    expect(codexLoginAuthUrl("WARNING: proceeding, even though we could not create PATH aliases\n")).toBeUndefined();
  });

  it("toggles a Codex plugin by editing enabled in its config.toml table and keeps the rest untouched", async () => {
    const { config, codexHome, cwd, changes } = setup();
    writeFileSync(
      join(codexHome, "config.toml"),
      '# comment\nmodel = "x"\n\n[marketplaces.debug]\nsource_type = "local"\nsource = "/m"\n\n[plugins."sample@debug"]\nversion = "1.0.0"\nenabled = true\n\n[plugins."other@debug"]\nenabled = false\n\n[other]\nkeep = 1\n',
    );
    const r = await config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "sample@debug", enabled: false }, cwd);
    expect(r).toEqual({ reload: { reloaded: 0, failed: [], errorCount: 0 } });
    const off = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(off).toContain('[plugins."sample@debug"]\nversion = "1.0.0"\nenabled = false');
    expect(off).toContain('[plugins."other@debug"]\nenabled = false');
    expect(off).toContain("[other]\nkeep = 1");
    await config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "sample@debug", enabled: true }, cwd);
    const on = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(on).toContain('[plugins."sample@debug"]\nversion = "1.0.0"\nenabled = true');
    expect(on.match(/\[plugins\."sample@debug"\]/g)).toHaveLength(1);
    expect(changes.map((c) => c.kind)).toEqual(["plugins", "plugins"]);
    expect(setPluginEnabledInConfig('[plugins."a@b"]\nversion = "1"\n\n[other]\nx = 1\n', "a@b", false)).toBe('[plugins."a@b"]\nenabled = false\nversion = "1"\n\n[other]\nx = 1\n');
    expect(setPluginEnabledInConfig('[plugins."a@b"]\nenabled = true\n', "missing@b", true)).toBeUndefined();
    expect(upsertPluginEnabledInConfig('# comment\nmodel = "x"\n\n[other]\nkeep = 1\n', "new@b", true)).toBe('# comment\nmodel = "x"\n\n[other]\nkeep = 1\n\n[plugins."new@b"]\nenabled = true\n');
    await expect(config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "missing@b", enabled: true }, cwd)).rejects.toMatchObject({ code: "not_found" });
    rmSync(join(codexHome, "config.toml"));
    await expect(config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "sample@debug", enabled: true }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("enables or disables an installed Codex plugin whose config.toml table is absent by inserting the table", async () => {
    const { config, codexHome, cwd, changes } = setup({
      "plugin list": { installed: [{ pluginId: "sample@debug", name: "sample", marketplaceName: "debug", version: "1.0.0", installed: true, enabled: true }] },
    });
    writeFileSync(join(codexHome, "config.toml"), '# keep me\nmodel = "x"\n\n[marketplaces.debug]\nsource_type = "local"\nsource = "/m"\n');
    await config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "sample@debug", enabled: false }, cwd);
    const off = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(off).toBe('# keep me\nmodel = "x"\n\n[marketplaces.debug]\nsource_type = "local"\nsource = "/m"\n\n[plugins."sample@debug"]\nenabled = false\n');
    await config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "sample@debug", enabled: true }, cwd);
    const on = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(on).toContain('[plugins."sample@debug"]\nenabled = true');
    expect(on.match(/\[plugins\."sample@debug"\]/g)).toHaveLength(1);
    expect(changes.map((c) => c.kind)).toEqual(["plugins", "plugins"]);
    await expect(config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "other@debug", enabled: true }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists Codex plugins with toggleable rows, updatable Git marketplaces and a fixed user scope, and installs/removes/updates them", async () => {
    const { config, calls, changes, cwd } = setup({
      "plugin list": {
        installed: [
          { pluginId: "tool@gitmkt", name: "tool", marketplaceName: "gitmkt", version: "1.0.0", installed: true, enabled: true, marketplaceSource: { sourceType: "git", source: "https://user:secret@example.com/mkt.git" } },
          { pluginId: "sample@debug", name: "sample", marketplaceName: "debug", version: "1.0.0", installed: true, enabled: false, marketplaceSource: { sourceType: "local", source: "/x" } },
        ],
        available: [
          { pluginId: "tool@gitmkt", name: "tool", marketplaceName: "gitmkt" },
          { pluginId: "gmail@openai-curated", name: "gmail", description: "Mail", marketplaceName: "openai-curated", source: { source: "local", path: "/x" } },
        ],
      },
      "plugin marketplace list": {
        marketplaces: [
          { name: "gitmkt", root: "/plugins/gitmkt", marketplaceSource: { sourceType: "git", source: "https://user:secret@example.com/mkt.git?token=abc" } },
          { name: "openai-curated", root: "/plugins" },
          { name: "debug", path: "/local/debug", marketplaceSource: { sourceType: "local", source: "/local/debug" } },
        ],
      },
    });
    const listed = (await config.plugins({ type: "plugins.list", cwd }, cwd)) as {
      installed: { id: string; enabled: boolean; updatable: boolean; toggleable?: boolean }[];
      available: { pluginId: string; official: boolean; description?: string }[];
      marketplaces: { name: string; source: string; path?: string; url?: string }[];
      fixedScope?: string;
    };
    expect(listed.fixedScope).toBe("user");
    expect(listed.installed).toEqual([
      { id: "tool@gitmkt", version: "1.0.0", scope: "user", enabled: true, updatable: true, toggleable: true },
      { id: "sample@debug", version: "1.0.0", scope: "user", enabled: false, updatable: false, toggleable: true },
    ]);
    expect(listed.available).toEqual([{ pluginId: "gmail@openai-curated", name: "gmail", description: "Mail", marketplaceName: "openai-curated", official: true, installCount: 0 }]);
    expect(listed.marketplaces).toEqual([
      { name: "gitmkt", source: "git", url: "https://example.com/mkt.git?token=***", official: false },
      { name: "openai-curated", source: "directory", path: "/plugins", official: true },
      { name: "debug", source: "directory", path: "/local/debug", official: false },
    ]);
    await config.plugins({ type: "plugins.install", cwd, pluginId: "gmail@openai-curated", scope: "user" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["plugin", "add", "gmail@openai-curated"]);
    await config.plugins({ type: "plugins.uninstall", cwd, pluginId: "gmail@openai-curated", scope: "user" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["plugin", "remove", "gmail@openai-curated"]);
    await config.plugins({ type: "marketplace.add", cwd, source: "owner/repo" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["plugin", "marketplace", "add", "owner/repo"]);
    await config.plugins({ type: "marketplace.update", cwd, name: "openai-curated" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["plugin", "marketplace", "upgrade", "openai-curated"]);
    await config.plugins({ type: "marketplace.remove", cwd, name: "debug" }, cwd);
    expect(calls.at(-1)!.args).toEqual(["plugin", "marketplace", "remove", "debug"]);
    expect(await config.plugins({ type: "plugins.update", cwd, pluginId: "tool@gitmkt", scope: "user" }, cwd)).toEqual({ outcome: "ok", marketplace: "gitmkt" });
    expect(calls.at(-1)!.args).toEqual(["plugin", "marketplace", "upgrade", "gitmkt"]);
    expect(calls.at(-1)!.timeoutMs).toBe(5 * 60_000);
    expect(changes.map((c) => c.kind)).toEqual(["plugins", "plugins", "plugins", "plugins", "plugins", "plugins"]);
    expect(await config.plugins({ type: "plugins.reload", cwd }, cwd)).toEqual({ reloaded: 0, failed: [], errorCount: 0 });
  });

  it("reports Codex plugin update timeouts, network errors and CLI failures without changing anything", async () => {
    const other = setup({ "plugin marketplace upgrade": { code: 1, stdout: "", stderr: "Error: marketplace `debug` is not configured as a Git marketplace\n" } });
    expect(await other.config.plugins({ type: "plugins.update", cwd: other.cwd, pluginId: "sample@debug", scope: "user" }, other.cwd)).toEqual({
      outcome: "failed",
      kind: "other",
      message: "marketplace `debug` is not configured as a Git marketplace",
    });
    await expect(other.config.plugins({ type: "plugins.update", cwd: other.cwd, pluginId: "sample", scope: "user" }, other.cwd)).rejects.toMatchObject({ code: "bad_request" });
    const net = setup({ "plugin marketplace upgrade": { code: 1, stdout: "", stderr: "fatal: unable to access 'https://example.com/m.git/': Could not resolve host: example.com\n" } });
    expect(await net.config.plugins({ type: "plugins.update", cwd: net.cwd, pluginId: "sample@gitmkt", scope: "user" }, net.cwd)).toEqual({
      outcome: "failed",
      kind: "network",
      message: "fatal: unable to access 'https://example.com/m.git/': Could not resolve host: example.com",
    });
    const timeout = setup({
      "plugin marketplace upgrade": () => {
        throw new ConfigError("cli_timeout", "Codex CLI timed out after 300s");
      },
    });
    expect(await timeout.config.plugins({ type: "plugins.update", cwd: timeout.cwd, pluginId: "sample@gitmkt", scope: "user" }, timeout.cwd)).toEqual({
      outcome: "failed",
      kind: "timeout",
      message: "Codex CLI timed out after 300s",
    });
    // The real runner rejects a non-zero exit as execFile's "Command failed: …" error; the CLI's own error line becomes the result.
    const exec = setup({
      "plugin marketplace upgrade": () => {
        throw new ConfigError("cli_failed", "Command failed: codex plugin marketplace upgrade debug\nError: marketplace `debug` is not configured as a Git marketplace\n");
      },
    });
    expect(await exec.config.plugins({ type: "plugins.update", cwd: exec.cwd, pluginId: "sample@debug", scope: "user" }, exec.cwd)).toEqual({
      outcome: "failed",
      kind: "other",
      message: "marketplace `debug` is not configured as a Git marketplace",
    });
    expect(other.changes).toEqual([]);
    expect(net.changes).toEqual([]);
    expect(timeout.changes).toEqual([]);
    expect(exec.changes).toEqual([]);
  });

  it("lists Codex skills, plugin skills and custom prompts read-only from fixture directories and skips malformed prompt files", async () => {
    const { config, cwd, codexHome, calls } = setup();
    mkdirSync(join(codexHome, "skills", "review"), { recursive: true });
    writeFileSync(join(codexHome, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\n# Review\n");
    mkdirSync(join(codexHome, "skills", ".system", "docs"), { recursive: true });
    writeFileSync(join(codexHome, "skills", ".system", "docs", "SKILL.md"), "---\nname: docs\ndescription: Read docs\n---\n");
    mkdirSync(join(cwd, ".codex", "skills", "project-skill"), { recursive: true });
    writeFileSync(join(cwd, ".codex", "skills", "project-skill", "SKILL.md"), "---\nname: project-skill\ndescription: Local\n---\n");
    mkdirSync(join(codexHome, "plugins", "cache", "openai-curated", "tool", "1.0.0", "skills", "helper"), { recursive: true });
    writeFileSync(join(codexHome, "plugins", "cache", "openai-curated", "tool", "1.0.0", "skills", "helper", "SKILL.md"), "---\nname: helper\ndescription: Plugin helper\n---\n");
    mkdirSync(join(codexHome, "prompts"), { recursive: true });
    writeFileSync(join(codexHome, "prompts", "ship.md"), "---\ndescription: Ship a change\n---\nShip it.\n");
    writeFileSync(join(codexHome, "prompts", "broken.md"), "---\ndescription: unclosed\nShip it.\n");
    writeFileSync(join(codexHome, "prompts", "empty.md"), "");
    writeFileSync(join(codexHome, "prompts", "binary.md"), "\u0000\u0001");
    writeFileSync(join(codexHome, "prompts", "notes.txt"), "not a prompt");
    mkdirSync(join(codexHome, "prompts", "folder.md"), { recursive: true });
    mkdirSync(join(cwd, ".codex", "prompts"), { recursive: true });
    writeFileSync(join(cwd, ".codex", "prompts", "deploy.md"), "---\ndescription: Deploy app\n---\nDeploy it.\n");
    const r = (await config.skills({ type: "skills.list", cwd }, cwd)) as { skills: { name: string; displayName: string; description: string; source: string; lockedBy?: string; advertised: boolean; kind?: string; tokens?: number }[] };
    expect(r.skills.map((s) => [s.name, s.description, s.source, s.lockedBy, s.kind])).toEqual([
      ["helper", "Plugin helper", "plugin", "cli", "skill"],
      ["deploy", "Deploy app", "project", "cli", "prompt"],
      ["project-skill", "Local", "project", "cli", "skill"],
      ["docs", "Read docs", "system", "cli", "skill"],
      ["review", "Review code", "user", "cli", "skill"],
      ["ship", "Ship a change", "user", "cli", "prompt"],
    ]);
    expect(r.skills.every((s) => s.advertised && s.lockedBy === "cli" && s.tokens === undefined && s.displayName === s.name)).toBe(true);
    expect(calls).toEqual([]);
    await expect(config.skills({ type: "skills.setState", cwd, name: "review", state: "off" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
    expect(skillFrontmatter("---\r\nname: \"quoted\"\r\ndescription: 'Desc'\r\n---\r\nbody")).toEqual({ name: "quoted", description: "Desc" });
  });
});
