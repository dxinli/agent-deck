// @module-tag user-visible
// Whole-shell journeys with a fake daemon: TUI sessions, the single list, the new-session launch block, palette and migration of old ids.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { renderApp, replies, resetFakeDaemon, sent, settingsChanged, settle, tabIds, tuiState } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    focus() {}
    write() {}
    reset() {}
    onData() {}
    onResize() {}
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const ID = "11111111-2222-3333-4444-555555555555";
const OLD = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const row = (id: string, title: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 1000, transcript: true, terminalId: `tui:${id}`, ...extra });

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);

beforeEach(() => {
  resetFakeDaemon();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [row(ID, "Demo")], projects: ["/p/demo"] },
    "terminal.list": { terminals: [] },
    "git.repos": { repos: [] },
    "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: "" },
    "tui.transcript": { parts: [] },
    "tui.create": { session: row("99999999-9999-9999-9999-999999999999", "New demo") },
  });
  location.hash = `#${ID}`;
});
afterEach(() => {
  page?.unmount();
  location.hash = "";
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

describe("shell with a TUI Session", () => {
  it("opens the TUI session from the URL hash in the single sidebar list", async () => {
    page = renderApp();
    await settle();
    expect(tabIds(document)).toContain(ID);
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${ID}"]`)).not.toBeNull();
    expect(document.querySelector('[data-testid="sidebar-kind"]')).toBeNull();
    expect(document.querySelector('[data-testid="focus-row-sidebar"]')).toBeNull();
  });

  it("the new-session tab is the TUI launch block; Start sends tui.create and opens the created session", async () => {
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    flushSync();
    await settle();
    expect(document.querySelector('[data-testid="tui-launcher"]')).not.toBeNull();
    expect(document.querySelector("textarea")).toBeNull();
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "demo", cli: "claude" }));
    expect(location.hash).toBe("#99999999-9999-9999-9999-999999999999");
  });

  it("uses the global default CLI in the launch block and sends it with tui.create", async () => {
    replies["settings.get"] = { settings: { sessions: { defaultCli: "codex" } } };
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    flushSync();
    await settle();
    expect(document.querySelector('[data-testid="tui-launch-cli"]')?.textContent).toContain("Codex");
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "demo", cli: "codex" }));
  });

  it("a Project cli override wins over the global default in the launch block", async () => {
    replies["settings.get"] = { settings: { sessions: { defaultCli: "codex" }, projects: { overrides: { local: { "/p/demo": { cli: "claude" } } } } } };
    page = renderApp();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    flushSync();
    await settle();
    expect(document.querySelector('[data-testid="tui-launch-cli"]')?.textContent).toContain("Claude Code");
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", name: "demo", cli: "claude" }));
  });

  it("ignores a Side's settings_changed for the Hub settings view (labels, project overrides, accounts)", async () => {
    replies["settings.get"] = {
      settings: {
        labels: { projects: { "/p/demo": { name: "Hub Project" } }, sides: {} },
        projects: { overrides: { local: { "/p/demo": { cli: "codex" } } } },
        claude: { account: "a1" },
        sessions: { defaultCli: "claude" },
      },
      claudeAccounts: [{ id: "a1", name: "Work" }],
    };
    page = renderApp();
    await settle();
    expect(document.querySelector('[data-testid="session-group"] h3')?.textContent).toContain("Hub Project");
    settingsChanged({
      type: "settings_changed",
      side: "wsl:Ubuntu",
      settings: {
        labels: { projects: {}, sides: {} },
        projects: { overrides: { "wsl:Ubuntu": { "/srv/ubuntu": { cli: "claude" } } } },
        claude: { account: "" },
        sessions: { defaultCli: "codex" },
      },
      claudeAccounts: [],
    });
    await settle();
    expect(document.querySelector('[data-testid="session-group"] h3')?.textContent).toContain("Hub Project");
    document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    flushSync();
    await settle();
    expect(document.querySelector('[data-testid="tui-launch-cli"]')?.textContent).toContain("Codex");
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/p/demo", cli: "codex" }));
  });

  it("a tui.state frame updates the sidebar row state", async () => {
    page = renderApp();
    await settle();
    const rowEl = () => document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${ID}"]`)!;
    expect(rowEl().dataset.state).toBe("idle");
    tuiState({ type: "tui.state", sessionId: ID, state: "needs_input", hooks: "ok" });
    await settle();
    expect(rowEl().dataset.state).toBe("needs_input");
    tuiState({ type: "tui.state", sessionId: ID, state: "exited" });
    await settle();
    expect(rowEl().dataset.state).toBe("exited");
  });

  it("migrates an old Claude Session ID hash to the TUI row that owns that conversation", async () => {
    replies["session.list"] = { sessions: [row(ID, "Owned", { cliSessionId: OLD })], projects: ["/p/demo"] };
    location.hash = `#${OLD}`;
    page = renderApp();
    await settle();
    expect(location.hash).toBe(`#${ID}`);
    expect(tabIds(document)).toContain(ID);
    expect(tabIds(document)).not.toContain(OLD);
  });

  it("an old SDK-era transcript is an external read-only row; its old hash opens that row", async () => {
    const ext = row(OLD, "Old SDK session", { external: true, terminalId: undefined, state: "exited", cliSessionId: OLD });
    replies["session.list"] = { sessions: [ext], projects: ["/p/demo"] };
    location.hash = `#${OLD}`;
    page = renderApp();
    await settle();
    expect(tabIds(document)).toContain(OLD);
    const item = document.querySelector(`[data-testid="session-item"][data-session-id="${OLD}"]`)!;
    expect(item.textContent).toContain("Old SDK session");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-external"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("a restored tab whose transcript no longer exists is dropped silently", async () => {
    localStorage.setItem("agent-deck.tabs", JSON.stringify([OLD]));
    location.hash = `#${OLD}`;
    replies["session.list"] = { sessions: [], projects: [] };
    page = renderApp();
    await settle();
    expect(tabIds(document)).not.toContain(OLD);
    expect(document.querySelector('[data-testid="session-item"]')).toBeNull();
  });

  it("Ctrl+K opens the command palette; quick open and settings buttons open their surfaces", async () => {
    page = renderApp();
    await settle();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle(0);
    expect(document.querySelector('[data-testid="palette"]')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    document.querySelector<HTMLElement>('[data-testid="quick-open-button"]')!.click();
    await settle();
    expect(document.querySelector('[data-testid="quick-open"]')).not.toBeNull();
  });
});
