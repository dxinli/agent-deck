// @module-tag user-visible
// In-app notifications in the whole shell (TUI cards from state changes), push focus and open session.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { replies, renderApp, resetFakeDaemon, sent, settle, tuiState } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));
vi.mock("@xterm/xterm", () => ({ Terminal: class { options = {}; cols = 80; rows = 24; loadAddon() {} open() {} focus() {} write() {} reset() {} onData() {} onResize() {} onSelectionChange() {} onScroll() {} attachCustomKeyEventHandler() {} dispose() {} } }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const A = "11111111-2222-3333-4444-555555555555";
const B = "22222222-2222-3333-4444-555555555555";
const mk = (id: string, title: string, state: SessionListItem["state"] = "idle"): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/p/demo", state, title, lastActivity: 0, transcript: true, terminalId: `tui:${id}` });
const sessions = [mk(A, "Shown one"), mk(B, "Fix login redirect", "running")];
let page: ReturnType<typeof renderApp>;
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-testid="notification"]')];

beforeEach(async () => {
  resetFakeDaemon();
  sent.length = 0;
  localStorage.clear();
  document.hasFocus = () => true;
  Object.assign(replies, {
    "session.list": { sessions, projects: ["/p/demo"] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "terminal.list": { terminals: [] },
    "git.repos": { repos: [] },
  });
  location.hash = `#${A}`;
  page = renderApp();
  await settle();
});
afterEach(() => {
  page?.unmount();
  location.hash = "";
  document.body.innerHTML = "";
});

describe("in-app notifications", () => {
  it("a TUI Session that finishes while off screen shows a finished card; opening it opens the session", async () => {
    tuiState({ type: "tui.state", sessionId: B, state: "idle", hooks: "ok" });
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.textContent).toContain("Fix login redirect");
    expect(cards()[0]!.textContent).toContain("Finished");
    const open = [...cards()[0]!.querySelectorAll("button")].find((b) => b.textContent?.includes("Open session"))!;
    open.click();
    await settle();
    expect(location.hash).toBe(`#${B}`);
  });

  it("a session that needs input shows a needs-input card and the status region", async () => {
    tuiState({ type: "tui.state", sessionId: B, state: "needs_input", hooks: "ok" });
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.textContent.toLowerCase()).toContain("needs input");
    expect(document.querySelector('[data-testid="attention-status"]')!.textContent).toContain("needs input");
  });

  it("in-app notifications off makes no card", async () => {
    localStorage.setItem("agent-deck.inAppNotifications", "off");
    page.unmount();
    document.body.innerHTML = "";
    page = renderApp();
    await settle();
    tuiState({ type: "tui.state", sessionId: B, state: "idle", hooks: "ok" });
    await settle();
    expect(cards()).toHaveLength(0);
  });

  it("push.focus names the session a focused tab shows", async () => {
    await settle();
    const last = () => [...sent].reverse().find((m) => m.type === "push.focus");
    expect(last()).toMatchObject({ sessionId: A });
  });
});
