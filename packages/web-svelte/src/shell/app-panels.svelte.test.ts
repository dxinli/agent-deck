// @module-tag user-visible
// Fixed Side / Bottom panels of the whole shell with a fake daemon.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, screen, sent, settle, tabIds } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });
const ADDON = {
  name: "example",
  source: { kind: "local", path: "/x" },
  approved: ["ui.pane"],
  state: "enabled",
  base: "/addon/n/example/",
  manifest: { name: "example", version: "1", description: "", capabilities: ["ui.pane"], themes: [], views: [{ id: "stats", title: "Stats", entry: "pane.html", kind: "pane" }], commands: [], renderers: [] },
};

let page: ReturnType<typeof renderApp>;

const mount = async (opts: { hash?: string; layout?: unknown; tabs?: string[] } = {}) => {
  if (opts.layout !== undefined) localStorage.setItem("agent-deck.layout", JSON.stringify(opts.layout));
  if (opts.tabs) localStorage.setItem("agent-deck.tabs", JSON.stringify(opts.tabs));
  location.hash = opts.hash ?? `#${ID}`;
  page = renderApp();
  await settle();
};
const toggle = () => page.el.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!;
const sidePanel = () => page.el.querySelector<HTMLElement>('[data-testid="side-panel"]')!;
const bottomPanel = () => page.el.querySelector<HTMLElement>('[data-testid="bottom-panel"]');
const openSide = async () => {
  if (toggle().getAttribute("aria-expanded") !== "true") toggle().click();
  await settle();
};
const remount = async () => {
  page.unmount();
  page = renderApp();
  await settle();
};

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
    "addons.list": { addons: [], picks: {} },
  });
  await mount();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("fixed panels", () => {
  it("both panels start collapsed; the titlebar toggle opens and closes the right Side panel and remembers the choice per browser", async () => {
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(bottomPanel()).toBeNull();
    expect(sidePanel().parentElement!.classList.contains("lg:hidden")).toBe(true);

    toggle().click();
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(sidePanel().parentElement!.classList.contains("lg:hidden")).toBe(false);
    expect(sidePanel().querySelector('[data-testid="pane-changes"]')).toBeTruthy();
    expect(sidePanel().querySelector('[data-testid="pane-files"]')).toBeTruthy();

    await remount();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(sidePanel().parentElement!.classList.contains("lg:hidden")).toBe(false);

    toggle().click();
    await settle();
    await remount();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(sidePanel().parentElement!.classList.contains("lg:hidden")).toBe(true);
  });

  it("the side panel sits to the right of the session area and owns the fixed pane set; the terminal is not a side pane tab", async () => {
    await openSide();
    const area = page.el.querySelector<HTMLElement>('[data-testid="session-area"]')!;
    expect(area.compareDocumentPosition(sidePanel()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const tabs = [...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab);
    expect(tabs).toEqual(["changes", "files", "plan", "tickets", "artifacts"]);
    expect(sidePanel().querySelector('[data-testid="pane-terminal"]')).toBeNull();
    // The terminal is a text shortcut in the side header (it lives in the bottom panel).
    expect(sidePanel().querySelector('[data-testid="terminal-tab"]')).toBeTruthy();
    // No movable-pane menus / flip / reset controls exist.
    expect(sidePanel().querySelector('[data-testid="dock-menu-side"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="dock-side-flip"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="dock-reset"]')).toBeNull();
  });

  it("shows Git graph in the fixed Side panel when the folder is a git repository", async () => {
    page.unmount();
    replies["git.repos"] = { repos: [{ path: "/p/demo", rel: "", kind: "main", branch: "main" }] };
    await mount();
    await openSide();
    const tabs = [...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab);
    expect(tabs).toEqual(["changes", "files", "graph", "plan", "tickets", "artifacts"]);
  });

  it("honors an existing stored panel choice from the old toggle keys", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.sidePanelHidden", "0");
    localStorage.setItem("agent-deck.terminalOpen", "1");
    replies["terminal.list"] = { terminals: [{ id: "t1", title: "Terminal 1" }] };
    replies["terminal.attach"] = { buffer: "" };
    await mount();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await vi.waitFor(() => expect(bottomPanel()).not.toBeNull());
  });

  it("the Bottom panel opens from the terminal entry, maximizes / restores, hides, and remembers being open", async () => {
    replies["terminal.list"] = { terminals: [{ id: "t1", title: "Terminal 1" }] };
    replies["terminal.attach"] = { buffer: "" };
    await openSide();
    const entry = () => sidePanel().querySelector<HTMLElement>('[data-testid="terminal-tab"]')!;
    expect(entry().getAttribute("aria-pressed")).toBe("false");
    entry().click();
    await settle();
    expect(bottomPanel()).not.toBeNull();
    expect(entry().getAttribute("aria-pressed")).toBe("true");
    expect(page.el.querySelector('[data-testid="terminal-panel"]')?.getAttribute("data-dock")).toBe("bottom");

    const maximize = page.el.querySelector<HTMLElement>('[data-testid="dock-maximize"]')!;
    maximize.click();
    await settle();
    expect(maximize.getAttribute("aria-pressed")).toBe("true");
    expect(page.el.querySelector('[data-testid="work-area"] > main')!.classList.contains("hidden")).toBe(true);
    maximize.click();
    await settle();
    expect(maximize.getAttribute("aria-pressed")).toBe("false");
    expect(page.el.querySelector('[data-testid="work-area"] > main')!.classList.contains("hidden")).toBe(false);

    await remount();
    await vi.waitFor(() => expect(bottomPanel()).not.toBeNull());

    page.el.querySelector<HTMLElement>('[data-testid="dock-hide"]')!.click();
    await settle();
    expect(bottomPanel()).toBeNull();
    await remount();
    expect(bottomPanel()).toBeNull();
  });

  it("pane tabs switch, remember the last selected pane, and the side refresh button re-reads that pane", async () => {
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await openSide();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    const before = fsLists();
    page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!.click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);

    const changes = () => sidePanel().querySelector<HTMLElement>('[data-testid="pane-changes"]')!;
    const files = () => sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')!;
    changes().click();
    await settle();
    expect(changes().getAttribute("aria-selected")).toBe("true");
    files().click();
    await settle();
    expect(files().getAttribute("aria-selected")).toBe("true");
    changes().click();
    await settle();

    await remount();
    await openSide();
    expect(sidePanel().querySelector<HTMLElement>('[data-testid="pane-changes"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("bottom refresh is disabled with the terminal reason while the terminal shows; side refresh stays on its own pane", async () => {
    replies["fs.list"] = { entries: [] };
    replies["terminal.create"] = { terminal: { id: "t1", title: "Terminal 1" } };
    await openSide();
    page.el.querySelector<HTMLElement>('[data-testid="terminal-tab"]')!.click();
    await settle();
    const side = page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!;
    expect(side.getAttribute("aria-disabled")).toBeNull();
    const bottom = page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-bottom"]')!;
    expect(bottom.getAttribute("aria-disabled")).toBe("true");
    expect(bottom.getAttribute("aria-label")).toBe("Refresh — The terminal has nothing to refresh");
  });

  it("addon pane views appear as Side panel tabs when enabled and leave no entry or gap when there is no addon", async () => {
    page.unmount();
    replies["addons.list"] = { addons: [ADDON], picks: {} };
    await mount();
    await openSide();
    const tab = sidePanel().querySelector<HTMLElement>('[data-testid="pane-addon:example:stats"]')!;
    expect(tab).toBeTruthy();
    expect(tab.textContent!.trim()).toBe("Stats");
    tab.click();
    await settle();
    expect(tab.getAttribute("aria-selected")).toBe("true");
    const r = page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!;
    expect(r.getAttribute("aria-disabled")).toBe("true");
    expect(r.getAttribute("aria-label")).toBe("Refresh — This addon does not support refresh");

    page.unmount();
    replies["addons.list"] = { addons: [], picks: {} };
    await mount();
    await openSide();
    expect(sidePanel().querySelector('[data-testid^="pane-addon:"]')).toBeNull();
  });

  it("ignores old layout settings (left side, moved panes, main-area panes) and old stored pane-main tabs", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.paneTabs", JSON.stringify({ side: "terminal", bottom: "files", narrow: "session" }));
    await mount({
      hash: `#${ID}`,
      layout: { side: "left", areas: { side: [], bottom: [], main: ["files", "terminal"] } },
      tabs: [ID, `files:${ID}`, `addon:example:stats:${ID}`],
    });
    expect(tabIds(page.el)).toEqual([ID]);
    expect(page.el.querySelector('[data-pane-tab-body^="files:"]')).toBeNull();
    expect(page.el.querySelector('[data-pane-tab-body^="addon:"]')).toBeNull();
    expect(localStorage.getItem("agent-deck.layout")).toBeNull();
    expect(page.el.querySelector('[data-testid="session-area"]')!.classList.contains("hidden")).toBe(false);

    await openSide();
    // Fixed ownership: files stays in the right side panel, terminal never becomes a side pane tab.
    const tabs = [...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab);
    expect(tabs).toEqual(["changes", "files", "plan", "tickets", "artifacts"]);
    expect(sidePanel().querySelector('[data-testid="pane-files"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("the narrow pane switcher keeps its unified refresh entry (below lg)", async () => {
    page.unmount();
    screen.width = 390;
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await mount();
    const b = () => page.el.querySelector<HTMLElement>('[data-testid="pane-tabs-refresh"]')!;
    expect(b()).toBeTruthy();
    expect(b().getAttribute("aria-disabled")).toBe("true");
    expect(b().getAttribute("aria-label")).toBe("Refresh — Sessions have nothing to refresh");
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    page.el.querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await settle();
    expect(b().getAttribute("aria-disabled")).toBeNull();
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    const before = fsLists();
    b().click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);
  });
});
