// @module-tag user-visible
// Whole-shell Tool view routing and lifecycle: pathname routes, workspace unmount/remount, TUI re-attach/replay,
// history source / back / forward, direct URL fallback and legacy Databases storage degradation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { renderApp, replies, resetFakeDaemon, sent, settle, tabIds } from "./app-test-utils.svelte.ts";

const mockState = vi.hoisted(() => ({ connects: 0, writes: [] as string[] }));

vi.mock("@web/client.ts", async (orig) => {
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return {
    ...(await orig<typeof import("@web/client.ts")>()),
    connect: (opts: Parameters<typeof fakeConnect>[0]) => {
      mockState.connects += 1;
      return fakeConnect(opts);
    },
  };
});

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    element?: HTMLElement;
    textarea?: HTMLTextAreaElement;
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options };
    }
    loadAddon() {}
    open(parent: HTMLElement) {
      this.element = parent;
      if (!parent.querySelector(".xterm-screen")) {
        const screen = document.createElement("div");
        screen.className = "xterm-screen";
        parent.append(screen);
      }
    }
    focus() {}
    write(d: string | Uint8Array, cb?: () => void) {
      mockState.writes.push(typeof d === "string" ? d : new TextDecoder().decode(d));
      cb?.();
    }
    reset() {}
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    clearSelection() {}
    select() {}
    scrollToLine() {}
    input() {}
    paste() {}
    onData() {}
    onResize() {}
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    getSelectionPosition() {
      return undefined;
    }
    get buffer() {
      return { active: { viewportY: 0, cursorX: 0, cursorY: 0, baseY: 0, length: 1, type: "normal", getLine: () => undefined } };
    }
    get modes() {
      return { mouseTrackingMode: "none" };
    }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const ID = "11111111-2222-3333-4444-555555555555";
const SNAP = Buffer.from("snapshot-line\r\n").toString("base64");
const session = (): SessionListItem => ({ ...TEST_CLI_FIELDS, id: ID, cwd: "/p/demo", state: "idle", title: "Demo", lastActivity: 0, transcript: true, terminalId: `tui:${ID}` });
const emptyDatabases = () => ({ machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "ok", sources: [] } });

let page: ReturnType<typeof renderApp>;
const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const attachCount = () => sent.filter((m) => m.type === "tui.attach" && m.sessionId === ID).length;
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};
const openToolView = async (url: string) => {
  history.replaceState(null, "", url);
  page = renderApp();
  await settle();
  await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
};

function seedReplies(extra: Record<string, unknown> = {}) {
  Object.assign(replies, {
    "session.list": { sessions: [session()], projects: ["/p/demo"] },
    "models.list": { models: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: SNAP },
    "tui.transcript": { parts: [] },
    "databases.list": emptyDatabases(),
    ...extra,
  });
}

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  mockState.connects = 0;
  mockState.writes.length = 0;
  history.replaceState(null, "", "/");
});

afterEach(() => {
  page?.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("opening a Tool view from the workspace", () => {
  it("renders Databases at /tools/databases, unmounts the workspace tree, keeps the session running and Back restores the Session with a re-attach and replay", async () => {
    seedReplies();
    history.replaceState(null, "", `/#${ID}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    expect(tabIds(page.el)).toEqual([ID]);
    expect(q('[data-testid="session-area"]')).not.toBeNull();
    const tabsBefore = localStorage.getItem("agent-deck.tabs") ?? "[]";

    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect(location.pathname).toBe("/tools/databases");
    expect(location.hash).toBe("");
    expect(q('[data-testid="tool-view"]')?.dataset.tool).toBe("databases");
    expect(q('[data-testid="tool-view-title"]')?.textContent).toBe("Databases");
    expect(q('[data-testid="tool-view-back"]')).not.toBeNull();
    // The workspace tree is unmounted: no titlebar, tabs, sidebar, session area or terminal components.
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="tab-strip"]')).toBeNull();
    expect(q('[data-testid="sidebar"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();
    expect(q('[data-testid="terminal-view"]')).toBeNull();
    expect(q(`[data-session-id="${ID}"]`)).toBeNull();
    // The tool page works on the same connection; no second App/connection is created.
    expect(mockState.connects).toBe(1);
    expect(sent).toContainEqual(expect.objectContaining({ type: "databases.list" }));
    // The session is only detached, never killed, and the Tool view is not persisted into workspace layout storage.
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "tui.detach", sessionId: ID })), { timeout: 3000 });
    expect(sent.some((m) => /^(tui\.(kill|stop)|session\.(stop|delete))$/.test(m.type))).toBe(false);
    expect(localStorage.getItem("agent-deck.tabs") ?? "[]").toBe(tabsBefore);
    expect(localStorage.getItem("agent-deck.tabs") ?? "[]").not.toContain("databases");
    expect(localStorage.getItem("agent-deck.standalone-active")).toBeNull();

    // In-app Back: returns to the source workspace URL including the Session hash.
    mockState.writes.length = 0;
    const before = attachCount();
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="tool-view"]')).toBeNull();
    expect(tabIds(page.el)).toEqual([ID]);
    expect(q(`[data-session-id="${ID}"]`)).not.toBeNull();
    // The workspace rebuilt: the current Session re-attaches and replays its snapshot.
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(before), { timeout: 3000 });
    await vi.waitFor(() => expect(mockState.writes).toContain("snapshot-line\r\n"), { timeout: 3000 });
    expect(mockState.connects).toBe(1);
  });

  it("Close returns the same way as Back", async () => {
    seedReplies();
    history.replaceState(null, "", `/#${ID}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tool-view-close"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
  });
});

describe("direct Tool view access", () => {
  it("opens /tools/databases directly, survives a refresh, and falls back to the empty workspace without stored history", async () => {
    seedReplies();
    await openToolView("/tools/databases");
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(sent).toContainEqual(expect.objectContaining({ type: "databases.list" }));

    // Refresh: a fresh App on the same URL still renders the Tool view.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();

    // Direct open: no source history, so Close/Back replaces the entry with the empty workspace, not a blank page.
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await settle();
    expect(q('[data-testid="tool-view"]')).toBeNull();
    expect(q('[data-testid="titlebar"]')).not.toBeNull();
    expect(q('[data-testid="sidebar"]')).not.toBeNull();
    expect(q('[data-testid="empty-main"]')).not.toBeNull();
    expect(location.hash).toBe("");
  });

  it("falls back to the stored most recent workspace URL and restores its Session", async () => {
    seedReplies();
    history.replaceState(null, "", `/#${ID}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    // Simulate a later direct visit without a source history entry.
    page.unmount();
    history.replaceState(null, "", "/tools/databases");
    sent.length = 0;
    mockState.writes.length = 0;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });

    await click(q('[data-testid="tool-view-close"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="tool-view"]')).toBeNull();
    expect(tabIds(page.el)).toEqual([ID]);
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(0), { timeout: 3000 });
    await vi.waitFor(() => expect(mockState.writes).toContain("snapshot-line\r\n"), { timeout: 3000 });
  });
});

describe("unknown /tools/* routes", () => {
  it("falls back safely to the workspace and normalizes the pathname", async () => {
    seedReplies();
    history.replaceState(null, "", "/tools/unknown");
    page = renderApp();
    await settle();
    expect(location.pathname).toBe("/");
    expect(q('[data-testid="tool-view"]')).toBeNull();
    expect(q('[data-testid="titlebar"]')).not.toBeNull();
    expect(q('[data-testid="sidebar"]')).not.toBeNull();
    expect(q('[data-testid="empty-main"]')).not.toBeNull();
  });

  it("keeps a linked Session hash when an unknown /tools/* link falls back", async () => {
    seedReplies();
    history.replaceState(null, "", `/tools/unknown#${ID}`);
    page = renderApp();
    await settle();
    expect(location.pathname).toBe("/");
    expect(location.hash).toBe(`#${ID}`);
    expect(q('[data-testid="tool-view"]')).toBeNull();
    expect(tabIds(page.el)).toEqual([ID]);
    expect(q('[data-testid="session-area"]')).not.toBeNull();
  });
});

describe("browser Back and Forward", () => {
  it("traverses workspace → Tool view → workspace → Tool view with popstate and remounts each side", async () => {
    seedReplies();
    history.replaceState(null, "", `/#${ID}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(attachCount()).toBe(1), { timeout: 3000 });
    await click(doc('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });

    history.back();
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect(location.hash).toBe(`#${ID}`);
    expect(q('[data-testid="tool-view"]')).toBeNull();
    await vi.waitFor(() => expect(attachCount()).toBeGreaterThan(1), { timeout: 3000 });

    history.forward();
    await vi.waitFor(() => expect(location.pathname).toBe("/tools/databases"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="tool-view"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
  });
});

describe("legacy Databases storage", () => {
  it("drops old Databases / standalone machine tabs, hashes and standalone-active without showing a blank page or Tool view", async () => {
    seedReplies();
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, "databases", "filesystem:@local", "home-terminal:@local", "file:@local:/x/a.ts"]));
    localStorage.setItem("agent-deck.standalone-active", "databases");
    history.replaceState(null, "", "/#databases");
    page = renderApp();
    await settle();
    expect(q('[data-testid="tool-view"]')).toBeNull();
    expect(q('[data-testid="titlebar"]')).not.toBeNull();
    expect(q('[data-testid="sidebar"]')).not.toBeNull();
    expect(location.pathname).toBe("/");
    expect(location.hash).toBe("");
    expect(tabIds(page.el)).toEqual([ID]);
    expect(localStorage.getItem("agent-deck.standalone-active")).toBeNull();
    expect(JSON.parse(localStorage.getItem("agent-deck.tabs") ?? "[]")).toEqual([ID]);
    expect(q('[data-testid="empty-main"]')).not.toBeNull();
  });
});
