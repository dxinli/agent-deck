// @module-tag contract
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.ts";
import { createPiConfig, type PiRunner } from "../src/pi-config.ts";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const setup = (res: Record<string, string> = {}) => {
  const agentDir = tempDir("pi-cfg-agent-");
  const home = tempDir("pi-cfg-home-");
  const cwd = tempDir("pi-cfg-cwd-");
  const calls: string[][] = [];
  const changes: [string, string][] = [];
  const runner: PiRunner = async (args) => {
    calls.push(args);
    const key = args.slice(0, 2).join(" ");
    return { code: 0, stdout: res[key] ?? "", stderr: "" };
  };
  const cfg = createPiConfig({ agentDir, home, runner, onChanged: (kind, cwd) => changes.push([kind, cwd]) });
  return { agentDir, home, cwd, calls, changes, cfg };
};

describe("Pi config: MCP", () => {
  it("lists Pi MCP servers with scope, status, tools and config from mcp.json", async () => {
    const { agentDir, cwd, cfg } = setup({
      "mcp list": JSON.stringify({
        servers: [
          { name: "filesystem", scope: "global", enabled: true, state: "connected", tools: ["read_file", { name: "write_file" }] },
          { name: "sentry", scope: "project", enabled: true, state: "needs-auth", error: "login required" },
          { name: "off", scope: "global", enabled: false, state: "disabled" },
        ],
        errors: [],
      }),
    });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { filesystem: { command: "npx", args: ["-y", "fs"] }, off: { url: "https://user:secret@example.com/mcp" } } }));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { sentry: { url: "https://mcp.sentry.dev/mcp" } } }));
    const r = await cfg.mcp({ type: "mcp.list", cwd }, cwd);
    expect(r).toEqual({
      servers: [
        { name: "filesystem", status: "connected", scope: "user", source: "pi", config: { type: "stdio", command: "npx" }, tools: [{ name: "read_file" }, { name: "write_file" }] },
        { name: "sentry", status: "needs-auth", scope: "project", source: "pi", error: "login required", config: { type: "http", url: "https://mcp.sentry.dev/mcp" } },
        { name: "off", status: "disabled", scope: "user", source: "pi", config: { type: "http", url: "https://user:***@example.com/mcp" } },
      ],
    });
  });

  it("adds/removes through pi mcp and toggles enabled in the defining mcp.json", async () => {
    const { agentDir, cwd, calls, changes, cfg } = setup();
    await cfg.mcp({ type: "mcp.add", cwd, name: "tools", scope: "project", config: { transport: "stdio", command: "echo", args: ["hi"], env: ["KEY=value"] } }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "add", "tools", "-l", "--env", "KEY=value", "--", "echo", "hi"]);
    await cfg.mcp({ type: "mcp.add", cwd, name: "remote", scope: "user", config: { transport: "http", url: "https://example.com/mcp", headers: ["Authorization: Bearer x", "X=1"] } }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "add", "remote", "--header", "Authorization=Bearer x", "--header", "X=1", "--url", "https://example.com/mcp"]);
    await expect(cfg.mcp({ type: "mcp.add", cwd, name: "sse", scope: "user", config: { transport: "sse", url: "https://example.com/sse", headers: [] } }, cwd)).rejects.toMatchObject({ code: "not_supported" });

    await cfg.mcp({ type: "mcp.remove", cwd, name: "tools", scope: "project" }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "remove", "tools", "-l"]);
    expect(changes.some(([k]) => k === "mcp")).toBe(true);

    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { filesystem: { command: "npx" } } }));
    calls.length = 0;
    // Toggle re-reads the list; stub its JSON output.
    const listOut = JSON.stringify({ servers: [] });
    // The runner in this setup returns "" for mcp list; provide a custom one inline.
    const cfg2 = createPiConfig({
      agentDir,
      home: join(agentDir, "home"),
      onChanged: () => {},
      runner: async (args) => (args[0] === "mcp" && args[1] === "list" ? { code: 0, stdout: listOut, stderr: "" } : { code: 0, stdout: "", stderr: "" }),
    });
    const toggled = await cfg2.mcp({ type: "mcp.toggle", cwd, name: "filesystem", enabled: false }, cwd);
    expect(toggled).toEqual({ servers: [] });
    const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
    expect(doc.mcpServers.filesystem).toMatchObject({ command: "npx", enabled: false });

    await cfg.mcp({ type: "mcp.clearAuth", cwd, name: "sentry" }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "logout", "sentry"]);
    await expect(cfg.mcp({ type: "mcp.authenticate", cwd, name: "sentry" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "sentry", callbackUrl: "http://x" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
  });
});

describe("Pi config: packages and skills", () => {
  it("lists user and project packages, installs/removes/updates them through pi", async () => {
    const { agentDir, cwd, calls, cfg } = setup();
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@example/pi-tools@1.0.0"] }));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["./local-pkg"], extensions: [] }));
    const list = await cfg.plugins({ type: "plugins.list", cwd }, cwd);
    expect(list).toEqual({
      installed: [
        { id: "npm:@example/pi-tools@1.0.0", scope: "user", enabled: true, updatable: true, toggleable: false },
        { id: "./local-pkg", scope: "project", enabled: true, updatable: false, toggleable: false },
      ],
      available: [],
      marketplaces: [],
      sourceInstall: true,
      marketplacesSupported: false,
    });
    await cfg.plugins({ type: "plugins.install", cwd, pluginId: "npm:@example/other", scope: "project" }, cwd);
    expect(calls.at(-1)).toEqual(["install", "npm:@example/other", "-l"]);
    await cfg.plugins({ type: "plugins.uninstall", cwd, pluginId: "./local-pkg", scope: "project" }, cwd);
    expect(calls.at(-1)).toEqual(["remove", "./local-pkg", "-l"]);
    await cfg.plugins({ type: "plugins.update", cwd, pluginId: "npm:@example/pi-tools@1.0.0", scope: "user" }, cwd);
    expect(calls.at(-1)).toEqual(["update", "--extension", "npm:@example/pi-tools@1.0.0"]);
    await expect(cfg.plugins({ type: "plugins.setEnabled", cwd, pluginId: "npm:@example/pi-tools@1.0.0", enabled: false }, cwd)).rejects.toBeInstanceOf(ConfigError);
    await expect(cfg.plugins({ type: "marketplace.list", cwd }, cwd)).resolves.toEqual({ marketplaces: [] });
    await expect(cfg.plugins({ type: "marketplace.add", cwd, source: "x", scope: "user" } as never, cwd)).rejects.toMatchObject({ code: "not_supported" });
  });

  it("enriches installed Pi packages with readable metadata and degrades gracefully for unreadable manifests", async () => {
    const { agentDir, cwd, cfg } = setup();
    const userNpm = join(agentDir, "npm", "node_modules", "@example", "pi-tools");
    mkdirSync(userNpm, { recursive: true });
    writeFileSync(join(userNpm, "package.json"), JSON.stringify({ name: "pi-tools", version: "1.2.3", description: "Tools for Pi" }));
    const projectLocal = join(cwd, ".pi", "local-pkg");
    mkdirSync(projectLocal, { recursive: true });
    writeFileSync(join(projectLocal, "package.json"), JSON.stringify({ name: "local-pkg", version: "0.1.0", description: "Local package" }));
    const brokenLocal = join(cwd, ".pi", "broken-pkg");
    mkdirSync(brokenLocal, { recursive: true });
    writeFileSync(join(brokenLocal, "package.json"), "{not json");
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@example/pi-tools@1.2.3", "npm:@example/missing"] }));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "./local-pkg" }, "./broken-pkg"] }));

    const list = (await cfg.plugins({ type: "plugins.list", cwd }, cwd)) as {
      installed: Record<string, unknown>[];
      marketplacesSupported?: boolean;
      sourceInstall?: boolean;
    };
    expect(list.marketplacesSupported).toBe(false);
    expect(list.sourceInstall).toBe(true);
    expect(list.installed).toEqual([
      { id: "npm:@example/pi-tools@1.2.3", name: "pi-tools", version: "1.2.3", description: "Tools for Pi", scope: "user", enabled: true, updatable: true, toggleable: false },
      { id: "npm:@example/missing", scope: "user", enabled: true, updatable: true, toggleable: false },
      { id: "./local-pkg", name: "local-pkg", version: "0.1.0", description: "Local package", scope: "project", enabled: true, updatable: false, toggleable: false },
      { id: "./broken-pkg", scope: "project", enabled: true, updatable: false, toggleable: false },
    ]);
  });

  it("lists Pi skills and prompt templates read-only from Pi discovery locations", async () => {
    const { agentDir, home, cwd, cfg } = setup();
    mkdirSync(join(agentDir, "skills", "review"), { recursive: true });
    writeFileSync(join(agentDir, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\n# Review");
    mkdirSync(join(agentDir, "prompts"), { recursive: true });
    writeFileSync(join(agentDir, "prompts", "commit.md"), "---\ndescription: Write a commit\n---\nDo it");
    mkdirSync(join(cwd, ".pi", "skills", "local"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "skills", "local", "SKILL.md"), "---\nname: local\ndescription: Local skill\n---\nBody");
    mkdirSync(join(cwd, ".pi", "prompts"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "prompts", "ship.md"), "Ship it");
    mkdirSync(join(cwd, ".agents", "skills", "shared"), { recursive: true });
    writeFileSync(join(cwd, ".agents", "skills", "shared", "SKILL.md"), "---\nname: shared\ndescription: Shared skill\n---\nBody");
    mkdirSync(join(home, ".agents", "skills", "useragent"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", "useragent", "SKILL.md"), "---\nname: useragent\ndescription: User agent skill\n---\nBody");
    // A local Pi package declared in user settings contributes its conventional skills/ and prompts/ folders.
    const pkg = join(agentDir, "local-pkg");
    mkdirSync(join(pkg, "skills", "packskill"), { recursive: true });
    writeFileSync(join(pkg, "skills", "packskill", "SKILL.md"), "---\nname: packskill\ndescription: From a package\n---\nBody");
    mkdirSync(join(pkg, "prompts"), { recursive: true });
    writeFileSync(join(pkg, "prompts", "packprompt.md"), "Do the thing");
    // npm and git packages installed by Pi contribute their bundled skills and prompts through the same resolution.
    const npmPkg = join(agentDir, "npm", "node_modules", "@example", "skill-pack");
    mkdirSync(join(npmPkg, "skills", "npmskill"), { recursive: true });
    writeFileSync(join(npmPkg, "skills", "npmskill", "SKILL.md"), "---\nname: npmskill\ndescription: From an npm package\n---\nBody");
    mkdirSync(join(npmPkg, "custom-prompts"), { recursive: true });
    writeFileSync(join(npmPkg, "custom-prompts", "npmprompt.md"), "Do the npm thing");
    writeFileSync(join(npmPkg, "package.json"), JSON.stringify({ name: "skill-pack", pi: { prompts: ["./custom-prompts"] } }));
    const gitPkg = join(agentDir, "git", "github.com", "example", "git-pack");
    mkdirSync(join(gitPkg, "skills", "gitskill"), { recursive: true });
    writeFileSync(join(gitPkg, "skills", "gitskill", "SKILL.md"), "---\nname: gitskill\ndescription: From a git package\n---\nBody");
    writeFileSync(join(gitPkg, "package.json"), JSON.stringify({ name: "git-pack" }));
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["./local-pkg", "npm:@example/skill-pack", "git:github.com/example/git-pack@v1"], skills: ["!ignored"] }),
    );

    const r = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: { name: string; kind?: string; source: string; lockedBy?: string; description: string }[] };
    expect(r.skills.map((s) => [s.name, s.kind, s.source, s.lockedBy])).toEqual(
      expect.arrayContaining([
        ["review", "skill", "user", "cli"],
        ["commit", "prompt", "user", "cli"],
        ["local", "skill", "project", "cli"],
        ["ship", "prompt", "project", "cli"],
        ["shared", "skill", "project", "cli"],
        ["useragent", "skill", "user", "cli"],
        ["packskill", "skill", "user", "cli"],
        ["packprompt", "prompt", "user", "cli"],
        ["npmskill", "skill", "user", "cli"],
        ["npmprompt", "prompt", "user", "cli"],
        ["gitskill", "skill", "user", "cli"],
      ]),
    );
    expect(r.skills.find((s) => s.name === "commit")?.description).toBe("Write a commit");
    expect(r.skills.find((s) => s.name === "ship")?.description).toBe("Ship it");
    await expect(cfg.skills({ type: "skills.setState", cwd, name: "review", state: "off" }, cwd)).rejects.toMatchObject({ code: "not_supported" });
  });
});