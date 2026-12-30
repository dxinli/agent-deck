// @module-tag user-visible
// Split view of the whole shell (ports of packages/web/src/app.test.tsx 2765-3340, session-only): two Sessions, labels, active split, ratio, close, narrow.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { press, renderApp, replies, resetFakeDaemon, resize, screen, settle, tabIds } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const A = "11111111-2222-3333-4444-555555555555";
const B = "66666666-7777-8888-9999-000000000000";
const D = "dddddddd-2222-3333-4444-555555555555";
const item = (id: string, title: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true, ...extra });

let page: ReturnType<typeof renderApp>;
const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const tabEl = (id: string) => q(`[data-tab-id="${id}"]`)!;
const tabButton = (id: string) => tabEl(id).querySelector<HTMLElement>('[role="tab"]')!;
const splits = () => [...page.el.querySelectorAll<HTMLElement>('[data-testid="split"]')];
const splitFor = (id: string) => page.el.querySelector<HTMLElement>(`[data-testid="split"][data-session-id="${id}"]`)!;
const menuItems = () => [...(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))];
const openMenu = async (id: string) => {
  tabEl(id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
  await settle();
  return async (label: string) => {
    menuItems().find((i) => i.textContent === label)!.click();
    await settle();
  };
};

async function mount(opts: { sessions?: SessionListItem[]; tabs?: string[]; split?: unknown; hash?: string; width?: number } = {}) {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  if (opts.width) screen.width = opts.width;
  const sessions = opts.sessions ?? [item(A, "Alpha"), item(B, "Beta")];
  Object.assign(replies, {
    "session.list": { sessions, projects: ["/p/demo"] },
    "session.subscribe": (m: { sessionId: string }) => ({ logEpoch: "e1", session: sessions.find((s) => s.id === m.sessionId) ?? item(m.sessionId, m.sessionId) }),
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "tui.attach": (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" }),
  });
  localStorage.setItem("agent-deck.tabs", JSON.stringify(opts.tabs ?? [A, B]));
  if (opts.split) localStorage.setItem("agent-deck.split", JSON.stringify(opts.split));
  location.hash = opts.hash ?? `#${(opts.tabs ?? [A, B])[0]}`;
  page = renderApp();
  await settle();
}

afterEach(() => {
  page?.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("session-only split view", () => {
  it("Split right from the tab menu shows two Sessions side by side with labels and the split mark on the other tab", async () => {
    await mount();
    const choose = await openMenu(B);
    expect(menuItems().map((i) => i.textContent)).toEqual(expect.arrayContaining(["Split right", "Split down"]));
    await choose("Split right");
    expect(splits()).toHaveLength(2);
    expect(q('[data-testid="session-area"]')!.getAttribute("data-split")).toBe("row");
    expect(location.hash).toBe(`#${B}`);
    expect(splitFor(A).getAttribute("aria-label")).toBe("Alpha, split 1 of 2");
    expect(splitFor(B).getAttribute("aria-label")).toBe("Beta, split 2 of 2, active");
    expect(splitFor(A).hasAttribute("data-active")).toBe(false);
    expect(splitFor(B).hasAttribute("data-active")).toBe(true);
    expect(tabEl(A).querySelector('[data-testid="tab-split-mark"]')).not.toBeNull();
    expect(tabEl(B).querySelector('[data-testid="tab-split-mark"]')).toBeNull();
    expect(tabButton(A).getAttribute("aria-label")).toContain("shown in split 1");
  });

  it("Split down stacks two Sessions top/bottom", async () => {
    await mount();
    const choose = await openMenu(B);
    await choose("Split down");
    expect(splits()).toHaveLength(2);
    expect(q('[data-testid="session-area"]')!.getAttribute("data-split")).toBe("col");
    expect(tabEl(A).querySelector('[data-testid="tab-split-mark"]')).not.toBeNull();
    expect(splitFor(B).getAttribute("data-active")).toBe("");
  });

  it("switches the active split by selecting the other tab or focusing its pane, with the URL hash following", async () => {
    await mount();
    const choose = await openMenu(B);
    await choose("Split right");
    // Selecting the other tab focuses its split.
    tabButton(A).click();
    await settle();
    expect(location.hash).toBe(`#${A}`);
    expect(splitFor(A).hasAttribute("data-active")).toBe(true);
    expect(splitFor(B).hasAttribute("data-active")).toBe(false);
    expect(tabEl(B).querySelector('[data-testid="tab-split-mark"]')).not.toBeNull();
    expect(tabEl(A).querySelector('[data-testid="tab-split-mark"]')).toBeNull();
    // Pointing at the other split focuses it too.
    splitFor(B).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    await settle();
    expect(location.hash).toBe(`#${B}`);
    expect(splitFor(B).hasAttribute("data-active")).toBe(true);
    expect(splitFor(A).hasAttribute("data-active")).toBe(false);
    expect(tabEl(A).querySelector('[data-testid="tab-split-mark"]')).not.toBeNull();
    expect(tabEl(B).querySelector('[data-testid="tab-split-mark"]')).toBeNull();
  });

  it("adjusts the split ratio with the resizer keys and remembers it", async () => {
    await mount();
    const choose = await openMenu(B);
    await choose("Split right");
    const area = q('[data-testid="session-area"]')!;
    area.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const resizer = q('[data-testid="split-resizer"]')!;
    expect(resizer.getAttribute("aria-valuenow")).toBe("50");
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    expect(resizer.getAttribute("aria-valuenow")).toBe("54");
    expect(JSON.parse(localStorage.getItem("agent-deck.split")!).ratio).toBeCloseTo(0.54, 2);
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(resizer.getAttribute("aria-valuenow")).toBe("50");
    expect(JSON.parse(localStorage.getItem("agent-deck.split")!).ratio).toBe(0.5);
  });

  it("Join splits closes the split and leaves the active Session whole", async () => {
    await mount();
    const choose = await openMenu(B);
    await choose("Split right");
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const join = document.querySelector<HTMLElement>('[data-id="split.join"]');
    expect(join, "Join splits palette row").not.toBeNull();
    join!.click();
    await settle();
    expect(splits()).toHaveLength(0);
    expect(q('[data-testid="session-area"]')!.getAttribute("data-split")).toBeNull();
    expect(q('[data-testid="split-resizer"]')).toBeNull();
    expect(tabEl(A).querySelector('[data-testid="tab-split-mark"]')).toBeNull();
    expect(location.hash).toBe(`#${B}`);
  });

  it("closing the active split's Session tab ends the split and shows the other Session", async () => {
    await mount();
    const choose = await openMenu(B);
    await choose("Split right");
    q<HTMLElement>(`[data-tab-id="${B}"] [data-testid="tab-close"]`)!.click();
    await settle();
    expect(tabIds(page.el)).toEqual([A]);
    expect(splits()).toHaveLength(0);
    expect(q('[data-testid="session-area"]')!.getAttribute("data-split")).toBeNull();
    expect(location.hash).toBe(`#${A}`);
  });

  it("narrow screens neither offer Split menu items nor draw a stored split", async () => {
    await mount({ width: 900, split: { dir: "row", ids: [A, B], at: 0, ratio: 0.5 }, hash: `#${A}` });
    expect(tabIds(page.el)).toEqual([A, B]);
    expect(splits()).toHaveLength(0);
    expect(q('[data-testid="session-area"]')!.getAttribute("data-split")).toBeNull();
    await openMenu(B);
    expect(menuItems().map((i) => i.dataset.testid)).not.toContain("tab-menu-splitRight");
    expect(menuItems().map((i) => i.dataset.testid)).not.toContain("tab-menu-splitDown");
  });

  it("/clear heir keeps the split slot and syncs the URL", async () => {
    await mount({
      sessions: [item(D, "Delta", { cliSessionId: A }), item(B, "Beta")],
      tabs: [A, B],
      split: { dir: "row", ids: [A, B], at: 0, ratio: 0.5 },
      hash: `#${A}`,
    });
    expect(tabIds(page.el)).toEqual([D, B]);
    expect(location.hash).toBe(`#${D}`);
    expect(splits()).toHaveLength(2);
    expect(splitFor(D).getAttribute("aria-label")).toBe("Delta, split 1 of 2, active");
    expect(splitFor(B).getAttribute("aria-label")).toBe("Beta, split 2 of 2");
    expect(JSON.parse(localStorage.getItem("agent-deck.split")!)).toMatchObject({ ids: [D, B], at: 0 });
  });

  it("narrowing hides the split and shows one Session; widening brings the split back", async () => {
    await mount();
    const choose = await openMenu(B);
    await choose("Split right");
    expect(splits()).toHaveLength(2);

    resize(780);
    await settle();
    expect.soft(splits().length, "split hidden below lg").toBe(0);
    expect.soft(q('[data-testid="session-area"]')!.getAttribute("data-split"), "no split attribute below lg").toBeNull();
    expect.soft(q('[data-testid="session-area"]')!.classList.contains("hidden"), "session shown in the main area").toBe(false);

    resize(1440);
    await settle();
    expect.soft(splits().length, "split restored on desktop").toBe(2);
    expect.soft(q('[data-testid="session-area"]')!.getAttribute("data-split"), "split row restored").toBe("row");
  });
});
