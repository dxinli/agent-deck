// @module-tag user-visible
// Tabs of the whole shell with a fake daemon: tab menu close variants, Undo, Reopen closed tab (port of packages/web/src/app.test.tsx 2495-2569). Not run by the slice author.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, resize, settle, tabIds, toast } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const S2 = "22222222-2222-3333-4444-555555555555";
const S3 = "33333333-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });
const sessions = [item(ID, "Demo"), item(S2, "Second"), item(S3, "Third")];

let page: ReturnType<typeof renderApp>;
const menu = async (id: string) => {
  page.el.querySelector(`[data-tab-id="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
  await settle();
  return async (label: string) => {
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === label)!.click();
    await settle();
  };
};
const undo = async () => {
  [...toast(page.el)!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
  await settle();
};

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  Object.assign(replies, {
    "session.list": { sessions, projects: ["/p/demo"] },
    "session.subscribe": (m: { sessionId: string }) => ({ logEpoch: "e1", session: sessions.find((s) => s.id === m.sessionId) }),
    "models.list": { models: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
  });
  localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, S2, S3]));
  location.hash = `#${S2}`;
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("flat Session tabs", () => {
  const row = (id: string, cwd: string, title: string): SessionListItem => ({ ...item(id, title), cwd });
  const remount = async (rows: SessionListItem[], tabs: string[], opts: { hash?: string; extra?: Record<string, unknown>; legacy?: Record<string, string> } = {}) => {
    page.unmount();
    localStorage.clear();
    Object.assign(replies, {
      "session.list": { sessions: rows, projects: [...new Set(rows.map((s) => s.cwd))], ...(opts.extra ?? {}) },
      "session.subscribe": (m: { sessionId: string }) => ({ logEpoch: "e1", session: rows.find((s) => s.id === m.sessionId) }),
    });
    localStorage.setItem("agent-deck.tabs", JSON.stringify(tabs));
    for (const [k, v] of Object.entries(opts.legacy ?? {})) localStorage.setItem(k, v);
    location.hash = opts.hash ?? `#${tabs[0]}`;
    page = renderApp();
    await settle();
  };

  it("shows Session tabs flat in stored order across projects, has no group chips or pin menu, and clears legacy keys", async () => {
    const rows = [row(ID, "/p/alpha", "Demo"), row(S2, "/p/beta", "Second"), row(S3, "/p/alpha", "Third")];
    await remount(rows, [S3, ID, S2], {
      hash: `#${S2}`,
      legacy: {
        "agent-deck.pinned-tabs": JSON.stringify([ID]),
        "agent-deck.tabGrouping": "worktree",
        "agent-deck.tabCompact": "1",
        "agent-deck.tab-groups-collapsed": JSON.stringify(["/p/alpha"]),
        "agent-deck.tab-groups-collapsed.worktree": JSON.stringify(["/p/alpha"]),
      },
    });
    expect(tabIds(page.el)).toEqual([S3, ID, S2]);
    expect(page.el.querySelector('[data-testid="tab-group-chip"]')).toBeNull();
    for (const k of ["agent-deck.pinned-tabs", "agent-deck.tabGrouping", "agent-deck.tabCompact", "agent-deck.tab-groups-collapsed", "agent-deck.tab-groups-collapsed.worktree"]) expect(localStorage.getItem(k), k).toBeNull();
    const tab = page.el.querySelector<HTMLElement>(`[data-tab-id="${ID}"]`)!;
    expect(tab.title).toContain("Demo");
    expect(tab.title).toContain("alpha");
    expect(tab.title).toContain("/p/alpha");
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
    await settle();
    const labels = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((i) => i.textContent);
    expect(labels).not.toContain("Pin tab");
    expect(labels).not.toContain("Unpin tab");
    expect(labels).not.toContain("Move to side panel");
    expect(labels).not.toContain("Move to bottom panel");
  });

  it("appends a newly opened Session tab at the end and keeps manual drag reorder", async () => {
    const rows = [row(ID, "/p/alpha", "Demo"), row(S2, "/p/beta", "Second"), row(S3, "/p/gamma", "Third")];
    await remount(rows, [S2, S3], { hash: `#${S2}` });
    expect(tabIds(page.el)).toEqual([S2, S3]);
    page.el.querySelector<HTMLElement>(`[data-testid="sidebar"] [data-session-id="${ID}"]`)!.click();
    await settle();
    expect(tabIds(page.el)).toEqual([S2, S3, ID]);
    const tab = (id: string) => page.el.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
    const data = new Map<string, string>();
    const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types: [] as string[] };
    const fire = (el: HTMLElement, type: string) => el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer }));
    fire(tab(S3), "dragstart");
    fire(tab(S2), "drop");
    await settle();
    expect(tabIds(page.el)).toEqual([S3, S2, ID]);
    expect(JSON.parse(localStorage.getItem("agent-deck.tabs")!)).toEqual([S3, S2, ID]);
  });

  it("narrow: switching to another Session from the titlebar switcher closes an open Pane sheet", async () => {
    resize(390);
    await settle();
    await vi.waitFor(() => expect(page.el.querySelector(`[data-session-id="${S2}"] [data-testid="panes-button"]`)).not.toBeNull(), { timeout: 3000 });
    page.el.querySelector<HTMLElement>(`[data-session-id="${S2}"] [data-testid="panes-button"]`)!.click();
    await settle();
    expect.soft(page.el.querySelector('[data-testid="pane-sheet"]'), "Pane sheet open before switching").not.toBeNull();
    page.el.querySelector<HTMLElement>('[data-testid="tab-switcher"]')!.click();
    await settle();
    const options = [...document.querySelectorAll<HTMLElement>("[role=option]")];
    const target = options.find((o) => o.textContent?.includes("Third"))!;
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true }));
    target.click();
    await settle();
    expect.soft(location.hash, "switched to the picked Session").toBe(`#${S3}`);
    expect.soft(page.el.querySelector('[data-testid="pane-sheet"]'), "Pane sheet closes with the Session switch").toBeNull();
    expect.soft(page.el.querySelector('[data-testid="session-area"]')!.classList.contains("hidden"), "new Session shows in the main area").toBe(false);
    expect.soft(tabIds(page.el), "tabs unchanged").toEqual([ID, S2, S3]);
  });

  it("a merged project across Sides keeps the Side badge and Side name on Session tabs (GH-1051)", async () => {
    const rows = [row(ID, "/r/acme", "Local one"), row(S2, "/srv/acme-code", "Remote one")];
    await remount(rows, [ID, S2], {
      hash: `#${ID}`,
      extra: {
        origins: { "/r/acme": "github.com/o/acme", "/srv/acme-code": "github.com/o/acme" },
        cwdSides: { "/srv/acme-code": "ssh:box" },
        sides: [
          { id: "local", label: "Local", state: "ready" },
          { id: "ssh:box", label: "Remote box", state: "ready" },
        ],
      },
    });
    const tab = (id: string) => page.el.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
    expect(tab(ID).querySelector('[data-testid="side-badge"]')?.textContent?.replace(/\s+/g, "")).toBe("Hub");
    expect(tab(ID).querySelector('[role="tab"]')!.getAttribute("aria-label")).toBe("Local one, This machine (Hub)");
    expect(tab(S2).querySelector('[data-testid="side-badge"]')?.textContent?.replace(/\s+/g, "")).toBe("SSH");
    expect(tab(S2).querySelector('[role="tab"]')!.getAttribute("aria-label")).toBe("Remote one, Remote box");
    expect(tab(ID).title).toContain("acme");
    expect(tab(ID).title).toContain("/r/acme");
  });
});

describe("tab menu commands", () => {
  it("Close others closes the other tabs without a dialog, toasts 'Closed 2 tabs'; Undo puts them back in place", async () => {
    expect(tabIds(page.el)).toEqual([ID, S2, S3]);
    const click = await menu(S2);
    await click("Close others");
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    expect(tabIds(page.el)).toEqual([S2]);
    expect(toast(page.el)?.textContent).toContain("Closed 2 tabs");
    await undo();
    expect(tabIds(page.el)).toEqual([ID, S2, S3]);
  });

  it("Close to the right closes the tabs after it and Reopen closed tab brings the last one back", async () => {
    const click = await menu(ID);
    await click("Close to the right");
    expect(tabIds(page.el)).toEqual([ID]);
    expect(toast(page.el)?.textContent).toContain("Closed 2 tabs");
    const again = await menu(ID);
    await again("Reopen closed tab");
    expect(tabIds(page.el)).toHaveLength(2);
  });
});
