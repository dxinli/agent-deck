// @module-tag user-visible
// Docked sessions are removed: sessions live only in the top strip and main area; the fixed panels show panes only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, settle, tabIds } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const A = "11111111-2222-3333-4444-555555555555";
const B = "66666666-7777-8888-9999-000000000000";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });

let page: ReturnType<typeof renderApp>;
const sidePanel = () => page.el.querySelector<HTMLElement>('[data-testid="side-panel"]')!;
const openSide = async () => {
  const toggle = page.el.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!;
  if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  await settle();
};
const dragEvent = (type: string, data: Map<string, string>, types: string[]) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, {
    dataTransfer: {
      types,
      setData: (k: string, v: string) => void (data.set(k, v), types.push(k)),
      getData: (k: string) => data.get(k) ?? "",
      dropEffect: "",
      effectAllowed: "",
    },
  });
  return e;
};

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  Object.assign(replies, {
    "session.list": { sessions: [item(A, "Alpha"), item(B, "Beta")], projects: ["/p/demo"] },
    "session.subscribe": (m: { sessionId: string }) => ({ logEpoch: "e1", session: item(m.sessionId, m.sessionId === A ? "Alpha" : "Beta") }),
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "fs.list": { entries: [] },
  });
  localStorage.setItem("agent-deck.tabs", JSON.stringify([A, B]));
  location.hash = `#${A}`;
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("docked sessions removed", () => {
  it("the Session tab menu has no move-to-panel items and the Side panel tab row contains only fixed panes", async () => {
    page.el.querySelector(`[data-tab-id="${B}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
    await settle();
    const labels = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((i) => i.textContent);
    expect(labels).not.toContain("Move to side panel");
    expect(labels).not.toContain("Move to bottom panel");
    expect(page.el.querySelector('[data-testid="tab-menu-moveSide"]')).toBeNull();
    expect(page.el.querySelector('[data-testid="tab-menu-moveBottom"]')).toBeNull();
    await openSide();
    const tabs = [...sidePanel().querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')];
    expect(tabs.length).toBeGreaterThan(0);
    expect(tabs.every((t) => !!t.dataset.paneTab)).toBe(true);
    expect(tabs.some((t) => t.dataset.dockedTab || t.getAttribute("data-testid") === "docked-tab")).toBe(false);
    expect(sidePanel().querySelector("[data-docked-session]")).toBeNull();
    expect(tabIds(page.el)).toEqual([A, B]);
  });

  it("dragging a Session tab onto the Side panel does not dock it", async () => {
    await openSide();
    const tab = page.el.querySelector<HTMLElement>(`[data-tab-id="${B}"]`)!;
    const data = new Map<string, string>();
    const types: string[] = [];
    tab.dispatchEvent(dragEvent("dragstart", data, types));
    await settle();
    expect(data.get("application/x-agent-deck-tab")).toBe(B);
    const dropTarget = sidePanel().querySelector<HTMLElement>('[data-pane-tab="files"]')!;
    dropTarget.dispatchEvent(dragEvent("dragover", data, types));
    dropTarget.dispatchEvent(dragEvent("drop", data, types));
    await settle();
    expect(tabIds(page.el)).toEqual([A, B]);
    expect(sidePanel().querySelector("[data-docked-session]")).toBeNull();
    expect(localStorage.getItem("agent-deck.dockedSessions")).toBeNull();
    // The dragged Session is still a normal tab: selecting it shows it in the main area.
    page.el.querySelector<HTMLElement>(`[data-tab-id="${B}"] [role="tab"]`)!.click();
    await settle();
    expect(location.hash).toBe(`#${B}`);
    expect(page.el.querySelector<HTMLElement>(`[data-session-id="${B}"]`)!.style.display).not.toBe("none");
  });
});
