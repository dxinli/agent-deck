// @module-tag user-visible
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkillRow } from "@agent-deck/protocol";
import { ConfigError } from "../src/config.ts";
import type { McpListResult } from "@agent-deck/protocol";
import { createPiConfig, type PiRunner } from "../src/pi-config.ts";
import { piAgentDir } from "../src/pi-bin.ts";
import type { PiLoginHandle, PiLoginRunner } from "../src/pi-login.ts";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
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

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
type FakePiLoginHandle = {
  args: string[];
  cwd: string;
  submitted: string[];
  closed: number;
  resolveUrl(url: string): void;
  rejectUrl(err: Error): void;
  finish(result: { code: number; stdout: string; stderr: string }): void;
};
const fakeLogin = () => {
  const handles: FakePiLoginHandle[] = [];
  const runner: PiLoginRunner = (args, cwd) => {
    let resolveUrl!: (u: string) => void;
    let rejectUrl!: (e: Error) => void;
    let resolveDone!: (r: { code: number; stdout: string; stderr: string }) => void;
    const authUrl = new Promise<string>((res, rej) => ((resolveUrl = res), (rejectUrl = rej)));
    void authUrl.catch(() => {});
    const done = new Promise<{ code: number; stdout: string; stderr: string }>((res) => (resolveDone = res));
    let urlSettled = false;
    let doneSettled = false;
    const h: FakePiLoginHandle = {
      args,
      cwd,
      submitted: [],
      closed: 0,
      resolveUrl: (u) => {
        if (!urlSettled) (urlSettled = true), resolveUrl(u);
      },
      rejectUrl: (e) => {
        if (!urlSettled) (urlSettled = true), rejectUrl(e);
      },
      finish: (r) => {
        if (!doneSettled) (doneSettled = true), resolveDone(r);
      },
    };
    handles.push(h);
    const handle: PiLoginHandle = {
      authUrl,
      submit: (u) => h.submitted.push(u),
      done,
      close: () => {
        h.closed++;
        if (!urlSettled) (urlSettled = true), rejectUrl(new ConfigError("cli_failed", "pi mcp login exited"));
        if (!doneSettled) (doneSettled = true), resolveDone({ code: 1, stdout: "", stderr: "" });
      },
    };
    return handle;
  };
  return { handles, runner };
};

describe("Pi agent directory", () => {
  it("falls back to the OS home directory when HOME is missing or empty", () => {
    expect(piAgentDir({})).toBe(join(homedir(), ".pi", "agent"));
    expect(piAgentDir({ HOME: "" })).toBe(join(homedir(), ".pi", "agent"));
    expect(piAgentDir({ HOME: "/tmp/pi-home" })).toBe(join("/tmp/pi-home", ".pi", "agent"));
    expect(piAgentDir({ HOME: "/tmp/pi-home", PI_CODING_AGENT_DIR: " /tmp/pi-agent " })).toBe("/tmp/pi-agent");
  });
});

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
      scopes: [
        { value: "user", description: "All projects, in Pi's agent mcp.json" },
        { value: "project", description: "This project only, in .pi/mcp.json" },
      ],
      scopeNotes: {
        project: "Pi ignores this project's MCP servers until you trust the project in Pi. Trust it in Pi itself; agent-deck does not approve project trust.",
      },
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
    await cfg.mcp({ type: "mcp.remove", cwd, name: "remote", scope: "user" }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "remove", "remote"]);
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
    expect(toggled).toMatchObject({ servers: [] });
    const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
    expect(doc.mcpServers.filesystem).toMatchObject({ command: "npx", enabled: false });

    await cfg.mcp({ type: "mcp.clearAuth", cwd, name: "sentry" }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "logout", "sentry"]);
  });

  it("rejects local and unknown scopes for add, remove and toggle without running pi or writing files", async () => {
    const { agentDir, cwd, calls, changes, cfg } = setup();
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { filesystem: { command: "npx" } } }));
    const config = { transport: "http" as const, url: "https://example.com/mcp", headers: [] };
    for (const bad of ["local", "global"]) {
      await expect(cfg.mcp({ type: "mcp.add", cwd, name: "x", scope: bad as never, config }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
      await expect(cfg.mcp({ type: "mcp.remove", cwd, name: "filesystem", scope: bad as never }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
      await expect(cfg.mcp({ type: "mcp.toggle", cwd, name: "filesystem", enabled: false, scope: bad as never }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
    }
    expect(calls).toEqual([]);
    expect(changes).toEqual([]);
    expect(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"))).toEqual({ mcpServers: { filesystem: { command: "npx" } } });
    expect(existsSync(join(agentDir, "trust.json"))).toBe(false);
  });

  it("reports Pi's own error when adding or removing a server fails", async () => {
    const agentDir = tempDir("pi-cfg-agent-");
    const home = tempDir("pi-cfg-home-");
    const cwd = tempDir("pi-cfg-cwd-");
    const changes: [string, string][] = [];
    const runner: PiRunner = async (args) => ({
      code: 1,
      stdout: "",
      stderr: args[1] === "add" ? "Error: invalid MCP server config\nstack" : "Error: server not found",
    });
    const cfg = createPiConfig({ agentDir, home, runner, onChanged: (kind, cwd) => changes.push([kind, cwd]) });
    await expect(cfg.mcp({ type: "mcp.add", cwd, name: "bad", scope: "project", config: { transport: "stdio", command: "npx", args: [], env: [] } }, cwd)).rejects.toMatchObject({
      code: "cli_failed",
      message: "Error: invalid MCP server config",
    });
    await expect(cfg.mcp({ type: "mcp.remove", cwd, name: "missing", scope: "user" }, cwd)).rejects.toMatchObject({
      code: "cli_failed",
      message: "Error: server not found",
    });
    expect(changes).toEqual([]);
  });

  it("toggles only the requested scope's mcp.json and refreshes the list status", async () => {
    const agentDir = tempDir("pi-cfg-agent-");
    const home = tempDir("pi-cfg-home-");
    const cwd = tempDir("pi-cfg-cwd-");
    const globalFile = join(agentDir, "mcp.json");
    const projectFile = join(cwd, ".pi", "mcp.json");
    writeFileSync(globalFile, JSON.stringify({ mcpServers: { shared: { command: "npx" }, onlyuser: { command: "node" } }, other: true }));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(projectFile, JSON.stringify({ mcpServers: { shared: { command: "project-cmd" }, onlyproject: { url: "https://example.com/mcp" } } }));
    const calls: string[][] = [];
    const changes: [string, string][] = [];
    const runner: PiRunner = async (args) => {
      calls.push(args);
      const servers: unknown[] = [];
      for (const [scope, file] of [["user", globalFile], ["project", projectFile]] as const) {
        const doc = JSON.parse(readFileSync(file, "utf8"));
        for (const [name, raw] of Object.entries(doc.mcpServers ?? {}) as [string, Record<string, unknown>][]) {
          servers.push({ name, scope: scope === "user" ? "global" : "project", enabled: raw.enabled !== false, state: raw.enabled === false ? "disabled" : "connected" });
        }
      }
      return { code: 0, stdout: JSON.stringify({ servers }), stderr: "" };
    };
    const cfg = createPiConfig({ agentDir, home, runner, onChanged: (kind, cwd) => changes.push([kind, cwd]) });
    const listCalls = () => calls.filter((a) => a.join(" ") === "mcp list --json").length;
    const before = listCalls();
    const toggledUser = (await cfg.mcp({ type: "mcp.toggle", cwd, name: "onlyuser", enabled: false, scope: "user" }, cwd)) as McpListResult;
    expect(toggledUser.servers.find((s) => s.name === "onlyuser")).toMatchObject({ scope: "user", status: "disabled" });
    expect(listCalls()).toBe(before + 1);
    expect(JSON.parse(readFileSync(globalFile, "utf8")).other).toBe(true);
    expect(JSON.parse(readFileSync(projectFile, "utf8")).mcpServers.onlyuser).toBeUndefined();

    const toggledProject = (await cfg.mcp({ type: "mcp.toggle", cwd, name: "onlyproject", enabled: false, scope: "project" }, cwd)) as McpListResult;
    expect(toggledProject.servers.find((s) => s.name === "onlyproject")).toMatchObject({ scope: "project", status: "disabled" });
    expect(JSON.parse(readFileSync(projectFile, "utf8")).mcpServers.onlyproject).toMatchObject({ url: "https://example.com/mcp", enabled: false });
    expect(JSON.parse(readFileSync(globalFile, "utf8")).mcpServers.onlyproject).toBeUndefined();

    // The same name in both files: the requested scope picks the file.
    await cfg.mcp({ type: "mcp.toggle", cwd, name: "shared", enabled: false, scope: "user" }, cwd);
    expect(JSON.parse(readFileSync(globalFile, "utf8")).mcpServers.shared).toMatchObject({ command: "npx", enabled: false });
    expect(JSON.parse(readFileSync(projectFile, "utf8")).mcpServers.shared).toEqual({ command: "project-cmd" });
    await cfg.mcp({ type: "mcp.toggle", cwd, name: "shared", enabled: false, scope: "project" }, cwd);
    expect(JSON.parse(readFileSync(projectFile, "utf8")).mcpServers.shared).toMatchObject({ command: "project-cmd", enabled: false });

    await expect(cfg.mcp({ type: "mcp.toggle", cwd, name: "onlyuser", enabled: true, scope: "project" }, cwd)).rejects.toMatchObject({ code: "not_found" });
    expect(changes).toEqual([
      ["mcp", cwd],
      ["mcp", cwd],
      ["mcp", cwd],
      ["mcp", cwd],
    ]);
  });

  it("signs in through a held Pi login process, completes with a pasted callback and refreshes the list", async () => {
    const login = fakeLogin();
    const { agentDir, cwd, changes } = setup();
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async () => ({ code: 0, stdout: "", stderr: "" }), login: login.runner, onChanged: (kind, c) => changes.push([kind, c]) });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { remote: { url: "https://mcp.example.com/mcp" } } }));
    // Pi owns the credential store: agent-deck never writes mcp-auth.json or project trust.
    writeFileSync(join(agentDir, "mcp-auth.json"), JSON.stringify({ marker: "pi-owned" }));
    const pending = cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd) as Promise<{ authUrl?: string; requiresUserAction: boolean }>;
    await tick();
    const h = login.handles[0]!;
    expect(h.args).toEqual(["mcp", "login", "remote", "-l"]);
    expect(h.cwd).toBe(cwd);
    h.resolveUrl("https://auth.example/authorize?state=abc");
    expect(await pending).toEqual({ authUrl: "https://auth.example/authorize?state=abc", requiresUserAction: true });
    expect(changes).toEqual([]);
    const callback = cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "  http://127.0.0.1:1234/callback?code=abc&state=abc  " }, cwd);
    await tick();
    expect(h.submitted).toEqual(["http://127.0.0.1:1234/callback?code=abc&state=abc"]);
    h.finish({ code: 0, stdout: 'Signed in to MCP server "remote" (2 tools).\n', stderr: "" });
    expect(await callback).toEqual({});
    expect(changes).toEqual([["mcp", cwd]]);
    expect(h.closed).toBe(1);
    expect(readFileSync(join(agentDir, "mcp-auth.json"), "utf8")).toBe(JSON.stringify({ marker: "pi-owned" }));
    expect(existsSync(join(agentDir, "trust.json"))).toBe(false);
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("uses the user scope without -l and cancels a waiting sign-in on mcp.cancelAuth", async () => {
    const login = fakeLogin();
    const { agentDir, cwd } = setup();
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async () => ({ code: 0, stdout: "", stderr: "" }), login: login.runner, onChanged: () => {} });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { remote: { url: "https://mcp.example.com/mcp" } } }));
    const pending = cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    expect(h.args).toEqual(["mcp", "login", "remote"]);
    await expect(cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("already waiting") });
    expect(login.handles).toHaveLength(1);
    h.resolveUrl("https://auth.example/authorize?state=1");
    await pending;
    await cfg.mcp({ type: "mcp.cancelAuth", cwd, name: "remote" }, cwd);
    expect(h.closed).toBe(1);
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
    await expect(cfg.mcp({ type: "mcp.cancelAuth", cwd, name: "remote" }, cwd)).resolves.toEqual({});
  });

  it("cancels a sign-in still starting before the authorization URL arrives", async () => {
    const login = fakeLogin();
    const { agentDir, cwd } = setup();
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async () => ({ code: 0, stdout: "", stderr: "" }), login: login.runner, onChanged: () => {} });
    const pending = cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    await cfg.mcp({ type: "mcp.cancelAuth", cwd, name: "remote" }, cwd);
    await expect(pending).rejects.toMatchObject({ code: "cancelled", message: "Sign-in cancelled" });
    expect(h.closed).toBe(1);
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("terminates a waiting login on flow timeout and clears its flow state", async () => {
    const login = fakeLogin();
    const { agentDir, cwd } = setup();
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async () => ({ code: 0, stdout: "", stderr: "" }), login: login.runner, flowTimeoutMs: 15, onChanged: () => {} });
    const pending = cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    h.resolveUrl("https://auth.example/authorize?state=1");
    await pending;
    await new Promise((r) => setTimeout(r, 60));
    expect(h.closed).toBe(1);
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });
  });

  it("reports login failures, unknown servers and missing CLI without leaving a flow, and never logs callback URLs or tokens", async () => {
    const login = fakeLogin();
    const { agentDir, cwd, changes } = setup();
    const logged: string[] = [];
    for (const k of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, k).mockImplementation((...args) => void logged.push(args.join(" ")));
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async () => ({ code: 0, stdout: "", stderr: "" }), login: login.runner, onChanged: (kind, c) => changes.push([kind, c]) });

    const failed = cfg.mcp({ type: "mcp.authenticate", cwd, name: "unknown" }, cwd);
    await tick();
    const h0 = login.handles[0]!;
    h0.rejectUrl(new ConfigError("cli_failed", 'No MCP server named "unknown". Configured: none. token=SECRET'));
    await expect(failed).rejects.toMatchObject({ code: "cli_failed", message: expect.not.stringContaining("SECRET") });
    expect(h0.closed).toBe(1);
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "unknown", callbackUrl: "http://localhost/cb" }, cwd)).rejects.toMatchObject({ code: "not_found" });

    const pending = cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[1]!;
    h.resolveUrl("https://auth.example/authorize?state=abc");
    await pending;
    const callbackUrl = "http://127.0.0.1:4321/callback?code=TOP_SECRET&state=abc";
    const rejected = cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl }, cwd);
    await tick();
    expect(h.submitted).toEqual([callbackUrl]);
    h.finish({ code: 1, stdout: "", stderr: `Error: Invalid OAuth callback URL ${callbackUrl}\n` });
    const err = (await rejected.catch((e: unknown) => e)) as Error;
    expect(err).toMatchObject({ code: "cli_failed" });
    expect(err.message).not.toContain("TOP_SECRET");
    expect(err.message).not.toContain(callbackUrl);
    expect(h.closed).toBe(1);
    expect(changes).toEqual([]);
    expect(logged.join("\n")).not.toContain("TOP_SECRET");
    expect(logged.join("\n")).not.toContain(callbackUrl);
    await expect(cfg.mcp({ type: "mcp.oauthCallback", cwd, name: "remote", callbackUrl }, cwd)).rejects.toMatchObject({ code: "not_found" });

    const missing = createPiConfig({
      agentDir,
      home: join(agentDir, "home"),
      runner: async () => ({ code: 0, stdout: "", stderr: "" }),
      login: () => {
        throw new ConfigError("cli_missing", "the Pi CLI (pi) is not installed or not on PATH");
      },
      onChanged: () => {},
    });
    await expect(missing.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd)).rejects.toMatchObject({ code: "cli_missing" });
  });

  it("signs out with pi mcp logout in the server's scope, drops a waiting login and refreshes", async () => {
    const login = fakeLogin();
    const { agentDir, cwd, calls, changes } = setup();
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { remote: { url: "https://mcp.example.com/mcp" } } }));
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async (args) => (calls.push(args), { code: 0, stdout: "", stderr: "" }), login: login.runner, onChanged: (kind, c) => changes.push([kind, c]) });
    const pending = cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote" }, cwd);
    await tick();
    const h = login.handles[0]!;
    h.resolveUrl("https://auth.example/authorize?state=1");
    await pending;
    await cfg.mcp({ type: "mcp.clearAuth", cwd, name: "remote" }, cwd);
    expect(h.closed).toBe(1);
    expect(calls.at(-1)).toEqual(["mcp", "logout", "remote", "-l"]);
    expect(changes.at(-1)).toEqual(["mcp", cwd]);
    await cfg.mcp({ type: "mcp.clearAuth", cwd, name: "remote", scope: "project" }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "logout", "remote", "-l"]);
    await cfg.mcp({ type: "mcp.clearAuth", cwd, name: "userone", scope: "user" }, cwd);
    expect(calls.at(-1)).toEqual(["mcp", "logout", "userone"]);
    await expect(cfg.mcp({ type: "mcp.clearAuth", cwd, name: "remote", scope: "local" as never }, cwd)).rejects.toMatchObject({ code: "bad_request" });
  });

  it("rejects local/unknown scopes on authenticate and clearAuth without starting a login", async () => {
    const login = fakeLogin();
    const { agentDir, cwd, calls } = setup();
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner: async (args) => (calls.push(args), { code: 0, stdout: "", stderr: "" }), login: login.runner, onChanged: () => {} });
    for (const bad of ["local", "global"]) {
      await expect(cfg.mcp({ type: "mcp.authenticate", cwd, name: "remote", scope: bad as never }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
      await expect(cfg.mcp({ type: "mcp.clearAuth", cwd, name: "remote", scope: bad as never }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
    }
    expect(login.handles).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reconnect performs a fresh pi mcp list read with no stale state", async () => {
    const login = fakeLogin();
    const { agentDir, cwd, calls } = setup();
    let reads = 0;
    const runner: PiRunner = async (args) => {
      calls.push(args);
      reads++;
      const state = reads === 1 ? "needs-auth" : "connected";
      return { code: 0, stdout: JSON.stringify({ servers: [{ name: "remote", scope: "global", enabled: true, state, tools: ["read"] }] }), stderr: "" };
    };
    const cfg = createPiConfig({ agentDir, home: join(agentDir, "home"), runner, login: login.runner, onChanged: () => {} });
    const first = (await cfg.mcp({ type: "mcp.list", cwd }, cwd)) as McpListResult;
    expect(first.servers[0]?.status).toBe("needs-auth");
    const reconnected = (await cfg.mcp({ type: "mcp.reconnect", cwd, name: "remote" }, cwd)) as McpListResult;
    expect(reconnected.servers[0]?.status).toBe("connected");
    expect(calls.at(-1)).toEqual(["mcp", "list", "--json"]);
    expect(reads).toBe(2);
  });

  it("leaves Pi project trust untouched when writing or toggling project-scope servers", async () => {
    const { agentDir, cwd, cfg } = setup();
    const trustFile = join(agentDir, "trust.json");
    const trust = JSON.stringify({ projects: { [cwd]: { trustedAt: 1 } } });
    writeFileSync(trustFile, trust);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { p: { command: "npx" } } }));
    await cfg.mcp({ type: "mcp.add", cwd, name: "new", scope: "project", config: { transport: "stdio", command: "npx", args: [], env: [] } }, cwd);
    await cfg.mcp({ type: "mcp.toggle", cwd, name: "p", enabled: false, scope: "project" }, cwd);
    expect(readFileSync(trustFile, "utf8")).toBe(trust);
    expect(JSON.parse(readFileSync(join(cwd, ".pi", "mcp.json"), "utf8")).mcpServers.p).toMatchObject({ enabled: false });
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
      scopes: [
        { value: "user", description: "All projects, in Pi's agent settings.json" },
        { value: "project", description: "This project only, in .pi/settings.json" },
      ],
      scopeNotes: {
        project: "Pi ignores this project's packages and package settings until you trust the project in Pi. Trust it in Pi itself; agent-deck does not approve project trust.",
      },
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

  it("rejects local and unknown package scopes before running pi or writing, while omitted uninstall scope keeps the legacy scope lookup", async () => {
    const { agentDir, cwd, calls, changes, cfg } = setup();
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@example/user-pack"] }));
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["./project-pack"] }));
    for (const bad of ["local", "global"]) {
      await expect(cfg.plugins({ type: "plugins.install", cwd, pluginId: "npm:@example/other", scope: bad as never }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
      await expect(cfg.plugins({ type: "plugins.uninstall", cwd, pluginId: "./project-pack", scope: bad as never }, cwd)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("user or project") });
    }
    expect(calls).toEqual([]);
    expect(changes).toEqual([]);
    expect(existsSync(join(agentDir, "trust.json"))).toBe(false);
    // Older clients may omit uninstall scope: the project entry still removes with -l, a user entry without it.
    await cfg.plugins({ type: "plugins.uninstall", cwd, pluginId: "./project-pack" } as never, cwd);
    expect(calls.at(-1)).toEqual(["remove", "./project-pack", "-l"]);
    await cfg.plugins({ type: "plugins.uninstall", cwd, pluginId: "npm:@example/user-pack" } as never, cwd);
    expect(calls.at(-1)).toEqual(["remove", "npm:@example/user-pack"]);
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
    writeFileSync(join(npmPkg, "package.json"), JSON.stringify({ name: "skill-pack", pi: { skills: ["./skills/npmskill/SKILL.md"], prompts: ["./custom-prompts"] } }));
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

  it("discovers bundled skills and prompts from npm, git and local packages using manifest globs, exclusions and conventional folders", async () => {
    const { agentDir, cwd, cfg } = setup();
    const write = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const writePkg = (dir: string, pkg: Record<string, unknown>) => write(join(dir, "package.json"), JSON.stringify(pkg));

    const npmPkg = join(agentDir, "npm", "node_modules", "@example", "skill-pack");
    writePkg(npmPkg, {
      name: "skill-pack",
      pi: {
        skills: ["./resources/skills/*/SKILL.md", "!./resources/skills/skip/SKILL.md", "./extra-skills", "./standalone/notes.md"],
        prompts: ["./resources/prompts/*.md", "!./resources/prompts/draft.md", "./extra-prompts/**/*.md"],
      },
    });
    write(join(npmPkg, "resources", "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\nBody");
    write(join(npmPkg, "resources", "skills", "skip", "SKILL.md"), "---\nname: skip\ndescription: Skip skill\n---\nBody");
    write(join(npmPkg, "extra-skills", "extra", "SKILL.md"), "---\ndescription: Extra skill\n---\nBody");
    write(join(npmPkg, "standalone", "notes.md"), "---\nname: notes\ndescription: Notes skill\n---\nBody");
    write(join(npmPkg, "skills", "conventional", "SKILL.md"), "---\nname: conventional\ndescription: Ignored conventional skill\n---\nBody");
    write(join(npmPkg, "resources", "prompts", "review.md"), "---\ndescription: Review prompt\n---\nReview it");
    write(join(npmPkg, "resources", "prompts", "draft.md"), "---\ndescription: Draft prompt\n---\nDraft");
    write(join(npmPkg, "extra-prompts", "nested", "deep.md"), "---\ndescription: Deep prompt\n---\nDeep");
    write(join(npmPkg, "prompts", "conventional.md"), "Ignored conventional prompt");

    const gitPkg = join(agentDir, "git", "github.com", "example", "git-pack");
    writePkg(gitPkg, { name: "git-pack" });
    write(join(gitPkg, "skills", "gitskill", "SKILL.md"), "---\nname: gitskill\ndescription: Git skill\n---\nBody");
    write(join(gitPkg, "prompts", "gitprompt.md"), "Git prompt body");
    write(join(gitPkg, "prompts", "nested", "nestedprompt.md"), "Nested git prompt");

    const localPkg = join(cwd, ".pi", "local-pack");
    writePkg(localPkg, { name: "local-pack", pi: { skills: ["./skills/local-one/SKILL.md"], prompts: [] } });
    write(join(localPkg, "skills", "local-one", "SKILL.md"), "---\nname: local-one\ndescription: Local skill\n---\nBody");
    write(join(localPkg, "skills", "unused", "SKILL.md"), "---\nname: unused\ndescription: Unused skill\n---\nBody");
    write(join(localPkg, "prompts", "ignored.md"), "Ignored prompt");

    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@example/skill-pack", "git:github.com/example/git-pack"] }));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["./local-pack"] }));

    const r = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    expect(r.skills.map((s) => [s.name, s.kind, s.source, s.lockedBy, s.state, s.advertised, s.description])).toEqual([
      ["local-one", "skill", "project", "cli", "on", true, "Local skill"],
      ["alpha", "skill", "user", "cli", "on", true, "Alpha skill"],
      ["deep", "prompt", "user", "cli", "on", true, "Deep prompt"],
      ["extra", "skill", "user", "cli", "on", true, "Extra skill"],
      ["gitprompt", "prompt", "user", "cli", "on", true, "Git prompt body"],
      ["gitskill", "skill", "user", "cli", "on", true, "Git skill"],
      ["nestedprompt", "prompt", "user", "cli", "on", true, "Nested git prompt"],
      ["notes", "skill", "user", "cli", "on", true, "Notes skill"],
      ["review", "prompt", "user", "cli", "on", true, "Review prompt"],
    ]);
    expect(r.skills.find((s) => s.name === "alpha")?.displayName).toBe("alpha");
  });

  it("skips malformed package resources, invalid entries and unreadable packages without failing the list", async () => {
    const { agentDir, cwd, cfg } = setup();
    const write = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const messy = join(agentDir, "npm", "node_modules", "@example", "messy-pack");
    write(
      join(messy, "package.json"),
      JSON.stringify({
        name: "messy-pack",
        pi: {
          skills: ["./skills/good-skill/SKILL.md", "../escape/SKILL.md", "", 42, null, "./skills/no-desc/SKILL.md", "./missing/SKILL.md"],
          prompts: ["./prompts/valid-prompt.md", "./prompts/empty.md", "./prompts/binary.md", "./missing.md", 7],
        },
      }),
    );
    write(join(messy, "skills", "good-skill", "SKILL.md"), "---\nname: good-skill\ndescription: Valid skill\n---\nBody");
    write(join(messy, "skills", "no-desc", "SKILL.md"), "---\nname: no-desc\n---\nBody");
    write(join(messy, "prompts", "valid-prompt.md"), "---\ndescription: Valid prompt\n---\nBody");
    write(join(messy, "prompts", "empty.md"), "---\ndescription: Empty\n---\n   \n");
    write(join(messy, "prompts", "binary.md"), "text\0binary");
    const broken = join(agentDir, "git", "github.com", "example", "broken-pack");
    write(join(broken, "package.json"), "{not json");
    const filePkg = join(agentDir, "file-pkg");
    write(filePkg, "not a directory");
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: ["npm:@example/messy-pack", "git:github.com/example/broken-pack", "./file-pkg", "npm:missing-pack", 5, null, { source: 4 }] }),
    );
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), "{bad json");

    const r = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    expect(r.skills.map((s) => [s.name, s.kind, s.source, s.lockedBy, s.description])).toEqual([
      ["good-skill", "skill", "user", "cli", "Valid skill"],
      ["valid-prompt", "prompt", "user", "cli", "Valid prompt"],
    ]);
  });

  it("applies object-form package resource filters and ignores malformed filters", async () => {
    const { agentDir, cwd, cfg } = setup();
    const write = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const writePkg = (dir: string, pkg: Record<string, unknown>) => write(join(dir, "package.json"), JSON.stringify(pkg));

    const filterPkg = join(agentDir, "npm", "node_modules", "@example", "filter-pack");
    writePkg(filterPkg, { name: "filter-pack" });
    write(join(filterPkg, "skills", "keep-skill", "SKILL.md"), "---\nname: keep-skill\ndescription: Keep skill\n---\nBody");
    write(join(filterPkg, "skills", "skip-skill", "SKILL.md"), "---\nname: skip-skill\ndescription: Skip skill\n---\nBody");
    write(join(filterPkg, "prompts", "keep-prompt.md"), "Keep prompt");
    write(join(filterPkg, "prompts", "drop.md"), "Drop prompt");

    const noPrompts = join(agentDir, "npm", "node_modules", "@example", "no-prompts");
    writePkg(noPrompts, { name: "no-prompts" });
    write(join(noPrompts, "skills", "no-prompt-skill", "SKILL.md"), "---\nname: no-prompt-skill\ndescription: Only skill\n---\nBody");
    write(join(noPrompts, "prompts", "hidden.md"), "Hidden prompt");

    const messyFilter = join(agentDir, "npm", "node_modules", "@example", "messy-filter");
    writePkg(messyFilter, { name: "messy-filter" });
    write(join(messyFilter, "skills", "messy-skill", "SKILL.md"), "---\nname: messy-skill\ndescription: Messy skill\n---\nBody");
    write(join(messyFilter, "prompts", "messy-prompt.md"), "Messy prompt");

    const deltaPkg = join(cwd, ".pi", "delta-pack");
    writePkg(deltaPkg, { name: "delta-pack" });
    write(join(deltaPkg, "skills", "delta-skill", "SKILL.md"), "---\nname: delta-skill\ndescription: Delta skill\n---\nBody");

    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          { source: "npm:@example/filter-pack", skills: ["./skills/*/SKILL.md", "!./skills/skip-skill/SKILL.md"], prompts: ["!./prompts/drop.md"] },
          { source: "npm:@example/no-prompts", prompts: [] },
          { source: "npm:@example/messy-filter", skills: "oops", prompts: [1] },
        ],
      }),
    );
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: "./delta-pack", autoload: false }] }));

    const r = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    expect(r.skills.map((s) => [s.name, s.kind, s.source])).toEqual([
      ["keep-prompt", "prompt", "user"],
      ["keep-skill", "skill", "user"],
      ["messy-prompt", "prompt", "user"],
      ["messy-skill", "skill", "user"],
      ["no-prompt-skill", "skill", "user"],
    ]);
  });

  it("resolves project autoload deltas against the matching user package identity, removing disabled rows and enabling overridden ones", async () => {
    const { agentDir, cwd, cfg } = setup();
    const write = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const writePkg = (dir: string, pkg: Record<string, unknown>) => write(join(dir, "package.json"), JSON.stringify(pkg));

    // Same npm package identity, user entry narrows skills away, project delta re-enables one and disables another.
    const base = join(agentDir, "npm", "node_modules", "@example", "base-pack");
    writePkg(base, { name: "base-pack" });
    write(join(base, "skills", "base-keep", "SKILL.md"), "---\nname: base-keep\ndescription: Keep skill\n---\nBody");
    write(join(base, "skills", "base-drop", "SKILL.md"), "---\nname: base-drop\ndescription: Drop skill\n---\nBody");
    write(join(base, "prompts", "base-prompt.md"), "Base prompt");
    // Equivalent git sources (https vs git: shorthand) must match as the same package identity for a delta.
    const gitPack = join(agentDir, "git", "github.com", "example", "delta-pack");
    writePkg(gitPack, { name: "delta-pack" });
    write(join(gitPack, "skills", "delta-keep", "SKILL.md"), "---\nname: delta-keep\ndescription: Kept git skill\n---\nBody");
    write(join(gitPack, "skills", "delta-drop", "SKILL.md"), "---\nname: delta-drop\ndescription: Dropped git skill\n---\nBody");

    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          { source: "npm:@example/base-pack@1.0.0", skills: [] },
          "https://github.com/example/delta-pack",
        ],
      }),
    );
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({
        packages: [
          { source: "npm:@example/base-pack@2.0.0", autoload: false, skills: ["+skills/base-keep", "!base-drop"], prompts: [] },
          { source: "git:github.com/example/delta-pack", autoload: false, skills: ["!delta-drop"] },
        ],
      }),
    );

    const r = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    expect(r.skills.map((s) => [s.name, s.kind, s.source])).toEqual([
      ["base-keep", "skill", "project"],
      ["base-prompt", "prompt", "user"],
      ["delta-keep", "skill", "user"],
    ]);
  });

  it("matches Pi's conventional-folder fallback and object-form filter semantics with manifest resource fields", async () => {
    const { agentDir, cwd, cfg } = setup();
    const write = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const writePkg = (dir: string, pkg: Record<string, unknown>) => write(join(dir, "package.json"), JSON.stringify(pkg));

    // Any declared resource field is explicit: conventional skills/ and prompts/ are not auto-discovered for other types.
    const explicit = join(agentDir, "npm", "node_modules", "@example", "explicit-pack");
    writePkg(explicit, { name: "explicit-pack", pi: { prompts: ["./declared-prompts/*.md"] } });
    write(join(explicit, "declared-prompts", "declared.md"), "Declared prompt");
    write(join(explicit, "skills", "hidden", "SKILL.md"), "---\nname: hidden\ndescription: Hidden skill\n---\nBody");
    write(join(explicit, "prompts", "hidden.md"), "Hidden prompt");
    // A pi object with only metadata still uses conventional folders.
    const metadata = join(agentDir, "npm", "node_modules", "@example", "metadata-pack");
    writePkg(metadata, { name: "metadata-pack", pi: { changelogPath: "CHANGELOG.md" } });
    write(join(metadata, "skills", "conv", "SKILL.md"), "---\nname: conv\ndescription: Conventional skill\n---\nBody");
    // Object filter for one type falls back to conventional markers per Pi's collectManifestFiles.
    const filtered = join(agentDir, "npm", "node_modules", "@example", "filtered-pack");
    writePkg(filtered, { name: "filtered-pack", pi: { prompts: [] } });
    write(join(filtered, "prompts", "one.md"), "Filtered one");
    write(join(filtered, "prompts", "two.md"), "Filtered two");
    // Without a filter pattern, an explicit empty manifest array disables that type.
    const disabled = join(agentDir, "npm", "node_modules", "@example", "disabled-pack");
    writePkg(disabled, { name: "disabled-pack", pi: { prompts: [] } });
    write(join(disabled, "skills", "kept", "SKILL.md"), "---\nname: kept\ndescription: Kept skill\n---\nBody");
    write(join(disabled, "prompts", "gone.md"), "Disabled prompt");

    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          "npm:@example/explicit-pack",
          "npm:@example/metadata-pack",
          { source: "npm:@example/filtered-pack", prompts: ["./prompts/*.md"] },
          { source: "npm:@example/disabled-pack" },
        ],
      }),
    );
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [] }));

    const r = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    expect(r.skills.map((s) => [s.name, s.kind, s.source])).toEqual([
      ["conv", "skill", "user"],
      ["declared", "prompt", "user"],
      ["kept", "skill", "user"],
      ["one", "prompt", "user"],
      ["two", "prompt", "user"],
    ]);
  });

  it("keeps package resource listing deterministic, deduped and read-only", async () => {
    const { agentDir, cwd, cfg } = setup();
    const write = (file: string, text: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const writePkg = (dir: string, pkg: Record<string, unknown>) => write(join(dir, "package.json"), JSON.stringify(pkg));
    const userPkg = join(agentDir, "npm", "node_modules", "@example", "shared-pack");
    writePkg(userPkg, { name: "shared-pack" });
    write(join(userPkg, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: User alpha\n---\nBody");
    write(join(userPkg, "skills", "shared", "SKILL.md"), "---\nname: shared\ndescription: From user package\n---\nBody");
    const projectPkg = join(cwd, ".pi", "project-pack");
    writePkg(projectPkg, { name: "project-pack" });
    write(join(projectPkg, "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: Project beta\n---\nBody");
    write(join(projectPkg, "skills", "shared", "SKILL.md"), "---\nname: shared\ndescription: From project package\n---\nBody");
    write(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@example/shared-pack", "npm:@example/not-installed"] }));
    write(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["./project-pack"] }));

    const snapshot = (dir: string): string[] => {
      const out: string[] = [];
      const visit = (current: string) => {
        for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const full = join(current, entry.name);
          if (entry.isDirectory()) {
            out.push(`d:${full}`);
            visit(full);
          } else if (entry.isFile()) {
            out.push(`f:${full}:${statSync(full).mode}:${readFileSync(full, "utf8")}`);
          }
        }
      };
      visit(dir);
      return out;
    };
    const before = [snapshot(agentDir), snapshot(cwd)];
    const first = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    const second = (await cfg.skills({ type: "skills.list", cwd }, cwd)) as { skills: SkillRow[] };
    expect(second).toEqual(first);
    expect(first.skills.map((s) => [s.name, s.source, s.description])).toEqual([
      ["beta", "project", "Project beta"],
      ["alpha", "user", "User alpha"],
      ["shared", "user", "From user package"],
    ]);
    expect([snapshot(agentDir), snapshot(cwd)]).toEqual(before);
    expect(existsSync(join(agentDir, "npm", "node_modules", "@example", "not-installed"))).toBe(false);
  });
});