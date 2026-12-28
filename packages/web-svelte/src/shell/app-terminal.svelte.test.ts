// @module-tag user-visible
// The terminal dock of the whole shell with a fake daemon (port of packages/web/src/app.test.tsx 681-720, reduced). Not run by the slice author.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, sent, setStatus, settle } from "./app-test-utils.svelte.ts";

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

describe("terminal dock", () => {
  it("a reconnect that keeps the status at connected still re-reads the folder's shells", { tags: ["regression"] }, async () => {
    const calls = () => sent.filter((m) => m.type === "terminal.list").length;
    const before = calls();
    // A socket open after a back/forward-cache restore: the status is still "connected", only the connection epoch moved.
    setStatus("connected");
    await settle();
    expect(calls()).toBeGreaterThan(before);
  });

  it("the side panel terminal text entry opens the bottom terminal and hides it again, pressed while shown", async () => {
    expect(q("terminal-toggle")).toBeNull();
    expect(q("terminal-toggle-titlebar")).toBeNull();
    const b = () => q("terminal-tab")!;
    expect(b().textContent!.trim()).toBe("terminal");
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

  it("a terminal that lives in the side panel is a real tab, with no duplicate terminal text entry", async () => {
    page.unmount();
    page = undefined as never;
    const layout = { side: "right", areas: { side: ["changes", "files", "graph", "plan", "tickets", "artifacts", "terminal"], bottom: [], main: [] } };
    localStorage.setItem("agent-deck.layout", JSON.stringify(layout));
    page = renderApp();
    await settle();
    expect(q("terminal-tab")).toBeNull();
    const tab = q("pane-terminal")!;
    expect(tab).not.toBeNull();
    tab.click();
    await settle();
    expect(q("terminal-panel")?.dataset.dock).toBe("side");
    // The terminal tab has nothing to refresh: the side refresh button is disabled with its reason.
    const r = q("dock-refresh-side")!;
    expect(r.getAttribute("aria-disabled")).toBe("true");
    expect(r.getAttribute("aria-label")).toBe("Refresh — The terminal has nothing to refresh");
  });

  it("the side refresh button refreshes the active Files pane; the terminal's is disabled with a reason", async () => {
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await settle();
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    await vi.waitFor(() => expect(q("file-tree")).not.toBeNull());
    const before = fsLists();
    expect(before).toBeGreaterThan(0);
    const r = q("dock-refresh-side")!;
    expect(r.getAttribute("aria-disabled")).toBeNull();
    expect(r.getAttribute("aria-label")).toBe("Refresh");
    r.click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);

    q("terminal-tab")!.click();
    await settle();
    const bottom = q("dock-refresh-bottom")!;
    expect(bottom.getAttribute("aria-disabled")).toBe("true");
    expect(bottom.getAttribute("aria-label")).toBe("Refresh — The terminal has nothing to refresh");
    expect(bottom.getAttribute("title")).toBe("Refresh — The terminal has nothing to refresh");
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
