// @module-tag user-visible
// Fixed Side / Bottom panels of the whole shell with a fake daemon.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { press, renderApp, replies, resetFakeDaemon, resize, screen, sent, settle, tabIds } from "./app-test-utils.svelte.ts";

vi.mock("@xterm/xterm", async () => (await import("./app-shell-test-mocks.ts")).xtermModule());
vi.mock("@xterm/addon-fit", async () => (await import("./app-shell-test-mocks.ts")).fitAddonModule());
vi.mock("@web/client.ts", async (orig) => (await import("./app-shell-test-mocks.ts")).clientModule(await orig<typeof import("@web/client.ts")>()));

const ID = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string, cwd = "/p/demo"): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, state: "idle", title, lastActivity: 0, transcript: true });
const ADDON = {
  name: "example",
  source: { kind: "local", path: "/x" },
  approved: ["ui.pane"],
  state: "enabled",
  base: "/addon/n/example/",
  manifest: { name: "example", version: "1", description: "", capabilities: ["ui.pane"], themes: [], views: [{ id: "stats", title: "Stats", entry: "pane.html", kind: "pane" }], commands: [], renderers: [] },
};
const ADDON_PHONE = {
  ...ADDON,
  manifest: {
    ...ADDON.manifest,
    views: [
      { id: "stats", title: "Stats", entry: "pane.html", kind: "pane" },
      { id: "desktop", title: "Desktop", entry: "pane.html", kind: "pane", phone: false },
    ],
  },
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
/** Waits for the Session header's narrow Pane-sheet trigger (it renders after the Session list loads). */
const panesButton = async () => {
  await vi.waitFor(() => expect(page.el.querySelector('[data-testid="panes-button"]')).not.toBeNull(), { timeout: 5000 });
  return page.el.querySelector<HTMLElement>('[data-testid="panes-button"]')!;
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
    "databases.list": { machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "ok", sources: [] } },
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
    expect(sidePanel().querySelector('[data-testid="pane-git"]')).toBeTruthy();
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
    expect(tabs).toEqual(["files", "git", "work"]);
    expect(sidePanel().querySelector('[data-testid="pane-terminal"]')).toBeNull();
    // The side header right side holds only the Terminal and Database icon toggles, with no divider between them.
    expect(sidePanel().querySelector('[data-testid="terminal-tab"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="side-terminal-toggle"]')?.getAttribute("aria-label")).toBe("Terminal");
    expect(sidePanel().querySelector('[data-testid="side-databases-toggle"]')?.getAttribute("aria-label")).toBe("Database");
    expect(sidePanel().querySelector('[data-testid="side-toggle-divider"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid^="dock-refresh"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="pane-tabs-refresh"]')).toBeNull();
    // No movable-pane menus / flip / reset controls exist.
    expect(sidePanel().querySelector('[data-testid="dock-menu-side"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="dock-side-flip"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="dock-reset"]')).toBeNull();
  });

  it("always shows the Git pane in the fixed Side panel, also outside a git repository", async () => {
    page.unmount();
    replies["git.repos"] = { repos: [{ path: "/p/demo", rel: "", kind: "main", branch: "main" }] };
    await mount();
    await openSide();
    const tabs = [...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab);
    expect(tabs).toEqual(["files", "git", "work"]);
    page.unmount();
    replies["git.repos"] = { repos: [] };
    await mount();
    await openSide();
    expect([...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab)).toEqual(["files", "git", "work"]);
  });

  it("honors an existing stored panel choice from the old toggle keys and migrates the old Side panel key", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.sidePanelHidden", "0");
    localStorage.setItem("agent-deck.terminalOpen", "1");
    replies["terminal.list"] = { terminals: [{ id: "t1", title: "Terminal 1" }] };
    replies["terminal.attach"] = { buffer: "" };
    await mount();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("agent-deck.sidePanelHidden")).toBeNull();
    expect(localStorage.getItem("agent-deck.sidePanelOpen")).toBe("1");
    await vi.waitFor(() => expect(bottomPanel()).not.toBeNull());
  });

  it("migrates an old hidden Side panel key to the collapsed default and removes it", async () => {
    page.unmount();
    localStorage.setItem("agent-deck.sidePanelHidden", "1");
    await mount();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem("agent-deck.sidePanelHidden")).toBeNull();
    expect(localStorage.getItem("agent-deck.sidePanelOpen")).toBeNull();
  });

  it("the Terminal icon opens the Bottom panel, maximizes / restores, hides, and remembers being open and its height", async () => {
    replies["terminal.list"] = { terminals: [{ id: "t1", title: "Terminal 1" }] };
    replies["terminal.attach"] = { buffer: "" };
    await openSide();
    const entry = () => sidePanel().querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!;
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

    localStorage.setItem("agent-deck.terminalHeight", "320");
    page.unmount();
    await mount();
    await openSide();
    sidePanel().querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!.click();
    await settle();
    expect(page.el.querySelector<HTMLElement>('[data-testid="work-area"]')!.style.getPropertyValue("--terminal-h")).toBe("320px");
  });

  it("the Terminal and Database icons attach, switch and close independent bottom tabs", async () => {
    replies["terminal.list"] = { terminals: [{ id: "t1", title: "Terminal 1" }] };
    replies["terminal.attach"] = { buffer: "" };
    replies["databases.list"] = {
      machine: { status: "ok", platform: "linux", sources: [{ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" }] },
      projects: { status: "ok", sources: [{ key: "project:/p/demo:docker-compose.yml:db", kind: "postgres", status: "not_running", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432", projectCwd: "/p/demo", composeRel: "docker-compose.yml", service: "db" }] },
    };
    await openSide();
    const term = () => sidePanel().querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!;
    const db = () => sidePanel().querySelector<HTMLElement>('[data-testid="side-databases-toggle"]')!;
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["false", "false"]);
    term().click();
    await settle();
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["true", "false"]);
    expect(page.el.querySelector('[data-testid="terminal-panel"]')?.getAttribute("data-dock")).toBe("bottom");

    db().click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="project-databases"]')).not.toBeNull());
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["false", "true"]);
    const bottomTabs = () => [...bottomPanel()!.querySelectorAll<HTMLElement>("[data-pane-tab]")].map((t) => t.dataset.paneTab);
    expect(bottomTabs()).toEqual(["terminal", "databases"]);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="project-databases-source"]')?.textContent).toContain("PostgreSQL"));
    expect(page.el.querySelector('[data-testid="project-databases"]')?.textContent).not.toContain("Redis");

    term().click();
    await settle();
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["true", "false"]);
    expect(page.el.querySelector('[data-testid="terminal-panel"]')?.getAttribute("data-dock")).toBe("bottom");

    // Closing the visible Terminal tab leaves the Databases tab open and switches to it.
    term().click();
    await settle();
    expect(bottomPanel()).not.toBeNull();
    expect(bottomTabs()).toEqual(["databases"]);
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["false", "true"]);
    expect(page.el.querySelector('[data-testid="project-databases-source"]')?.textContent).toContain("PostgreSQL");

    // Re-attaching Terminal to the existing dock appends its tab and shows it.
    term().click();
    await settle();
    expect(bottomTabs()).toEqual(["terminal", "databases"]);
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["true", "false"]);

    db().click();
    await settle();
    expect(db().getAttribute("aria-pressed")).toBe("true");
    // Closing the visible Databases tab leaves the Terminal tab open in the dock.
    db().click();
    await settle();
    expect(bottomPanel()).not.toBeNull();
    expect(bottomTabs()).toEqual(["terminal"]);
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["true", "false"]);
    expect(page.el.querySelector('[data-testid="terminal-panel"]')?.getAttribute("data-dock")).toBe("bottom");

    // Closing the last tab closes the dock.
    term().click();
    await settle();
    expect(bottomPanel()).toBeNull();
    expect([term().getAttribute("aria-pressed"), db().getAttribute("aria-pressed")]).toEqual(["false", "false"]);

    // The open state, attached tabs and the last bottom pane survive a reload.
    term().click();
    await settle();
    db().click();
    await settle();
    await remount();
    await openSide();
    expect(sidePanel().querySelector('[data-testid="side-databases-toggle"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(page.el.querySelector('[data-testid="project-databases"]')).not.toBeNull();
    expect(bottomTabs()).toEqual(["terminal", "databases"]);
  });

  it("the Database icon is disabled with a tooltip and no action when no project is open", async () => {
    page.unmount();
    Object.assign(replies, { "session.list": { sessions: [item(ID, "Demo")], projects: [] } });
    await mount();
    await openSide();
    const db = () => sidePanel().querySelector<HTMLElement>('[data-testid="side-databases-toggle"]')!;
    expect(db().getAttribute("aria-disabled")).toBeNull();
    page.el.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    await settle();
    expect(db().getAttribute("aria-disabled")).toBe("true");
    expect(db().getAttribute("aria-label")).toContain("No project is open");
    expect(db().getAttribute("title")).toContain("No project is open");
    db().click();
    await settle();
    expect(bottomPanel()).toBeNull();
    expect(sent.some((m) => m.type === "databases.list")).toBe(false);
  });

  it("pane tabs switch, remember the last selected pane, and the Files pane's own refresh re-reads it", async () => {
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await openSide();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    const before = fsLists();
    expect(sidePanel().querySelector('[data-testid="dock-refresh-side"]')).toBeNull();
    page.el.querySelector<HTMLElement>('[data-testid="files-refresh"]')!.click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);

    const git = () => sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')!;
    const files = () => sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')!;
    git().click();
    await settle();
    expect(git().getAttribute("aria-selected")).toBe("true");
    files().click();
    await settle();
    expect(files().getAttribute("aria-selected")).toBe("true");
    git().click();
    await settle();

    await remount();
    await openSide();
    expect(sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')!.getAttribute("aria-selected")).toBe("true");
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
    expect(sidePanel().querySelector('[data-testid^="dock-refresh"]')).toBeNull();
    expect(sidePanel().querySelector('[data-testid="pane-tabs-refresh"]')).toBeNull();
    const iframe = sidePanel().querySelector<HTMLIFrameElement>('[data-testid="addon-frame-example-pane"]')!;
    expect(iframe).not.toBeNull();
    const posted: Record<string, unknown>[] = [];
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: { postMessage: (m: Record<string, unknown>) => posted.push(m) } });
    iframe.dispatchEvent(new Event("load"));
    await settle();
    expect(posted).toContainEqual(expect.objectContaining({ v: 1, type: "init", addon: "example", role: "pane", view: "stats", session: ID, side: "local", cwd: "/p/demo" }));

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
    expect(tabs).toEqual(["files", "git", "work"]);
    expect(sidePanel().querySelector('[data-testid="pane-files"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("the narrow Pane sheet has no global refresh; the pane's own refresh works inside the sheet", async () => {
    page.unmount();
    screen.width = 390;
    replies["fs.list"] = { entries: [] };
    await import("@/files/files-panel.svelte");
    await mount();
    (await panesButton()).click();
    await settle();
    expect(page.el.querySelector('[data-testid="pane-tabs-refresh"]')).toBeNull();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull());
    const fsLists = () => sent.filter((m) => m.type === "fs.list" && m.path === "/p/demo").length;
    const before = fsLists();
    page.el.querySelector<HTMLElement>('[data-testid="file-tree"]')!.closest('[data-testid="pane-sheet"]')!
      .querySelector<HTMLElement>('[data-testid="files-refresh"]')!.click();
    await settle();
    expect(fsLists()).toBeGreaterThan(before);
  });
});

const dbList = {
  machine: { status: "ok", platform: "linux", sources: [{ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" }] },
  projects: {
    status: "ok",
    sources: [
      { key: "project:/p/demo:docker-compose.yml:db", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432", projectCwd: "/p/demo", composeRel: "docker-compose.yml", service: "db" },
      { key: "project:/p/other:compose.yaml:cache", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5433, address: "127.0.0.1:5433", projectCwd: "/p/other", composeRel: "compose.yaml", service: "cache" },
    ],
  },
};

describe("Project Databases bottom pane", () => {
  const dbCalls = () => sent.filter((m) => m.type === "databases.list").length;

  it("shows only the current Project's Project sources, follows the shown Session's Project, and does not rescan on collapse/reopen", async () => {
    const B = "66666666-7777-8888-9999-000000000000";
    page.unmount();
    replies["session.list"] = { sessions: [item(ID, "Demo"), item(B, "Other", "/p/other")], projects: ["/p/demo", "/p/other"] };
    replies["session.subscribe"] = (m: { sessionId: string }) => ({ logEpoch: "e1", session: m.sessionId === B ? item(B, "Other", "/p/other") : item(ID, "Demo") });
    replies["databases.list"] = dbList;
    await mount();
    await openSide();
    sidePanel().querySelector<HTMLElement>('[data-testid="side-databases-toggle"]')!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="project-databases-source"]')?.textContent).toContain("PostgreSQL"));
    expect.soft(dbCalls(), "dbCalls()").toBe(1);
    const paneText = () => page.el.querySelector('[data-testid="project-databases"]')!.textContent!;
    expect.soft(paneText(), "paneText()").toContain("127.0.0.1:5432");
    expect.soft(paneText(), "paneText()").not.toContain("127.0.0.1:5433");
    expect.soft(paneText(), "paneText()").not.toContain("Redis");

    // Collapse and reopen the same Project: the previous results stay, no automatic rescan.
    sidePanel().querySelector<HTMLElement>('[data-testid="side-databases-toggle"]')!.click();
    await settle();
    expect.soft(bottomPanel(), "bottomPanel()").toBeNull();
    sidePanel().querySelector<HTMLElement>('[data-testid="side-databases-toggle"]')!.click();
    await settle();
    expect.soft(dbCalls(), "dbCalls()").toBe(1);
    expect.soft(paneText(), "paneText()").toContain("127.0.0.1:5432");

    // Own Refresh rescans.
    page.el.querySelector<HTMLElement>('[data-testid="project-databases-refresh"]')!.click();
    await vi.waitFor(() => expect(dbCalls()).toBe(2));

    // Switching the shown Session to another Project scans the new Project once and hides the old one.
    page.el.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${B}"]`)!.click();
    await vi.waitFor(() => expect(dbCalls()).toBe(3));
    await vi.waitFor(() => expect(paneText()).toContain("127.0.0.1:5433"));
    expect.soft(paneText(), "paneText()").not.toContain("127.0.0.1:5432");
    await settle(120);
    expect.soft(dbCalls(), "dbCalls()").toBe(3);
  });

  it("narrow Pane sheet lists Project Databases and renders the current Project's sources inside the sheet", async () => {
    page.unmount();
    screen.width = 390;
    replies["databases.list"] = dbList;
    await mount();
    (await panesButton()).click();
    await settle();
    const sheet = () => page.el.querySelector<HTMLElement>('[data-testid="pane-sheet"]')!;
    expect.soft([...sheet().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab), "[...sheet().querySelectorAll<HTMLElement>('[role=\"tablist\"] [role=\"tab\"]')].map((t) => t.dataset").toEqual(
      expect.arrayContaining(["terminal", "databases"]),
    );
    expect.soft(sheet().querySelector('[data-testid="pane-tabs-refresh"]'), "sheet().querySelector('[data-testid=\"pane-tabs-refresh\"]')").toBeNull();
    sheet().querySelector<HTMLElement>('[data-testid="pane-databases"]')!.click();
    await vi.waitFor(() => expect(sheet().querySelector('[data-testid="project-databases-source"]')?.textContent).toContain("PostgreSQL"));
    expect.soft(sheet().querySelector('[data-testid="project-databases"]'), "sheet().querySelector('[data-testid=\"project-databases\"]')").not.toBeNull();
    expect.soft(sheet().querySelector('[data-testid="project-databases-refresh"]'), "sheet().querySelector('[data-testid=\"project-databases-refresh\"]')").not.toBeNull();
    expect.soft(sheet().textContent, "sheet().textContent").not.toContain("Redis");
  });
});

describe("Work pane", () => {
  const workResult = (filter: string) => {
    const openSpec = { source: "scratch" as const, slug: "login", title: "Login flow", path: "/p/demo/.scratch/login/spec.md", status: "open" as const, progress: { done: 1, total: 3 } };
    const closedSpec = { source: "github" as const, id: "9", title: "Old spec", status: "closed" as const };
    const ticket = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
      id,
      title,
      source: "scratch" as const,
      status: "ready-for-agent",
      labels: [],
      blockers: [],
      blocked: false,
      claimed: false,
      completed: false,
      frontier: true,
      feature: "login",
      path: `/p/demo/.scratch/login/issues/${id.split("/")[1]}-x.md`,
      ...extra,
    });
    const tickets = [
      { ...ticket("login/01", "Add form"), parentKey: "scratch:login" },
      { ...ticket("login/02", "Blocked work", { blockers: ["01"], blocked: true, frontier: false }), parentKey: "scratch:login" },
      ticket("loose/01", "Loose ticket"),
    ];
    return {
      specs: filter === "closed" ? [closedSpec] : [openSpec],
      tickets: filter === "closed" ? [] : tickets,
      artifacts: [{ path: "/p/demo/.scratch/login/report.html", title: "Login report", feature: "login" }],
      tracker: { kind: "local" as const, available: true as const },
      source: "scratch" as const,
      fallback: false,
    };
  };
  const workCalls = () => sent.filter((m) => m.type === "work.list");

  it("replaces Spec/Tickets/Artifacts with one Work tab, shows the grouped list, remembers filter/view, refreshes fresh and does not refetch on tab switches", async () => {
    page.unmount();
    replies["work.list"] = (m: { filter?: string }) => workResult(m.filter ?? "open");
    replies["spec.read"] = { source: "scratch", slug: "login", title: "Login flow", path: "/p/demo/.scratch/login/spec.md", markdown: "# Login flow\n", mtime: 10 };
    replies["ticket.read"] = {};
    replies["tickets.read"] = (m: { id: string }) => ({ ticket: { id: m.id, title: "Add form", source: "scratch", status: "ready-for-agent", labels: [], blockers: [], blocked: false, claimed: false, completed: false, frontier: true, feature: "login", path: "/p/demo/.scratch/login/issues/01-x.md", body: "# 01: Add form\n", acceptance: [] } });
    replies["fs.read"] = { content: "# 01: Add form\n", mtime: 10 };
    await mount();
    await openSide();
    expect.soft(sidePanel().querySelector('[data-testid="pane-plan"]'), "sidePanel().querySelector('[data-testid=\"pane-plan\"]')").toBeNull();
    expect.soft(sidePanel().querySelector('[data-testid="pane-tickets"]'), "sidePanel().querySelector('[data-testid=\"pane-tickets\"]')").toBeNull();
    expect.soft(sidePanel().querySelector('[data-testid="pane-artifacts"]'), "sidePanel().querySelector('[data-testid=\"pane-artifacts\"]')").toBeNull();
    expect.soft(sidePanel().querySelector('[data-testid="pane-work"]'), "sidePanel().querySelector('[data-testid=\"pane-work\"]')").toBeTruthy();
    // Work loads only when its pane is shown.
    expect.soft(workCalls(), "Work loads only when its pane is shown.").toEqual([]);
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-work"]')!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="spec-row"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(workCalls(), "workCalls()").toEqual([expect.objectContaining({ cwd: "/p/demo", filter: "open" })]);
    expect.soft(page.el.querySelector('[data-testid="work-panel"]')!.textContent, "page.el.querySelector('[data-testid=\"work-panel\"]')!.textContent").toContain("Login flow");
    expect.soft(page.el.querySelector('[data-testid="work-spec-progress"]')!.textContent, "page.el.querySelector('[data-testid=\"work-spec-progress\"]')!.textContent").toBe("1/3");
    expect.soft(page.el.querySelector('[data-testid="work-unlinked-group"]'), "page.el.querySelector('[data-testid=\"work-unlinked-group\"]')").not.toBeNull();
    expect.soft(page.el.querySelectorAll('[data-testid="ticket-row"]'), "page.el.querySelectorAll('[data-testid=\"ticket-row\"]')").toHaveLength(2);

    // Switching tabs does not re-request the list.
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-files"]')!.click();
    await settle();
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-work"]')!.click();
    await settle();
    expect.soft(workCalls(), "workCalls()").toHaveLength(1);

    // Status filter requests the server-side closed result and is remembered per browser.
    page.el.querySelector<HTMLElement>('[data-testid="work-filter-closed"]')!.click();
    await vi.waitFor(() => expect(workCalls().some((m) => m.filter === "closed")).toBe(true));
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="spec-row"]')!.textContent).toContain("Old spec"));
    expect.soft(localStorage.getItem("agent-deck.workFilter"), "localStorage.getItem(\"agent-deck.workFilter\")").toBe("closed");

    // Artifacts is the second Work view and is remembered too.
    page.el.querySelector<HTMLElement>('[data-testid="work-view-artifacts"]')!.click();
    await settle();
    expect.soft(page.el.querySelector('[data-testid="scratch-artifact-row"]')!.textContent, "page.el.querySelector('[data-testid=\"scratch-artifact-row\"]')!.textContent").toContain("Login report");
    expect.soft(localStorage.getItem("agent-deck.workView"), "localStorage.getItem(\"agent-deck.workView\")").toBe("artifacts");

    // Work's own Refresh forces fresh and refreshes the open detail.
    page.el.querySelector<HTMLElement>('[data-testid="work-view-artifacts"]')!.click();
    await settle();
    page.el.querySelector<HTMLElement>('[data-testid="work-filter-open"]')!.click();
    await vi.waitFor(() => expect(workCalls().some((m) => m.filter === "open")).toBe(true));
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="spec-row"]')?.getAttribute("data-spec-key")).toBe("scratch:login"));
    page.el.querySelector<HTMLElement>('[data-testid="work-refresh"]')!.click();
    await vi.waitFor(() => expect(workCalls().some((m) => m.fresh === true)).toBe(true));

    // Spec row opens the existing WorkDetailDialog.
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="spec-row"]')).not.toBeNull());
    page.el.querySelector<HTMLElement>('[data-testid="spec-row"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="work-detail-dialog"]')).not.toBeNull());
    await vi.waitFor(() => expect(document.querySelector('[data-testid="spec-preview"]')).not.toBeNull());
    await settle();

    // The remembered filter/view survive a reload.
    await remount();
    await openSide();
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-work"]')!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="work-panel"]')).not.toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="work-filter-open"]')!.getAttribute("aria-pressed")).toBe("true"));
    expect.soft(page.el.querySelector('[data-testid="work-view-artifacts"]')!.getAttribute("aria-pressed"), "page.el.querySelector('[data-testid=\"work-view-artifacts\"]')!.getAttribute(\"aria-pressed\")").toBe("false");
  });

  it("palette has pane.work and none of the removed Spec/Tickets/Artifacts pane commands", async () => {
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const ids = [...document.querySelectorAll<HTMLElement>("[data-id]")].map((e) => e.dataset.id);
    expect.soft(ids, "ids").toContain("pane.work");
    expect.soft(ids.filter((id) => id?.startsWith("pane.")), "ids.filter((id) => id?.startsWith(\"pane.\"))").toEqual(["pane.files", "pane.git", "pane.work"]);
    for (const gone of ["pane.changes", "pane.graph", "pane.plan", "pane.tickets", "pane.artifacts"]) expect.soft(ids, "ids").not.toContain(gone);
    const text = document.querySelector('[data-testid="palette"]')!.textContent!;
    expect.soft(text, "text").not.toContain("Show spec");
    expect.soft(text, "text").not.toContain("Show tickets");
    expect.soft(text, "text").not.toContain("Show artifacts");
  });

  it("opens the full-size relation graph from the Work header, shares the filter and opens a node's detail dialog", async () => {
    page.unmount();
    replies["work.list"] = (m: { filter?: string }) => workResult(m.filter ?? "open");
    replies["spec.read"] = { source: "github", id: "9", title: "Old spec", status: "closed", markdown: "# Old spec\n" };
    await mount();
    await openSide();
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-work"]')!.click();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="spec-row"]')).not.toBeNull(), { timeout: 5000 });
    const opener = page.el.querySelector<HTMLButtonElement>('[data-testid="work-graph-open"]')!;
    expect.soft(opener.getAttribute("aria-label"), "opener.getAttribute(\"aria-label\")").toBe("Relation graph");
    opener.focus();
    opener.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="work-graph-dialog"]')).not.toBeNull());
    await settle();
    const dialog = () => document.querySelector<HTMLElement>('[data-testid="work-graph-dialog"]');
    expect.soft(dialog()!.getAttribute("role"), "dialog()!.getAttribute(\"role\")").toBe("dialog");
    expect.soft(dialog()!.getAttribute("aria-modal"), "dialog()!.getAttribute(\"aria-modal\")").toBe("true");
    expect.soft(dialog()!.className, "dialog()!.className").toContain("1600px");
    expect.soft(dialog()!.querySelector('[data-testid="work-graph-title"]')!.textContent, "dialog()!.querySelector('[data-testid=\"work-graph-title\"]')!.textContent").toBe("Relation graph");
    expect.soft(dialog()!.contains(document.activeElement), "dialog()!.contains(document.activeElement)").toBe(true);
    const nodes = () => [...document.querySelectorAll<HTMLElement>('[data-testid="work-graph-node"]')];
    expect.soft(nodes().map((n) => n.dataset.nodeKey), "nodes().map((n) => n.dataset.nodeKey)").toEqual(["scratch:login", "ticket:login/01", "ticket:login/02", "ticket:loose/01"]);
    const edges = () => [...document.querySelectorAll<HTMLElement>('[data-testid="work-graph-edge"]')];
    expect.soft(edges().filter((e) => e.dataset.edgeKind === "parent").map((e) => `${e.dataset.from}->${e.dataset.to}`), "edges().filter((e) => e.dataset.edgeKind === \"parent\").map((e) => `${e.dataset.from}->${e.dataset.").toEqual([
      "scratch:login->ticket:login/01",
      "scratch:login->ticket:login/02",
    ]);
    expect.soft(edges().filter((e) => e.dataset.edgeKind === "blocker").map((e) => `${e.dataset.from}->${e.dataset.to}`), "edges().filter((e) => e.dataset.edgeKind === \"blocker\").map((e) => `${e.dataset.from}->${e.dataset").toEqual(["ticket:login/02->ticket:login/01"]);

    // The graph has no filter toggle of its own; switching the Work list filter and reopening shows the closed set.
    expect.soft(document.querySelector('[data-testid="work-graph-filter"]'), "document.querySelector('[data-testid=\"work-graph-filter\"]')").toBeNull();
    document.querySelector<HTMLElement>('[data-testid="work-graph-close"]')!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull());
    page.el.querySelector<HTMLElement>('[data-testid="work-filter-closed"]')!.click();
    await vi.waitFor(() => expect(workCalls().some((m) => m.filter === "closed")).toBe(true));
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="work-filter-closed"]')!.getAttribute("aria-pressed")).toBe("true"));
    expect.soft(localStorage.getItem("agent-deck.workFilter"), "localStorage.getItem(\"agent-deck.workFilter\")").toBe("closed");
    opener.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="work-graph-node"][data-node-key="github:9"]')).not.toBeNull());

    // Clicking a node closes the graph and opens the existing detail dialog; closing it returns focus to the graph button.
    document.querySelector<HTMLElement>('[data-testid="work-graph-node"][data-node-key="github:9"]')!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull());
    await vi.waitFor(() => expect(document.querySelector('[data-testid="work-detail-dialog"]')).not.toBeNull());
    await vi.waitFor(() => expect(document.querySelector('[data-testid="spec-preview"]')).not.toBeNull());
    expect.soft(document.querySelectorAll('[aria-modal="true"]'), "document.querySelectorAll('[aria-modal=\"true\"]')").toHaveLength(1);
    document.querySelector<HTMLElement>('[data-testid="work-dialog-close"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="work-detail-dialog"]')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("narrow Pane sheet lists Work and renders the Work pane inside the sheet", async () => {
    page.unmount();
    screen.width = 390;
    replies["work.list"] = (m: { filter?: string }) => workResult(m.filter ?? "open");
    await mount();
    (await panesButton()).click();
    await settle();
    const sheet = () => page.el.querySelector<HTMLElement>('[data-testid="pane-sheet"]')!;
    expect.soft([...sheet().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')].map((t) => t.dataset.paneTab), "[...sheet().querySelectorAll<HTMLElement>('[role=\"tablist\"] [role=\"tab\"]')].map((t) => t.dataset").toContain("work");
    sheet().querySelector<HTMLElement>('[data-testid="pane-work"]')!.click();
    await vi.waitFor(() => expect(sheet().querySelector('[data-testid="work-panel"]')).not.toBeNull(), { timeout: 5000 });
    expect.soft(sheet().querySelector('[data-testid="work-refresh"]'), "sheet().querySelector('[data-testid=\"work-refresh\"]')").not.toBeNull();
    expect.soft(workCalls(), "workCalls()").toHaveLength(1);
  });
});

describe("Session files open in the file dialog", () => {
  const ent = (path: string, isDir = false) => ({ name: path.split("/").at(-1)!, path, isDir });
  const treeReplies = () => {
    replies["fs.list"] = (m: { path?: string }) => ({ entries: m.path === "/p/demo/src" ? [ent("/p/demo/src/a.ts")] : m.path === "/p/demo" ? [ent("/p/demo/src", true)] : [] });
    replies["fs.read"] = { content: "export const a = 1;", mtime: 1 };
    replies["fs.search"] = (m: { query?: string }) => ({ paths: m.query ? ["src/a.ts"] : [] });
  };
  const dialog = () => document.querySelector<HTMLElement>('[data-testid="file-dialog"]');
  const filesTabs = () => [...(dialog()?.querySelectorAll<HTMLElement>('[data-testid="editor-tab"]') ?? [])];
  const waitFilesEditor = async (path: string) => {
    await vi.waitFor(() => expect(dialog()).not.toBeNull(), { timeout: 5000 });
    await vi.waitFor(() => expect(filesTabs().map((t) => t.getAttribute("title"))).toEqual([path]), { timeout: 5000 });
  };
  const fillQuickOpen = async (rel: string) => {
    await press({ key: "p", code: "KeyP", ctrlKey: true });
    const input = document.querySelector<HTMLInputElement>('[data-testid="quick-open-input"]');
    expect(input, "quick open input").not.toBeNull();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, rel);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(`[role="option"][data-path="${rel}"]`), rel).not.toBeNull(), { timeout: 3000 });
    return input!;
  };

  it("opens a Session file from the tree and Quick Open in the Files pane, never as a main-area tab or twice", async () => {
    page.unmount();
    treeReplies();
    await import("@/files/files-panel.svelte");
    await mount();
    await openSide();
    const row = (p: string) => page.el.querySelector<HTMLElement>(`[data-testid="tree-entry"][data-path="${p}"]`);
    await vi.waitFor(() => expect(row("/p/demo/src"), "src folder").not.toBeNull(), { timeout: 5000 });
    row("/p/demo/src")!.click();
    await settle();
    await vi.waitFor(() => expect(row("/p/demo/src/a.ts"), "a.ts").not.toBeNull(), { timeout: 5000 });
    row("/p/demo/src/a.ts")!.click();
    await settle();
    await waitFilesEditor("/p/demo/src/a.ts");
    expect(tabIds(page.el)).toEqual([ID]);
    expect(page.el.querySelector('[data-tab-id^="file:"]')).toBeNull();
    // Quick Open (Enter) opens the same file in the dialog, with no duplicate tab and no top-level file tab.
    document.querySelector<HTMLElement>('[data-testid="viewer-close"]')!.click();
    await vi.waitFor(() => expect(dialog()).toBeNull(), { timeout: 3000 });
    const input = await fillQuickOpen("src/a.ts");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector('[data-testid="quick-open"]')).toBeNull();
    expect(tabIds(page.el)).toEqual([ID]);
    await waitFilesEditor("/p/demo/src/a.ts");
    expect(filesTabs()).toHaveLength(1);
  });

  it("Quick Open Alt+Enter also opens in the Files pane and creates no file tab", async () => {
    page.unmount();
    treeReplies();
    await import("@/files/files-panel.svelte");
    await mount();
    await openSide();
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="file-tree"]')).not.toBeNull(), { timeout: 5000 });
    const input = await fillQuickOpen("src/a.ts");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector('[data-testid="quick-open"]')).toBeNull();
    expect(tabIds(page.el)).toEqual([ID]);
    await waitFilesEditor("/p/demo/src/a.ts");
  });

  it("restores an old persisted file tab and draft into the Files pane and cleans the removed tab records", async () => {
    page.unmount();
    treeReplies();
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, `file:${ID}:/p/demo/src/a.ts`, `artifact:${ID}:p1`]));
    localStorage.setItem("agent-deck.editorTabs", JSON.stringify({ v: 2, tabs: [{ path: "/p/demo/src/a.ts", side: "local", item: true }], recent: [] }));
    sessionStorage.setItem("agent-deck.editorDrafts", JSON.stringify({ "file@local:/p/demo/src/a.ts": { draft: "DRAFT", mtime: 1 } }));
    await import("@/files/files-panel.svelte");
    await mount();
    await openSide();
    const row = (p: string) => page.el.querySelector<HTMLElement>(`[data-testid="tree-entry"][data-path="${p}"]`);
    // Restoring the tabs selects the restored file and reveals it in the tree.
    await vi.waitFor(() => expect(row("/p/demo/src/a.ts")).not.toBeNull(), { timeout: 5000 });
    row("/p/demo/src/a.ts")!.click();
    await settle();
    await waitFilesEditor("/p/demo/src/a.ts");
    await vi.waitFor(() => expect(dialog()!.querySelector(".cm-content")?.textContent).toContain("DRAFT"), { timeout: 5000 });
    expect(tabIds(page.el)).toEqual([ID]);
    expect(JSON.parse(localStorage.getItem("agent-deck.tabs")!)).toEqual([ID]);
  });
});

describe("narrow Pane sheet", () => {
  const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
  const sheet = () => q('[data-testid="pane-sheet"]');
  const sheetTabs = () => [...(sheet()?.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]') ?? [])].map((t) => t.dataset.paneTab);
  const openSheet = async () => {
    (await panesButton()).click();
    await settle();
  };
  const gitRepo = { repos: [{ path: "/p/demo", rel: "", kind: "main" as const, branch: "main" }] };

  it("narrow: the session stays in the main area and the Panes button opens a full-screen Pane sheet; selecting, Back, Escape and Close return to the session", async () => {
    page.unmount();
    screen.width = 390;
    replies["fs.list"] = { entries: [] };
    replies["git.repos"] = gitRepo;
    await import("@/files/files-panel.svelte");
    await mount();
    expect.soft(sidePanel().parentElement!.classList.contains("hidden"), "side panel hidden below lg").toBe(true);
    expect.soft(bottomPanel(), "bottom panel absent below lg").toBeNull();
    expect.soft(q('[data-testid="pane-tabs-refresh"]'), "old narrow pane switcher removed").toBeNull();
    expect.soft(q('[data-testid="pane-session"]'), "old narrow session tab removed").toBeNull();
    const area = q('[data-testid="session-area"]')!;
    expect.soft(area.classList.contains("hidden"), "main area shows the session").toBe(false);
    const button = await panesButton();
    expect.soft(button.getAttribute("aria-label"), "Panes button label").toBe("Panes");
    expect.soft(button?.closest('[data-testid="tui-session-header"]'), "Panes button in the session header").not.toBeNull();
    expect.soft(sheet(), "sheet closed initially").toBeNull();

    button!.focus();
    await openSheet();
    expect.soft(sheet(), "Panes opens the Pane sheet").not.toBeNull();
    expect.soft(sheet()?.tagName, "sheet is a labelled section").toBe("SECTION");
    expect.soft(sheet()?.getAttribute("aria-label"), "sheet label").toBe("Panes");
    expect.soft(sheetTabs(), "sheet lists the fixed panes").toEqual(["files", "git", "work", "terminal", "databases"]);
    expect.soft(q('[data-testid="pane-session"]'), "no session tab in the sheet").toBeNull();
    expect.soft(q('[data-testid="pane-files"]')?.getAttribute("aria-selected"), "Files is the default selected pane").toBe("true");
    await vi.waitFor(() => expect(q('[data-testid="file-tree"]')).not.toBeNull());
    expect.soft(q('[data-testid="file-tree"]')?.closest('[data-testid="pane-sheet"]'), "Files content renders inside the sheet").not.toBeNull();
    expect.soft(q('[data-testid="file-tree"]')?.closest('[data-testid="session-area"]'), "Files content not inside the session area").toBeNull();
    expect.soft(area.classList.contains("hidden"), "session area hidden behind the sheet").toBe(true);

    q('[data-testid="pane-git"]')!.click();
    await settle();
    expect.soft(q('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "Git selected").toBe("true");
    await vi.waitFor(() => expect(q('[data-testid="git-pane"]')).not.toBeNull());
    expect.soft(q('[data-testid="git-pane"]')?.closest('[data-testid="pane-sheet"]'), "Git content renders inside the sheet").not.toBeNull();

    q('[data-testid="pane-sheet-back"]')!.click();
    await settle();
    expect.soft(sheet(), "Back closes the sheet").toBeNull();
    expect.soft(area.classList.contains("hidden"), "session area shown again").toBe(false);
    expect.soft(document.activeElement, "focus returns to the Panes button").toBe(button);

    await openSheet();
    expect.soft(q('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "selected pane remembered").toBe("true");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect.soft(sheet(), "Escape closes the sheet").toBeNull();

    await openSheet();
    q('[data-testid="pane-sheet-close"]')!.click();
    await settle();
    expect.soft(sheet(), "Close closes the sheet").toBeNull();
  });

  it("narrow Pane sheet filters panes by git and addon phone rules, keeps a valid pane when the width changes, and remembers the selected pane", async () => {
    page.unmount();
    screen.width = 800;
    replies["addons.list"] = { addons: [ADDON_PHONE], picks: {} };
    replies["git.repos"] = { repos: [] };
    await mount();
    const button = await panesButton();
    expect.soft(button.getAttribute("aria-label"), "Panes button exists below lg at tablet width").toBe("Panes");
    button.click();
    await settle();
    expect.soft(sheetTabs(), "Git is always present; addon phone views shown above the phone breakpoint").toEqual([
      "files",
      "git",
      "work",
      "terminal",
      "databases",
      "addon:example:stats",
      "addon:example:desktop",
    ]);
    q('[data-testid="pane-addon:example:desktop"]')!.click();
    await settle();
    expect.soft(q('[data-testid="pane-addon:example:desktop"]')?.getAttribute("aria-selected"), "desktop addon selected").toBe("true");

    resize(390);
    await settle();
    expect.soft(sheet(), "sheet stays open after narrowing").not.toBeNull();
    expect.soft(sheetTabs(), "phone rule drops the phone:false addon view").toEqual(["files", "git", "work", "terminal", "databases", "addon:example:stats"]);
    expect.soft(q('[data-testid="pane-files"]')?.getAttribute("aria-selected"), "falls back to an available pane").toBe("true");

    resize(800);
    await settle();
    expect.soft(q('[data-testid="pane-addon:example:desktop"]')?.getAttribute("aria-selected"), "desktop addon returns as the selected pane").toBe("true");
  });

  it("narrow Pane sheet keeps Shell Terminal available to start, but falls back from a stored unavailable terminal selection", async () => {
    page.unmount();
    screen.width = 390;
    localStorage.setItem("agent-deck.paneTabs", JSON.stringify({ narrow: "terminal" }));
    await mount();
    (await panesButton()).click();
    await settle();
    expect.soft(sheetTabs(), "Shell Terminal and Project Databases stay listed").toEqual(expect.arrayContaining(["terminal", "databases"]));
    expect.soft(q('[data-testid="pane-terminal"]')?.getAttribute("aria-selected"), "unavailable terminal is not the shown pane").not.toBe("true");
    expect.soft(q('[data-testid="pane-files"]')?.getAttribute("aria-selected"), "falls back to an available pane").toBe("true");
  });

  it("narrow: the Project menu Databases jump opens the Pane sheet on Project Databases for that Project", async () => {
    page.unmount();
    screen.width = 390;
    replies["databases.list"] = dbList;
    await mount();
    page.el.querySelector<HTMLElement>('[data-testid="open-drawer"]')!.click();
    await settle();
    await vi.waitFor(() => expect(page.el.querySelector('[data-cwd="/p/demo"] h3')).not.toBeNull(), { timeout: 3000 });
    page.el.querySelector<HTMLElement>('[data-cwd="/p/demo"] h3')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-databases"]')].at(-1)!;
    expect.soft(item, "group-menu-databases").not.toBeNull();
    item.click();
    await settle();
    expect.soft(q('[data-testid="pane-sheet"]'), "Pane sheet opened").not.toBeNull();
    expect.soft(q('[data-testid="pane-databases"]')?.getAttribute("aria-selected"), "Project Databases selected").toBe("true");
    await vi.waitFor(() => expect(q('[data-testid="project-databases-source"]')?.textContent).toContain("127.0.0.1:5432"), { timeout: 3000 });
    expect.soft(q('[data-testid="pane-sheet"]')!.contains(q('[data-testid="project-databases"]')), "pane rendered inside the sheet").toBe(true);
    expect.soft(q('[data-testid="project-databases"]')!.textContent, "q('[data-testid=\"project-databases\"]')!.textContent").not.toContain("127.0.0.1:5433");
  });

  it("narrow: Project menu Databases for a project without a session opens the sheet on Project Databases without a desktop draft panel target", async () => {
    page.unmount();
    screen.width = 390;
    replies["session.list"] = { sessions: [], projects: ["/p/other"] };
    replies["databases.list"] = dbList;
    await mount({ hash: "#" });
    const before = sent.length;
    page.el.querySelector<HTMLElement>('[data-testid="open-drawer"]')!.click();
    await settle();
    await vi.waitFor(() => expect(page.el.querySelector('[data-cwd="/p/other"] h3')).not.toBeNull(), { timeout: 3000 });
    page.el.querySelector<HTMLElement>('[data-cwd="/p/other"] h3')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    const menuItem = [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-databases"]')].at(-1)!;
    expect.soft(menuItem, "group-menu-databases").not.toBeNull();
    menuItem.click();
    await settle();
    expect.soft(q('[data-testid="pane-sheet"]'), "Pane sheet opened").not.toBeNull();
    expect.soft(q('[data-testid="pane-databases"]')?.getAttribute("aria-selected"), "Project Databases selected").toBe("true");
    await vi.waitFor(() => expect(q('[data-testid="project-databases-source"]')?.textContent).toContain("127.0.0.1:5433"), { timeout: 3000 });
    expect.soft(q('[data-testid="project-databases"]')!.textContent, "only the draft Project's sources").not.toContain("127.0.0.1:5432");
    // The draft target is scoped to the Pane sheet's Project Databases pane: no desktop panel data is fetched for it.
    const draftRequests = sent.slice(before).filter((m) => {
      const inDraft = m.cwd === "/p/other" || (typeof m.path === "string" && m.path.startsWith("/p/other"));
      return inDraft && ["git.repos", "fs.list", "work.list", "terminal.list"].includes(m.type);
    });
    expect.soft(draftRequests.map((m) => m.type), "no other pane data requested for the draft Project").toEqual([]);
    expect.soft(page.el.querySelector('[data-testid="side-panel"]'), "no desktop side panel draft target").toBeNull();
    expect.soft(page.el.querySelector('[data-testid="bottom-panel"]'), "no desktop bottom panel on narrow").toBeNull();
  });

  it("resizing between desktop and narrow keeps the session, selected pane and panel open state coherent without an orphan sheet", async () => {
    replies["git.repos"] = gitRepo;
    replies["terminal.list"] = { terminals: [{ id: "t1", title: "Terminal 1" }] };
    replies["terminal.attach"] = { buffer: "" };
    await openSide();
    await vi.waitFor(() => expect(sidePanel().querySelector('[data-testid="pane-files"]')).not.toBeNull());
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')!.click();
    await settle();
    expect.soft(sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "desktop Git selected").toBe("true");
    const terminalEntry = sidePanel().querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!;
    terminalEntry.click();
    await settle();
    await vi.waitFor(() => expect(bottomPanel()).not.toBeNull());
    // Go back to Git so the shared selected pane is Git while both desktop panels stay open.
    sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')!.click();
    await settle();

    resize(780);
    await settle();
    expect.soft(tabIds(page.el), "the session tab is kept").toEqual([ID]);
    expect.soft(sidePanel().parentElement!.classList.contains("hidden"), "side panel hidden below lg").toBe(true);
    expect.soft(bottomPanel(), "bottom panel hidden below lg").toBeNull();
    expect.soft(await panesButton(), "Panes button appears below lg").not.toBeNull();
    expect.soft(q('[data-testid="session-area"]')!.classList.contains("hidden"), "session stays the main area").toBe(false);

    await openSheet();
    expect.soft(sheet(), "sheet opens below lg").not.toBeNull();
    expect.soft(q('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "sheet shares the selected pane").toBe("true");
    expect.soft(q('[data-testid="git-pane"]')?.closest('[data-testid="pane-sheet"]'), "Git shows in the sheet").not.toBeNull();

    resize(1440);
    await settle();
    expect.soft(sheet(), "sheet closes when widening to desktop").toBeNull();
    expect.soft(q('[data-testid="panes-button"]'), "no Panes button on desktop").toBeNull();
    expect.soft(q('[data-testid="session-area"]')!.classList.contains("hidden"), "session visible on desktop").toBe(false);
    expect.soft(sidePanel().parentElement!.classList.contains("hidden"), "side panel stays open").toBe(false);
    expect.soft(sidePanel().querySelector<HTMLElement>('[data-testid="pane-git"]')?.getAttribute("aria-selected"), "desktop keeps Git selected").toBe("true");
    expect.soft(bottomPanel(), "bottom panel stays open").not.toBeNull();

    resize(780);
    await settle();
    expect.soft(sheet(), "the sheet does not reopen by itself").toBeNull();
    expect.soft(q('[data-testid="session-area"]')!.classList.contains("hidden"), "session still the main area").toBe(false);
  });
});
