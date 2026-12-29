// @module-tag user-visible
// The whole shell with a fake daemon: connect, session list, tabs, /clear, list versions (port of packages/web/src/app.test.tsx, tab-switch.test.tsx).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { reconnect, renderApp, replies, resetFakeDaemon, resize, sent, sessionsChanged, setStatus, settingsChanged, settle, tabIds, tuiState } from "./app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ID = "11111111-2222-3333-4444-555555555555";
const B = "66666666-7777-8888-9999-000000000000";
const NEXT = "99999999-2222-3333-4444-555555555555";
const item = (id: string, cwd: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, state: "idle", title, lastActivity: 0, transcript: true });
const session = item(ID, "/p/demo", "Demo");
const second = item(B, "/p/other", "Beta");

let page: ReturnType<typeof renderApp>;
const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const mountPage = async (hash = `#${ID}`) => {
  location.hash = hash;
  page = renderApp();
  await settle();
};
const promptBox = () => [...page.el.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')].find((b) => !b.closest('[style*="display: none"]'))!;
const typeInto = async (box: HTMLTextAreaElement, text: string) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await settle(0);
};
const enter = async (box: HTMLTextAreaElement) => {
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
};

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  Object.assign(replies, {
    "session.list": { sessions: [{ ...session, terminalId: `tui:${ID}` }], projects: ["/p/demo"] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "terminal.list": { terminals: [] },
    "git.repos": { repos: [] },
    "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: "" },
    "tui.transcript": { parts: [] },
  });
});
afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("connect and open", () => {
  it("connects, lists the sessions in the sidebar, opens the hash session in a TUI tab and attaches", async () => {
    await mountPage();
    expect(q('[data-testid="connection-status"]')?.getAttribute("data-status")).toBe("connected");
    expect(tabIds(page.el)).toEqual([ID]);
    expect(q(`[data-testid="sidebar"] [data-session-id="${ID}"]`)).not.toBeNull();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "tui.attach", sessionId: ID })), { timeout: 3000 });
    expect(sent.some((m) => m.type === "session.subscribe")).toBe(false);
  });

  it("a click on a sidebar row opens its tab and the hash; the tab's close button closes it; a reload keeps the tabs", async () => {
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo", "/p/other"] };
    replies["session.subscribe"] = (m: { sessionId: string }) => ({ logEpoch: "e1", session: m.sessionId === B ? second : session });
    await mountPage();
    q(`[data-testid="sidebar"] [data-session-id="${B}"]`)!.click();
    await settle();
    expect(tabIds(page.el)).toEqual([ID, B]);
    expect(location.hash).toBe(`#${B}`);
    page.unmount();
    page = renderApp();
    await settle();
    expect(tabIds(page.el)).toEqual([ID, B]);
    q<HTMLElement>(`[data-tab-id="${B}"] [data-testid="tab-close"]`)!.click();
    await settle();
    expect(tabIds(page.el)).toEqual([ID]);
    expect(location.hash).toBe(`#${ID}`);
  });

  it.each([
    ["main-area Pane", `#files:${ID}`, "files:"],
    ["session file", `#${encodeURIComponent(`file:${ID}:/p/demo/src/a.ts`)}`, "file:"],
    ["artifact", `#${encodeURIComponent(`artifact:${ID}:toolu_1`)}`, "artifact:"],
  ])("an old %s hash opens its owner Session and renders no pane body", async (_, hash, bodyPrefix) => {
    await mountPage(hash);
    expect(tabIds(page.el)).toEqual([ID]);
    expect(q('[data-testid="session-area"]')!.classList.contains("hidden")).toBe(false);
    expect(q(`[data-pane-tab-body^="${bodyPrefix}"]`)).toBeNull();
  });

  it("resizing between desktop and narrow keeps the same attached Session and puts the Panes button in its header below lg", async () => {
    await mountPage();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "tui.attach", sessionId: ID })), { timeout: 3000 });
    const attaches = () => sent.filter((m) => m.type === "tui.attach" && m.sessionId === ID).length;
    const before = attaches();
    resize(390);
    await settle();
    expect.soft(q('[data-testid="pane-tabs-refresh"]'), "old narrow pane switcher removed").toBeNull();
    expect.soft(q('[data-testid="panes-button"]'), "Panes button appears in the session header").not.toBeNull();
    expect.soft(q('[data-testid="session-area"]')!.classList.contains("hidden"), "session stays in the main area").toBe(false);
    expect.soft(tabIds(page.el), "session tab kept").toEqual([ID]);
    expect.soft(location.hash, "hash kept").toBe(`#${ID}`);
    expect.soft(attaches(), "session stays attached").toBe(before);
    resize(1440);
    await settle();
    expect.soft(q('[data-testid="panes-button"]'), "no Panes button at desktop width").toBeNull();
    expect.soft(q('[data-testid="session-area"]')!.classList.contains("hidden"), "session stays shown").toBe(false);
    expect.soft(attaches(), "session still attached after widening").toBe(before);
  });

  it("a session in the old docked-sessions map stays a normal main-area tab and the key is cleared", async () => {
    localStorage.setItem("agent-deck.dockedSessions", JSON.stringify({ [ID]: "side" }));
    await mountPage();
    expect(tabIds(page.el)).toEqual([ID]);
    expect(localStorage.getItem("agent-deck.dockedSessions")).toBeNull();
    expect(q(`[data-session-id="${ID}"]`)!.style.display).not.toBe("none");
    expect(q('[data-testid="side-panel"] [data-docked-session]')).toBeNull();
  });

  it("Unauthorized: the pairing form replaces the main area and the tabs", async () => {
    await mountPage();
    setStatus("unauthorized");
    await settle(100);
    expect(q('[data-testid="connection-status"]')?.getAttribute("data-status")).toBe("unauthorized");
    expect(q('[data-testid="tab-strip"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();
  });

  it("a project removed by another client closes its open session tabs here", async () => {
    await mountPage();
    expect(q(`[data-tab-id="${ID}"]`)).not.toBeNull();
    replies["session.list"] = { sessions: [], projects: [] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(q(`[data-tab-id="${ID}"]`)).toBeNull();
    expect(page.el.textContent).not.toContain("no longer exists");
  });

  it("the phone tab switcher is a popup that picks the tab", async () => {
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo", "/p/other"] };
    replies["session.subscribe"] = (m: { sessionId: string }) => ({ logEpoch: "e1", session: m.sessionId === B ? second : session });
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, B]));
    await mountPage();
    q('[data-testid="tab-switcher"]')!.click();
    await settle();
    const options = [...document.querySelectorAll<HTMLElement>("[role=option]")];
    expect(options).toHaveLength(2);
    // bits-ui selects an item on pointerup, not on click.
    options[1]!.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true }));
    options[1]!.click();
    await settle();
    expect(location.hash).toBe(`#${B}`);
  });

});

describe("session list versions (GH-767)", () => {
  const listReqs = () => sent.filter((m) => m.type === "session.list") as { type: string; since?: string }[];
  const other: SessionListItem = { ...session, id: "other-1", cwd: "/p/other", title: "Other" };

  it("sends the version of the last list as since and merges the delta rows by ids", async () => {
    replies["session.list"] = { sessions: [session], projects: ["/p/demo"], version: "e:1" };
    await mountPage();
    const n = listReqs().length;
    replies["session.list"] = { delta: true, version: "e:2", ids: [ID, other.id], sessions: [other], projects: ["/p/demo", "/p/other"] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(listReqs()[n]!.since).toBe("e:1");
    expect(q('[data-cwd="/p/other"]')).not.toBeNull();
    // The next request names the new version; a delta that drops an id removes its row.
    replies["session.list"] = { delta: true, version: "e:3", ids: [ID], sessions: [], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(listReqs()[n + 1]!.since).toBe("e:2");
    expect(q('[data-cwd="/p/other"]')).toBeNull();
    expect(q(`[data-tab-id="${ID}"]`)).not.toBeNull();
  });

  it("asks for the whole list again when a delta names an id with no known row", async () => {
    replies["session.list"] = { sessions: [session], projects: ["/p/demo"], version: "e:1" };
    await mountPage();
    const n = listReqs().length;
    let calls = 0;
    replies["session.list"] = (m: { since?: string }) => (calls++, m.since ? { delta: true, version: "e:2", ids: [ID, "ghost"], sessions: [], projects: ["/p/demo"] } : { sessions: [session, other], projects: ["/p/demo", "/p/other"], version: "e:3" });
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(calls).toBe(2);
    expect(listReqs()[n]!.since).toBe("e:1");
    expect(listReqs()[n + 1]!.since).toBe("");
    expect(q('[data-cwd="/p/other"]')).not.toBeNull();
  });

  it("runs one list request at a time: triggers while one is in flight share one trailing request", async () => {
    replies["session.list"] = { sessions: [session], projects: ["/p/demo"], version: "e:1" };
    await mountPage();
    const n = listReqs().length;
    const gates: (() => void)[] = [];
    let inFlight = 0;
    let most = 0;
    replies["session.list"] = () => (++inFlight, (most = Math.max(most, inFlight)), new Promise((r) => gates.push(() => (inFlight--, r({ sessions: [session], projects: ["/p/demo"], version: "e:1" })))));
    for (let i = 0; i < 4; i++) sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(listReqs().length - n).toBe(1);
    gates.shift()!();
    await settle();
    expect(listReqs().length - n).toBe(2);
    gates.shift()!();
    await settle();
    expect(listReqs().length - n).toBe(2);
    expect(most).toBe(1);
  });
});

describe("list refresh coalescing", () => {
  const listReqs = () => sent.filter((m) => m.type === "session.list").length;
  it("a sessions.changed asks the list at once; a tui.state frame does not ask it", async () => {
    await mountPage();
    sent.length = 0;
    tuiState({ type: "tui.state", sessionId: ID, state: "running" });
    await settle();
    expect(listReqs()).toBe(0);
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(listReqs()).toBe(1);
  });
  it("a reconnect asks the list at once", async () => {
    await mountPage();
    sent.length = 0;
    reconnect();
    await settle();
    expect(listReqs()).toBe(1);
  });
});

describe("repository list refresh", () => {
  const reposReqs = () => sent.filter((m) => m.type === "git.repos").length;
  const main = { path: "/p/demo", branch: "main", main: true };

  it("git.repos is asked again only when the Projects, Worktrees or repositories change, or the settings change; a bare sessions.changed asks nothing", async () => {
    replies["session.list"] = { sessions: [session], projects: ["/p/demo"], worktrees: { "/p/demo": [main] } };
    await mountPage();
    const base = reposReqs();
    expect.soft(base, "asked on open").toBeGreaterThan(0);
    // A live state change, then a list reply with a new session row only.
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect.soft(reposReqs(), "a bare sessions.changed asks nothing").toBe(base);
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo"], worktrees: { "/p/demo": [main] } };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect.soft(reposReqs(), "a new session row asks nothing").toBe(base);
    // A worktree appears in the list reply.
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo"], worktrees: { "/p/demo": [main, { path: "/p/demo-wt", branch: "f", main: false }] } };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect.soft(reposReqs(), "a new Worktree asks once").toBe(base + 1);
    // A project appears in the list reply.
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo", "/p/other"], worktrees: { "/p/demo": [main, { path: "/p/demo-wt", branch: "f", main: false }] } };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect.soft(reposReqs(), "a new Project asks once").toBe(base + 2);
    // A settings save can carry git settings.
    settingsChanged({ settings: { git: { ignoreSubmodules: true } } });
    await settle();
    expect.soft(reposReqs(), "a settings change asks once").toBe(base + 3);
  });
});
