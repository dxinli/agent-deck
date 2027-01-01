// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineEntry, MachineInfoResult, SessionListItem, SideInfo } from "@agent-deck/protocol";
import { translate } from "@web/i18n.ts";
import { clearDrafts } from "@web/drafts.ts";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { press, renderApp, replies, resetFakeDaemon, screen, sent, sessionsChanged, settle, tabIds, toast } from "./app-test-utils.svelte.ts";

vi.mock("@xterm/xterm", async () => (await import("./app-shell-test-mocks.ts")).xtermModule());
vi.mock("@xterm/addon-fit", async () => (await import("./app-shell-test-mocks.ts")).fitAddonModule());
vi.mock("@web/client.ts", async (orig) => (await import("./app-shell-test-mocks.ts")).clientModule(await orig<typeof import("@web/client.ts")>()));

// CodeMirror measures text on animation frames; jsdom has no Range geometry.
const rangeProto = Range.prototype as { getClientRects?: () => unknown; getBoundingClientRect?: () => unknown };
rangeProto.getClientRects ??= () => Object.assign([], { item: () => null });
rangeProto.getBoundingClientRect ??= () => new DOMRect();

const ID = "11111111-2222-3333-4444-555555555555";
const WSL = "wsl:Ubuntu";

const item = (id: string, cwd: string, title: string): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd, state: "idle", title, lastActivity: 0, transcript: true });
const side = (id: string, label: string, state: SideInfo["state"] = "ready"): SideInfo => ({ id, label, state, machine: { platform: "linux", home: "/home/u", roots: ["/home/u"] } });
const localSide = (state: SideInfo["state"] = "ready") => ({ ...side("local", "Linux", state), hostname: "hubbox" });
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
const en = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate("en", key, vars);

/** Replies of the machine.* surface used by the Filesystem region of any Side. */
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

const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const toolsButton = () => q('[data-testid="tools-toggle"]')!;
const drawerToolsButton = () => q('[data-testid="drawer-tools"]')!;
const oldEntryIds = ["filesystem-toggle", "home-terminal-toggle", "databases-toggle", "drawer-filesystem", "drawer-home-terminal", "drawer-databases"];
const row = (id: string) => doc(`[data-id="${id}"]`);
const toolView = () => q('[data-testid="tool-view"]');
const visibleSide = () => page.el.querySelector<HTMLElement>('[data-testid="tool-view-side"]:not(.hidden)');
const visibleMachineFs = () => visibleSide()?.querySelector<HTMLElement>('[data-testid="machine-fs"]') ?? null;
const sideSelect = () => q<HTMLSelectElement>('[data-testid="tool-view-side-select"]');
const terminalToggle = () => q<HTMLButtonElement>('[data-testid="tool-view-terminal-toggle"]');
const terminalDock = () => q<HTMLElement>('[data-testid="tool-view-terminal-dock"]');
const visibleTerminalDock = () => {
  const dock = terminalDock();
  return dock && !dock.classList.contains("hidden") ? dock : null;
};
const visibleTerminalSide = () => page.el.querySelector<HTMLElement>('[data-testid="tool-view-terminal-side"]:not(.hidden)');
const homeTerminal = () => terminalDock()?.querySelector<HTMLElement>('[data-testid="home-terminal"]') ?? null;
const visibleHomeTerminal = () => (visibleTerminalDock() ? visibleTerminalSide()?.querySelector<HTMLElement>('[data-testid="home-terminal"]') ?? null : null);
const terminalTabs = () => [...(visibleHomeTerminal()?.querySelectorAll<HTMLElement>('[data-testid="home-terminal-tab"]') ?? [])].map((t) => t.textContent);
/** Fake HOME Terminal groups per Side: list returns them; create appends a new shell to that Side's group. */
const terminalFixtures = (terminals: Record<string, { id: string; title: string }[]>) => {
  let created = 0;
  return {
    "machine.terminal.list": (m: { side?: string }) => ({ terminals: (terminals[m.side ?? "local"] ?? []).map((t) => ({ ...t })) }),
    "machine.terminal.create": (m: { side?: string }) => {
      created += 1;
      const terminal = { id: `${m.side ?? "local"}-new-${created}`, title: `Terminal ${created}` };
      (terminals[m.side ?? "local"] ??= []).push(terminal);
      return { terminal };
    },
  };
};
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
const openPathCommand = async (path: string) => {
  await press({ key: "k", code: "KeyK", ctrlKey: true });
  await click(row("file.openPath")!);
  await vi.waitFor(() => expect(doc('[data-testid="open-path-input"]')).not.toBeNull(), { timeout: 3000 });
  const input = doc<HTMLInputElement>('[data-testid="open-path-input"]')!;
  await typeInto(input, path);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
};

/** Seeds the daemon replies (session list + machine.*) and mounts the app at `url` (workspace hash or Tool view URL). */
async function mount(seed: { sessions?: SessionListItem[]; projects?: string[]; sides?: SideInfo[]; cwdSides?: Record<string, string>; hash?: string; url?: string; extra?: Record<string, unknown> } = {}) {
  const sessions = seed.sessions ?? [];
  const projects = seed.projects ?? sessions.map((s) => s.cwd);
  Object.assign(replies, {
    "session.list": { sessions, projects, ...(seed.cwdSides ? { cwdSides: seed.cwdSides } : {}) },
    "side.list": { sides: seed.sides ?? [] },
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
});

afterEach(() => {
  page?.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("header and drawer entries", () => {
  it("shows one Tools icon button in the titlebar and removes the three old tool entries", async () => {
    await mount({ sides: [localSide()] });
    await vi.waitFor(() => expect(toolsButton()).not.toBeNull(), { timeout: 3000 });
    const tools = toolsButton();
    expect.soft(tools.textContent?.trim(), "Tools entry is icon-only").toBe("");
    expect.soft(tools.getAttribute("aria-label"), "tools-toggle label").toBe("Tools");
    expect.soft(tools.getAttribute("title"), "tools-toggle tooltip").toBe("Tools");
    expect.soft(tools.dataset.command, "tools command id").toBe("tools.open");
    expect.soft(q('[data-testid="titlebar"]')!.querySelectorAll('[data-command="tools.open"]').length, "one Tools toggle in the header").toBe(1);
    for (const id of oldEntryIds) expect.soft(q(`[data-testid="${id}"]`), `old entry ${id} removed`).toBeNull();
  });

  it("hides the header entry on narrow screens while the drawer has one Tools icon that opens /tools in the same tab", async () => {
    screen.width = 390;
    await mount({ sides: [localSide()] });
    await vi.waitFor(() => expect(drawerToolsButton()).not.toBeNull(), { timeout: 3000 });
    for (const id of ["tools-toggle", "drawer-tools"]) expect.soft(q(`[data-testid="${id}"]`), `${id} present`).not.toBeNull();
    expect.soft(toolsButton().classList.contains("max-sm:hidden"), "Tools header entry hidden on narrow").toBe(true);
    for (const id of oldEntryIds) expect.soft(q(`[data-testid="${id}"]`), `old entry ${id} removed`).toBeNull();
    const drawer = drawerToolsButton();
    expect.soft(drawer.getAttribute("aria-label"), "drawer tools label").toBe("Tools");
    expect.soft(drawer.dataset.command, "drawer tools command id").toBe("tools.open");

    // Opening from the drawer closes it and shows the unified whole-page Tool view (workspace unmounted).
    await click(q('[data-testid="open-drawer"]')!);
    expect.soft(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0"), "drawer opens").toBe(true);
    await click(drawer);
    expect.soft(location.pathname, "unified Tool view route").toBe("/tools");
    expect.soft(location.search, "default Side query").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "unified Tool view").toBe("tools");
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "page title").toBe("Tools");
    expect.soft(q('[data-testid="titlebar"]'), "workspace titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "workspace tab strip unmounted").toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "workspace sidebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "workspace session area unmounted").toBeNull();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs(), "Filesystem main region rendered").not.toBeNull();

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("keeps the Tools entry enabled when the resolved Side is not ready and shows the unavailable state inside Filesystem", async () => {
    await mount({ sides: [localSide("off")] });
    await vi.waitFor(() => expect(toolsButton()).not.toBeNull(), { timeout: 3000 });
    for (const [name, el] of [
      ["header tools", toolsButton()],
      ["drawer tools", drawerToolsButton()],
    ] as const)
      expect.soft(el.getAttribute("aria-disabled"), `${name} always enabled`).toBeNull();
    expect.soft(oldEntryIds.every((id) => q(`[data-testid="${id}"]`) === null), "old entries removed").toBe(true);
    await click(toolsButton());
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "Tool view opened despite unavailable Side").toBe("/tools");
    expect.soft(location.search, "Side query kept").toBe("?side=local");
    await vi.waitFor(() => expect(visibleMachineFs()?.querySelector('[data-testid="machine-fs-side-unavailable"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.querySelector('[data-testid="machine-fs-side-unavailable"]'), "unavailable state shown inside the Filesystem region").not.toBeNull();
    expect.soft(tabIds(page.el), "no workspace tab created").toEqual([]);
  });

  it("keeps the Tools entry enabled when HOME Terminal is unusable (the reason belongs inside the Terminal region)", async () => {
    await mount({
      sides: [localSide()],
      extra: { "machine.info": { ...infoFor("local"), terminalUsable: false, reason: "home_outside_roots" } },
    });
    await vi.waitFor(() => expect(toolsButton()).not.toBeNull(), { timeout: 3000 });
    expect.soft(toolsButton().getAttribute("aria-disabled"), "Tools entry enabled").toBeNull();
    expect.soft(q('[data-testid="home-terminal-toggle"]'), "old HOME Terminal entry removed").toBeNull();
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "Tool view opened").toBe("/tools");
    // The reason stays inside the Terminal region: the dock opens and shows the existing unavailable state.
    await click(terminalToggle()!);
    await vi.waitFor(() => expect(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-unavailable"]') ?? null).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-reason"]')?.textContent, "HOME Terminal reason shown in the dock").toBe(
      en("app.homeTerminal.error.home_outside_roots"),
    );
    expect.soft(sent.some((m) => m.type === "machine.terminal.create"), "no shell created when HOME is unusable").toBe(false);
  });

  it("opens on the shown Session's Side by default (machineSide) and carries it in the query", async () => {
    await mount({
      sides: [localSide(), side(WSL, "WSL: Ubuntu")],
      sessions: [item(ID, "/wsl/proj", "Demo")],
      cwdSides: { "/wsl/proj": WSL },
      hash: `#${ID}`,
      extra: { "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local") },
    });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "unified Tool view route").toBe("/tools");
    expect.soft(location.search, "Side from the shown Session").toBe(`?side=${encodeURIComponent(WSL)}`);
    expect.soft(sideSelect()?.value, "selector shows the Session Side").toBe(WSL);
    expect.soft(visibleMachineFs()?.dataset.side, "Filesystem on that Side").toBe(WSL);
    // The Terminal dock follows the same page-level Side and default Side logic.
    await click(terminalToggle()!);
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.list", side: WSL })), { timeout: 3000 });
    expect.soft(visibleTerminalSide()?.dataset.side, "Terminal on the Session Side").toBe(WSL);
    expect.soft(sent.filter((m) => m.type.startsWith("machine.terminal.")).every((m) => m.side === WSL), "Terminal requests use the Session Side").toBe(true);
  });
});

describe("command palette", () => {
  it("lists one Open tools row instead of the removed per-tool commands", async () => {
    await mount({ sides: [localSide()] });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await vi.waitFor(() => expect(row("tools.open")).not.toBeNull(), { timeout: 3000 });
    const tools = row("tools.open")!;
    expect.soft(tools.querySelector('[data-testid="palette-title"]')!.textContent, "tools.open title").toBe("Open tools");
    expect.soft(tools.getAttribute("aria-disabled"), "tools.open enabled").toBeNull();
    for (const gone of ["filesystem.open", "homeTerminal.open", "databases.open"]) expect.soft(row(gone), `${gone} row removed`).toBeNull();
    const text = doc('[data-testid="palette"]')!.textContent!;
    for (const gone of ["Open filesystem", "Open terminal at HOME", "Open databases"]) expect.soft(text, `${gone} absent`).not.toContain(gone);
  });

  it("opens the unified Tool view without an active Session and never adds a workspace tab", async () => {
    await mount({ sides: [localSide()] });
    expect.soft(tabIds(page.el), "no workspace tab initially").toEqual([]);
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await click(row("tools.open")!);
    expect.soft(location.pathname, "unified Tool view route").toBe("/tools");
    expect.soft(location.search, "default Side query").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "unified Tool view").toBe("tools");
    expect.soft(tabIds(page.el), "no workspace tab after opening Tools").toEqual([]);
    expect.soft(JSON.parse(localStorage.getItem("agent-deck.tabs") ?? "[]"), "tabs storage stays empty").toEqual([]);
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
  });

  it("keeps Open tools available when the Side is not ready", async () => {
    await mount({ sides: [localSide("off")] });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await vi.waitFor(() => expect(row("tools.open")).not.toBeNull(), { timeout: 3000 });
    expect.soft(row("tools.open")!.getAttribute("aria-disabled"), "tools.open enabled").toBeNull();
    await click(row("tools.open")!);
    expect.soft(location.pathname, "Tool view opened").toBe("/tools");
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
  });
});

describe("unified Tool view page", () => {
  it("opens from the header with Back / Close, title Tools, one page-level Side selector, Filesystem main region and no old tool switcher or workspace tabs", async () => {
    await mount({ sides: [localSide()] });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    const view = toolView()!;
    expect.soft(view.dataset.tool, "Tool view kind").toBe("tools");
    expect.soft(location.pathname, "Tool view route").toBe("/tools");
    expect.soft(location.search, "default Side query").toBe("?side=local");
    expect.soft(location.hash, "Tool view URL has no hash").toBe("");
    // The workspace shell is unmounted; only the tool view frame remains.
    expect.soft(q('[data-testid="titlebar"]'), "titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "tab strip unmounted").toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "sidebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "session area unmounted").toBeNull();
    // Header: Back / Close, title Tools, one Side control (label for a single Side); no per-tool toggles.
    expect.soft(q('[data-testid="tool-view-back"]'), "Back button").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-close"]'), "Close button").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "Tool view title").toBe("Tools");
    expect.soft(sideSelect(), "Side selector shown even with only this machine").not.toBeNull();
    expect.soft(sideSelect()?.value, "selected Side label").toBe("local");
    expect.soft(sideSelect()?.getAttribute("title"), "local hostname hint").toContain("hubbox");
    expect.soft([...sideSelect()!.querySelectorAll("option")].map((o) => [o.value, o.textContent]), "local Side list option").toEqual([["local", "This machine (Hub)"]]);
    expect.soft(view.querySelectorAll('[data-testid="tool-view-side-select"], [data-testid="tool-view-side-label"]'), "one page-level Side selector").toHaveLength(1);
    expect.soft(
      view.querySelectorAll('[data-testid="machine-fs-side-select"], [data-testid="machine-fs-side"], [data-testid="home-terminal-side-select"], [data-testid="home-terminal-side"]'),
      "no per-region Side selector or static Side label",
    ).toHaveLength(0);
    for (const id of [...oldEntryIds, "panel-toggle"]) expect.soft(view.querySelector(`[data-testid="${id}"]`), `no ${id} in Tool view`).toBeNull();
    // The visible page is the local Side's Filesystem; requests carry the explicit side.
    expect.soft(visibleMachineFs()?.dataset.side, "Filesystem page Side").toBe("local");
    expect.soft(sent, "machine.info requested for local").toContainEqual(expect.objectContaining({ type: "machine.info", side: "local" }));
    expect.soft(sent.filter((m) => m.type.startsWith("machine.")).every((m) => m.side === "local"), "all machine.* requests carry the explicit Side").toBe(true);
    // No workspace tab was created or persisted.
    expect.soft(localStorage.getItem("agent-deck.standalone-active"), "no standalone-active key").toBeNull();
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "no Filesystem tab persisted").not.toContain("filesystem");
  });
});

describe("Terminal dock", () => {
  it("is collapsed by default, titled Terminal, opens from the page header toggle and stays mounted and attached when collapsed", async () => {
    await mount({
      sides: [localSide()],
      extra: terminalFixtures({ local: [{ id: "home-1", title: "HOME shell" }] }),
    });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    const toggle = terminalToggle()!;
    expect.soft(toggle, "Terminal header toggle").not.toBeNull();
    expect.soft(toggle.getAttribute("aria-label"), "Terminal toggle label").toBe("Terminal");
    expect.soft(toggle.getAttribute("aria-expanded"), "Terminal dock collapsed by default").toBe("false");
    expect.soft(terminalDock(), "Terminal dock not mounted before first open").toBeNull();
    expect.soft(sent.some((m) => m.type.startsWith("machine.terminal.")), "no HOME Terminal requests while collapsed").toBe(false);

    await click(toggle);
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(terminalToggle()!.getAttribute("aria-expanded"), "Terminal dock expanded by the toggle").toBe("true");
    expect.soft(visibleHomeTerminal()!.querySelector('[data-testid="home-terminal-title"]')?.textContent, "dock title").toBe("Terminal");
    expect.soft(q('[data-testid="home-terminal-side-select"], [data-testid="home-terminal-side"], [data-testid="machine-fs-side-select"], [data-testid="machine-fs-side"]'), "no per-region Side selector or static label").toBeNull();
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["HOME shell"]), { timeout: 3000 });
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: "local", terminalId: "home-1" })), { timeout: 3000 });
    expect.soft(sent.filter((m) => m.type.startsWith("machine.terminal.")).every((m) => m.side === "local"), "HOME Terminal requests carry the page Side").toBe(true);
    expect.soft(localStorage.getItem("agent-deck.toolTerminalOpen"), "open state remembered").toBe("1");

    // Collapse: hidden but mounted and still attached (no detach, no re-create).
    await click(terminalToggle()!);
    expect.soft(terminalToggle()!.getAttribute("aria-expanded"), "Terminal dock collapsed again").toBe("false");
    expect.soft(visibleTerminalDock(), "dock hidden").toBeNull();
    expect.soft(terminalDock(), "dock stays mounted hidden").not.toBeNull();
    expect.soft(homeTerminal(), "HOME Terminal panel stays mounted").not.toBeNull();
    await settle();
    expect.soft(sent.filter((m) => m.type === "machine.terminal.detach"), "shell connection kept while collapsed").toEqual([]);
    expect.soft(sent.filter((m) => m.type === "machine.terminal.attach"), "still one attach").toHaveLength(1);
    expect.soft(localStorage.getItem("agent-deck.toolTerminalOpen"), "collapsed state remembered").toBeNull();

    // Re-expand: same attachment and shell, no extra create or attach.
    await click(terminalToggle()!);
    await vi.waitFor(() => expect(visibleTerminalDock()).not.toBeNull(), { timeout: 3000 });
    expect.soft(terminalTabs(), "shell tab kept").toEqual(["HOME shell"]);
    expect.soft(sent.filter((m) => m.type === "machine.terminal.create"), "no extra shell").toHaveLength(0);
    expect.soft(sent.filter((m) => m.type === "machine.terminal.attach"), "no re-attach needed").toHaveLength(1);
  });

  it("remembers open state and height per browser, resizes like the workbench Bottom panel, and restores after leaving the Tool view", async () => {
    localStorage.setItem("agent-deck.toolTerminalOpen", "1");
    localStorage.setItem("agent-deck.toolTerminalHeight", "420");
    localStorage.setItem("agent-deck.terminalHeight", "180");
    await mount({ sides: [localSide()], extra: terminalFixtures({ local: [{ id: "home-1", title: "HOME shell" }] }) });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    const dock = visibleTerminalDock()!;
    const host = dock.parentElement!;
    expect.soft(host.style.getPropertyValue("--terminal-h"), "remembered height applied").toBe("420px");
    expect.soft(dock.className, "workbench bottom panel height classes").toContain("h-(--terminal-h)");
    expect.soft(dock.className, "workbench bottom panel max height").toContain("max-h-[60vh]");
    const resizer = q('[role="separator"][aria-orientation="horizontal"]')!;
    expect.soft(resizer, "bottom panel resizer present").not.toBeNull();
    expect.soft(resizer.getAttribute("aria-valuenow"), "resizer height").toBe("420");
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    await settle();
    expect.soft(localStorage.getItem("agent-deck.toolTerminalHeight"), "new height remembered").toBe("452");
    expect.soft(q('[role="separator"][aria-orientation="horizontal"]')!.getAttribute("aria-valuenow"), "resizer updated").toBe("452");
    expect.soft(localStorage.getItem("agent-deck.terminalOpen"), "workbench terminalOpen untouched").toBeNull();
    expect.soft(localStorage.getItem("agent-deck.terminalHeight"), "workbench terminalHeight untouched").toBe("180");

    // Leaving the Tool view unmounts the Terminal panel (detach only); returning restores the remembered layout.
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(homeTerminal(), "Terminal unmounted on leaving the Tool view").toBeNull();
    await vi.waitFor(() => expect(sent.filter((m) => m.type === "machine.terminal.detach").length).toBeGreaterThan(0), { timeout: 3000 });
    expect.soft(sent.some((m) => m.type === "machine.terminal.close"), "shell never closed").toBe(false);

    await click(toolsButton());
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(terminalToggle()!.getAttribute("aria-expanded"), "remembered open state restored").toBe("true");
    expect.soft(visibleTerminalDock()!.parentElement!.style.getPropertyValue("--terminal-h"), "remembered height restored").toBe("452px");
    expect.soft(sent.filter((m) => m.type === "machine.terminal.create"), "existing shell reused").toHaveLength(0);
  });

  it("follows the page-level Side selector, shows only the current Side's Terminal and preserves each visited Side's shells", async () => {
    const terminals: Record<string, { id: string; title: string }[]> = {
      local: [{ id: "local-1", title: "Local shell" }],
      [WSL]: [{ id: "wsl-1", title: "WSL shell" }],
    };
    await mount({
      sides: [localSide(), side(WSL, "WSL: Ubuntu")],
      extra: { "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local"), ...terminalFixtures(terminals) },
    });
    const detaches = () => sent.filter((m) => m.type === "machine.terminal.detach");
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await click(terminalToggle()!);
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["Local shell"]), { timeout: 3000 });
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: "local", terminalId: "local-1" })), { timeout: 3000 });

    // Switch Side: only the current Side's Terminal is visible; the local panel stays mounted hidden and only detaches.
    await chooseSide(WSL);
    expect.soft(location.search, "URL Side updated").toBe(`?side=${encodeURIComponent(WSL)}`);
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["WSL shell"]), { timeout: 3000 });
    expect.soft(page.el.querySelectorAll('[data-testid="tool-view-terminal-side"]:not(.hidden)'), "one visible Terminal Side").toHaveLength(1);
    expect.soft(visibleTerminalSide()?.dataset.side, "current Terminal Side").toBe(WSL);
    expect.soft(page.el.querySelector<HTMLElement>('[data-testid="tool-view-terminal-side"].hidden[data-side="local"]'), "local Terminal kept mounted hidden").not.toBeNull();
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: WSL, terminalId: "wsl-1" })), { timeout: 3000 });
    await vi.waitFor(() => expect(detaches()).toContainEqual(expect.objectContaining({ side: "local", terminalId: "local-1" })), { timeout: 3000 });
    expect.soft(sent.some((m) => m.type === "machine.terminal.close"), "no shell closed").toBe(false);
    expect.soft(sent.filter((m) => m.type === "machine.terminal.create"), "no extra shell created on switch").toHaveLength(0);

    // New shell on WSL, then switch back: both Sides keep their own tab lists.
    await click(visibleHomeTerminal()!.querySelector('[data-testid="home-terminal-new"]')!);
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["WSL shell", "Terminal 1"]), { timeout: 3000 });
    await chooseSide("local");
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["Local shell"]), { timeout: 3000 });
    await vi.waitFor(() => expect(sent.filter((m) => m.type === "machine.terminal.attach" && m.side === "local")).toHaveLength(2), { timeout: 3000 });
    expect.soft(sent.filter((m) => m.type === "machine.terminal.create"), "one shell created total").toHaveLength(1);
    await chooseSide(WSL);
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["WSL shell", "Terminal 1"]), { timeout: 3000 });
    expect.soft(sent.filter((m) => m.type === "machine.terminal.create"), "still one shell created total").toHaveLength(1);
  });

  it("a legacy /tools/home-terminal?side= link redirects, expands the dock on that Side and consumes the trigger", async () => {
    await mount({
      sides: [localSide(), side(WSL, "WSL: Ubuntu")],
      url: `/tools/home-terminal?side=${encodeURIComponent(WSL)}`,
      extra: { "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local"), ...terminalFixtures({ [WSL]: [{ id: "wsl-1", title: "WSL shell" }] }) },
    });
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(location.search, "Side query preserved").toBe(`?side=${encodeURIComponent(WSL)}`);
    expect.soft(terminalToggle()!.getAttribute("aria-expanded"), "Terminal dock expanded").toBe("true");
    expect.soft(visibleTerminalSide()?.dataset.side, "Terminal on the deep-linked Side").toBe(WSL);
    expect.soft(toolView()?.dataset.triggerRegion, "terminal trigger consumed").toBeUndefined();
    await vi.waitFor(() => expect(terminalTabs()).toEqual(["WSL shell"]), { timeout: 3000 });
    expect.soft(sent.filter((m) => m.type.startsWith("machine.terminal.")).every((m) => m.side === WSL), "Terminal requests use the deep-linked Side").toBe(true);
    expect.soft(sent.some((m) => m.type.startsWith("machine.terminal.") && m.side === "local"), "local Side Terminal never started").toBe(false);
  });

  it("on narrow screens opens Terminal as a full-screen panel from the header toggle and closing returns to Filesystem", async () => {
    screen.width = 390;
    await mount({
      sides: [localSide()],
      url: "/tools?side=local",
      extra: terminalFixtures({ local: [{ id: "home-1", title: "HOME shell" }] }),
    });
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(terminalToggle(), "header Terminal toggle on narrow").not.toBeNull();
    expect.soft(terminalDock(), "Terminal not mounted while collapsed").toBeNull();
    expect.soft(q('[data-testid="tool-view-filesystem"]')?.classList.contains("hidden"), "Filesystem shown on narrow").toBe(false);

    await click(terminalToggle()!);
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(terminalToggle()!.getAttribute("aria-expanded"), "Terminal panel expanded").toBe("true");
    expect.soft(visibleTerminalDock()!.className, "full-screen panel fills the work area").toContain("flex-1");
    expect.soft(q('[data-testid="tool-view-filesystem"]')?.classList.contains("hidden"), "Filesystem hidden behind the panel").toBe(true);
    expect.soft(visibleTerminalSide()?.dataset.side, "current Side").toBe("local");

    // Closing returns to Filesystem; the panel stays mounted hidden.
    await click(terminalToggle()!);
    await settle();
    expect.soft(terminalToggle()!.getAttribute("aria-expanded"), "Terminal panel closed").toBe("false");
    expect.soft(q('[data-testid="tool-view-filesystem"]')?.classList.contains("hidden"), "Filesystem visible again").toBe(false);
    expect.soft(visibleTerminalDock(), "Terminal hidden").toBeNull();
    expect.soft(homeTerminal(), "Terminal kept mounted hidden").not.toBeNull();

    // Escape also closes the full-screen panel, like the Pane sheet.
    await click(terminalToggle()!);
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect.soft(q('[data-testid="tool-view-filesystem"]')?.classList.contains("hidden"), "Escape returns to Filesystem").toBe(false);
  });
});

describe("one Side at a time, switching preserves each Side's state", () => {
  it("the page-level Side selector shows one Side at a time, updates the URL query and preserves each Side's browse state and editor tabs", async () => {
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
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    const select = sideSelect()!;
    expect.soft(select, "Side selector shown for two Sides").not.toBeNull();
    expect.soft([...select.querySelectorAll("option")].map((o) => [o.value, o.disabled]), "Side options").toEqual([
      ["local", false],
      [WSL, false],
    ]);

    // Browse into /home/u/proj on the local Side and open its file in the in-page editor.
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj"]')).not.toBeNull(), { timeout: 3000 });
    await click(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj"] button')!);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj/a.ts"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(
      [...visibleMachineFs()!.querySelectorAll('[data-testid="machine-fs-crumb"]')].map((c) => c.textContent!.trim()),
      "local breadcrumbs before opening the file",
    ).toEqual(["home", "u", "proj"]);
    await click(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/home/u/proj/a.ts"] button')!);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });

    // Switch to WSL: one Side shown, the URL query changes, the local Side pauses hidden.
    await chooseSide(WSL);
    expect.soft(location.search, "URL query switched to WSL").toBe(`?side=${encodeURIComponent(WSL)}`);
    expect.soft(visibleSide()?.dataset.side, "visible Side is WSL").toBe(WSL);
    expect.soft(page.el.querySelectorAll('[data-testid="tool-view-side"]:not(.hidden)'), "one visible Side").toHaveLength(1);
    expect.soft(page.el.querySelector<HTMLElement>('[data-testid="tool-view-side"].hidden[data-side="local"]'), "local Side stays mounted hidden").not.toBeNull();
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe(WSL), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/wsl-home/notes.txt"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(page.el.querySelector('[data-testid="machine-fs-row"][data-path="/wsl-home/notes.txt"]'), "WSL entries rendered").not.toBeNull();

    // Switch back to local: its folder, contents and editor tab are still there.
    await chooseSide("local");
    expect.soft(location.search, "URL query switched back to local").toBe("?side=local");
    expect.soft(visibleSide()?.dataset.side, "visible Side is local").toBe("local");
    await vi.waitFor(
      () => expect([...visibleMachineFs()!.querySelectorAll('[data-testid="machine-fs-crumb"]')].map((c) => c.textContent!.trim())).toEqual(["home", "u", "proj"]),
      { timeout: 3000 },
    );
    expect.soft([...visibleMachineFs()!.querySelectorAll('[data-testid="machine-fs-crumb"]')].map((c) => c.textContent!.trim()), "local folder preserved").toEqual(["home", "u", "proj"]);
    expect.soft(page.el.querySelectorAll('[data-testid="machine-fs-tab"]'), "local editor tab preserved").toHaveLength(1);
    expect.soft(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent, "editor content preserved").toContain("inside file");

    // Refreshing the WSL URL restores that Side from the query.
    page.unmount();
    history.replaceState(null, "", `/tools?side=${encodeURIComponent(WSL)}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "refresh restores Side from query").toBe(WSL);
    expect.soft(sideSelect()?.value, "selector reflects the query Side").toBe(WSL);
  });

  it("switching Side clears the previous path and Databases project target from the query", async () => {
    await mount({
      sides: [localSide(), side(WSL, "WSL: Ubuntu")],
      url: `/tools?side=local&path=${encodeURIComponent("/home/u/a.ts")}&project=${encodeURIComponent("/p/shop")}`,
      extra: {
        "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local"),
        "databases.list": { machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "ok", sources: [] } },
      },
    });
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect(new URLSearchParams(location.search).get("path"), "path deep link present").toBe("/home/u/a.ts");
    expect(new URLSearchParams(location.search).get("project"), "project target present").toBe("/p/shop");

    await chooseSide(WSL);
    expect.soft(location.search, "Side switch drops path and project").toBe(`?side=${encodeURIComponent(WSL)}`);
    expect.soft(new URLSearchParams(location.search).get("path"), "path cleared").toBeNull();
    expect.soft(new URLSearchParams(location.search).get("project"), "project cleared").toBeNull();
    expect.soft(toolView()?.dataset.triggerProject, "no lingering project trigger").toBeUndefined();

    // Reloading the replaced URL keeps only the chosen Side and does not re-fire the project target.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.search, "reload keeps the Side-only query").toBe(`?side=${encodeURIComponent(WSL)}`);
    expect.soft(new URLSearchParams(location.search).get("project"), "no project on reload").toBeNull();
  });

  it("switching Side uses replaceState so Back still leaves the Tool view for the workspace", async () => {
    await mount({ sides: [localSide(), side(WSL, "WSL: Ubuntu")] });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await chooseSide(WSL);
    expect.soft(location.search, "Side query updated").toBe(`?side=${encodeURIComponent(WSL)}`);
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    expect.soft(toolView(), "Tool view closed with one Back").toBeNull();
  });

  it("a Side that goes offline or blocked leaves the selector and falls back to this machine; a removed Side does too", async () => {
    const seed = (sides: SideInfo[]) => ({ sides, extra: { "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local") } });
    await mount(seed([localSide(), side(WSL, "WSL: Ubuntu")]));
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await chooseSide(WSL);
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe(WSL), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "WSL selected").toBe(WSL);
    expect.soft([...sideSelect()!.querySelectorAll("option")].map((o) => o.value), "selector grouped options").toEqual(["local", WSL]);
    expect.soft([...sideSelect()!.querySelectorAll("optgroup")].map((g) => g.label), "local and Sides are grouped apart").toEqual(["This machine", "Sides"]);

    // Offline: only this machine stays in the normal selector and the view falls back to it (Settings keeps Retry).
    replies["session.list"] = { sessions: [], projects: [] };
    replies["side.list"] = { sides: [localSide(), side(WSL, "WSL: Ubuntu", "off")] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    await vi.waitFor(() => expect(location.search).toBe("?side=local"), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "offline Side falls back to local").toBe("local");
    expect.soft(sideSelect(), "selector stays with only this machine").not.toBeNull();
    expect.soft(sideSelect()?.value, "falls back to local").toBe("local");
    expect.soft([...sideSelect()!.querySelectorAll("option")].map((o) => o.value), "only local remains").toEqual(["local"]);

    // Blocked: also stays out of the normal selector and view.
    replies["side.list"] = { sides: [localSide(), { ...side(WSL, "WSL: Ubuntu"), blocked: { reason: "tmux_missing", message: "no tmux" } }] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect.soft(location.search, "blocked Side does not enter the selector").toBe("?side=local");
    expect.soft(visibleMachineFs()?.dataset.side, "blocked Side view not shown").toBe("local");

    // Removed from the configuration: stays on this machine, removed Side view unmounted.
    replies["side.list"] = { sides: [localSide()] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    await vi.waitFor(() => expect(location.search).toBe("?side=local"), { timeout: 3000 });
    expect.soft(page.el.querySelector('[data-testid="tool-view-side"].hidden[data-side="wsl:Ubuntu"]'), "removed Side view unmounted").toBeNull();
  });

  it("the Tool view header keeps the Side selector with the local hostname hint and has no Manage Sides button", async () => {
    await mount({ sides: [localSide(), side(WSL, "WSL: Ubuntu")] });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(sideSelect()?.getAttribute("title"), "selected Side tooltip with hostname").toContain("This machine (Hub) · hubbox");
    expect.soft(q('[data-testid="tool-view-manage-sides"]'), "no Manage Sides button in the Tools header").toBeNull();
  });
});

describe("permissions and availability gates", () => {
  it("Filesystem keeps the Remote browser roots-only view (no whole-machine scope)", async () => {
    const remote = infoFor("local", { wholeMachine: false, roots: ["/home/u"], homeUsable: true, syntheticRoots: false });
    await mount({
      sides: [localSide()],
      extra: {
        "machine.info": remote,
        "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/home/u", entries: [] }),
      },
    });
    await click(toolsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.querySelector('[data-testid="machine-fs-scope"]'), "no policy/scope badge in header").toBeNull();
    expect.soft([...visibleMachineFs()!.querySelectorAll('[data-testid="machine-fs-crumb"]')].map((c) => c.textContent!.trim()), "path segments match the local UI").toEqual(["home", "u"]);
    expect.soft(visibleMachineFs()?.querySelector('[data-testid="machine-fs-home"]')?.hasAttribute("disabled"), "HOME inside roots remains usable").toBe(false);
    expect.soft(
      sent.filter((m) => m.type === "machine.list").every((m) => m.side === "local" && (m.path === null || String(m.path).startsWith("/home/u"))),
      "every listing stays inside the allowlisted root",
    ).toBe(true);
  });
});

describe("agent-deck open", () => {
  it("open <file> validates the path, opens the unified Tool view on the local Side with the canonical path and locates the file in the in-page editor, never a file tab", async () => {
    const file = "/home/u/proj/a.ts";
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      extra: {
        "fs.outside": (m: { path?: string }) => ({ path: file, kind: "file", state: "inside", requested: m.path }),
        "machine.list": (m: { path?: string | null }) => ({
          path: m.path ?? "/home/u",
          entries: m.path === "/home/u/proj" ? [entry(file, "file")] : m.path === "/home/u" ? [entry("/home/u/proj")] : [],
        }),
        "machine.read": { content: "export const a = 1;\n", mtime: 1, writable: true },
      },
    });
    await openPathCommand("/home/u/proj/./a.ts");
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "unified Tool view route").toBe("/tools");
    expect.soft(new URLSearchParams(location.search).get("side"), "local Side query").toBe("local");
    expect.soft(new URLSearchParams(location.search).get("path"), "canonical path query").toBe(file);
    expect.soft(sent, "fs.outside validated the entered path").toContainEqual(expect.objectContaining({ type: "fs.outside", path: "/home/u/proj/./a.ts" }));
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent).toContain("export const a = 1;"), { timeout: 3000 });
    expect.soft(sent, "machine.read uses the canonical path").toContainEqual(expect.objectContaining({ type: "machine.read", side: "local", path: file }));
    expect.soft(page.el.querySelector('[data-tab-id^="file:"]'), "no top-level file tab").toBeNull();
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "no file tab persisted").not.toContain("file:");

    // Refresh on the Tool view URL re-locates the file from the path query.
    page.unmount();
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent).toContain("export const a = 1;"), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "refresh keeps the local Side").toBe("local");
  });

  it("a #open-file= link validates the path, opens the unified Tool view and locates the file; no standalone file tab is created", async () => {
    const file = "/home/u/proj/notes.md";
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      hash: "#open-file=" + encodeURIComponent(file),
      extra: {
        "fs.outside": { path: file, kind: "file", state: "granted" },
        "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/home/u", entries: m.path === "/home/u/proj" ? [entry(file, "file")] : [] }),
        "machine.read": { content: "# Notes\n", mtime: 1, writable: true },
      },
    });
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "unified Tool view route").toBe("/tools");
    expect.soft(new URLSearchParams(location.search).get("side"), "local Side query").toBe("local");
    expect.soft(new URLSearchParams(location.search).get("path"), "file path query").toBe(file);
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(tabIds(page.el), "no workspace tab").toEqual([]);
    expect.soft(page.el.querySelector('[data-tab-id^="file:"]'), "no standalone file tab").toBeNull();
  });

  it("open <folder> keeps the project / new-session flow unchanged (no Tool view)", async () => {
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      projects: ["/home/u/proj"],
      hash: "#open-folder=" + encodeURIComponent("/home/u/proj"),
    });
    await vi.waitFor(() => expect(location.hash).toBe("#new"), { timeout: 3000 });
    expect.soft(location.pathname, "stays in the workspace").toBe("/");
    expect.soft(toolView(), "no Tool view").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "workspace tab strip stays").not.toBeNull();
    expect.soft(sent.some((m) => m.type === "machine.terminal.create" || m.type === "machine.list" || m.type === "machine.read"), "no machine page requests").toBe(false);
  });

  it.each([
    ["folder", "/home/u/proj", (_m: { path?: string }) => ({ path: "/home/u/proj", kind: "dir", state: "ask" }), "files.openPath.isFolder", { path: "/home/u/proj" }],
    ["missing", "/home/u/missing.ts", () => Promise.reject(Object.assign(new Error("missing"), { code: "not_found" })), "files.openPath.notFound", { path: "/home/u/missing.ts" }],
    ["not local", "/mnt/outside/a.ts", () => Promise.reject(Object.assign(new Error("not local"), { code: "not_local" })), "files.openPath.notLocal", undefined],
    ["refused", "/root/secret", () => Promise.reject(Object.assign(new Error("refused"), { code: "path_not_allowed" })), "files.openPath.refused", { path: "/root/secret" }],
  ] as const)("open <file> by path rejects a %s with the matching message and opens no tab or Tool view", async (_, path, outside, key, vars) => {
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      extra: { "fs.outside": outside },
    });
    await openPathCommand(path);
    await vi.waitFor(() => expect(toast(page.el)).not.toBeNull(), { timeout: 3000 });
    expect.soft(toast(page.el)?.textContent, "error message").toContain(en(key, vars));
    expect.soft(location.pathname, "stays in the workspace").toBe("/");
    expect.soft(toolView(), "no Tool view opened").toBeNull();
    expect.soft(page.el.querySelector('[data-tab-id^="file:"]'), "no top-level file tab").toBeNull();
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "no file tab persisted").not.toContain("file:");
    expect.soft(sent.some((m) => m.type === "machine.read"), "nothing opened on the machine page").toBe(false);
  });

  it("a legacy #open-file= folder link shows the folder error and stays in the workspace", async () => {
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      hash: "#open-file=" + encodeURIComponent("/home/u/proj"),
      extra: { "fs.outside": { path: "/home/u/proj", kind: "dir", state: "ask" } },
    });
    await vi.waitFor(() => expect(toast(page.el)).not.toBeNull(), { timeout: 3000 });
    expect.soft(toast(page.el)?.textContent, "folder error message").toContain(en("files.openPath.isFolder", { path: "/home/u/proj" }));
    expect.soft(location.pathname, "stays in the workspace").toBe("/");
    expect.soft(toolView(), "no Tool view opened").toBeNull();
    expect.soft(tabIds(page.el), "no workspace tab created").toEqual([]);
  });

  it("an outside path asks to open read-only: Cancel stays put without a grant, confirm grants and opens the located file", async () => {
    const file = "/mnt/data/a.ts";
    await mount({
      sides: [localSide()],
      sessions: [item(ID, "/home/u/proj", "Demo")],
      extra: {
        "fs.outside": (m: { path?: string; grant?: boolean }) => ({ path: file, kind: "file", state: m.grant ? "granted" : "ask" }),
        "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/mnt", entries: m.path === "/mnt/data" ? [entry(file, "file")] : [] }),
        "machine.read": { content: "outside file\n", mtime: 1, writable: true },
      },
    });

    // Ask + Cancel: no grant request, no navigation, no tab.
    await openPathCommand(file);
    await vi.waitFor(() => expect(doc('[data-testid="open-outside-confirm-dialog"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(doc('[data-testid="open-outside-confirm-dialog"]')?.textContent, "confirm names the path").toContain(file);
    const beforeCancelGrant = sent.filter((m) => m.type === "fs.outside" && m.grant).length;
    await click(doc('[data-testid="open-outside-confirm-cancel"]')!);
    await settle();
    expect.soft(doc('[data-testid="open-outside-confirm-dialog"]'), "Cancel closes the confirm").toBeNull();
    expect.soft(sent.filter((m) => m.type === "fs.outside" && m.grant).length, "Cancel sends no grant").toBe(beforeCancelGrant);
    expect.soft(location.pathname, "Cancel stays in the workspace").toBe("/");
    expect.soft(toolView(), "Cancel opens no Tool view").toBeNull();
    expect.soft(page.el.querySelector('[data-tab-id^="file:"]'), "Cancel opens no file tab").toBeNull();

    // Ask + Open read-only: grant then open the unified Tool view at the canonical path.
    await openPathCommand(file);
    await vi.waitFor(() => expect(doc('[data-testid="open-outside-confirm-dialog"]')).not.toBeNull(), { timeout: 3000 });
    await click(doc('[data-testid="open-outside-confirm-confirm"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(sent, "confirm sends the grant request").toContainEqual(expect.objectContaining({ type: "fs.outside", path: file, grant: true }));
    expect.soft(location.pathname, "unified Tool view route after grant").toBe("/tools");
    expect.soft(new URLSearchParams(location.search).get("side"), "local Side query").toBe("local");
    expect.soft(new URLSearchParams(location.search).get("path"), "granted path query").toBe(file);
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent, "granted file content shown").toContain("outside file");
    expect.soft(page.el.querySelector('[data-testid="editor-read-only"]')?.textContent, "outside-root path opens read-only").toBe("Read-only");
    expect.soft(page.el.querySelector('[data-tab-id^="file:"]'), "no top-level file tab").toBeNull();
  });
});
