// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { flushSync } from "svelte";
import { emit, renderApp, replies, resetFakeDaemon, sent, sessionsChanged, setStatus, settle, tabIds, tuiState } from "./app-test-utils.svelte.ts";

// A TUI Session in the whole shell: the list row opens its tab, the TUI pane renders (no SDK view, no skeleton, no empty
// card), it attaches and replays then streams, and it is never subscribed as an SDK session — also after a refresh,
// when `infos` is empty and only the list row remains.

const written = vi.hoisted(() => ({ all: [] as { writes: Uint8Array[]; resets: number }[] }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    w = { writes: [] as Uint8Array[], resets: 0 };
    constructor() {
      written.all.push(this.w);
    }
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    focus() {}
    write(d: Uint8Array) {
      this.w.writes.push(d);
    }
    reset() {
      this.w.resets++;
      this.w.writes = [];
    }
    onData() {}
    onResize() {}
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@web/client.ts", async (orig) => {
  const real = await orig<typeof import("@web/client.ts")>();
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return {
    ...real,
    // The fake daemon's client with a terminal listener registry (the TUI pane subscribes to terminal.output here).
    connect: (opts: Parameters<typeof real.connect>[0]) => {
      const c = fakeConnect(opts as never) as unknown as ReturnType<typeof real.connect> & { onTerminal: (l: (m: never) => void) => () => void };
      const listeners = new Set<(m: { type: string; terminalId: string; data: string }) => void>();
      c.onTerminal = (l: (m: never) => void) => (listeners.add(l as never), () => void listeners.delete(l as never));
      terminalListener = (m) => listeners.forEach((l) => l(m));
      return c;
    },
  };
});
/** Delivers one terminal.output frame to the client's listeners (the fake daemon's onTerminal). */
let terminalListener: ((m: { type: string; terminalId: string; data: string }) => void) | undefined;

const TUI = "aaaaaaaa-1111-2222-3333-444444444444"; // a session id (the hash and the tab key accept a UUID)
const row: SessionListItem = {
  ...TEST_CLI_FIELDS,
  id: TUI,
  cwd: "/p/demo",
  state: "running",
  terminalId: `tui:${TUI}`,
  title: "demo",
  lastActivity: 1,
  transcript: false,
  live: true,
} as unknown as SessionListItem;

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const subscribeCalls: string[] = [];
/** Settles the app, then lets the frame-scheduled mounts (the TUI pane's lazy import) run, and settles again. */
const frames = async () => {
  await settle();
  flushSync();
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 60)); // afterFrame's rAF + timeout, the lazy import and its component
    flushSync();
  }
  await settle();
};
const visible = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].filter((n) => !n.closest(`${"[hidden], [style*='display: none']"}`));

beforeEach(() => {
  resetFakeDaemon();
  subscribeCalls.length = 0;
  localStorage.clear();
  // The sidebar lists TUI rows in its own list (SESSION-KINDS §8); these tests act on one.
  localStorage.setItem("agent-deck.sidebarView", JSON.stringify({ kind: "tui" }));
  Object.assign(replies, {
    "session.defaultMode": { mode: "default" },
    "models.list": { models: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "session.list": { sessions: [row], projects: ["/p/demo"] },
    "tui.attach": { sessionId: TUI, terminalId: `tui:${TUI}`, scrollback: Buffer.from("older\n").toString("base64") },
  });
});
describe("TUI state follows the row", () => {
  it("the tab shows the running spinner from tui.state, and needs input / idle follow it", async () => {
    replies["session.list"] = { sessions: [{ ...row, state: "idle" }], projects: ["/p/demo"] };
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const tab = () => document.querySelector<HTMLElement>(`[data-tab-id="${TUI}"]`)!;
    expect(tab().dataset.state).toBe("idle");
    expect(tab().querySelector("svg.animate-spin")).toBeNull();
    tuiState({ type: "tui.state", sessionId: TUI, state: "running" });
    await settle();
    expect(tab().dataset.state).toBe("running");
    expect(tab().querySelector("svg.animate-spin")).not.toBeNull();
    tuiState({ type: "tui.state", sessionId: TUI, state: "needs_input" });
    await settle();
    expect(tab().dataset.state).toBe("needs_input");
    expect(tab().querySelector("svg.animate-spin")).toBeNull();
    tuiState({ type: "tui.state", sessionId: TUI, state: "idle" });
    await settle();
    expect(tab().dataset.state).toBe("idle");
    expect(tab().querySelector("svg.animate-spin")).toBeNull();
  });

  it("shows a Pi extension image attachment failure from tui.state in the header and clears it with the next state frame", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const message = "Pi image attachment failed: image file is no longer available: shot.png";
    tuiState({ type: "tui.state", sessionId: TUI, state: "running", error: message });
    const error = () => document.querySelector<HTMLElement>('[data-testid="tui-session-error"]');
    await vi.waitFor(() => expect(error()?.textContent).toBe(message), { timeout: 3000 });
    expect(error()?.getAttribute("title")).toBe(message);
    // The next prompt's state frame carries no error, so the header clears it.
    tuiState({ type: "tui.state", sessionId: TUI, state: "running", activity: "prompt" });
    await vi.waitFor(() => expect(error()).toBeNull(), { timeout: 3000 });
  });

  it("a deleted session's tui.state is forgotten: reopening it shows no stale state", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    tuiState({ type: "tui.state", sessionId: TUI, state: "needs_input" });
    await settle(0);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-state"]')?.textContent?.trim()).toBe("Needs input"), { timeout: 3000 });
    // The row disappears (deleted by another client): the tab and its state go.
    replies["session.list"] = { sessions: [], projects: [] };
    sessionsChanged({ type: "sessions.changed", deleted: TUI });
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-header"]')).toBeFalsy(), { timeout: 3000 });
    // The session is listed again and reopened: no stale tui.state entry survives.
    replies["session.list"] = { sessions: [{ ...row, state: "idle" }], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" });
    await frames();
    location.hash = `#${TUI}`;
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy(), { timeout: 3000 });
    expect(document.querySelector('[data-testid="tui-session-state"]')).toBeFalsy();
  });
});

afterEach(() => {
  written.all = [];
  page.unmount();
  location.hash = "";
});

const openRow = async () => {
  const button = document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${TUI}"]`) ?? document.querySelector<HTMLElement>(`[data-session-id="${TUI}"][data-testid="session-item"]`);
  button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await settle();
};

describe("a TUI Session in the shell", () => {
  it("opening it reports nothing as gone: the SDK follow is skipped for a TUI row, not treated as an unknown effect", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy();
    expect(page.el.textContent).not.toContain("no longer exists");
  });

  it("the tab strip carries no TUI mode badge (one kind only)", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const tab = document.querySelector<HTMLElement>(`[data-tab-id="${TUI}"]`);
    expect(tab).toBeTruthy();
    expect(tab!.querySelector('[data-testid="mode-badge"]')).toBeNull();
  });

  it("shows the CLI marker on the sidebar row, tab and session pane header", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const rowMarker = document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${TUI}"] [data-testid="session-cli-marker"]`)!;
    const tabMarker = document.querySelector<HTMLElement>(`[data-tab-id="${TUI}"] [data-testid="session-cli-marker"]`)!;
    const headerMarker = document.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="session-cli-marker"]')!;
    expect([rowMarker?.dataset.cli, tabMarker?.dataset.cli, headerMarker?.dataset.cli]).toEqual(["claude", "claude", "claude"]);
    expect([rowMarker?.textContent?.trim(), tabMarker?.textContent?.trim(), headerMarker?.textContent?.trim()]).toEqual(["Claude", "Claude", "Claude"]);
  });

  it("shows the CLI marker on the sidebar row, tab and session pane header", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const rowMarker = document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${TUI}"] [data-testid="session-cli-marker"]`)!;
    const tabMarker = document.querySelector<HTMLElement>(`[data-tab-id="${TUI}"] [data-testid="session-cli-marker"]`)!;
    const headerMarker = document.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="session-cli-marker"]')!;
    expect([rowMarker?.dataset.cli, tabMarker?.dataset.cli, headerMarker?.dataset.cli]).toEqual(["claude", "claude", "claude"]);
    expect([rowMarker?.textContent?.trim(), tabMarker?.textContent?.trim(), headerMarker?.textContent?.trim()]).toEqual(["Claude", "Claude", "Claude"]);
  });

  it("clicking a running owned TUI row opens its tab and attaches without restarting it", async () => {
    page = renderApp();
    await frames();
    const before = asks().filter((m) => m.type === "tui.attach").length;
    await openRow();
    await frames();
    expect(location.hash).toBe(`#${TUI}`);
    expect(asks().some((m) => m.type === "tui.restart")).toBe(false);
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThan(before);
  });

  it("opens its tab with the TUI pane, attaches with replay then live output, and is never subscribed", async () => {
    location.hash = `#${TUI}`; // the tab is opened (a page load on its hash, or a click)
    page = renderApp();
    await frames();
        expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
    const tabs = [...document.querySelectorAll('[data-testid="tui-session-header"]')] as HTMLElement[];
    const shownTab = tabs.find((n) => !n.closest("[hidden], [style*='display: none']"));
    if (!tabs.length) throw new Error("no tui-session-header in: " + document.body.innerHTML.slice(0, 3000));
    expect(shownTab).toBeTruthy();
    expect(visible('[data-testid="session-area"]').length).toBe(1);
    // Attached, replayed.
    const attach = asks().filter((m) => m.type === "tui.attach");
    expect(attach).toHaveLength(1);
    // The TUI pane listens through client.onTerminal (the fake client has none): a minimal listener set over it.
    terminalListener?.({ type: "terminal.output", terminalId: `tui:${TUI}`, data: Buffer.from("live\n").toString("base64") });
    await settle(0);
    expect(written.all[0]!.writes).toEqual([new Uint8Array(Buffer.from("older\n")), new Uint8Array(Buffer.from("live\n"))]);
    // The hash page load may ask for the SDK subscribe before the list names the TUI row; that is never a second
    // subscribe and, above all, must not forget the row: the pane stays and the row stays.
    expect(asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI).length).toBeLessThanOrEqual(1);
    expect(document.querySelector('[data-testid="tui-session-header"]')).toBeTruthy();
    // The row stays: no unknown_session closed it.
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
  });

  it("a socket open while the app still reads connected re-attaches the TUI pane (BFCache reconnect)", { tags: ["regression"] }, async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const before = asks().filter((m) => m.type === "tui.attach").length;
    expect(before).toBeGreaterThan(0);
    // A new socket opened (like after a back/forward-cache restore): the app is told "connected" again, with no
    // intervening "reconnecting"; the pane must still send tui.attach on the new socket.
    setStatus("connected");
    await frames();
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThan(before);
  });

  it("after a refresh (empty infos, only the list row) the row is still listed and opening it attaches", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    const before = asks().filter((m) => m.type === "tui.attach").length;
    const subsBefore = asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI).length;
    // A refresh: the list reply again, the tab still open.
    replies["session.list"] = { sessions: [{ ...row, state: "idle" }], projects: ["/p/demo"] };
    sessionsChanged({ type: "sessions.changed" }); // the broadcast comes from the fake client's connect options
    await frames();
    expect(document.querySelector(`[data-testid="session-item"][data-session-id="${TUI}"], [data-session-id="${TUI}"][data-testid="session-item"]`)).toBeTruthy();
    // Reopening (or the refresh re-attach) never subscribes it again; the pane is still there.
    expect(asks().filter((m) => m.type === "session.subscribe" && m.sessionId === TUI).length).toBe(subsBefore);
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThanOrEqual(before);
  });
});

describe("a TUI Session that exited", () => {
  const exited = () => ({ ...row, state: "idle", terminalId: `tui:${TUI}` });
  const openHeaderMenu = async () => {
    visible('[data-testid="tui-header-menu"]')[0]!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await settle(0);
    await settle(0);
  };
  it("offers Resume in the header menu, sends tui.restart on the click, and re-attaches on the idle broadcast", async () => {
    replies["session.list"] = { sessions: [exited()], projects: ["/p/demo"] };
    replies["tui.restart"] = { session: { ...row, state: "running" }, resumed: true };
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    // The pane follows the broadcast: exited, then the restart's running frame.
    tuiState({ type: "tui.state", sessionId: TUI, state: "exited" });
    await settle();
    await openHeaderMenu();
    const restart = visible('[data-testid="action-restart"]')[0];
    expect(restart).toBeTruthy();
    const attachesBefore = asks().filter((m) => m.type === "tui.attach").length;
    restart!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await frames();
    expect(asks().some((m) => m.type === "tui.restart" && m.sessionId === TUI)).toBe(true);
    // The restart frame is idle: the fresh runtime sits at the CLI's prompt, and the pane must attach on it.
    tuiState({ type: "tui.state", sessionId: TUI, state: "idle" });
    await frames();
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThan(attachesBefore);
  });

  it("a running TUI Session's header menu offers Close session, not Resume", async () => {
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    tuiState({ type: "tui.state", sessionId: TUI, state: "running" });
    await settle();
    await openHeaderMenu();
    expect(visible('[data-testid="action-restart"]')).toHaveLength(0);
    expect(visible('[data-testid="action-close-session"]')[0]).toBeTruthy();
  });
});

describe("an old Claude Session ID hash", () => {
  const S = "bbbbbbbb-1111-2222-3333-444444444444";
  it("maps to the TUI row that owns that conversation", async () => {
    replies["session.list"] = { sessions: [{ ...row, cliSessionId: S, state: "idle" }], projects: ["/p/demo"] };
    location.hash = `#${S}`;
    localStorage.setItem("agent-deck.tabs", JSON.stringify([S]));
    page = renderApp();
    await frames();
    expect(location.hash).toBe(`#${TUI}`);
    expect(tabIds(page.el)).toContain(TUI);
    expect(tabIds(page.el)).not.toContain(S);
  });
});

describe("an exited TUI Session after a page load (M1 review #2)", () => {
  it("takes the base state from the list row and offers Resume without a tui.state frame", async () => {
    // The daemon restart case: reconcile sends no per-record tui.state, and the list maps exited→idle. The row's own
    // tuiState is what seeds the header; without it the Resume item was unreachable after a page load.
    replies["session.list"] = { sessions: [{ ...row, state: "exited" }], projects: ["/p/demo"] };
    replies["tui.restart"] = { session: { ...row, state: "running" }, resumed: true };
    location.hash = `#${TUI}`;
    page = renderApp();
    await frames();
    document.querySelector<HTMLElement>('[data-testid="tui-header-menu"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await settle(0);
    await settle(0);
    const restart = visible('[data-testid="action-restart"]')[0];
    expect(restart).toBeTruthy();
    const before = asks().filter((m) => m.type === "tui.attach").length;
    restart!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await frames();
    expect(asks().some((m) => m.type === "tui.restart" && m.sessionId === TUI)).toBe(true);
    tuiState({ type: "tui.state", sessionId: TUI, state: "idle" });
    await frames();
    expect(asks().filter((m) => m.type === "tui.attach").length).toBeGreaterThan(before);
  });
});
