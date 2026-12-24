// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "@agent-deck/protocol";
import { createSettingsArea, type SettingsAreaContext } from "../src/area-settings.ts";
import { ConfigError } from "../src/config.ts";
import type { Respond } from "../src/dispatch.ts";
import { createSecrets } from "../src/secrets.ts";
import { createSettings } from "../src/settings.ts";

// The settings area with a fake context: no port, no socket, no config dir.
const setup = (sameHost: boolean) => {
  const appSettings = createSettings();
  const secrets = createSecrets();
  const sent: ServerMessage[] = [];
  const ctx: SettingsAreaContext = {
    appSettings,
    secrets,
    jira: {} as never,
    settingsReply: (settings = appSettings.get()) => ({ settings, claudeAccounts: secrets.claudeAccounts(), codexAccounts: secrets.codexAccounts() }),
    broadcastSettings: (settings = appSettings.get()) => void sent.push({ type: "settings_changed", settings, claudeAccounts: secrets.claudeAccounts(), codexAccounts: secrets.codexAccounts() } as ServerMessage),
    testAccount: vi.fn(),
    testCodexAccount: vi.fn(),
    applyAccountToken: vi.fn(),
    perfMon: { setEnabled: vi.fn() } as never,
    syncRunning: vi.fn(),
    addons: undefined,
    updater: undefined,
    focused: new Map(),
    covered: new Map(),
    opts: { keepAwake: undefined, push: undefined, shortcut: undefined },
  };
  const area = createSettingsArea(ctx, { ws: {} as never, sameHost, fromHub: false });
  /** The reply or error a handler gives, in the shape of dispatch.ts. */
  const call = async (type: keyof typeof area.handlers, msg: object) => {
    let out: ServerMessage | undefined;
    const r: Respond = { reply: (result) => (out = { type: "reply", reqId: "1", result }), fail: (code, message) => (out = { type: "error", reqId: "1", code, message }) };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return out as ServerMessage;
  };
  return { ctx, call, sent };
};

describe("settings area", () => {
  it("an editor command from a browser on another machine is refused and not saved", async () => {
    const { ctx, call } = setup(false);
    expect(await call("settings.set", { patch: { editor: { command: "evil" } } })).toMatchObject({ type: "error", code: "not_local" });
    expect(ctx.appSettings.get().editor.command).toBe("");
  });

  it("picking an unknown Claude account is refused and keeps the current account", async () => {
    const { ctx, call } = setup(true);
    expect(await call("settings.set", { patch: { claude: { account: "nope" } } })).toMatchObject({ type: "error", code: "bad_settings" });
    expect(ctx.appSettings.get().claude.account).toBe("");
  });

  it("removing the active Claude account falls back to the default login", async () => {
    const { ctx, call, sent } = setup(true);
    await call("claude.account.add", { name: "work", token: "sk-ant-oat01-abc" });
    const id = ctx.secrets.claudeAccounts()[0]!.id;
    await call("settings.set", { patch: { claude: { account: id } } });
    expect(ctx.appSettings.get().claude.account).toBe(id);
    sent.length = 0;
    const reply = await call("claude.account.remove", { id });
    expect(reply).toMatchObject({ type: "reply", result: { settings: { claude: { account: "" } }, claudeAccounts: [] } });
    expect(ctx.applyAccountToken).toHaveBeenCalled();
    expect(sent.some((m) => m.type === "settings_changed")).toBe(true);
  });

  it("Codex API key accounts: add, pick globally or per Project, and removing one falls back to Default", async () => {
    const { ctx, call, sent } = setup(true);
    await call("codex.account.add", { name: "Personal", token: "sk-codex-abc" });
    const id = ctx.secrets.codexAccounts()[0]!.id;
    expect(ctx.secrets.codexToken(id)).toBe("sk-codex-abc");
    expect(await call("settings.set", { patch: { codex: { account: id } } })).toMatchObject({ type: "reply" });
    expect(ctx.appSettings.get().codex.account).toBe(id);
    expect(await call("settings.project", { side: "local", cwd: "/a", overrides: { account: id } })).toMatchObject({ type: "reply" });
    expect(ctx.appSettings.get().projects.overrides.local).toEqual({ "/a": { account: id } });
    sent.length = 0;
    expect(await call("codex.account.remove", { id })).toMatchObject({ type: "reply", result: { settings: { codex: { account: "" } } } });
    expect(ctx.appSettings.get().projects.overrides).toEqual({});
    expect(ctx.secrets.codexAccounts()).toEqual([]);
    expect(sent.some((m) => m.type === "settings_changed")).toBe(true);
  });

  it("Codex account Test checks the saved key without changing the active account, overrides or broadcasting", async () => {
    const { ctx, call, sent } = setup(true);
    await call("codex.account.add", { name: "Work", token: "sk-codex-abc" });
    const id = ctx.secrets.codexAccounts()[0]!.id;
    await call("settings.set", { patch: { codex: { account: id } } });
    await call("settings.project", { side: "local", cwd: "/a", overrides: { account: id } });
    sent.length = 0;
    const settingsBefore = JSON.stringify(ctx.appSettings.get());
    const accountsBefore = JSON.stringify(ctx.secrets.codexAccounts());
    vi.mocked(ctx.testCodexAccount).mockResolvedValue({ ok: true });
    expect(await call("codex.account.test", { id })).toEqual({ type: "reply", reqId: "1", result: {} });
    expect(ctx.testCodexAccount).toHaveBeenCalledWith(id, "sk-codex-abc", expect.objectContaining({ CODEX_API_KEY: "sk-codex-abc" }));
    expect(JSON.stringify(ctx.appSettings.get())).toBe(settingsBefore);
    expect(JSON.stringify(ctx.secrets.codexAccounts())).toBe(accountsBefore);
    expect(sent).toEqual([]);
  });

  it("Codex account Test reports the CLI refusal or failure, masks its key and maps a missing CLI", async () => {
    const { ctx, call, sent } = setup(true);
    await call("codex.account.add", { name: "Work", token: "sk-codex-secret-123" });
    const id = ctx.secrets.codexAccounts()[0]!.id;
    sent.length = 0;
    const mock = vi.mocked(ctx.testCodexAccount);
    mock.mockResolvedValueOnce({ ok: false, code: "codex_auth", message: "401 Unauthorized: Incorrect API key provided: ***" });
    expect(await call("codex.account.test", { id })).toMatchObject({ type: "error", code: "codex_auth", message: "401 Unauthorized: Incorrect API key provided: ***" });
    mock.mockResolvedValueOnce({ ok: false, code: "codex_test_failed", message: "stream disconnected" });
    expect(await call("codex.account.test", { id })).toMatchObject({ type: "error", code: "codex_test_failed", message: "stream disconnected" });
    mock.mockRejectedValueOnce(new ConfigError("cli_timeout", "Codex CLI timed out; key sk-codex-secret-123"));
    expect(await call("codex.account.test", { id })).toMatchObject({ type: "error", code: "codex_test_failed", message: "Codex CLI timed out; key ***" });
    mock.mockRejectedValueOnce(new ConfigError("cli_missing", "the Codex CLI (codex) is not installed or not on PATH. Install Codex CLI"));
    expect(await call("codex.account.test", { id })).toMatchObject({ type: "error", code: "codex_missing", message: expect.stringContaining("Install Codex CLI") });
    expect(sent).toEqual([]);
    expect(ctx.appSettings.get().codex.account).toBe("");
  });

  it("Codex account Test reports an unknown account and a missing key without running Codex", async () => {
    const { ctx, call } = setup(true);
    expect(await call("codex.account.test", { id: "nope" })).toMatchObject({ type: "error", code: "bad_settings", message: "Codex account: unknown account" });
    expect(await call("codex.account.test", { id: 42 })).toMatchObject({ type: "error", code: "bad_settings", message: "Codex account: unknown account" });
    await call("codex.account.add", { name: "Broken", token: "sk-codex-abc" });
    const id = ctx.secrets.codexAccounts()[0]!.id;
    vi.spyOn(ctx.secrets, "codexToken").mockReturnValue(undefined);
    expect(await call("codex.account.test", { id })).toMatchObject({ type: "error", code: "bad_settings", message: "Codex account: missing API key" });
    expect(ctx.testCodexAccount).not.toHaveBeenCalled();
  });

  it("Claude account Test still runs with the account token env and maps its auth refusal", async () => {
    const { ctx, call } = setup(true);
    await call("claude.account.add", { name: "Work", token: "sk-ant-oat01-abc" });
    const id = ctx.secrets.claudeAccounts()[0]!.id;
    vi.mocked(ctx.testAccount).mockResolvedValueOnce({ ok: false, code: "claude_auth", message: "401" });
    expect(await call("claude.account.test", { id })).toMatchObject({ type: "error", code: "claude_auth", message: "401" });
    expect(ctx.testAccount).toHaveBeenCalledWith(id, "sk-ant-oat01-abc", expect.objectContaining({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-abc" }));
  });

  it("two clients saving different Projects at the same time both persist; the same Project is last write wins", async () => {
    const { ctx, call } = setup(true);
    await Promise.all([
      call("settings.project", { side: "local", cwd: "/a", overrides: { account: "cli" } }),
      call("settings.project", { side: "local", cwd: "/b", overrides: { history: { enabled: false } } }),
      call("settings.project", { side: "ssh:box", cwd: "/a", overrides: { commitMessage: { model: "opus" } } }),
    ]);
    expect(ctx.appSettings.get().projects.overrides).toEqual({ local: { "/a": { account: "cli" }, "/b": { history: { enabled: false } } }, "ssh:box": { "/a": { commitMessage: { model: "opus" } } } });
    await call("settings.project", { side: "local", cwd: "/a", overrides: { account: "" } });
    expect(ctx.appSettings.get().projects.overrides.local).toEqual({ "/a": { account: "" }, "/b": { history: { enabled: false } } });
  });

  it("null or an empty entry removes only that Project (and an emptied Side); a refused entry changes nothing", async () => {
    const { ctx, call, sent } = setup(true);
    await call("settings.set", { patch: { projects: { overrides: { local: { "/a": { account: "cli" }, "/b": { history: { enabled: false } } }, "ssh:box": { "/a": { account: "cli" } } } } } });
    expect(await call("settings.project", { side: "local", cwd: "/a", overrides: null })).toMatchObject({ type: "reply" });
    expect(await call("settings.project", { side: "ssh:box", cwd: "/a", overrides: {} })).toMatchObject({ type: "reply" });
    expect(ctx.appSettings.get().projects.overrides).toEqual({ local: { "/b": { history: { enabled: false } } } });
    sent.length = 0;
    const bad = [
      { side: "local", cwd: "/b", overrides: { mode: "bypassPermissions" } },
      { side: "local", cwd: "/b", overrides: { jira: { url: "http://jira.example.com" } } },
      { side: "local", cwd: "/b", overrides: { account: "nope" } },
      { side: "local", cwd: "/b", overrides: { bogus: 1 } },
      { side: "", cwd: "/b", overrides: null },
      { side: "local", cwd: "", overrides: null },
    ];
    for (const m of bad) expect(await call("settings.project", m), JSON.stringify(m)).toMatchObject({ type: "error", code: "bad_settings" });
    expect(await call("settings.set", { patch: { projects: { overrides: { local: { "/p": { account: "nope" } } } } } })).toMatchObject({ type: "error", code: "bad_settings" });
    expect(ctx.appSettings.get().projects.overrides).toEqual({ local: { "/b": { history: { enabled: false } } } });
    expect(sent).toEqual([]);
  });

  it("a per-Project change broadcasts settings_changed and replies with the whole settings", async () => {
    const { call, sent } = setup(true);
    const r = await call("settings.project", { side: "local", cwd: "/a", overrides: { account: "cli" } });
    expect(r).toMatchObject({ type: "reply", result: { settings: { projects: { overrides: { local: { "/a": { account: "cli" } } } } } } });
    expect(sent).toHaveLength(1);
  });

  it("update handlers reply with the updater's results: check, install and the restart result (manual hint included)", async () => {
    const { ctx, call } = setup(true);
    const updater = {
      checkNow: vi.fn(async () => ({ current: "1.0.0", latest: "1.1.0" })),
      install: vi.fn(async () => "1.1.0"),
      restart: vi.fn((now: boolean) => ({ waitingFor: now ? 0 : 2 })),
    };
    ctx.updater = updater as never;
    expect(await call("update.check", {})).toMatchObject({ type: "reply", result: { current: "1.0.0", latest: "1.1.0" } });
    expect(await call("update.install", {})).toMatchObject({ type: "reply", result: { installed: "1.1.0" } });
    expect(await call("update.restart", {})).toMatchObject({ type: "reply", result: { waitingFor: 2 } });
    expect(await call("update.restart", { now: true })).toMatchObject({ type: "reply", result: { waitingFor: 0 } });
    updater.restart.mockReturnValueOnce({ waitingFor: 0, manual: "systemctl --user restart agent-deck.service" } as never);
    expect(await call("update.restart", {})).toMatchObject({ type: "reply", result: { waitingFor: 0, manual: "systemctl --user restart agent-deck.service" } });
    expect(updater.restart).toHaveBeenLastCalledWith(false);
  });

  it("update handlers are unavailable without an updater and report a manifest failure as update_failed", async () => {
    const { ctx, call } = setup(true);
    expect(await call("update.check", {})).toMatchObject({ type: "error", code: "update_unavailable" });
    ctx.updater = {
      checkNow: vi.fn(async () => {
        throw new Error("the update manifest answered 503");
      }),
      install: vi.fn(),
      restart: vi.fn(),
    } as never;
    expect(await call("update.check", {})).toMatchObject({ type: "error", code: "update_failed", message: "the update manifest answered 503" });
  });

  it("removing a Claude account clears it from every Project override in the same write; other overrides stay", async () => {
    const { ctx, call } = setup(true);
    await call("claude.account.add", { name: "work", token: "sk-ant-oat01-abc" });
    await call("claude.account.add", { name: "home", token: "sk-ant-oat01-def" });
    const [work, home] = ctx.secrets.claudeAccounts().map((a) => a.id) as [string, string];
    const patch = { projects: { overrides: { local: { "/a": { account: work, history: { enabled: false } }, "/b": { account: work }, "/c": { account: home } } } } };
    expect(await call("settings.set", { patch })).toMatchObject({ type: "reply" });
    await call("claude.account.remove", { id: work });
    expect(ctx.appSettings.get().projects.overrides).toEqual({ local: { "/a": { history: { enabled: false } }, "/c": { account: home } } });
  });
});
