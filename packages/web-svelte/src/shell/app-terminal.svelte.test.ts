// @module-tag user-visible
// The fixed terminal bottom panel of the whole shell with a fake daemon.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, resize, sent, setStatus, settle } from "./app-test-utils.svelte.ts";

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
vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });

let page: ReturnType<typeof renderApp>;

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [item(ID, "Demo")], projects: ["/p/demo"] },
    "session.subscribe": { logEpoch: "e1", session: item(ID, "Demo") },
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    // Opening the terminal on a folder without shells creates the first one (AC9): the daemon answers with the new shell.
    "terminal.create": { terminal: { id: "t1", title: "Terminal 1" } },
  });
  location.hash = `#${ID}`;
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

const q = (id: string) => page.el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const openSide = async () => {
  if (q("panel-toggle")!.getAttribute("aria-expanded") !== "true") q("panel-toggle")!.click();
  await settle();
};

describe("terminal dock", () => {
  it("narrow: Shell Terminal opens in the full-screen Pane sheet, starts a shell there and returns to the session on close", async () => {
    resize(390);
    await settle();
    await vi.waitFor(() => expect(q("panes-button")).not.toBeNull(), { timeout: 3000 });
    q("panes-button")!.click();
    await settle();
    expect.soft(q("pane-sheet"), "Pane sheet opened").not.toBeNull();
    q("pane-terminal")!.click();
    await settle();
    expect.soft(q("pane-terminal")?.getAttribute("aria-selected"), "Shell Terminal selected").toBe("true");
    await vi.waitFor(() => expect(q("terminal-panel")).not.toBeNull(), { timeout: 5000 });
    expect.soft(q("terminal-panel")?.dataset.dock, "terminal rendered in the sheet").toBe("sheet");
    expect.soft(q("terminal-panel")?.closest('[data-testid="pane-sheet"]'), "terminal inside the Pane sheet").not.toBeNull();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "terminal.create", cwd: "/p/demo" })), { timeout: 5000 });
    q("pane-sheet-back")!.click();
    await settle();
    expect.soft(q("pane-sheet"), "Back closes the Pane sheet").toBeNull();
    expect.soft(q("session-area")!.classList.contains("hidden"), "session visible again").toBe(false);

    q("panes-button")!.click();
    await settle();
    expect.soft(q("pane-terminal")?.getAttribute("aria-selected"), "Shell Terminal remembered as the selected pane").toBe("true");
    await vi.waitFor(() => expect(q("terminal-panel")?.closest('[data-testid="pane-sheet"]')).not.toBeNull(), { timeout: 5000 });
  });

  it("a reconnect that keeps the status at connected still re-reads the folder's shells", { tags: ["regression"] }, async () => {
    const calls = () => sent.filter((m) => m.type === "terminal.list").length;
    const before = calls();
    // A socket open after a back/forward-cache restore: the status is still "connected", only the connection epoch moved.
    setStatus("connected");
    await settle();
    expect(calls()).toBeGreaterThan(before);
  });

  it("the side panel Terminal icon opens the bottom terminal and hides it again, pressed while shown", async () => {
    await openSide();
    expect(q("terminal-toggle")).toBeNull();
    expect(q("terminal-toggle-titlebar")).toBeNull();
    expect(q("terminal-tab")).toBeNull();
    const b = () => q("side-terminal-toggle")!;
    expect(b().getAttribute("aria-label")).toBe("Terminal");
    expect(b().getAttribute("aria-pressed")).toBe("false");
    b().click();
    await settle();
    expect(b().getAttribute("aria-pressed")).toBe("true");
    expect(q("terminal-panel")?.dataset.dock).toBe("bottom");
    b().click();
    await settle();
    expect(b().getAttribute("aria-pressed")).toBe("false");
    expect(q("terminal-panel")).toBeNull();
  });

  it("closing the last shell closes only the Terminal tab; a docked Project Databases tab stays and becomes active", async () => {
    replies["terminal.list"] = { terminals: [] };
    replies["terminal.attach"] = { buffer: "" };
    replies["databases.list"] = {
      machine: { status: "ok", platform: "linux", sources: [] },
      projects: { status: "ok", sources: [{ key: "project:/p/demo:docker-compose.yml:db", kind: "postgres", status: "not_running", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432", projectCwd: "/p/demo", composeRel: "docker-compose.yml", service: "db" }] },
    };
    await openSide();
    q("side-terminal-toggle")!.click();
    await settle();
    await vi.waitFor(() => expect(q("terminal-tab")?.textContent).toBe("Terminal 1"), { timeout: 5000 });
    q("side-databases-toggle")!.click();
    await settle();
    await vi.waitFor(() => expect(q("project-databases-source")?.textContent).toContain("PostgreSQL"), { timeout: 5000 });
    expect(q("bottom-panel")).not.toBeNull();
    // Back to Terminal, then close its last shell: Databases remains in the dock and shows.
    q("side-terminal-toggle")!.click();
    await settle();
    const close = [...q("terminal")!.querySelectorAll<HTMLElement>("button")].find((b) => b.getAttribute("aria-label") === "Close Terminal 1")!;
    close.click();
    await vi.waitFor(() => expect(q("terminal-tab")).toBeNull(), { timeout: 5000 });
    expect(q("bottom-panel")).not.toBeNull();
    expect(q("side-databases-toggle")!.getAttribute("aria-pressed")).toBe("true");
    expect([...q("bottom-panel")!.querySelectorAll<HTMLElement>("[data-pane-tab]")].map((t) => t.dataset.paneTab)).toEqual(["databases"]);
    expect(q("project-databases-source")?.textContent).toContain("PostgreSQL");
    // Closing that last tab closes the dock.
    q("side-databases-toggle")!.click();
    await settle();
    expect(q("bottom-panel")).toBeNull();
  });

  it("ignores old layout settings that put the terminal in the side panel: it stays in the bottom panel", async () => {
    page.unmount();
    page = undefined as never;
    const layout = { side: "right", areas: { side: ["changes", "files", "graph", "plan", "tickets", "artifacts", "terminal"], bottom: [], main: [] } };
    localStorage.setItem("agent-deck.layout", JSON.stringify(layout));
    page = renderApp();
    await settle();
    await openSide();
    expect(q("side-panel")!.querySelector('[data-testid="pane-terminal"]')).toBeNull();
    const tab = q("side-terminal-toggle")!;
    expect(tab).not.toBeNull();
    tab.click();
    await settle();
    expect(q("terminal-panel")?.dataset.dock).toBe("bottom");
    expect(q("dock-refresh-bottom")).toBeNull();
    expect(q("dock-refresh-side")).toBeNull();
  });

  it("the Files pane's own refresh works from the side panel; the bottom dock has no unified refresh", async () => {
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await settle();
    await openSide();
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    await vi.waitFor(() => expect(q("file-tree")).not.toBeNull());
    const before = fsLists();
    expect(before).toBeGreaterThan(0);
    expect(q("dock-refresh-side")).toBeNull();
    const r = q("files-refresh")!;
    expect(r.getAttribute("aria-label")).toBe("Refresh");
    r.click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);

    q("side-terminal-toggle")!.click();
    await settle();
    expect(q("dock-refresh-bottom")).toBeNull();
    expect(q("pane-tabs-refresh")).toBeNull();
  });

  it("Settings › Accounts › Codex Log in opens the dedicated Codex login terminal (login: 'codex')", async () => {
    replies["settings.get"] = {
      settings: { claude: { account: "" }, codex: { account: "" }, projects: { overrides: {} } },
      claudeAccounts: [],
      codexAccounts: [],
      daemon: { host: "box" },
    };
    let seq = 0;
    replies["terminal.create"] = (m: { login?: true | string }) => ({
      terminal: { id: `t${++seq}`, title: m.login === "codex" ? "Codex login" : "Terminal 1", ...(m.login ? { login: true as const } : {}) },
    });
    const dq = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    q("open-settings")!.click();
    await vi.waitFor(() => expect(dq("settings-dialog")).not.toBeNull(), { timeout: 20_000 });
    dq("settings-group-engines")!.click();
    await settle();
    await vi.waitFor(() => expect(dq("settings-codex-login")).not.toBeNull());
    dq("settings-codex-login")!.click();
    await settle();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "terminal.create", cwd: "/p/demo", login: "codex" })), { timeout: 20_000 });
    expect(sent.some((m) => m.type === "terminal.input" && String(m.data).includes("codex login"))).toBe(false);
  });
});
