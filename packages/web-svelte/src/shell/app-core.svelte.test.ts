// @module-tag user-visible
// The whole shell with a fake daemon: connect, session list, tabs, /clear, list versions (port of packages/web/src/app.test.tsx, tab-switch.test.tsx).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import type { SessionListItem, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { clearMediaCache, loadMedia } from "@web/media.ts";
import { openSelect, pickItem, pickSide, sideOptions } from "@/chrome/settings-test-utils.svelte";
import { reconnect, renderApp, replies, resetFakeDaemon, resize, sent, sessionsChanged, setStatus, settingsChanged, settle, tabIds, tuiState } from "./app-test-utils.svelte.ts";
import { createApp } from "./app.svelte.ts";
import type { App } from "./app-types.ts";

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
  page?.unmount();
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

  it("Unauthorized clears the cached media URLs", async () => {
    clearMediaCache();
    await loadMedia(async () => "/media/old/0.png", "cred", 0);
    await mountPage();
    setStatus("unauthorized");
    await settle(100);
    const loader = vi.fn(async () => "/media/new/0.png");
    expect(await loadMedia(loader, "cred", 0)).toBe("/media/new/0.png");
    expect(loader).toHaveBeenCalledTimes(1);
    clearMediaCache();
  });

  it("a project removed by another client closes its open session tabs here", async () => {
    await mountPage();
    expect(q(`[data-tab-id="${ID}"]`)).not.toBeNull();
    replies["session.list"] = { sessions: [], projects: [] };
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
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
    await settle(150);
    expect(listReqs()[n]!.since).toBe("e:1");
    expect(q('[data-cwd="/p/other"]')).not.toBeNull();
    // The next request names the new version; a delta that drops an id removes its row.
    replies["session.list"] = { delta: true, version: "e:3", ids: [ID], sessions: [], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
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
    await settle(150);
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
    await settle(150);
    expect(listReqs().length - n).toBe(1);
    // A trigger while the first request is in flight queues one trailing request behind it.
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
    expect(listReqs().length - n).toBe(1);
    gates.shift()!();
    await vi.waitFor(() => expect(listReqs().length - n).toBe(2));
    gates.shift()!();
    await settle(40);
    expect(listReqs().length - n).toBe(2);
    expect(most).toBe(1);
  });
});

describe("list refresh coalescing", () => {
  const listReqs = () => sent.filter((m) => m.type === "session.list").length;
  it("a sessions.changed asks the list through the coalesced window; a tui.state frame does not ask it", async () => {
    await mountPage();
    sent.length = 0;
    tuiState({ type: "tui.state", sessionId: ID, state: "running" });
    await settle();
    expect(listReqs()).toBe(0);
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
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
    await settle(150);
    expect.soft(reposReqs(), "a bare sessions.changed asks nothing").toBe(base);
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo"], worktrees: { "/p/demo": [main] } };
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
    expect.soft(reposReqs(), "a new session row asks nothing").toBe(base);
    // A worktree appears in the list reply.
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo"], worktrees: { "/p/demo": [main, { path: "/p/demo-wt", branch: "f", main: false }] } };
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
    expect.soft(reposReqs(), "a new Worktree asks once").toBe(base + 1);
    // A project appears in the list reply.
    replies["session.list"] = { sessions: [session, second], projects: ["/p/demo", "/p/other"], worktrees: { "/p/demo": [main, { path: "/p/demo-wt", branch: "f", main: false }] } };
    sessionsChanged({ type: "sessions.changed" });
    await settle(150);
    expect.soft(reposReqs(), "a new Project asks once").toBe(base + 2);
    // A settings save can carry git settings.
    settingsChanged({ settings: { git: { ignoreSubmodules: true } } });
    await settle();
    expect.soft(reposReqs(), "a settings change asks once").toBe(base + 3);
  });
});

describe("sidebar Side selector and target isolation (ADR-0048)", () => {
  const localSide: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
  const wslSide: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" };
  const offSide: SideInfo = { id: "ssh:off", label: "SSH: off", state: "off" };
  const blockedSide: SideInfo = { id: "docker:blocked", label: "Docker: blocked", state: "off", blocked: { reason: "tmux_missing", message: "no tmux" } };
  const sideId = "55555555-2222-3333-4444-555555555555";
  const sideItem: SessionListItem = { ...session, id: sideId, cwd: "/srv/ubuntu", title: "Ubuntu work" };
  const listBySide = (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? { sessions: [sideItem], projects: ["/srv/ubuntu"] } : { sessions: [session], projects: ["/p/demo"] });
  const select = () => q<HTMLButtonElement>('[data-testid="sidebar-side-select"]')!;

  it("offers Hub and ready Configured Sides only; defaults to local and sends no side for the Hub list", async () => {
    replies["side.list"] = { sides: [localSide, wslSide, offSide, blockedSide] };
    replies["session.list"] = listBySide;
    await mountPage();
    expect(select().textContent?.trim()).toBe("Hub");
    expect(select().getAttribute("title")).toContain("Hub");
    expect(select().getAttribute("title")).toContain("hubbox");
    expect(await sideOptions(select())).toEqual([
      ["local", "Hub"],
      ["wsl:Ubuntu", "WSL: Ubuntu"],
    ]);
    const last = sent.filter((m) => m.type === "session.list").at(-1)!;
    expect("side" in last).toBe(false);
    expect(q('[data-cwd="/p/demo"]')).not.toBeNull();
    expect(q('[data-cwd="/srv/ubuntu"]')).toBeNull();
  });

  it("switches to a ready Configured Side, pulls only that Side's list, isolates search and remembers the choice under its own key", async () => {
    localStorage.setItem("agent-deck.side", "ssh:kept");
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = listBySide;
    await mountPage();
    await pickSide(select(), "wsl:Ubuntu");
    await settle();
    expect(sent).toContainEqual(expect.objectContaining({ type: "session.list", side: "wsl:Ubuntu" }));
    expect(q('[data-cwd="/srv/ubuntu"]')).not.toBeNull();
    expect(q('[data-cwd="/p/demo"]')).toBeNull();
    expect(q(`[data-testid="sidebar"] [data-session-id="${ID}"]`)).toBeNull();
    expect(q(`[data-testid="session-item"][data-session-id="${sideId}"]`)).not.toBeNull();
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("wsl:Ubuntu");
    expect(localStorage.getItem("agent-deck.side")).toBe("ssh:kept");
    // Search only matches rows of the current target.
    q('[data-testid="sidebar-search-toggle"]')!.click();
    await settle();
    const input = q<HTMLInputElement>('[data-testid="session-search"]')!;
    const type = async (text: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await settle(0);
    };
    await type("Demo");
    expect(q(`[data-testid="session-item"][data-session-id="${ID}"]`)).toBeNull();
    await type("Ubuntu work");
    expect(q(`[data-testid="session-item"][data-session-id="${sideId}"]`)).not.toBeNull();

    // Switching back to this Hub brings the local list back; the request names no side.
    q('[data-testid="sidebar-search-close"]')!.click();
    await settle();
    await pickSide(select(), "local");
    await settle();
    expect(q('[data-cwd="/p/demo"]')).not.toBeNull();
    expect(q('[data-cwd="/srv/ubuntu"]')).toBeNull();
    const last = sent.filter((m) => m.type === "session.list").at(-1)!;
    expect("side" in last).toBe(false);
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("local");
  });

  it("restores a remembered ready Side on reload; an offline Side is dropped and its cached list never shown", async () => {
    let sides = [localSide, wslSide];
    replies["side.list"] = () => ({ sides });
    replies["session.list"] = listBySide;
    localStorage.setItem("agent-deck.sidebarSide", "wsl:Ubuntu");
    await mountPage("#");
    await vi.waitFor(() => expect(q('[data-cwd="/srv/ubuntu"]')).not.toBeNull(), { timeout: 3000 });
    expect(select().textContent?.trim()).toBe("WSL: Ubuntu");
    expect(q('[data-cwd="/p/demo"]')).toBeNull();
    expect(sent.some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(true);
    expect(sent.some((m) => m.type === "session.list" && !("side" in m))).toBe(false);

    // The Side goes offline: the selector drops it and the sidebar falls back to this Hub, not a cached Side list.
    sides = [localSide, { ...wslSide, state: "off" }];
    sessionsChanged({ type: "sessions.changed", side: "local" });
    await settle();
    await vi.waitFor(() => expect(q('[data-cwd="/p/demo"]')).not.toBeNull(), { timeout: 3000 });
    expect(select().textContent?.trim()).toBe("Hub");
    expect(await sideOptions(select())).toEqual([["local", "Hub"]]);
    expect(q('[data-cwd="/srv/ubuntu"]')).toBeNull();
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("local");
    expect(sent.filter((m) => m.type === "session.list").at(-1)).not.toHaveProperty("side");
  });

  it("never requests an offline remembered Side's list", async () => {
    replies["side.list"] = { sides: [localSide, { ...wslSide, state: "off" }] };
    replies["session.list"] = listBySide;
    localStorage.setItem("agent-deck.sidebarSide", "wsl:Ubuntu");
    await mountPage();
    await settle();
    expect(sent.some((m) => m.type === "session.list" && "side" in m)).toBe(false);
    expect(select().textContent?.trim()).toBe("Hub");
    expect(q('[data-cwd="/p/demo"]')).not.toBeNull();
    expect(q('[data-cwd="/srv/ubuntu"]')).toBeNull();
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("local");
  });

  it("does not merge projects of one origin into a repository group", async () => {
    replies["side.list"] = { sides: [localSide] };
    replies["session.list"] = {
      sessions: [],
      projects: ["/r/acme", "/srv/acme-code"],
      origins: { "/r/acme": "github.com/o/acme", "/srv/acme-code": "github.com/o/acme" },
    };
    await mountPage();
    expect([...page.el.querySelectorAll<HTMLElement>('[data-testid="session-group"]')].map((g) => g.dataset.cwd)).toEqual(["/r/acme", "/srv/acme-code"]);
    expect(q('[data-testid="sides-chip"]')).toBeNull();
  });
});

describe("list derivation stability and coalesced refresh", () => {
  const noop = async () => {
    flushSync();
    for (let i = 0; i < 12; i++) await Promise.resolve();
    flushSync();
  };
  const mountSlices = async () => {
    const stops: (() => void)[] = [];
    let app!: App;
    stops.push($effect.root(() => void (app = createApp())));
    stops.push(app.conn.start());
    await noop();
    return { app, stop: () => stops.splice(0).forEach((f) => f()) };
  };

  it("coalesces 20 sessions.changed into one session.list without side.list, and a Side signal refreshes side.list within 1s", async () => {
    resetFakeDaemon();
    clearDrafts();
    const row = { ...item(ID, "/p/demo", "Demo"), terminalId: `tui:${ID}` };
    Object.assign(replies, {
      "session.list": { sessions: [row], projects: ["/p/demo"] },
      "side.list": { sides: [{ id: "local", label: "Linux", state: "ready" }, { id: "wsl:Ubuntu", label: "WSL", state: "ready" }] },
      "terminal.list": { terminals: [] },
      "git.repos": { repos: [] },
      "fs.list": { entries: [] },
      "fs.search": { paths: [] },
      "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: "" },
    });
    location.hash = `#${ID}`;
    vi.useFakeTimers();
    let stop = () => {};
    try {
      const mounted = await mountSlices();
      stop = mounted.stop;
      const { app } = mounted;
      expect(app.conn.list).toHaveLength(1);
      sent.length = 0;
      for (let i = 0; i < 20; i++) sessionsChanged({ type: "sessions.changed" });
      await noop();
      expect(sent.filter((m) => m.type === "session.list")).toHaveLength(0);
      expect(sent.filter((m) => m.type === "side.list")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      await noop();
      expect(sent.filter((m) => m.type === "session.list")).toHaveLength(1);
      expect(sent.filter((m) => m.type === "side.list")).toHaveLength(0);
      // A window focus uses the same coalesced list entry.
      sent.length = 0;
      window.dispatchEvent(new Event("focus"));
      await noop();
      expect(sent.filter((m) => m.type === "session.list")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      await noop();
      expect(sent.filter((m) => m.type === "session.list")).toHaveLength(1);
      // Explicit Side status signal refreshes side.list once within 1s.
      sent.length = 0;
      sessionsChanged({ type: "sessions.changed", side: "local" });
      await noop();
      expect(sent.filter((m) => m.type === "side.list")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await noop();
      expect(sent.filter((m) => m.type === "side.list")).toHaveLength(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("keeps row, tuiStates, sessionOf and tabInfo references stable across 20 identical list deltas", async () => {
    resetFakeDaemon();
    clearDrafts();
    const row = { ...item(ID, "/p/demo", "Demo"), terminalId: `tui:${ID}` };
    Object.assign(replies, {
      "session.list": { sessions: [row], projects: ["/p/demo"], version: "e:1" },
      "side.list": { sides: [{ id: "local", label: "Linux", state: "ready" }] },
      "terminal.list": { terminals: [] },
      "git.repos": { repos: [] },
      "fs.list": { entries: [] },
      "fs.search": { paths: [] },
      "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: "" },
    });
    location.hash = `#${ID}`;
    vi.useFakeTimers();
    let stop = () => {};
    try {
      const mounted = await mountSlices();
      stop = mounted.stop;
      const { app } = mounted;
      expect(app.conn.list).toHaveLength(1);
      const list = app.conn.list;
      const rowRef = app.conn.list[0]!;
      const infoRef = app.conn.infos[ID];
      const tuiRef = app.conn.tuiStates[ID];
      const sessionRef = app.ws.sessionOf(ID);
      const tabRef = app.tabs.tabInfo(ID);
      let version = 2;
      replies["session.list"] = () => ({ delta: true, version: `e:${version++}`, ids: [ID], sessions: [], projects: ["/p/demo"] });
      for (let i = 0; i < 20; i++) {
        sessionsChanged({ type: "sessions.changed" });
        await noop();
        await vi.advanceTimersByTimeAsync(100);
        await noop();
      }
      expect(app.conn.list).toBe(list);
      expect(app.conn.list[0]).toBe(rowRef);
      expect(app.conn.infos[ID]).toBe(infoRef);
      expect(app.conn.tuiStates[ID]).toBe(tuiRef);
      expect(app.ws.sessionOf(ID)).toBe(sessionRef);
      expect(app.tabs.tabInfo(ID)).toBe(tabRef);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });
});

describe("Side TUI sessions and per-target new-session drafts (ADR-0048)", () => {
  const localSide: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
  const wslSide: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" };
  const sideId = "77777777-2222-3333-4444-555555555555";
  const localItem: SessionListItem = { ...item(ID, "/p/demo", "Local"), terminalId: `tui:${ID}` };
  const sideItem: SessionListItem = { ...item(sideId, "/srv/ubuntu", "Ubuntu work"), terminalId: `tui:${sideId}` };
  const localList = {
    sessions: [localItem],
    projects: ["/p/demo", "/p/two"],
    worktrees: {
      "/p/demo": [
        { path: "/p/demo", main: true, branch: "main" },
        { path: "/p/demo/.claude/worktrees/wt-local", main: false, branch: "wt-local" },
      ],
      "/p/two": [{ path: "/p/two", main: true, branch: "main" }],
    },
  };
  const sideList = {
    sessions: [sideItem],
    projects: ["/srv/ubuntu"],
    worktrees: {
      "/srv/ubuntu": [
        { path: "/srv/ubuntu", main: true, branch: "main" },
        { path: "/srv/ubuntu/.claude/worktrees/wt-side", main: false, branch: "wt-side" },
      ],
    },
  };
  const listBySide = (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? sideList : localList);
  const select = () => q<HTMLButtonElement>('[data-testid="sidebar-side-select"]')!;
  const chip = () => q('[data-testid="project-chip"]')!;
  const options = () => [...document.querySelectorAll<HTMLElement>('[data-testid="project-option"]')].map((x) => x.dataset.project);
  const chooseSide = async (id: string) => {
    await pickSide(select(), id);
    await settle();
  };
  const setTitle = async (text: string) => {
    q('[data-testid="tui-launch-name-toggle"]')!.click();
    await settle(0);
    const input = q<HTMLInputElement>('[data-testid="tui-launch-name"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(0);
  };

  it("lists only the selected target's projects and worktrees, keeps drafts per target and starts a Side session with its Side", async () => {
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = listBySide;
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" });
    replies["tui.create"] = (m: { cwd: string; name: string; side?: string }) => ({
      session: { ...(m.side === "wsl:Ubuntu" ? sideItem : localItem), id: m.side === "wsl:Ubuntu" ? sideId : ID, cwd: m.cwd, title: m.name, terminalId: `tui:${m.side === "wsl:Ubuntu" ? sideId : ID}` },
    });
    await mountPage();
    q('[data-testid="tab-new"]')!.click();
    await settle();
    // Hub draft: the picker lists only this Hub's projects, and a pick is kept per target.
    chip().click();
    await settle(0);
    expect(options()).toEqual(["/p/demo", "/p/two"]);
    await pickItem(document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/p/two"]')!);
    await setTitle("Local draft");
    expect(chip().textContent).toContain("two");
    expect(q('[data-testid="tui-launch-title"]')?.textContent).toBe("Local draft");

    // Switch to the Side: its own projects and worktrees only, no Hub draft title, no refusal.
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(chip().textContent).toContain("ubuntu"), { timeout: 3000 });
    expect(q('[data-testid="tui-launch-title"]')?.textContent).not.toContain("Local draft");
    expect(q('[data-testid="project-not-allowed"]')).toBeNull();
    expect((q('[data-testid="tui-launch-start"]') as HTMLButtonElement).disabled).toBe(false);
    chip().click();
    await settle(0);
    expect(options()).toEqual(["/srv/ubuntu"]);
    await pickItem(document.querySelector<HTMLElement>('[data-testid="project-option"][data-project="/srv/ubuntu"]')!);
    await openSelect(q('[data-testid="worktree-chip"]')!);
    const wts = [...document.querySelectorAll<HTMLElement>('[data-testid="worktree-option"]')];
    expect(wts.map((x) => x.dataset.worktree)).toEqual(["/srv/ubuntu", "/srv/ubuntu/.claude/worktrees/wt-side"]);
    await pickItem(wts.find((x) => x.dataset.worktree === "/srv/ubuntu/.claude/worktrees/wt-side")!);
    await setTitle("Side draft");
    expect(q('[data-testid="tui-launch-title"]')?.textContent).toBe("Side draft");

    // Back to this Hub: its project and title are still there.
    await chooseSide("local");
    await vi.waitFor(() => expect(chip().textContent).toContain("two"), { timeout: 3000 });
    expect(q('[data-testid="tui-launch-title"]')?.textContent).toBe("Local draft");

    // Back to the Side: its title and worktree draft are kept; Start names the Side explicitly.
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(chip().textContent).toContain("ubuntu"), { timeout: 3000 });
    expect(q('[data-testid="tui-launch-title"]')?.textContent).toBe("Side draft");
    expect(q('[data-testid="tui-launch-hint"]')?.textContent).toContain("wt-side");
    q('[data-testid="tui-launch-start"]')!.click();
    await settle();
    expect(sent).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/srv/ubuntu/.claude/worktrees/wt-side", side: "wsl:Ubuntu", name: "Side draft", cli: "claude" }));
  });

  it("project menu New session switches the sidebar Side selector to the project's Side", async () => {
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = (m: { side?: string }) =>
      m.side === "wsl:Ubuntu" ? sideList : { sessions: [localItem], projects: ["/p/demo", "/srv/ubuntu"], cwdSides: { "/srv/ubuntu": "wsl:Ubuntu" } };
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" });
    await mountPage();
    const header = page.el.querySelector<HTMLElement>('[data-cwd="/srv/ubuntu"] h3')!;
    expect(header).not.toBeNull();
    header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle(0);
    [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-new-session"]')].at(-1)!.click();
    await settle();
    await vi.waitFor(() => expect(select().textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("wsl:Ubuntu");
    expect(sent.some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(true);
    await vi.waitFor(() => expect(chip().textContent).toContain("ubuntu"), { timeout: 3000 });
    expect(q('[data-testid="tui-launcher"]')).not.toBeNull();
  });

  it("a Hub-local new session keeps its request unchanged (no side) with Sides configured", async () => {
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = listBySide;
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" });
    replies["tui.create"] = (m: { cwd: string; name: string }) => ({ session: { ...localItem, id: ID, cwd: m.cwd, title: m.name, terminalId: `tui:${ID}` } });
    await mountPage();
    q('[data-testid="tab-new"]')!.click();
    await settle();
    q('[data-testid="tui-launch-start"]')!.click();
    await settle();
    const created = sent.find((m) => m.type === "tui.create")!;
    expect(created).toMatchObject({ type: "tui.create", cwd: "/p/demo", name: "demo", cli: "claude" });
    expect("side" in created).toBe(false);
  });
});
