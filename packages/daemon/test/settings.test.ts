// @module-tag user-visible
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PULL_REQUEST_TEMPLATE, PULL_REQUEST_TEMPLATE_MAX } from "@agent-deck/protocol";
import { describe, expect, it } from "vitest";
import { DEFAULTS, checkPatch, createSettings, parseSettings, sideSettings } from "../src/settings.ts";
import { defaultCliFor } from "../src/project-overrides.ts";

const file = (name = "settings.json") => join(mkdtempSync(join(tmpdir(), "settings-")), name);

describe("settings store", () => {
  it("defaults are the TUI-only shape (no SDK/OpenCode/orchestration fields)", () => {
    const d = parseSettings({});
    expect(d).toEqual(DEFAULTS);
    expect(d.git.commitMessageModel).toBe("haiku");
    expect(d.git.commitMessageInstruction).toBe("");
    expect(d.git.commitMessageFormat).toBe("off");
    expect(d.git.pullRequestTemplate).toBe(DEFAULT_PULL_REQUEST_TEMPLATE);
    expect(d.notifications.desktop).toBe(true);
    expect(d.performance.monitor).toBe(true);
    expect("orchestration" in d).toBe(false);
    expect(d.sessions).toEqual({ defaultCli: "claude" });
    expect("opencode" in d).toBe(false);
    expect("back" in d).toBe(false);
    expect("discussion" in d).toBe(false);
    expect("projects" in d && "lastUsed" in d.projects).toBe(false);
  });

  it("sessions.defaultCli defaults to claude, accepts claude or codex, and an invalid stored value falls back", () => {
    const s = createSettings();
    expect(s.get().sessions.defaultCli).toBe("claude");
    expect(s.set({ sessions: { defaultCli: "codex" } }).sessions.defaultCli).toBe("codex");
    expect(() => s.set({ sessions: { defaultCli: "gemini" as never } })).toThrow(/Default CLI must be one of claude, codex/);
    const f = file();
    writeFileSync(f, JSON.stringify({ sessions: { defaultCli: "nope", engine: "opencode" } }));
    expect(createSettings({ file: f }).get().sessions.defaultCli).toBe("claude");
  });

  it("Project cli override accepts claude or codex and is read back; invalid values are refused or dropped", () => {
    expect(checkPatch({ projects: { overrides: { local: { "/p": { cli: "codex" } } } } })).toBeUndefined();
    expect(checkPatch({ projects: { overrides: { local: { "/p": { cli: "other" } } } } })).toMatch(/Project overrides|valid/);
    const parsed = parseSettings({ projects: { overrides: { local: { "/a": { cli: "codex" }, "/b": { cli: "bad" } } } } });
    expect(parsed.projects.overrides).toEqual({ local: { "/a": { cli: "codex" } } });
    const s = createSettings();
    s.setProject("local", "/a", { cli: "codex" });
    expect(s.get().projects.overrides).toEqual({ local: { "/a": { cli: "codex" } } });
    expect(() => s.setProject("local", "/b", { cli: "bad" as never })).toThrow(/Project overrides|Default CLI|valid/);
  });

  it("workflow action CLI defaults, global overrides and Project overrides validate and persist", () => {
    const s = createSettings();
    expect(s.get().workflow).toEqual({ toTickets: "claude", implementSpec: "pi", implement: "pi" });
    expect(s.set({ workflow: { implementSpec: "claude" } }).workflow).toEqual({ toTickets: "claude", implementSpec: "claude", implement: "pi" });
    expect(() => s.set({ workflow: { toTickets: "gemini" as never } })).toThrow(/must be one of claude, codex, pi/);
    expect(() => s.set({ workflow: { grillWithDocs: "pi" } as never })).toThrow(/unknown setting workflow\.grillWithDocs/);
    expect(checkPatch({ projects: { overrides: { local: { "/p": { workflow: { implementSpec: "claude" } } } } } })).toBeUndefined();
    expect(checkPatch({ projects: { overrides: { local: { "/p": { workflow: { implementSpec: "bad" } } } } } })).toMatch(/Project overrides|valid/);
    const parsed = parseSettings({ projects: { overrides: { local: { "/a": { workflow: { toTickets: "codex", implement: "bad" } } } } } });
    expect(parsed.projects.overrides).toEqual({ local: { "/a": { workflow: { toTickets: "codex" } } } });
    s.setProject("local", "/a", { workflow: { implement: "claude" } });
    expect(s.get().projects.overrides).toEqual({ local: { "/a": { workflow: { implement: "claude" } } } });
    expect(() => s.setProject("local", "/b", { workflow: { toTickets: "bad" as never } })).toThrow(/Project overrides|valid/);
    const side = sideSettings(parseSettings({ workflow: { implement: "claude" }, projects: { overrides: { local: { "/a": { workflow: { toTickets: "codex" } } } } } }), "local");
    expect(side).toMatchObject({ workflow: { implement: "claude" }, projects: { overrides: { local: { "/a": { workflow: { toTickets: "codex" } } } } } });
  });

  it("set persists; a new store reads the same values; a patch keeps another daemon's change", () => {
    const f = file();
    const a = createSettings({ file: f });
    const b = createSettings({ file: f });
    a.set({ notifications: { desktop: false } });
    b.set({ performance: { monitor: false } });
    expect(a.get()).toMatchObject({ notifications: { desktop: false }, performance: { monitor: false } });
    expect(JSON.parse(readFileSync(f, "utf8"))).toMatchObject({ notifications: { desktop: false }, performance: { monitor: false } });
  });

  it("an invalid hand-edited field falls back to its default, the valid ones stay", () => {
    const s = createSettings({ file: file() });
    const f = file();
    writeFileSync(f, JSON.stringify({ notifications: { desktop: "yes" }, performance: { monitor: false } }));
    expect(createSettings({ file: f }).get()).toMatchObject({ notifications: { desktop: true }, performance: { monitor: false } });
    expect(s.get().notifications.desktop).toBe(true);
  });

  it("legacy two-kind fields are ignored on read, dropped on the next save, and accepted as no-ops in a patch", () => {
    const f = file();
    writeFileSync(
      f,
      JSON.stringify({
        orchestration: { enabled: true, workerCap: 9 },
        sessions: { engine: "opencode", defaultMode: "plan" },
        opencode: { path: "/tmp/opencode" },
        back: { marks: { s: [] } },
        discussion: { byOwner: {} },
        usageLimit: { autoContinue: true },
        chat: { visualize: true },
        git: { commitMessageModel: "sonnet", commitMessageWarm: true, commitMessageEngine: "opencode" },
        projects: { overrides: { local: { "/p": { account: "cli" } } }, lastUsed: { local: { "/p": { engine: "claude" } } } },
        claude: { account: "cli" },
      }),
    );
    const s = createSettings({ file: f });
    expect(s.get().git.commitMessageModel).toBe("sonnet");
    expect(s.get().projects.overrides).toEqual({ local: { "/p": { account: "cli" } } });
    expect(checkPatch({ orchestration: { enabled: false } })).toBeUndefined();
    expect(checkPatch({ git: { commitMessageWarm: true, commitMessageEngine: "opencode", commitMessageModel: "opus" } })).toBeUndefined();
    s.set({ orchestration: { enabled: true } } as never);
    s.set({ git: { commitMessageWarm: false } } as never);
    s.set({ claude: { account: "cli" } });
    const raw = JSON.parse(readFileSync(f, "utf8"));
    expect(raw.orchestration).toBeUndefined();
    expect(raw.sessions).toBeUndefined();
    expect(raw.opencode).toBeUndefined();
    expect(raw.back).toBeUndefined();
    expect(raw.git.commitMessageWarm).toBeUndefined();
    expect(raw.git.commitMessageEngine).toBeUndefined();
    expect(raw.projects.lastUsed).toBeUndefined();
  });

  it("refuses unknown sections/fields and bad values, and __proto__ keys", () => {
    expect(checkPatch({ nope: { x: 1 } })).toMatch(/unknown setting/);
    expect(checkPatch({ notifications: { desktop: "x" } })).toMatch(/must be/);
    expect(checkPatch({ git: { commitMessageModel: "" } })).toMatch(/Commit message generator model/);
    expect(checkPatch({ git: { commitMessageFormat: "conventional" } })).toBeUndefined();
    expect(checkPatch({ git: { commitMessageFormat: "bad" } })).toMatch(/Commit message format/);
    expect(checkPatch({ git: { pullRequestTemplate: "## Custom" } })).toBeUndefined();
    expect(checkPatch({ git: { pullRequestTemplate: "x".repeat(PULL_REQUEST_TEMPLATE_MAX + 1) } })).toMatch(/Pull request template/);
    expect(checkPatch({ git: { pullRequestTemplate: "a\0b" } })).toMatch(/Pull request template/);
    expect(checkPatch({ launcher: { port: 0 } })).toMatch(/Port/);
    expect(checkPatch({ nope: { x: 1 } })).toBeTruthy();
    expect(checkPatch(JSON.parse('{"__proto__":{"x":1}}'))).toBe("unknown setting __proto__");
    const s = createSettings();
    expect(() => s.set({ notifications: { desktop: "x" as never } })).toThrow();
  });

  it("git arrays, jira URL, commit instructions, history, editor, labels and app icon/name validate", () => {
    const s = createSettings();
    expect(s.set({ git: { repositoryScanIgnoredFolders: ["dist"], commitMessageInstructions: { "/p": "mine" } } }).git.commitMessageInstructions).toEqual({ "/p": "mine" });
    expect(() => s.set({ git: { scanRepositories: ["/abs"] } })).toThrow();
    expect(s.set({ jira: { url: "https://acme.atlassian.net" } }).jira.url).toBe("https://acme.atlassian.net");
    expect(() => s.set({ jira: { url: "https://user:pw@acme.atlassian.net" } })).toThrow();
    expect(() => s.set({ jira: { url: "http://acme.atlassian.net" } })).toThrow();
    expect(s.set({ jira: { url: "http://127.0.0.1:8080" } }).jira.url).toBe("http://127.0.0.1:8080");
    expect(s.set({ history: { enabled: false } }).history.enabled).toBe(false);
    expect(() => s.set({ history: { exclude: [""] } })).toThrow();
    expect(s.set({ editor: { command: "code --wait", name: "VS Code" } }).editor.name).toBe("VS Code");
    expect(() => s.set({ editor: { command: 'code "unbalanced' } })).toThrow();
    expect(s.set({ labels: { projects: { "/p": { name: "P", icon: "🚀" } } } }).labels.projects["/p"]).toEqual({ name: "P", icon: "🚀" });
    expect(() => s.set({ labels: { projects: { "/p": { name: " " } } } })).toThrow();
    expect(s.set({ app: { name: "My UI" } }).app.name).toBe("My UI");
    expect(() => s.set({ launcher: { allowBypass: true } } as never)).not.toThrow();
    expect(s.get().launcher).not.toHaveProperty("allowBypass");
  });

  it("Project overrides accept only TUI-only fields and drop old SDK fields", () => {
    expect(checkPatch({ projects: { overrides: { local: { "/p": { account: "cli" } } } } })).toBeUndefined();
    expect(checkPatch({ projects: { overrides: { local: { "/p": { commitMessage: { model: "opus", format: "conventional" } } } } } })).toBeUndefined();
    expect(checkPatch({ projects: { overrides: { local: { "/p": { commitMessage: { format: "bad" } } } } } })).toMatch(/Project overrides|valid/);
    expect(checkPatch({ projects: { overrides: { local: { "/p": { mode: "plan" } } } } })).toMatch(/unknown|valid/);
    expect(checkPatch({ projects: { overrides: { local: { "/p": { engine: "opencode" } } } } })).toMatch(/unknown|valid/);
    expect(checkPatch({ projects: { overrides: { local: { "/p": { inlineTask: { model: "haiku" } } } } } })).toMatch(/unknown|valid/);
    expect(checkPatch({ projects: { overrides: { local: { "/p": { commitMessage: { engine: "opencode" } } } } } })).toMatch(/unknown|valid/);
    const s = parseSettings({
      projects: {
        overrides: {
          local: { "/a": { mode: "plan", account: "cli" } as never, "/b": { commitMessage: { model: "opus" }, history: { enabled: false } } },
          "ssh:box": { "/a": { jira: { url: "https://jira.example.com" } } },
        },
      },
    });
    expect(s.projects.overrides).toEqual({ local: { "/a": { account: "cli" }, "/b": { commitMessage: { model: "opus" }, history: { enabled: false } } }, "ssh:box": { "/a": { jira: { url: "https://jira.example.com" } } } });
  });

  it("setProject sets one Project's entry without touching others; null removes it", () => {
    const f = file();
    const s = createSettings({ file: f });
    s.setProject("local", "/a", { account: "cli" });
    s.setProject("local", "/b", { history: { enabled: false } });
    s.setProject("ssh:box", "/a", { account: "work" });
    expect(s.get().projects.overrides).toEqual({ local: { "/a": { account: "cli" }, "/b": { history: { enabled: false } } }, "ssh:box": { "/a": { account: "work" } } });
    s.setProject("local", "/a", null);
    expect(s.get().projects.overrides).toEqual({ local: { "/b": { history: { enabled: false } } }, "ssh:box": { "/a": { account: "work" } } });
    expect(() => s.setProject("local", "/x", { account: "unknown" as never })).not.toThrow();
    expect(() => s.setProject("local", "/x", { mode: "plan" } as never)).toThrow();
  });

  it("sideSettings: a Side gets only its own overrides as local, without the Claude account; synced sections travel", () => {
    const s = parseSettings({
      notifications: { desktop: false },
      sessions: { defaultCli: "codex" },
      claude: { account: "work" },
      codex: { account: "work2" },
      launcher: { open: true },
      editor: { name: "ed" },
      projects: { overrides: { "ssh:box": { "/a": { cli: "claude", account: "work", history: { enabled: false } } }, local: { "/b": { account: "cli" } } } },
    });
    const side = sideSettings(s, "ssh:box");
    expect(side).toMatchObject({ notifications: { desktop: false }, sessions: { defaultCli: "codex" }, projects: { overrides: { local: { "/a": { cli: "claude", history: { enabled: false } } } } } });
    expect(side).not.toHaveProperty("claude");
    expect(side).not.toHaveProperty("codex");
    expect(side).not.toHaveProperty("launcher");
    expect(side).not.toHaveProperty("editor");
    expect(JSON.stringify(side)).not.toContain("account");
    expect(JSON.stringify(side)).not.toContain("local\":{\"/b\"");
    // The Side's synced settings resolve its own Project CLI override over the synced global default.
    expect(defaultCliFor(parseSettings(side), "/a")).toBe("claude");
    expect(defaultCliFor(parseSettings(side), "/other")).toBe("codex");
  });
});
