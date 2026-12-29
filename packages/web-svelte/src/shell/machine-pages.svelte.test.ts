// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { TAB_DRAG_TYPE } from "@web/tab-status.ts";
import { press, renderApp, replies, resetFakeDaemon, screen, sessionsChanged, settle, tabIds } from "./app-test-utils.svelte.ts";

// jsdom has no xterm: stub the terminal (the real TerminalView still mounts) and the fit addon.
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
    write() {}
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

// The fake client predates the HOME Terminal page's onMachineTerminal() subscription: add a no-op listener to it.
vi.mock("@web/client.ts", async (orig) => {
  const { fakeConnect } = await import("./app-fake-daemon.ts");
  return {
    ...(await orig<typeof import("@web/client.ts")>()),
    connect: (opts: Parameters<typeof fakeConnect>[0]) => ({ ...fakeConnect(opts), onMachineTerminal: () => () => {} }),
  };
});

const ID = "11111111-2222-3333-4444-555555555555";
const WSL = "wsl:Ubuntu";

const item = (id: string, cwd: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, state: "idle", title, lastActivity: 0, transcript: true });
const side = (id: string, label: string, state: SideInfo["state"] = "ready"): SideInfo => ({ id, label, state, machine: { platform: "linux", home: "/home/u", roots: ["/home/u"] } });
const localSide = (state: SideInfo["state"] = "ready") => side("local", "Linux", state);

/** Replies of the machine.* surface used by the Filesystem and HOME Terminal pages of any Side. */
const machineReplies = () => ({
  "machine.info": (m: { side?: string }) => ({ side: m.side ?? "local", platform: "linux", home: "/home/u", roots: ["/home/u"], wholeMachine: true, homeUsable: true, terminalUsable: true, syntheticRoots: false }),
  "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/", entries: [] }),
  "machine.terminal.list": { terminals: [] },
  "machine.terminal.create": { terminal: { id: "home-1", title: "HOME" } },
  "machine.terminal.attach": { buffer: "", cols: 80, rows: 24 },
});

let page: ReturnType<typeof renderApp>;

const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const fsButton = () => q('[data-testid="filesystem-toggle"]')!;
const termButton = () => q('[data-testid="home-terminal-toggle"]')!;
const drawerFsButton = () => q('[data-testid="drawer-filesystem"]')!;
const drawerTermButton = () => q('[data-testid="drawer-home-terminal"]')!;
const row = (id: string) => doc(`[data-id="${id}"]`);
const tab = (id: string) => q(`[data-tab-id="${id}"] [role="tab"]`);
const tabTitle = (id: string) => tab(id)?.textContent?.trim() ?? "";
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};
const openTabMenu = async (id: string) => {
  page.el.querySelector(`[data-tab-id="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 }));
  await settle();
};
const disabled = (el: Element) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled");

/** Seeds the daemon replies (session list + machine.*) and mounts the app at `hash`. */
async function mount(seed: { sessions?: SessionListItem[]; projects?: string[]; sides?: SideInfo[]; cwdSides?: Record<string, string>; hash?: string; extra?: Record<string, unknown> } = {}) {
  const sessions = seed.sessions ?? [];
  const projects = seed.projects ?? sessions.map((s) => s.cwd);
  Object.assign(replies, {
    "session.list": { sessions, projects, ...(seed.sides ? { sides: seed.sides } : {}), ...(seed.cwdSides ? { cwdSides: seed.cwdSides } : {}) },
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    ...machineReplies(),
    ...(seed.extra ?? {}),
  });
  location.hash = seed.hash ?? "";
  page = renderApp();
  await settle();
}

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("header entries", () => {
  it("shows the Filesystem then the Terminal (HOME) icon buttons with the agreed labels", async () => {
    await mount({ sides: [localSide()] });
    const fs = fsButton();
    const term = termButton();
    expect(fs, "filesystem-toggle button").not.toBeNull();
    expect(term, "home-terminal-toggle button").not.toBeNull();
    // Filesystem comes first in the titlebar.
    expect(fs.compareDocumentPosition(term) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Icon-only entries: the label is the tooltip and the accessible name (spec #98 / DESIGN ADR-0015).
    expect(fs.textContent?.trim()).toBe("");
    expect(term.textContent?.trim()).toBe("");
    expect.soft(fs.getAttribute("aria-label"), "filesystem-toggle label").toBe("Filesystem");
    expect.soft(fs.getAttribute("title"), "filesystem-toggle tooltip").toBe("Filesystem");
    expect.soft(term.getAttribute("aria-label"), "home-terminal-toggle label").toBe("Terminal (HOME)");
    expect.soft(term.getAttribute("title"), "home-terminal-toggle tooltip").toBe("Terminal (HOME)");
  });

  it("hides both header entries on narrow screens while the drawer tools carry the same entries", async () => {
    screen.width = 390;
    await mount({ sides: [localSide()] });
    for (const el of [fsButton(), termButton()]) {
      expect(el).not.toBeNull();
      expect(el.classList.contains("max-sm:hidden")).toBe(true);
    }
    const fs = drawerFsButton();
    const term = drawerTermButton();
    expect(fs, "drawer-filesystem button").not.toBeNull();
    expect(term, "drawer-home-terminal button").not.toBeNull();
    expect(fs.compareDocumentPosition(term) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fs.getAttribute("aria-label")).toBe("Filesystem");
    expect(term.getAttribute("aria-label")).toBe("Terminal (HOME)");

    // Opening from the drawer closes it and shows the standalone page.
    await click(q('[data-testid="open-drawer"]')!);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(true);
    await click(fs);
    expect(tabIds(page.el)).toEqual(["filesystem:@local"]);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(false);
    // Narrow screens must still show the main area (not hidden as a dock pane) and render the page body.
    expect(q('[data-testid="session-area"]')!.classList.contains("hidden")).toBe(false);
    expect(q('[data-pane-tab-body="filesystem:@local"]')!.classList.contains("hidden")).toBe(false);
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });

    await click(q('[data-testid="open-drawer"]')!);
    await click(term);
    expect(tabIds(page.el)).toEqual(["filesystem:@local", "home-terminal:@local"]);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(false);
    expect(q('[data-testid="session-area"]')!.classList.contains("hidden")).toBe(false);
    expect(q('[data-pane-tab-body="home-terminal:@local"]')!.classList.contains("hidden")).toBe(false);
    await vi.waitFor(() => expect(q('[data-testid="home-terminal"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("disables both entries (header and drawer) when the resolved Side is not ready", async () => {
    await mount({ sides: [localSide("off")] });
    for (const el of [fsButton(), termButton(), drawerFsButton(), drawerTermButton()]) expect(el.getAttribute("aria-disabled")).toBe("true");
    // A disabled entry opens no page.
    fsButton().click();
    termButton().click();
    drawerFsButton().click();
    drawerTermButton().click();
    await settle();
    expect(tabIds(page.el)).toEqual([]);
    expect(q("[data-pane-tab-body]")).toBeNull();
  });
});

describe("command palette", () => {
  it("lists Open filesystem and Open terminal at HOME", async () => {
    await mount({ sides: [localSide()] });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const fs = row("filesystem.open");
    const term = row("homeTerminal.open");
    expect(fs, "filesystem.open row").not.toBeNull();
    expect(term, "homeTerminal.open row").not.toBeNull();
    expect.soft(fs!.querySelector('[data-testid="palette-title"]')!.textContent, "filesystem.open title").toBe("Open filesystem");
    expect.soft(term!.querySelector('[data-testid="palette-title"]')!.textContent, "homeTerminal.open title").toBe("Open terminal at HOME");
  });

  it("opens the matching standalone page without an active Session", async () => {
    await mount({ sides: [localSide()] });
    expect(tabIds(page.el)).toEqual([]);
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    row("filesystem.open")!.click();
    await settle();
    expect(tabIds(page.el)).toEqual(["filesystem:@local"]);
    expect(location.hash).toBe("");
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    row("homeTerminal.open")!.click();
    await settle();
    expect(tabIds(page.el)).toEqual(["filesystem:@local", "home-terminal:@local"]);
    expect(location.hash).toBe("");
  });
});

describe("Filesystem page tab", () => {
  it("opens one main-area tab per Side, focuses it on a second open, labels it with the Side and renders its surface", async () => {
    await mount({ sides: [localSide()] });
    await click(fsButton());
    expect(tabIds(page.el)).toEqual(["filesystem:@local"]);
    expect(tabTitle("filesystem:@local")).toContain("Filesystem · Linux");

    // The standalone surface renders in the main area.
    const body = q('[data-pane-tab-body="filesystem:@local"]');
    expect(body).not.toBeNull();
    expect(body!.closest('[data-testid="session-area"]')).not.toBeNull();
    // The unified main-area pane refresh does not cover the standalone Filesystem / HOME Terminal pages.
    expect(q('[data-testid="tab-refresh"]')).toBeNull();

    // Standalone: no dock home and no Session to go to in the tab menu.
    await openTabMenu("filesystem:@local");
    expect(doc('[data-testid="tab-menu-moveSide"]')).toBeNull();
    expect(doc('[data-testid="tab-menu-moveBottom"]')).toBeNull();
    expect(doc('[data-testid="tab-menu-goToSession"]')).toBeNull();
    await press({ key: "Escape", code: "Escape" });

    // A second open focuses the existing tab instead of adding another one.
    await click(fsButton());
    expect(tabIds(page.el)).toEqual(["filesystem:@local"]);

    await click(termButton());
    expect(tabIds(page.el)).toEqual(["filesystem:@local", "home-terminal:@local"]);
    expect(tab("home-terminal:@local")!.getAttribute("aria-selected")).toBe("true");
    expect(q('[data-testid="tab-refresh"]')).toBeNull();
    await click(fsButton());
    expect(tabIds(page.el)).toEqual(["filesystem:@local", "home-terminal:@local"]);
    expect(tab("filesystem:@local")!.getAttribute("aria-selected")).toBe("true");
  });
});

describe("an active machine page", () => {
  it("hides the dock and disables the side-panel toggle while the sidebar stays", async () => {
    await mount({
      sessions: [item(ID, "/home/u/proj", "Demo")],
      sides: [localSide()],
      hash: `#${ID}`,
      extra: { "terminal.list": { terminals: [{ id: "t1", title: "Terminal 1" }] } },
    });
    // Both panels start collapsed: open the side panel, then the bottom terminal.
    const toggle = () => q('[data-testid="panel-toggle"]')!;
    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await click(q('[data-testid="terminal-tab"]')!);
    await vi.waitFor(() => expect(q('[data-testid="bottom-panel"]')).not.toBeNull(), { timeout: 5000 });
    expect(q('[data-testid="side-panel"]')).not.toBeNull();
    expect(q('[data-testid="sidebar"]')!.classList.contains("md:hidden")).toBe(false);
    expect(toggle().getAttribute("aria-disabled")).toBeNull();

    await click(fsButton());
    expect(tabIds(page.el)).toContain("filesystem:@local");
    // The dock (side + bottom pane areas) is hidden; the sidebar is not the dock and keeps its normal behaviour.
    expect(q('[data-testid="sidebar"]')!.classList.contains("md:hidden")).toBe(false);
    const sidePanel = q('[data-testid="side-panel"]');
    expect(sidePanel, "side panel host").not.toBeNull();
    expect(sidePanel!.parentElement!.classList.contains("hidden")).toBe(true);
    expect(sidePanel!.parentElement!.classList.contains("lg:hidden")).toBe(true);
    expect(doc('[role="separator"][aria-label="Resize side panel"]')).toBeNull();
    expect(q('[data-testid="bottom-panel"]')).toBeNull();
    // The side-panel toggle is disabled and collapsed.
    expect(toggle().getAttribute("aria-disabled")).toBe("true");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });
});

describe("split rules", () => {
  it("standalone machine page tabs have no Split items and a Session tab cannot split with one", async () => {
    await mount({ sessions: [item(ID, "/home/u/proj", "Demo")], sides: [localSide()], hash: `#${ID}` });
    await click(fsButton());
    await click(termButton());
    expect(tabIds(page.el)).toEqual([ID, "filesystem:@local", "home-terminal:@local"]);
    for (const id of ["filesystem:@local", "home-terminal:@local"]) {
      await openTabMenu(id);
      expect(doc('[data-testid="tab-menu-splitRight"]'), id).toBeNull();
      expect(doc('[data-testid="tab-menu-splitDown"]'), id).toBeNull();
      await press({ key: "Escape", code: "Escape" });
    }
    // The Session tab keeps its Split entries, disabled while there is no second Session; clicking does nothing.
    await openTabMenu(ID);
    const splitRight = doc('[data-testid="tab-menu-splitRight"]');
    expect(splitRight, "Split right item").not.toBeNull();
    expect(disabled(splitRight!)).toBe(true);
    expect(disabled(doc('[data-testid="tab-menu-splitDown"]')!)).toBe(true);
    splitRight!.click();
    await settle();
    expect(page.el.querySelectorAll('[data-testid="split"]').length).toBe(0);
    expect(q('[data-testid="session-area"]')!.getAttribute("data-split")).toBeNull();
  });

  it("dragging a standalone page tab over the Session area shows no split drop target", async () => {
    await mount({ sessions: [item(ID, "/home/u/proj", "Demo")], sides: [localSide()], hash: `#${ID}` });
    await click(fsButton());
    expect(tabIds(page.el)).toEqual([ID, "filesystem:@local"]);
    // Back on the Session tab (wide screen): the split area accepts Session drags only.
    await click(tab(ID)!);
    expect(location.hash).toBe(`#${ID}`);
    const data = new Map<string, string>();
    const dataTransfer = {
      types: [] as string[],
      setData: (k: string, v: string) => (data.set(k, v), dataTransfer.types.includes(k) || dataTransfer.types.push(k)),
      getData: (k: string) => data.get(k) ?? "",
      effectAllowed: "",
      dropEffect: "",
    };
    const fire = (el: Element, type: string) => {
      const e = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: typeof dataTransfer; clientX: number; clientY: number };
      e.dataTransfer = dataTransfer;
      e.clientX = 5;
      e.clientY = 5;
      el.dispatchEvent(e);
      return e;
    };
    dataTransfer.setData(TAB_DRAG_TYPE, "filesystem:@local");
    fire(q(`[data-tab-id="filesystem:@local"]`)!, "dragstart");
    const over = fire(q('[data-testid="session-area"]')!, "dragover");
    await settle();
    expect(over.defaultPrevented).toBe(false);
    expect(doc('[data-testid="split-drop"]')).toBeNull();
    fire(q('[data-testid="session-area"]')!, "drop");
    window.dispatchEvent(new Event("dragend"));
    await settle();
    expect(page.el.querySelectorAll('[data-testid="split"]').length).toBe(0);
    expect(location.hash).toBe(`#${ID}`);
  });
});

describe("workspace restore", () => {
  it("restores the standalone tab and its active state after a reload, with no URL hash", async () => {
    await mount({ sessions: [item(ID, "/home/u/proj", "Demo")], sides: [localSide()], hash: `#${ID}` });
    await click(fsButton());
    expect(tabIds(page.el)).toEqual([ID, "filesystem:@local"]);
    // Leaving the Session hash for a standalone page clears it: no shareable standalone URL.
    expect(location.hash).toBe("");

    page.unmount();
    window.dispatchEvent(new Event("pagehide"));
    expect(location.hash).toBe("");
    page = renderApp();
    await settle();
    expect(tabIds(page.el)).toEqual([ID, "filesystem:@local"]);
    expect(tab("filesystem:@local")!.getAttribute("aria-selected")).toBe("true");
    expect(location.hash).toBe("");
  });
});

describe("Side lifecycle", () => {
  it("keeps a standalone Side's pages while it is offline but closes them when the Side leaves the configuration", async () => {
    const session = () => item(ID, "/home/u/proj", "Ubuntu Demo");
    const seed = (sides: SideInfo[]) => ({ sessions: [session()], projects: ["/home/u/proj"], sides, cwdSides: { "/home/u/proj": WSL }, hash: `#${ID}` });
    await mount(seed([localSide(), side(WSL, "WSL: Ubuntu")]));
    await click(fsButton());
    await click(termButton());
    const fsId = "filesystem:@wsl%3AUbuntu";
    const htId = "home-terminal:@wsl%3AUbuntu";
    expect(tabIds(page.el)).toEqual([ID, fsId, htId]);

    // Offline but still configured: the tabs stay.
    replies["session.list"] = seed([localSide(), side(WSL, "WSL: Ubuntu", "off")]);
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(tabIds(page.el)).toEqual([ID, fsId, htId]);

    // Removed from the configuration: both standalone pages close.
    replies["session.list"] = seed([localSide()]);
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(tabIds(page.el)).toEqual([ID]);
  });
});

describe("initial Side resolution", () => {
  it("uses the shown Session's Side", async () => {
    await mount({
      sessions: [item(ID, "/home/x/proj", "X")],
      projects: ["/home/x/proj"],
      sides: [localSide(), side("wsl:X", "WSL: X")],
      cwdSides: { "/home/x/proj": "wsl:X" },
      hash: `#${ID}`,
    });
    // From the shown Session (no active standalone page), the header entries resolve to Side X.
    await click(fsButton());
    expect(tabIds(page.el)).toContain("filesystem:@wsl%3AX");
    await click(termButton());
    expect(tabIds(page.el)).toContain("home-terminal:@wsl%3AX");
  });

  it("uses the new-session project's Side when no Session is shown", async () => {
    await mount({
      sessions: [],
      projects: ["/home/y/proj"],
      sides: [localSide(), side("wsl:Y", "WSL: Y")],
      cwdSides: { "/home/y/proj": "wsl:Y" },
      hash: "#new",
    });
    await click(fsButton());
    expect(tabIds(page.el)).toContain("filesystem:@wsl%3AY");
  });

  it("falls back to the Hub's local Side", async () => {
    await mount({ sides: [localSide()] });
    await click(fsButton());
    expect(tabIds(page.el)).toEqual(["filesystem:@local"]);
  });
});
