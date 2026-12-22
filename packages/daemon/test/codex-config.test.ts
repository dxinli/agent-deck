// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigKind } from "@claude-ui/protocol";
import { ConfigError } from "../src/config.ts";
import { createCodexConfig, setMcpEnabledInConfig, setPluginEnabledInConfig, skillFrontmatter, type CodexRunResult } from "../src/codex-config.ts";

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
const setup = (responses: Record<string, unknown | ((args: string[]) => unknown)> = {}) => {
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
  const config = createCodexConfig({ codexHome, runner, onChanged: (kind, c) => changes.push({ kind, cwd: c }) });
  return { config, calls, changes, codexHome, cwd };
};
describe("Codex config dialogs", () => {
  it("lists Codex MCP servers, redacts URL credentials and adds/removes them through `codex mcp`", async () => {
    const { config, calls, changes, cwd } = setup({
      "mcp list": [
        { name: "local", enabled: true, transport: { type: "stdio", command: "npx", args: ["-y", "tool"], env: { TOKEN: "secret" } } },
        { name: "remote", enabled: false, disabled_reason: "off", transport: { type: "http", url: "https://user:pw@example.com/mcp?key=secret" } },
      ],
    });
    const listed = (await config.mcp({ type: "mcp.list", cwd }, cwd)) as { servers: { name: string; status: string; config?: { type: string; url?: string } }[] };
    expect(listed.servers).toEqual([
      { name: "local", status: "connected", scope: "user", source: "codex", config: { type: "stdio", command: "npx" } },
      { name: "remote", status: "disabled", scope: "user", source: "codex", error: "off", config: { type: "http", url: expect.not.stringContaining("secret") } },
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
    await expect(config.mcp({ type: "mcp.reconnect", cwd, name: "new" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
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
    await expect(config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "missing@b", enabled: true }, cwd)).rejects.toMatchObject({ code: "not_found" });
    rmSync(join(codexHome, "config.toml"));
    await expect(config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "sample@debug", enabled: true }, cwd)).rejects.toMatchObject({ code: "not_found" });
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

  it("lists Codex skills read-only from CODEX_HOME/skills and the project's .codex/skills", async () => {
    const { config, cwd, codexHome } = setup();
    mkdirSync(join(codexHome, "skills", "review"), { recursive: true });
    writeFileSync(join(codexHome, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\n# Review\n");
    mkdirSync(join(codexHome, "skills", ".system", "docs"), { recursive: true });
    writeFileSync(join(codexHome, "skills", ".system", "docs", "SKILL.md"), "---\nname: docs\ndescription: Read docs\n---\n");
    mkdirSync(join(cwd, ".codex", "skills", "project-skill"), { recursive: true });
    writeFileSync(join(cwd, ".codex", "skills", "project-skill", "SKILL.md"), "---\nname: project-skill\ndescription: Local\n---\n");
    const r = (await config.skills({ type: "skills.list", cwd }, cwd)) as { skills: { name: string; description: string; source: string; lockedBy?: string }[] };
    expect(r.skills.map((s) => [s.name, s.description, s.source, s.lockedBy])).toEqual([
      ["project-skill", "Local", "project", "cli"],
      ["docs", "Read docs", "system", "cli"],
      ["review", "Review code", "user", "cli"],
    ]);
    await expect(config.skills({ type: "skills.setState", cwd, name: "review", state: "off" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
    expect(skillFrontmatter("---\r\nname: \"quoted\"\r\ndescription: 'Desc'\r\n---\r\nbody")).toEqual({ name: "quoted", description: "Desc" });
  });
});
