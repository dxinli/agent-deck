// @module-tag user-visible
// The side panel of the whole shell with a fake daemon (ports of packages/web/src/app.test.tsx 646-895, reduced). Not run by the slice author.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, screen, sent, settle } from "./app-test-utils.svelte.ts";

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

describe("side panel", () => {
  it("shows the Changes and Files tabs next to an open session; the titlebar toggle hides and shows it", async () => {
    const panel = () => page.el.querySelector<HTMLElement>('[data-testid="side-panel"]')!;
    expect(panel()).toBeTruthy();
    expect(panel().querySelector('[data-testid="pane-changes"]')).toBeTruthy();
    expect(panel().querySelector('[data-testid="pane-files"]')).toBeTruthy();
    const toggle = () => page.el.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    toggle().click();
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    toggle().click();
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });

  it("the side dock header has the refresh button at the old terminal-icon spot, left of the tab strip's overflow menu", async () => {
    const panel = () => page.el.querySelector<HTMLElement>('[data-testid="side-panel"]')!;
    const refresh = () => page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!;
    expect(refresh()).toBeTruthy();
    expect(refresh().getAttribute("aria-label")).toBe("Refresh");
    expect(refresh().getAttribute("aria-disabled")).toBeNull();
    // The side dock's terminal is a text tab after artifacts, not the old icon.
    const terminal = page.el.querySelector<HTMLElement>('[data-testid="terminal-tab"]')!;
    expect(terminal.textContent!.trim()).toBe("terminal");
    expect(page.el.querySelector('[data-testid="terminal-toggle"]')).toBeNull();
    expect(panel().contains(terminal)).toBe(true);
  });

  it("the side refresh button re-reads the active pane's data", async () => {
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await settle();
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    const before = fsLists();
    page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!.click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);
  });

  it("the refresh button is disabled with a reason under the terminal, and re-enabled on a refreshable pane", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.layout", JSON.stringify({ side: "right", areas: { side: ["changes", "files", "terminal"], bottom: [], main: [] } }));
    replies["terminal.create"] = { terminal: { id: "t1", title: "Terminal 1" } };
    page = renderApp();
    await settle();
    const r = () => page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!;
    page.el.querySelector<HTMLElement>('[data-testid="pane-terminal"]')!.click();
    await settle();
    expect(r().getAttribute("aria-disabled")).toBe("true");
    expect(r().getAttribute("aria-label")).toBe("Refresh — The terminal has nothing to refresh");
    page.el.querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await settle();
    expect(r().getAttribute("aria-disabled")).toBeNull();
  });

  it("the narrow pane switcher carries the same refresh button, disabled on the session tab with a reason", async () => {
    screen.width = 390;
    await settle();
    const b = () => page.el.querySelector<HTMLElement>('[data-testid="pane-tabs-refresh"]')!;
    expect(b()).toBeTruthy();
    // The narrow row is the only pane switcher at phone width, so one refresh button shows (the session is the active narrow pane).
    expect(b().getAttribute("aria-disabled")).toBe("true");
    expect(b().getAttribute("aria-label")).toBe("Refresh — Sessions have nothing to refresh");
    // Switching the narrow pane to Files enables it and it refreshes Files.
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await settle();
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    page.el.querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await settle();
    expect(b().getAttribute("aria-disabled")).toBeNull();
    const before = fsLists();
    b().click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);
  });

  it("a main-area Files pane tab has the unified refresh button and clicking it re-reads Files", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.layout", JSON.stringify({ side: "right", areas: { side: ["changes", "graph", "plan", "tickets", "artifacts"], bottom: ["terminal"], main: ["files"] } }));
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    location.hash = `#files:${ID}`;
    page = renderApp();
    await settle();
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    const b = () => page.el.querySelector<HTMLElement>('[data-testid="tab-refresh"]')!;
    expect(b()).toBeTruthy();
    expect(b().getAttribute("aria-label")).toBe("Refresh");
    expect(b().getAttribute("aria-disabled")).toBeNull();
    const before = fsLists();
    b().click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);
  });

  it("below lg the main-area pane tab refresh stays in the narrow pane switcher, not the tabs bar", async () => {
    screen.width = 390;
    page.unmount();
    localStorage.setItem("agent-deck.layout", JSON.stringify({ side: "right", areas: { side: ["changes", "graph", "plan", "tickets", "artifacts"], bottom: ["terminal"], main: ["files"] } }));
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    location.hash = `#files:${ID}`;
    page = renderApp();
    await settle();
    expect(page.el.querySelector('[data-testid="tab-refresh"]')).toBeNull();
    const narrow = page.el.querySelector<HTMLElement>('[data-testid="pane-tabs-refresh"]')!;
    expect(narrow).toBeTruthy();
    expect(narrow.getAttribute("aria-disabled")).toBeNull();
  });

  it("session and terminal tabs show no refresh entry in the tabs bar", async () => {
    expect(page.el.querySelector('[data-testid="tab-refresh"]')).toBeNull();
    page.unmount();
    localStorage.setItem("agent-deck.layout", JSON.stringify({ side: "right", areas: { side: ["changes", "files", "graph", "plan", "tickets", "artifacts"], bottom: [], main: ["terminal"] } }));
    location.hash = `#terminal:${ID}`;
    page = renderApp();
    await settle();
    expect(page.el.querySelector(`[data-tab-id="terminal:${ID}"]`)).toBeTruthy();
    expect(page.el.querySelector('[data-testid="tab-refresh"]')).toBeNull();
  });

  it("an addon pane tab in the main area shows the refresh button disabled with the addon reason", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.layout", JSON.stringify({ side: "right", areas: { side: ["changes", "files", "graph", "plan", "tickets", "artifacts"], bottom: ["terminal"], main: ["addon:example:stats"] } }));
    replies["addons.list"] = {
      addons: [
        {
          name: "example",
          source: { kind: "local", path: "/x" },
          approved: ["ui.pane"],
          state: "enabled",
          base: "/addon/n/example/",
          manifest: { name: "example", version: "1", description: "", capabilities: ["ui.pane"], themes: [], views: [{ id: "stats", title: "Stats", entry: "pane.html", kind: "pane" }], commands: [], renderers: [] },
        },
      ],
      picks: {},
    };
    location.hash = `#addon:example:stats:${ID}`;
    page = renderApp();
    await settle();
    const r = () => page.el.querySelector<HTMLElement>('[data-testid="tab-refresh"]')!;
    expect(r()).toBeTruthy();
    expect(r().getAttribute("aria-disabled")).toBe("true");
    expect(r().getAttribute("aria-label")).toBe("Refresh — This addon does not support refresh");
  });

  it("an addon pane tab has no refresh capability: the refresh button is disabled with the addon reason", async () => {
    page.unmount();
    replies["addons.list"] = {
      addons: [
        {
          name: "example",
          source: { kind: "local", path: "/x" },
          approved: ["ui.pane"],
          state: "enabled",
          base: "/addon/n/example/",
          manifest: { name: "example", version: "1", description: "", capabilities: ["ui.pane"], themes: [], views: [{ id: "stats", title: "Stats", entry: "pane.html", kind: "pane" }], commands: [], renderers: [] },
        },
      ],
      picks: {},
    };
    page = renderApp();
    await settle();
    const tab = page.el.querySelector<HTMLElement>('[data-testid="pane-addon:example:stats"]')!;
    expect(tab).toBeTruthy();
    tab.click();
    await settle();
    const r = page.el.querySelector<HTMLElement>('[data-testid="dock-refresh-side"]')!;
    expect(r.getAttribute("aria-disabled")).toBe("true");
    expect(r.getAttribute("aria-label")).toBe("Refresh — This addon does not support refresh");
  });
});
