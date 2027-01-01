// @module-tag user-visible
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectOverrides } from "@agent-deck/protocol";
import { commitMessageFormatFor, commitMessageModelFor, defaultCliFor, historySettings, jiraOriginsInUse, jiraSettings, projectOverrides, projectOverridesOfFile, workflowActionCliFor } from "../src/project-overrides.ts";
import { createLocalHistory } from "../src/local-history.ts";
import { parseSettings } from "../src/settings.ts";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "po-")));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@example.com", "-c", "user.name=a", ...args], { cwd, stdio: "pipe" });
const settings = (local: Record<string, ProjectOverrides>) => parseSettings({ projects: { overrides: { local } } });

describe("projectOverrides", () => {
  it("unset gives nothing (the global value applies), set gives the override; only this daemon's entries count, not another Side's", () => {
    expect(projectOverrides(settings({}), "/p")).toEqual({});
    expect(projectOverrides(settings({ "/p": { account: "cli" } }), "/p")).toEqual({ account: "cli" });
    expect(projectOverrides(settings({ "/p": { account: "cli" } }), "/other")).toEqual({});
    expect(projectOverrides(parseSettings({ projects: { overrides: { "ssh:box": { "/p": { account: "cli" } } } } }), "/p")).toEqual({});
  });

  it("a key named like an Object property is data, not a prototype", () => {
    expect(projectOverrides(settings({}), "__proto__")).toEqual({});
    expect(projectOverrides(parseSettings({ projects: { overrides: JSON.parse('{"__proto__":{"/p":{"account":"cli"}}}') } }), "/p")).toEqual({});
  });

  it("a folder that is not a git repository gives nothing and does not throw", () => {
    const dir = tmp();
    expect(projectOverrides(settings({ "/p": { account: "cli" } }), dir)).toEqual({});
  });

  describe.skipIf(process.platform === "win32")("Worktrees", () => {
    const repo = () => {
      const main = tmp();
      git(main, "init", "-q");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      const wt = join(tmp(), "wt");
      git(main, "worktree", "add", "-q", wt, "-b", "feature");
      return { main, wt };
    };

    it("a linked Worktree uses the values of its main checkout's Project; its own entry wins", () => {
      const { main, wt } = repo();
      expect(projectOverrides(settings({ [main]: { account: "cli", history: { enabled: false } } }), wt)).toEqual({ account: "cli", history: { enabled: false } });
      expect(projectOverrides(settings({ [main]: { account: "cli" }, [wt]: { account: "" } }), wt)).toEqual({ account: "" });
    });

    it("a Worktree of a bare repository gives nothing", () => {
      const bare = join(tmp(), "bare.git");
      const seed = tmp();
      git(seed, "init", "-q");
      git(seed, "commit", "-q", "--allow-empty", "-m", "init");
      git(seed, "clone", "-q", "--bare", seed, bare);
      const wt = join(tmp(), "wt");
      git(bare, "worktree", "add", "-q", wt, "-b", "feature");
      expect(projectOverrides(settings({ [join(bare, "..")]: { account: "cli" } }), wt)).toEqual({});
    });

    it("a file takes the override of the nearest Project above it, through a Worktree too", () => {
      const { main, wt } = repo();
      mkdirSync(join(wt, "src"));
      writeFileSync(join(wt, "src", "a.ts"), "x");
      const s = settings({ [main]: { history: { enabled: false } } });
      expect(projectOverridesOfFile(s, join(wt, "src", "a.ts"))).toEqual({ history: { enabled: false } });
      expect(projectOverridesOfFile(s, join(main, "b.ts"))).toEqual({ history: { enabled: false } });
      expect(projectOverridesOfFile(s, join(tmp(), "c.ts"))).toEqual({});
    });
  });
});

describe("defaultCliFor", () => {
  it("uses the Project cli override, then the global sessions.defaultCli, then claude; old settings and Projects default to Claude", () => {
    expect(defaultCliFor(parseSettings({}), "/p")).toBe("claude");
    expect(defaultCliFor(parseSettings({ sessions: { defaultCli: "codex" } }), "/p")).toBe("codex");
    const s = parseSettings({ sessions: { defaultCli: "codex" }, projects: { overrides: { local: { "/p": { cli: "claude" } }, "ssh:box": { "/p": { cli: "codex" } } } } });
    expect(defaultCliFor(s, "/p")).toBe("claude");
    expect(defaultCliFor(s, "/other")).toBe("codex");
    const main = tmp();
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(tmp(), "wt");
    git(main, "worktree", "add", "-q", "-b", "x", wt);
    expect(defaultCliFor(parseSettings({ sessions: { defaultCli: "claude" }, projects: { overrides: { local: { [main]: { cli: "codex" } } } } }), wt)).toBe("codex");
  });
});

describe("workflowActionCliFor", () => {
  it("resolves configurable actions from action defaults, global workflow settings and Project overrides; fixed actions keep their rule", () => {
    const defaults = parseSettings({});
    expect(workflowActionCliFor(defaults, "/p", "to-tickets")).toBe("claude");
    expect(workflowActionCliFor(defaults, "/p", "implement-spec")).toBe("pi");
    expect(workflowActionCliFor(defaults, "/p", "implement")).toBe("pi");
    expect(workflowActionCliFor(defaults, "/p", "grill-with-docs")).toBe("claude");
    expect(workflowActionCliFor(defaults, "/p", "to-spec")).toBe("session");

    const global = parseSettings({ workflow: { toTickets: "codex", implementSpec: "claude", implement: "claude" } });
    expect(workflowActionCliFor(global, "/p", "to-tickets")).toBe("codex");
    expect(workflowActionCliFor(global, "/p", "implement-spec")).toBe("claude");
    expect(workflowActionCliFor(global, "/p", "implement")).toBe("claude");

    const s = parseSettings({
      workflow: { toTickets: "codex", implementSpec: "claude", implement: "claude" },
      projects: { overrides: { local: { "/p": { workflow: { implementSpec: "codex", implement: "pi" } } }, "ssh:box": { "/p": { workflow: { toTickets: "claude" } } } } },
    });
    expect(workflowActionCliFor(s, "/p", "implement-spec")).toBe("codex");
    expect(workflowActionCliFor(s, "/p", "implement")).toBe("pi");
    expect(workflowActionCliFor(s, "/p", "to-tickets")).toBe("codex");
    expect(workflowActionCliFor(s, "/other", "implement-spec")).toBe("claude");
    // Fixed / follow-session actions ignore workflow overrides entirely.
    expect(workflowActionCliFor(s, "/p", "grill-with-docs")).toBe("claude");
    expect(workflowActionCliFor(s, "/p", "to-spec")).toBe("session");
  });

  it("a linked Worktree uses its main checkout's Project workflow override", () => {
    const main = tmp();
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(tmp(), "wt");
    git(main, "worktree", "add", "-q", "-b", "x", wt);
    const s = parseSettings({ projects: { overrides: { local: { [main]: { workflow: { implement: "claude" } } } } } });
    expect(workflowActionCliFor(s, wt, "implement")).toBe("claude");
  });
});

describe("readers", () => {
  it("commit message model: the Project's model replaces the global one, a Worktree uses its main checkout, a blank model is haiku", () => {
    const s = parseSettings({ git: { commitMessageModel: "sonnet" }, projects: { overrides: { local: { "/a": { commitMessage: { model: "opus" } }, "/b": {} } } } });
    expect(commitMessageModelFor(s, "/a")).toBe("opus");
    expect(commitMessageModelFor(s, "/b")).toBe("sonnet");
    expect(commitMessageModelFor(s, "/c")).toBe("sonnet");
    expect(commitMessageModelFor(parseSettings({ git: { commitMessageModel: "" } }), "/c")).toBe("haiku");
    const main = tmp();
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(tmp(), "wt");
    git(main, "worktree", "add", "-q", "-b", "x", wt);
    expect(commitMessageModelFor(parseSettings({ projects: { overrides: { local: { [main]: { commitMessage: { model: "opus" } } } } } }), wt)).toBe("opus");
  });

  it("commit message format: the Project override replaces the global one, a Worktree uses its main checkout, default is off", () => {
    const s = parseSettings({ git: { commitMessageFormat: "conventional" }, projects: { overrides: { local: { "/a": { commitMessage: { format: "off" } }, "/b": {} } } } });
    expect(commitMessageFormatFor(s, "/a")).toBe("off");
    expect(commitMessageFormatFor(s, "/b")).toBe("conventional");
    expect(commitMessageFormatFor(s, "/c")).toBe("conventional");
    const main = tmp();
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = join(tmp(), "wt");
    git(main, "worktree", "add", "-q", "-b", "x", wt);
    expect(commitMessageFormatFor(parseSettings({ projects: { overrides: { local: { [main]: { commitMessage: { format: "conventional" } } } } } }), wt)).toBe("conventional");
  });

  it("local history: the Project override of enabled decides per file, both ways; exclude stays global", () => {
    const off = settings({ "/a": { history: { enabled: false } } });
    expect(historySettings(off, "/a/x.ts").enabled).toBe(false);
    expect(historySettings(off, "/b/x.ts").enabled).toBe(true);
    expect(historySettings(off, "/a/x.ts").exclude).toEqual(off.history.exclude);
    const on = parseSettings({ history: { enabled: false }, projects: { overrides: { local: { "/a": { history: { enabled: true } } } } } });
    expect(historySettings(on, "/a/x.ts").enabled).toBe(true);
    expect(historySettings(on, "/b/x.ts").enabled).toBe(false);
  });

  it("local history takes no snapshot for a file of a Project that turned it off", async () => {
    const root = tmp();
    const off = join(root, "off");
    const on = join(root, "on");
    mkdirSync(off);
    mkdirSync(on);
    writeFileSync(join(off, "a.txt"), "v0");
    writeFileSync(join(on, "a.txt"), "v0");
    const s = settings({ [off]: { history: { enabled: false } } });
    const h = createLocalHistory({ dir: join(root, "history"), settings: (path) => historySettings(s, path), allowed: (p) => p });
    h.before(join(off, "a.txt"), "save");
    h.before(join(on, "a.txt"), "save");
    expect(await h.list(join(off, "a.txt"))).toHaveLength(0);
    expect(await h.list(join(on, "a.txt"))).toHaveLength(1);
  });
});

describe("Jira per Project (Hub)", () => {
  const all = (overrides: Record<string, Record<string, ProjectOverrides>>) => parseSettings({ jira: { url: "https://acme.atlassian.net", email: "ann@example.com", jql: "project = G", template: "{key}" }, projects: { overrides } });
  const global = { url: "https://acme.atlassian.net", email: "ann@example.com", jql: "project = G", template: "{key}" };

  it("each field a Project sets replaces the global one, the others stay; Side and folder pick the entry", () => {
    const s = all({ local: { "/p": { jira: { url: "https://jira.example.com", jql: "project = P" } } }, "ssh:box": { "/p": { jira: { email: "bob@example.com" } } } });
    expect(jiraSettings(s)).toEqual(global);
    expect(jiraSettings(s, { side: "local", cwd: "/p" })).toEqual({ ...global, url: "https://jira.example.com", jql: "project = P" });
    expect(jiraSettings(s, { side: "ssh:box", cwd: "/p" })).toEqual({ ...global, email: "bob@example.com" });
    expect(jiraSettings(s, { side: "local", cwd: "/other" })).toEqual(global);
    expect(jiraSettings(s, { side: "wsl:A", cwd: "/p" })).toEqual(global);
    expect(jiraSettings(s, { side: "local", cwd: "/p/.claude/worktrees/x" })).toEqual(global);
  });

  it("an empty value is no value, and property names are data", () => {
    const s = all({ local: { "/p": { jira: { url: "" as never, template: "" as never } } } });
    expect(jiraSettings(s, { side: "local", cwd: "/p" })).toEqual(global);
    expect(jiraSettings(s, { side: "__proto__", cwd: "constructor" })).toEqual(global);
    expect(jiraSettings(s, { side: "local", cwd: "__proto__" })).toEqual(global);
  });

  it("origins in use: the global URL's, those of every Project on every Side, once each; no URL = \"\"", () => {
    expect(jiraOriginsInUse(all({}))).toEqual(["https://acme.atlassian.net"]);
    const s = all({ local: { "/a": { jira: { url: "https://jira.example.com/path" } }, "/b": { jira: { url: "https://jira.example.com" } }, "/c": { account: "cli" } }, "ssh:box": { "/d": { jira: { url: "https://acme.atlassian.net/x" } }, "/e": { jira: { email: "e@example.com" } } } });
    expect(jiraOriginsInUse(s).sort()).toEqual(["https://acme.atlassian.net", "https://jira.example.com"]);
    expect(jiraOriginsInUse(parseSettings({ projects: { overrides: { local: { "/a": { jira: { url: "https://jira.example.com" } } } } } }))).toEqual(["", "https://jira.example.com"]);
  });
});
