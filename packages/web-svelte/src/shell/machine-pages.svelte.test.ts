// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineEntry, MachineInfoResult, SessionListItem, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { press, renderApp, replies, resetFakeDaemon, screen, sent, sessionsChanged, settle, tabIds } from "./app-test-utils.svelte.ts";

// jsdom has no xterm: stub the terminal (the real TerminalView still mounts) and the fit addon.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    element?: HTMLElement;
    textarea?: HTMLTextAreaElement;
    data?: (d: string) => void;
    coreService = { triggerDataEvent: () => {} };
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
    onData(f: (d: string) => void) {
      this.data = f;
    }
    onResize() {}
    get _core() {
      return { coreService: this.coreService };
    }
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

// CodeMirror measures text on animation frames; jsdom has no Range geometry.
const rangeProto = Range.prototype as { getClientRects?: () => unknown; getBoundingClientRect?: () => unknown };
rangeProto.getClientRects ??= () => Object.assign([], { item: () => null });
rangeProto.getBoundingClientRect ??= () => new DOMRect();

const ID = "11111111-2222-3333-4444-555555555555";
const WSL = "wsl:Ubuntu";

const item = (id: string, cwd: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, state: "idle", title, lastActivity: 0, transcript: true });
const side = (id: string, label: string, state: SideInfo["state"] = "ready"): SideInfo => ({ id, label, state, machine: { platform: "linux", home: "/home/u", roots: ["/home/u"] } });
const localSide = (state: SideInfo["state"] = "ready") => side("local", "Linux", state);
const entry = (path: string, kind: MachineEntry["kind"] = "dir"): MachineEntry => ({ name: path.slice(path.lastIndexOf("/") + 1) || path, path, kind, expandable: kind === "dir" });
const infoFor = (sideId: string, over: Partial<MachineInfoResult> = {}): MachineInfoResult => ({
  side: sideId,
  platform: "linux",
  home: "/home/u",
  roots: ["/home/u"],
  wholeMachine: true,
  homeUsable: true,
  terminalUsable: true,
  syntheticRoots: false,
  ...over,
});

/** Replies of the machine.* surface used by the Filesystem and HOME Terminal Tool views of any Side. */
const machineReplies = () => ({
  "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local"),
  "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/", entries: [] }),
  "machine.read": { content: "inside file\n", mtime: 1, writable: true },
  "machine.write": { mtime: 2 },
  "machine.terminal.list": { terminals: [] },
  "machine.terminal.create": { terminal: { id: "home-1", title: "HOME" } },
  "machine.terminal.attach": { buffer: "", cols: 80, rows: 24 },
});

let page: ReturnType<typeof renderApp>;
let connects = 0;

const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const fsButton = () => q('[data-testid="filesystem-toggle"]')!;
const termButton = () => q('[data-testid="home-terminal-toggle"]')!;
const drawerFsButton = () => q('[data-testid="drawer-filesystem"]')!;
const drawerTermButton = () => q('[data-testid="drawer-home-terminal"]')!;
const row = (id: string) => doc(`[data-id="${id}"]`);
const toolView = () => q('[data-testid="tool-view"]');
const today = (path: string) => location.pathname + location.search;
const visibleSide = () => page.el.querySelector<HTMLElement>('[data-testid="tool-view-side"]:not(.hidden)');
const visibleMachineFs = () => visibleSide()?.querySelector<HTMLElement>('[data-testid="machine-fs"]') ?? null;
const visibleHomeTerminal = () => visibleSide()?.querySelector<HTMLElement>('[data-testid="home-terminal"]') ?? null;
const sideSelect = () => q<HTMLSelectElement>('[data-testid="tool-view-side-select"]');
const disabled = (el: Element) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled");
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};
const chooseSide = async (id: string) => {
  const select = sideSelect()!;
  select.value = id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const typeInto = async (el: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await settle(0);
};

/** Seeds the daemon replies (session list + machine.*) and mounts the app at `url` (workspace hash or Tool view URL). */
async function mount(seed: { sessions?: SessionListItem[]; projects?: string[]; sides?: SideInfo[]; cwdSides?: Record<string, string>; hash?: string; url?: string; extra?: Record<string, unknown> } = {}) {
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
  if (seed.url) history.replaceState(null, "", seed.url);
  else {
    history.replaceState(null, "", "/");
    location.hash = seed.hash ?? "";
  }
  page = renderApp();
  await settle();
}

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
  connects = 0;
});

afterEach(() => {
  page?.unmount();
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

  it("hides both header entries on narrow screens while the drawer tools open the Tool views in the same tab", async () => {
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

    // Opening from the drawer closes it and shows the whole-page Filesystem Tool view (workspace unmounted).
    await click(q('[data-testid="open-drawer"]')!);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(true);
    await click(fs);
    expect(location.pathname).toBe("/tools/filesystem");
    expect(location.search).toBe("?side=local");
    expect(q('[data-testid="tool-view"]')?.dataset.tool).toBe("filesystem");
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="tab-strip"]')).toBeNull();
    expect(q('[data-testid="sidebar"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="open-drawer"]')!);
    await click(drawerTermButton());
    expect(location.pathname).toBe("/tools/home-terminal");
    expect(location.search).toBe("?side=local");
    expect(q('[data-testid="tool-view"]')?.dataset.tool).toBe("home-terminal");
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="tab-strip"]')).toBeNull();
  });

  it("disables both entries (header and drawer) when the resolved Side is not ready", async () => {
    await mount({ sides: [localSide("off")] });
    for (const el of [fsButton(), termButton(), drawerFsButton(), drawerTermButton()]) expect(el.getAttribute("aria-disabled")).toBe("true");
    // A disabled entry opens no Tool view.
    fsButton().click();
    termButton().click();
    drawerFsButton().click();
    drawerTermButton().click();
    await settle();
    expect(toolView()).toBeNull();
    expect(location.pathname).toBe("/");
    expect(tabIds(page.el)).toEqual([]);
  });

  it("disables the HOME Terminal entry with its reason when the Side's HOME is not usable", async () => {
    await mount({
      sides: [localSide()],
      extra: { "machine.info": { ...infoFor("local"), terminalUsable: false, reason: "home_outside_roots" } },
    });
    await vi.waitFor(() => expect(termButton().getAttribute("aria-disabled")).toBe("true"), { timeout: 3000 });
    expect(fsButton().getAttribute("aria-disabled")).toBeNull();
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

  it("opens the matching Tool view without an active Session and never adds a workspace tab", async () => {
    await mount({ sides: [localSide()] });
    expect(tabIds(page.el)).toEqual([]);
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await click(row("filesystem.open")!);
    expect(location.pathname).toBe("/tools/filesystem");
    expect(location.search).toBe("?side=local");
    expect(toolView()?.dataset.tool).toBe("filesystem");
    expect(tabIds(page.el)).toEqual([]);
    expect(JSON.parse(localStorage.getItem("agent-deck.tabs") ?? "[]")).toEqual([]);
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await click(row("homeTerminal.open")!);
    expect(location.pathname).toBe("/tools/home-terminal");
    expect(location.search).toBe("?side=local");
    expect(toolView()?.dataset.tool).toBe("home-terminal");
    expect(tabIds(page.el)).toEqual([]);
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
  });
});

describe("Tool view routing and lifecycle", () => {
  it("Filesystem opens from the header as a whole-page Tool view with Back / title / Side and no three-tool switcher or workspace tabs", async () => {
    await mount({ sides: [localSide()] });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    const view = toolView()!;
    expect(view.dataset.tool).toBe("filesystem");
    expect(location.pathname).toBe("/tools/filesystem");
    expect(location.search).toBe("?side=local");
    expect(location.hash).toBe("");
    // The workspace shell is unmounted; only the tool view frame remains.
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="tab-strip"]')).toBeNull();
    expect(q('[data-testid="sidebar"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();
    // Header: Back / Close, title, Side (label for a single Side); no Filesystem / HOME Terminal / Databases switcher.
    expect(q('[data-testid="tool-view-back"]')).not.toBeNull();
    expect(q('[data-testid="tool-view-close"]')).not.toBeNull();
    expect(q('[data-testid="tool-view-title"]')?.textContent).toBe("Filesystem");
    expect(sideSelect()).toBeNull();
    expect(q('[data-testid="tool-view-side-label"]')?.textContent).toBe("Linux");
    for (const id of ["filesystem-toggle", "home-terminal-toggle", "databases-toggle", "panel-toggle"]) expect(view.querySelector(`[data-testid="${id}"]`), id).toBeNull();
    // The visible page is the local Side's Filesystem; requests carry the explicit side.
    expect(visibleMachineFs()?.dataset.side).toBe("local");
    expect(sent).toContainEqual(expect.objectContaining({ type: "machine.info", side: "local" }));
    expect(sent.filter((m) => m.type.startsWith("machine.")).every((m) => m.side === "local")).toBe(true);
    // No workspace tab was created or persisted.
    expect(localStorage.getItem("agent-deck.standalone-active")).toBeNull();
    expect(localStorage.getItem("agent-deck.tabs") ?? "[]").not.toContain("filesystem");
  });

  it("HOME Terminal opens from the header as a whole-page Tool view and runs its HOME shell on the chosen Side", async () => {
    await mount({ sides: [localSide()] });
    await click(termButton());
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect(location.pathname).toBe("/tools/home-terminal");
    expect(location.search).toBe("?side=local");
    expect(toolView()?.dataset.tool).toBe("home-terminal");
    expect(q('[data-testid="tool-view-title"]')?.textContent).toBe("Terminal (HOME)");
    expect(q('[data-testid="tool-view-side-label"]')?.textContent).toBe("Linux");
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="session-area"]')).toBeNull();
    expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.create", side: "local" }));
    await vi.waitFor(() => expect(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-tab"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("direct access and refresh render the Tool view; browser Back and Forward traverse workspace ↔ Tool view", async () => {
    await mount({ sides: [localSide()], sessions: [item(ID, "/home/u/proj", "Demo")], hash: `#${ID}` });
    await click(fsButton());
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    // Refresh: a fresh App on the same URL still renders the Tool view and the Side from the query.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="tool-view"]')?.dataset.tool).toBe("filesystem");
    expect(visibleMachineFs()?.dataset.side).toBe("local");
    expect(q('[data-testid="titlebar"]')).toBeNull();

    // Browser Back leaves the Tool view for the source workspace URL with its Session hash.
    history.back();
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect(location.hash).toBe(`#${ID}`);
    expect(toolView()).toBeNull();
    expect(tabIds(page.el)).toEqual([ID]);

    history.forward();
    await vi.waitFor(() => expect(location.pathname).toBe("/tools/filesystem"), { timeout: 3000 });
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect(visibleMachineFs()?.dataset.side).toBe("local");
    expect(q('[data-testid="session-area"]')).toBeNull();
  });

  it("opening a Tool view from a Session unmounts the workspace, keeps the session alive, and Back restores the Session with a re-attach and snapshot replay", async () => {
    const SNAP = Buffer.from("snapshot-line\r\n").toString("base64");
    await mount({
      sides: [localSide()],
      sessions: [{ ...item(ID, "/home/u/proj", "Demo"), terminalId: `tui:${ID}` }],
      hash: `#${ID}`,
      extra: { "tui.attach": { sessionId: ID, terminalId: `tui:${ID}`, scrollback: SNAP }, "tui.transcript": { parts: [] } },
    });
    const attaches = () => sent.filter((m) => m.type === "tui.attach" && m.sessionId === ID).length;
    await vi.waitFor(() => expect(attaches()).toBe(1), { timeout: 3000 });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="session-area"]')).toBeNull();
    expect(q(`[data-session-id="${ID}"]`)).toBeNull();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "tui.detach", sessionId: ID })), { timeout: 3000 });
    expect(sent.some((m) => /^(tui\.(kill|stop)|session\.(stop|delete))$/.test(m.type))).toBe(false);
    const before = attaches();
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect(location.hash).toBe(`#${ID}`);
    expect(tabIds(page.el)).toEqual([ID]);
    await vi.waitFor(() => expect(attaches()).toBeGreaterThan(before), { timeout: 3000 });
  });

  it("Close and Escape return to the workspace; direct access without a source falls back to the stored workspace URL", async () => {
    await mount({ sides: [localSide()], sessions: [item(ID, "/home/u/proj", "Demo")], hash: `#${ID}` });
    await click(fsButton());
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    await press({ key: "Escape", code: "Escape" });
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    expect(toolView()).toBeNull();

    // Direct visit: no source history; Close replaces the entry with the stored last workspace URL and restores its Session.
    page.unmount();
    history.replaceState(null, "", "/tools/home-terminal?side=local");
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tool-view-close"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(location.hash).toBe(`#${ID}`), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="session-area"]')).not.toBeNull(), { timeout: 3000 });
    expect(tabIds(page.el)).toEqual([ID]);
  });
});

describe("one Side at a time, switching preserves each Side's state", () => {
  it("Filesystem: the Side selector shows one Side at a time, updates the URL query and preserves each Side's browse state and editor tabs", async () => {
    const listings: Record<string, MachineEntry[]> = {
      "/home/u": [entry("/home/u/proj")],
      "/home/u/proj": [entry("/home/u/proj/a.ts", "file")],
      "/wsl-home": [entry("/wsl-home/notes.txt", "file")],
    };
    await mount({
      sides: [localSide(), side(WSL, "WSL: Ubuntu")],
      extra: {
        "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local", m.side === WSL ? { home: "/wsl-home", roots: ["/wsl-home"] } : {}),
        "machine.list": (m: { side?: string; path?: string | null }) => ({ path: m.path ?? "/", entries: listings[m.path ?? ""] ?? [] }),
      },
    });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    const select = sideSelect()!;
    expect(select).not.toBeNull();
    expect([...select.querySelectorAll("option")].map((o) => [o.value, o.disabled])).toEqual([
      ["local", false],
      [WSL, false],
    ]);

    // Browse into /home/u/proj on the local Side and open its file in the in-page editor.
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj"]')).not.toBeNull(), { timeout: 3000 });
    await click(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj"] button')!);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj/a.ts"]')).not.toBeNull(), { timeout: 3000 });
    expect([...visibleMachineFs()!.querySelectorAll('[data-testid="machine-fs-crumb"]')].map((c) => c.textContent!.trim())).toEqual(["home", "u", "proj"]);
    await click(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj/a.ts"] button')!);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });

    // Switch to WSL: one Side shown, the URL query changes, the local Side pauses hidden.
    await chooseSide(WSL);
    expect(location.search).toBe(`?side=${encodeURIComponent(WSL)}`);
    expect(visibleSide()?.dataset.side).toBe(WSL);
    expect(page.el.querySelectorAll('[data-testid="tool-view-side"]:not(.hidden)')).toHaveLength(1);
    const hiddenLocal = page.el.querySelector<HTMLElement>('[data-testid="tool-view-side"].hidden[data-side="local"]');
    expect(hiddenLocal).not.toBeNull();
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe(WSL), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/wsl-home/notes.txt"]')).not.toBeNull(), { timeout: 3000 });

    // Switch back to local: its folder, contents and editor tab are still there.
    await chooseSide("local");
    expect(location.search).toBe("?side=local");
    expect(visibleSide()?.dataset.side).toBe("local");
    await vi.waitFor(() => expect([...visibleMachineFs()!.querySelectorAll('[data-testid="machine-fs-crumb"]')].map((c) => c.textContent!.trim())).toEqual(["home", "u", "proj"]), { timeout: 3000 });
    expect(page.el.querySelectorAll('[data-testid="machine-fs-tab"]')).toHaveLength(1);
    expect(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent).toContain("inside file");

    // Refreshing the WSL URL restores that Side from the query.
    page.unmount();
    history.replaceState(null, "", `/tools/filesystem?side=${encodeURIComponent(WSL)}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect(visibleMachineFs()?.dataset.side).toBe(WSL);
    expect(sideSelect()?.value).toBe(WSL);
  });

  it("HOME Terminal: switching Side keeps each Side's shells and selected tab, detaches without closing, and never creates another shell for a kept group", async () => {
    const terminals: Record<string, { id: string; title: string }[]> = {
      local: [{ id: "local-1", title: "Local shell" }],
      [WSL]: [{ id: "wsl-1", title: "WSL shell" }],
    };
    let created = 0;
    await mount({
      sides: [localSide(), side(WSL, "WSL: Ubuntu")],
      extra: {
        "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local"),
        "machine.terminal.list": (m: { side?: string }) => ({ terminals: (terminals[m.side ?? ""] ?? []).map((t) => ({ ...t })) }),
        "machine.terminal.create": (m: { side?: string }) => {
          created += 1;
          const terminal = { id: `${m.side ?? "local"}-new-${created}`, title: `Terminal ${created}` };
          (terminals[m.side ?? ""] ??= []).push(terminal);
          return { terminal };
        },
      },
    });
    const tabTitles = () => [...(visibleHomeTerminal()?.querySelectorAll<HTMLElement>('[data-testid="home-terminal-tab"]') ?? [])].map((t) => t.textContent);
    const detaches = () => sent.filter((m) => m.type === "machine.terminal.detach");
    await click(termButton());
    await vi.waitFor(() => expect(tabTitles()).toEqual(["Local shell"]), { timeout: 3000 });
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: "local", terminalId: "local-1" })), { timeout: 3000 });

    // Switch to WSL: only one Side is shown, the local shell's attachment closes (never its shell).
    await chooseSide(WSL);
    expect(location.search).toBe(`?side=${encodeURIComponent(WSL)}`);
    expect(visibleSide()?.dataset.side).toBe(WSL);
    await vi.waitFor(() => expect(tabTitles()).toEqual(["WSL shell"]), { timeout: 3000 });
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: WSL, terminalId: "wsl-1" })), { timeout: 3000 });
    await vi.waitFor(() => expect(detaches()).toContainEqual(expect.objectContaining({ side: "local", terminalId: "local-1" })), { timeout: 3000 });
    expect(sent.some((m) => m.type === "machine.terminal.close")).toBe(false);

    // New shell on WSL, then switch back: both Sides keep their own tab lists and selections.
    const creates = () => sent.filter((m) => m.type === "machine.terminal.create").length;
    expect(creates()).toBe(0);
    await click(visibleHomeTerminal()!.querySelector('[data-testid="home-terminal-new"]')!);
    await vi.waitFor(() => expect(tabTitles()).toEqual(["WSL shell", "Terminal 1"]), { timeout: 3000 });
    await chooseSide("local");
    await vi.waitFor(() => expect(tabTitles()).toEqual(["Local shell"]), { timeout: 3000 });
    expect(creates()).toBe(1);
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: "local", terminalId: "local-1" })), { timeout: 3000 });
    await chooseSide(WSL);
    await vi.waitFor(() => expect(tabTitles()).toEqual(["WSL shell", "Terminal 1"]), { timeout: 3000 });
    expect(creates()).toBe(1);
  });

  it("a configured Side removed while selected falls back to the local Side; an offline Side keeps its view with a status", async () => {
    const seed = (sides: SideInfo[]) => ({ sides, extra: { "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local") } });
    await mount(seed([localSide(), side(WSL, "WSL: Ubuntu")]));
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await chooseSide(WSL);
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe(WSL), { timeout: 3000 });

    // Offline but still configured: the view stays and shows the Side unavailable banner.
    replies["session.list"] = { sessions: [], projects: [], sides: [localSide(), side(WSL, "WSL: Ubuntu", "off")] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect(visibleMachineFs()?.dataset.side).toBe(WSL);
    expect(visibleMachineFs()?.querySelector('[data-testid="machine-fs-side-unavailable"]')).not.toBeNull();
    expect([...sideSelect()!.querySelectorAll("option")].find((o) => o.value === WSL)!.disabled).toBe(true);

    // Removed from the configuration: the Tool view falls back to the Hub's local Side.
    replies["session.list"] = { sessions: [], projects: [], sides: [localSide()] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe("local"), { timeout: 3000 });
    expect(location.search).toBe("?side=local");
    expect(page.el.querySelector('[data-testid="tool-view-side"].hidden[data-side="wsl:Ubuntu"]')).toBeNull();
  });
});

describe("permissions and availability gates", () => {
  it("Filesystem keeps the Remote browser roots-only view (no whole-machine scope)", async () => {
    const remote = infoFor("local", { wholeMachine: false, roots: ["/home/u"], homeUsable: true, syntheticRoots: false });
    await mount({ sides: [localSide()], extra: { "machine.info": remote } });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect(visibleMachineFs()?.querySelector('[data-testid="machine-fs-scope"]')?.textContent).toBe("Allowed folders");
    expect(visibleMachineFs()?.querySelector('[data-testid="machine-fs-home"]')?.hasAttribute("disabled")).toBe(false);
    expect(sent.filter((m) => m.type === "machine.list").every((m) => m.side === "local" && (m.path === null || String(m.path).startsWith("/home/u")))).toBe(true);
  });

  it("HOME Terminal keeps the unavailable reason and Retry gate from machine.info", async () => {
    const unavailable = infoFor("local", { terminalUsable: false, reason: "home_outside_roots" });
    await mount({ sides: [localSide()], extra: { "machine.info": unavailable } });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tool-view-side-select"]') ?? q('[data-testid="tool-view-back"]')!);
    // Open HOME Terminal directly to check the page-level gate (the header entry is disabled with its reason).
    page.unmount();
    history.replaceState(null, "", "/tools/home-terminal?side=local");
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-unavailable"]')).not.toBeNull();
    expect(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-reason"]')?.textContent).toBe("HOME is outside the allowed folders.");
  });
});

describe("removed standalone tabs, hashes and storage", () => {
  it("drops old Filesystem / HOME Terminal / machine file tabs, hashes and standalone-active state without a blank page or Tool view", async () => {
    localStorage.setItem("agent-deck.tabs", JSON.stringify([ID, "filesystem:@local", "home-terminal:@local", "file:@local:/home/u/a.ts", "databases"]));
    localStorage.setItem("agent-deck.standalone-active", "filesystem:@local");
    await mount({ sessions: [item(ID, "/home/u/proj", "Demo")], sides: [localSide()], hash: "#filesystem%3A%40local" });
    expect(toolView()).toBeNull();
    expect(q('[data-testid="titlebar"]')).not.toBeNull();
    expect(location.pathname).toBe("/");
    expect(location.hash).toBe("");
    expect(tabIds(page.el)).toEqual([ID]);
    expect(localStorage.getItem("agent-deck.standalone-active")).toBeNull();
    expect(JSON.parse(localStorage.getItem("agent-deck.tabs") ?? "[]")).toEqual([ID]);
  });

  it.each([
    ["HOME Terminal", "#home-terminal%3A%40local"],
    ["machine file", "#" + encodeURIComponent("file:@local:/home/u/a.ts")],
  ])("drops the old %s hash safely into the workspace", async (_, hash) => {
    await mount({ sessions: [item(ID, "/home/u/proj", "Demo")], sides: [localSide()], hash });
    expect(toolView()).toBeNull();
    expect(location.pathname).toBe("/");
    expect(location.hash).toBe("");
    expect(q('[data-testid="titlebar"]')).not.toBeNull();
    expect(q('[data-testid="empty-main"]')).not.toBeNull();
  });
});

describe("agent-deck open", () => {
  it("open <file> opens the Filesystem Tool view on the local Side and locates the file in the in-page editor, never a file tab", async () => {
    const file = "/home/u/proj/a.ts";
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      extra: {
        "machine.list": (m: { path?: string | null }) => ({
          path: m.path ?? "/home/u",
          entries: m.path === "/home/u/proj" ? [entry(file, "file")] : m.path === "/home/u" ? [entry("/home/u/proj")] : [],
        }),
        "machine.read": { content: "export const a = 1;\n", mtime: 1, writable: true },
      },
    });
    // Open file by path (palette + dialog) opens the Filesystem Tool view and locates the file.
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await click(row("file.openPath")!);
    await vi.waitFor(() => expect(doc('[data-testid="open-path-input"]')).not.toBeNull(), { timeout: 3000 });
    const input = doc<HTMLInputElement>('[data-testid="open-path-input"]')!;
    await typeInto(input, file);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect(location.pathname).toBe("/tools/filesystem");
    expect(new URLSearchParams(location.search).get("side")).toBe("local");
    expect(new URLSearchParams(location.search).get("path")).toBe(file);
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent).toContain("export const a = 1;"), { timeout: 3000 });
    expect(sent).toContainEqual(expect.objectContaining({ type: "machine.read", side: "local", path: file }));
    expect(page.el.querySelector('[data-tab-id^="file:"]')).toBeNull();
    expect(localStorage.getItem("agent-deck.tabs") ?? "[]").not.toContain("file:");

    // Refresh on the Tool view URL re-locates the file from the path query.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent).toContain("export const a = 1;"), { timeout: 3000 });
    expect(visibleMachineFs()?.dataset.side).toBe("local");
  });

  it("a #open-file= link opens the Filesystem Tool view and locates the file; no standalone file tab is created", async () => {
    const file = "/home/u/proj/notes.md";
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      hash: "#open-file=" + encodeURIComponent(file),
      extra: {
        "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/home/u", entries: m.path === "/home/u/proj" ? [entry(file, "file")] : [] }),
        "machine.read": { content: "# Notes\n", mtime: 1, writable: true },
      },
    });
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect(location.pathname).toBe("/tools/filesystem");
    expect(new URLSearchParams(location.search).get("side")).toBe("local");
    expect(new URLSearchParams(location.search).get("path")).toBe(file);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    expect(tabIds(page.el)).toEqual([]);
    expect(page.el.querySelector('[data-tab-id^="file:"]')).toBeNull();
  });

  it("open <folder> keeps the project / new-session flow unchanged (no Tool view)", async () => {
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      projects: ["/home/u/proj"],
      hash: "#open-folder=" + encodeURIComponent("/home/u/proj"),
    });
    await vi.waitFor(() => expect(location.hash).toBe("#new"), { timeout: 3000 });
    expect(location.pathname).toBe("/");
    expect(toolView()).toBeNull();
    expect(q('[data-testid="tab-strip"]')).not.toBeNull();
    expect(sent.some((m) => m.type === "machine.terminal.create" || m.type === "machine.list" || m.type === "machine.read")).toBe(false);
  });
});
