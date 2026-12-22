// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigKind } from "@claude-ui/protocol";
import { createCodexConfig, setMcpEnabledInConfig, skillFrontmatter, type CodexRunResult } from "../src/codex-config.ts";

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

  it("lists Codex plugins and marketplaces, installs/removes them, and exposes unsupported actions with a reason", async () => {
    const { config, calls, changes, cwd } = setup({
      "plugin list": {
        installed: [{ pluginId: "tool@openai-curated", name: "tool", marketplaceName: "openai-curated", version: "1.0.0", enabled: true }],
        available: [
          { pluginId: "tool@openai-curated", name: "tool", marketplaceName: "openai-curated" },
          { pluginId: "gmail@openai-curated", name: "gmail", description: "Mail", marketplaceName: "openai-curated", source: { source: "local", path: "/x" } },
        ],
      },
      "plugin marketplace list": { marketplaces: [{ name: "openai-curated", root: "/plugins" }] },
    });
    const listed = (await config.plugins({ type: "plugins.list", cwd }, cwd)) as { installed: { id: string; enabled: boolean; updatable: boolean }[]; available: { pluginId: string; official: boolean; description?: string }[]; marketplaces: { name: string; path?: string }[] };
    expect(listed.installed).toEqual([{ id: "tool@openai-curated", version: "1.0.0", scope: "user", enabled: true, updatable: false, toggleable: false }]);
    expect(listed.available).toEqual([{ pluginId: "gmail@openai-curated", name: "gmail", description: "Mail", marketplaceName: "openai-curated", official: true, installCount: 0 }]);
    expect(listed.marketplaces).toEqual([{ name: "openai-curated", source: "directory", path: "/plugins", official: true }]);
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
    expect(changes.map((c) => c.kind)).toEqual(["plugins", "plugins", "plugins", "plugins", "plugins"]);
    await expect(config.plugins({ type: "plugins.setEnabled", cwd, pluginId: "x", enabled: false }, cwd)).rejects.toMatchObject({ code: "not_supported" });
    await expect(config.plugins({ type: "plugins.update", cwd, pluginId: "x", scope: "user" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
    expect(await config.plugins({ type: "plugins.reload", cwd }, cwd)).toEqual({ reloaded: 0, failed: [], errorCount: 0 });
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
