// @module-tag user-visible
// Sidebar actions of the whole shell with a fake daemon: Remove project asks first (port of packages/web/src/app.test.tsx 488-509). Not run by the slice author.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { pickSide } from "@/chrome/settings-test-utils.svelte";
import { renderApp, replies, resetFakeDaemon, sent, settle, tuiState } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const item = (id: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state: "idle", title, lastActivity: 0, transcript: true });

let page: ReturnType<typeof renderApp>;

beforeEach(async () => {
  resetFakeDaemon();
  clearDrafts();
  Object.assign(replies, {
    "session.list": { sessions: [item(ID, "Demo")], projects: ["/p/demo"] },
    "session.subscribe": { logEpoch: "e1", session: item(ID, "Demo") },
    "models.list": { models: [] },
    "project.remove": {},
  });
  page = renderApp();
  await settle();
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("Remove project", () => {
  it("asks first; Cancel keeps it, Remove sends project.remove", async () => {
    const removeSent = () => sent.filter((m) => m.type === "project.remove");
    const remove = async () => {
      // The project row lists no actions on a desktop: its right-click menu has Remove from list.
      page.el.querySelector<HTMLElement>('[data-cwd="/p/demo"] h3')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await settle();
      [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-remove"]')].at(-1)!.click();
      await settle();
    };
    const dialog = () => document.querySelector('[data-testid="remove-project-dialog"]');
    await remove();
    expect(dialog()?.textContent).toContain("Remove project?");
    document.querySelector<HTMLElement>('[data-testid="remove-project-cancel"]')!.click();
    await settle();
    expect(removeSent()).toEqual([]);
    await remove();
    document.querySelector<HTMLElement>('[data-testid="remove-project-confirm"]')!.click();
    await settle();
    expect(removeSent()).toEqual([{ type: "project.remove", cwd: "/p/demo" }]);
  });

  it("removes the project only on the selected Side when the same path exists on Hub and Side", async () => {
    page.unmount();
    resetFakeDaemon();
    clearDrafts();
    localStorage.clear();
    localStorage.setItem("agent-deck.sidebarSide", "wsl:Ubuntu");
    const shared = "/p/shared";
    const hubItem = { ...item(ID, "Hub Shared"), cwd: shared };
    const sideItem = { ...item("22222222-3333-4444-5555-666666666666", "Side Shared"), cwd: shared };
    Object.assign(replies, {
      "side.list": {
        sides: [
          { id: "local", label: "Linux", state: "ready", hostname: "hubbox" },
          { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" },
        ],
      },
      "session.list": (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? { sessions: [sideItem], projects: [shared] } : { sessions: [hubItem], projects: [shared] }),
      "project.remove": {},
    });
    page = renderApp();
    await settle();
    const removeSent = () => sent.filter((m) => m.type === "project.remove");
    const remove = async () => {
      page.el.querySelector<HTMLElement>(`[data-cwd="${shared}"] h3`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await settle();
      [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-remove"]')].at(-1)!.click();
      await settle();
      document.querySelector<HTMLElement>('[data-testid="remove-project-confirm"]')!.click();
      await settle();
    };
    expect(sent.some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(true);
    await remove();
    expect(removeSent()).toContainEqual({ type: "project.remove", cwd: shared, side: "wsl:Ubuntu" });

    const select = page.el.querySelector<HTMLButtonElement>('[data-testid="sidebar-side-select"]')!;
    await pickSide(select, "local");
    await settle();
    expect(sent.some((m) => m.type === "session.list" && m.side === undefined)).toBe(true);
    await remove();
    expect(removeSent().at(-1)).toEqual({ type: "project.remove", cwd: shared });
  });
});

describe("a TUI row's state comes from its hook channel", () => {
  it("seeds needs_input/idle from the list before the first tui.state frame", async () => {
    page.unmount();
    resetFakeDaemon();
    const tui = { ...item(ID, "Demo"), terminalId: `tui:${ID}`, state: "needs_input" } as SessionListItem;
    localStorage.setItem("agent-deck.sidebarView", JSON.stringify({ kind: "tui" }));
    Object.assign(replies, { "session.list": { sessions: [tui], projects: ["/p/demo"] } });
    page = renderApp();
    await settle();
    expect(page.el.querySelector<HTMLElement>('[data-testid="session-item"]')?.dataset.state).toBe("needs_input");
  });

  it("overlays running/needs_input/idle from tui.state, maps exited to closed, and never turns attached into a state", async () => {
    page.unmount();
    resetFakeDaemon();
    const tui = { ...item(ID, "Demo"), terminalId: `tui:${ID}`, state: "running" } as SessionListItem;
    localStorage.setItem("agent-deck.sidebarView", JSON.stringify({ kind: "tui" }));
    Object.assign(replies, { "session.list": { sessions: [tui], projects: ["/p/demo"] } });
    page = renderApp();
    await settle();
    const row = () => page.el.querySelector<HTMLElement>('[data-testid="session-item"]');
    expect(row()?.dataset.state).toBe("running");
    tuiState({ type: "tui.state", sessionId: ID, state: "needs_input", hooks: "ok" });
    await settle();
    expect(row()?.dataset.state).toBe("needs_input");
    tuiState({ type: "tui.state", sessionId: ID, state: "idle", attached: true });
    await settle();
    expect(row()?.dataset.state).toBe("idle"); // attached is an overlay badge, never the base state
    tuiState({ type: "tui.state", sessionId: ID, state: "exited" });
    await settle();
    expect(row()?.dataset.state).toBe("exited");
  });
});
