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
const en = (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate("en", key, vars);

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

const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const doc = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const fsButton = () => q('[data-testid="filesystem-toggle"]')!;
const termButton = () => q('[data-testid="home-terminal-toggle"]')!;
const drawerFsButton = () => q('[data-testid="drawer-filesystem"]')!;
const drawerTermButton = () => q('[data-testid="drawer-home-terminal"]')!;
const row = (id: string) => doc(`[data-id="${id}"]`);
const toolView = () => q('[data-testid="tool-view"]');
const visibleSide = () => page.el.querySelector<HTMLElement>('[data-testid="tool-view-side"]:not(.hidden)');
const visibleMachineFs = () => visibleSide()?.querySelector<HTMLElement>('[data-testid="machine-fs"]') ?? null;
const visibleHomeTerminal = () => visibleSide()?.querySelector<HTMLElement>('[data-testid="home-terminal"]') ?? null;
const sideSelect = () => q<HTMLSelectElement>('[data-testid="tool-view-side-select"]');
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
    await vi.waitFor(() => expect(fsButton()).not.toBeNull(), { timeout: 3000 });
    const fs = fsButton();
    const term = termButton();
    expect.soft(term, "home-terminal-toggle button").not.toBeNull();
    expect.soft(fs.compareDocumentPosition(term) & Node.DOCUMENT_POSITION_FOLLOWING, "Filesystem comes first in the titlebar").toBeTruthy();
    expect.soft(fs.textContent?.trim(), "filesystem entry is icon-only").toBe("");
    expect.soft(term.textContent?.trim(), "terminal entry is icon-only").toBe("");
    expect.soft(fs.getAttribute("aria-label"), "filesystem-toggle label").toBe("Filesystem");
    expect.soft(fs.getAttribute("title"), "filesystem-toggle tooltip").toBe("Filesystem");
    expect.soft(term.getAttribute("aria-label"), "home-terminal-toggle label").toBe("Terminal (HOME)");
    expect.soft(term.getAttribute("title"), "home-terminal-toggle tooltip").toBe("Terminal (HOME)");
  });

  it("hides both header entries on narrow screens while the drawer tools open the Tool views in the same tab", async () => {
    screen.width = 390;
    await mount({ sides: [localSide()] });
    await vi.waitFor(() => expect(drawerFsButton()).not.toBeNull(), { timeout: 3000 });
    for (const el of [fsButton(), termButton()]) expect.soft(el, "header entry hidden below sm").not.toBeNull();
    expect.soft(fsButton().classList.contains("max-sm:hidden"), "filesystem header entry hidden on narrow").toBe(true);
    expect.soft(termButton().classList.contains("max-sm:hidden"), "terminal header entry hidden on narrow").toBe(true);
    const fs = drawerFsButton();
    const term = drawerTermButton();
    expect.soft(fs, "drawer-filesystem button").not.toBeNull();
    expect.soft(term, "drawer-home-terminal button").not.toBeNull();
    expect.soft(fs.compareDocumentPosition(term) & Node.DOCUMENT_POSITION_FOLLOWING, "drawer Filesystem before Terminal").toBeTruthy();
    expect.soft(fs.getAttribute("aria-label"), "drawer filesystem label").toBe("Filesystem");
    expect.soft(term.getAttribute("aria-label"), "drawer terminal label").toBe("Terminal (HOME)");

    // Opening from the drawer closes it and shows the whole-page Filesystem Tool view (workspace unmounted).
    await click(q('[data-testid="open-drawer"]')!);
    expect.soft(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0"), "drawer opens").toBe(true);
    await click(fs);
    expect.soft(location.pathname, "Filesystem route").toBe("/tools/filesystem");
    expect.soft(location.search, "Filesystem Side query").toBe("?side=local");
    expect.soft(q('[data-testid="tool-view"]')?.dataset.tool, "Filesystem Tool view").toBe("filesystem");
    expect.soft(q('[data-testid="titlebar"]'), "workspace titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "workspace tab strip unmounted").toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "workspace sidebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "workspace session area unmounted").toBeNull();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs(), "Filesystem page rendered").not.toBeNull();

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="open-drawer"]')!);
    await click(drawerTermButton());
    expect.soft(location.pathname, "HOME Terminal route").toBe("/tools/home-terminal");
    expect.soft(location.search, "HOME Terminal Side query").toBe("?side=local");
    expect.soft(q('[data-testid="tool-view"]')?.dataset.tool, "HOME Terminal Tool view").toBe("home-terminal");
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[data-testid="tab-strip"]'), "workspace tab strip still unmounted").toBeNull();
  });

  it("disables both entries (header and drawer) when the resolved Side is not ready", async () => {
    await mount({ sides: [localSide("off")] });
    await vi.waitFor(() => expect(fsButton()).not.toBeNull(), { timeout: 3000 });
    for (const [name, el] of [
      ["header filesystem", fsButton()],
      ["header terminal", termButton()],
      ["drawer filesystem", drawerFsButton()],
      ["drawer terminal", drawerTermButton()],
    ] as const)
      expect.soft(el.getAttribute("aria-disabled"), `${name} disabled`).toBe("true");
    // A disabled entry opens no Tool view.
    fsButton().click();
    termButton().click();
    drawerFsButton().click();
    drawerTermButton().click();
    await settle();
    expect.soft(toolView(), "no Tool view opened").toBeNull();
    expect.soft(location.pathname, "workspace pathname kept").toBe("/");
    expect.soft(tabIds(page.el), "no workspace tab created").toEqual([]);
  });

  it("disables the HOME Terminal entry with its reason when the Side's HOME is not usable", async () => {
    await mount({
      sides: [localSide()],
      extra: { "machine.info": { ...infoFor("local"), terminalUsable: false, reason: "home_outside_roots" } },
    });
    await vi.waitFor(() => expect(termButton().getAttribute("aria-disabled")).toBe("true"), { timeout: 3000 });
    expect.soft(termButton().getAttribute("aria-disabled"), "HOME Terminal entry disabled").toBe("true");
    expect.soft(termButton().getAttribute("title"), "disabled reason in tooltip").toContain(en("app.homeTerminal.error.home_outside_roots"));
    expect.soft(fsButton().getAttribute("aria-disabled"), "Filesystem entry stays enabled").toBeNull();
  });
});

describe("command palette", () => {
  it("lists Open filesystem and Open terminal at HOME", async () => {
    await mount({ sides: [localSide()] });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await vi.waitFor(() => expect(row("filesystem.open")).not.toBeNull(), { timeout: 3000 });
    const fs = row("filesystem.open");
    const term = row("homeTerminal.open");
    expect.soft(term, "homeTerminal.open row").not.toBeNull();
    expect.soft(fs!.querySelector('[data-testid="palette-title"]')!.textContent, "filesystem.open title").toBe("Open filesystem");
    expect.soft(term!.querySelector('[data-testid="palette-title"]')!.textContent, "homeTerminal.open title").toBe("Open terminal at HOME");
  });

  it("opens the matching Tool view without an active Session and never adds a workspace tab", async () => {
    await mount({ sides: [localSide()] });
    expect.soft(tabIds(page.el), "no workspace tab initially").toEqual([]);
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await click(row("filesystem.open")!);
    expect.soft(location.pathname, "Filesystem route").toBe("/tools/filesystem");
    expect.soft(location.search, "Filesystem Side query").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "Filesystem Tool view").toBe("filesystem");
    expect.soft(tabIds(page.el), "no workspace tab after opening Filesystem").toEqual([]);
    expect.soft(JSON.parse(localStorage.getItem("agent-deck.tabs") ?? "[]"), "tabs storage stays empty").toEqual([]);
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    await click(row("homeTerminal.open")!);
    expect.soft(location.pathname, "HOME Terminal route").toBe("/tools/home-terminal");
    expect.soft(location.search, "HOME Terminal Side query").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "HOME Terminal Tool view").toBe("home-terminal");
    expect.soft(tabIds(page.el), "no workspace tab after opening HOME Terminal").toEqual([]);
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleHomeTerminal(), "HOME Terminal page rendered").not.toBeNull();
  });
});

describe("machine Tool view pages", () => {
  it("Filesystem opens from the header as a whole-page Tool view with Back / title / Side and no three-tool switcher or workspace tabs", async () => {
    await mount({ sides: [localSide()] });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    const view = toolView()!;
    expect.soft(view.dataset.tool, "Tool view kind").toBe("filesystem");
    expect.soft(location.pathname, "Filesystem route").toBe("/tools/filesystem");
    expect.soft(location.search, "Filesystem Side query").toBe("?side=local");
    expect.soft(location.hash, "Tool view URL has no hash").toBe("");
    // The workspace shell is unmounted; only the tool view frame remains.
    expect.soft(q('[data-testid="titlebar"]'), "titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="tab-strip"]'), "tab strip unmounted").toBeNull();
    expect.soft(q('[data-testid="sidebar"]'), "sidebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "session area unmounted").toBeNull();
    // Header: Back / Close, title, Side (label for a single Side); no Filesystem / HOME Terminal / Databases switcher.
    expect.soft(q('[data-testid="tool-view-back"]'), "Back button").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-close"]'), "Close button").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "Tool view title").toBe("Filesystem");
    expect.soft(sideSelect(), "no Side selector for a single Side").toBeNull();
    expect.soft(q('[data-testid="tool-view-side-label"]')?.textContent, "Side label").toBe("Linux");
    for (const id of ["filesystem-toggle", "home-terminal-toggle", "databases-toggle", "panel-toggle"]) expect.soft(view.querySelector(`[data-testid="${id}"]`), `no ${id} in Tool view`).toBeNull();
    // The visible page is the local Side's Filesystem; requests carry the explicit side.
    expect.soft(visibleMachineFs()?.dataset.side, "Filesystem page Side").toBe("local");
    expect.soft(sent, "machine.info requested for local").toContainEqual(expect.objectContaining({ type: "machine.info", side: "local" }));
    expect.soft(sent.filter((m) => m.type.startsWith("machine.")).every((m) => m.side === "local"), "all machine.* requests carry the explicit Side").toBe(true);
    // No workspace tab was created or persisted.
    expect.soft(localStorage.getItem("agent-deck.standalone-active"), "no standalone-active key").toBeNull();
    expect.soft(localStorage.getItem("agent-deck.tabs") ?? "[]", "no Filesystem tab persisted").not.toContain("filesystem");
  });

  it("HOME Terminal opens from the header as a whole-page Tool view and runs its HOME shell on the chosen Side", async () => {
    await mount({ sides: [localSide()] });
    await click(termButton());
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "HOME Terminal route").toBe("/tools/home-terminal");
    expect.soft(location.search, "HOME Terminal Side query").toBe("?side=local");
    expect.soft(toolView()?.dataset.tool, "Tool view kind").toBe("home-terminal");
    expect.soft(q('[data-testid="tool-view-title"]')?.textContent, "Tool view title").toBe("Terminal (HOME)");
    expect.soft(q('[data-testid="tool-view-side-label"]')?.textContent, "Side label").toBe("Linux");
    expect.soft(q('[data-testid="titlebar"]'), "workspace titlebar unmounted").toBeNull();
    expect.soft(q('[data-testid="session-area"]'), "workspace session area unmounted").toBeNull();
    expect.soft(sent, "HOME shell created on the chosen Side").toContainEqual(expect.objectContaining({ type: "machine.terminal.create", side: "local" }));
    await vi.waitFor(() => expect(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-tab"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-tab"]'), "HOME Terminal tab shown").not.toBeNull();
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
    expect.soft(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent, "local editor content preserved").toContain("inside file");

    // Refreshing the WSL URL restores that Side from the query.
    page.unmount();
    history.replaceState(null, "", `/tools/filesystem?side=${encodeURIComponent(WSL)}`);
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "refresh restores Side from query").toBe(WSL);
    expect.soft(sideSelect()?.value, "selector reflects the query Side").toBe(WSL);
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
    expect.soft(sent, "local shell attached").toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: "local", terminalId: "local-1" }));

    // Switch to WSL: only one Side is shown, the local shell's attachment closes (never its shell).
    await chooseSide(WSL);
    expect.soft(location.search, "URL query switched to WSL").toBe(`?side=${encodeURIComponent(WSL)}`);
    expect.soft(visibleSide()?.dataset.side, "visible Side is WSL").toBe(WSL);
    await vi.waitFor(() => expect(tabTitles()).toEqual(["WSL shell"]), { timeout: 3000 });
    expect.soft(tabTitles(), "WSL shell tabs shown").toEqual(["WSL shell"]);
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: WSL, terminalId: "wsl-1" })), { timeout: 3000 });
    await vi.waitFor(() => expect(detaches()).toContainEqual(expect.objectContaining({ side: "local", terminalId: "local-1" })), { timeout: 3000 });
    expect.soft(detaches(), "local shell detached when hidden").toContainEqual(expect.objectContaining({ side: "local", terminalId: "local-1" }));
    expect.soft(sent.some((m) => m.type === "machine.terminal.close"), "no shell closed").toBe(false);

    // New shell on WSL, then switch back: both Sides keep their own tab lists and selections.
    const creates = () => sent.filter((m) => m.type === "machine.terminal.create").length;
    expect.soft(creates(), "no extra shell created on switch").toBe(0);
    await click(visibleHomeTerminal()!.querySelector('[data-testid="home-terminal-new"]')!);
    await vi.waitFor(() => expect(tabTitles()).toEqual(["WSL shell", "Terminal 1"]), { timeout: 3000 });
    expect.soft(tabTitles(), "new WSL shell appended").toEqual(["WSL shell", "Terminal 1"]);
    await chooseSide("local");
    await vi.waitFor(() => expect(tabTitles()).toEqual(["Local shell"]), { timeout: 3000 });
    expect.soft(tabTitles(), "local shell tab list preserved").toEqual(["Local shell"]);
    expect.soft(creates(), "one shell created total").toBe(1);
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "machine.terminal.attach", side: "local", terminalId: "local-1" })), { timeout: 3000 });
    await chooseSide(WSL);
    await vi.waitFor(() => expect(tabTitles()).toEqual(["WSL shell", "Terminal 1"]), { timeout: 3000 });
    expect.soft(tabTitles(), "WSL tab list preserved").toEqual(["WSL shell", "Terminal 1"]);
    expect.soft(creates(), "still one shell created total").toBe(1);
  });

  it("a configured Side removed while selected falls back to the local Side; an offline Side keeps its view with a status", async () => {
    const seed = (sides: SideInfo[]) => ({ sides, extra: { "machine.info": (m: { side?: string }) => infoFor(m.side ?? "local") } });
    await mount(seed([localSide(), side(WSL, "WSL: Ubuntu")]));
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await chooseSide(WSL);
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe(WSL), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "WSL selected").toBe(WSL);

    // Offline but still configured: the view stays and shows the Side unavailable banner.
    replies["session.list"] = { sessions: [], projects: [], sides: [localSide(), side(WSL, "WSL: Ubuntu", "off")] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    expect.soft(visibleMachineFs()?.dataset.side, "offline Side view kept").toBe(WSL);
    expect.soft(visibleMachineFs()?.querySelector('[data-testid="machine-fs-side-unavailable"]'), "Side unavailable banner shown").not.toBeNull();
    expect.soft([...sideSelect()!.querySelectorAll("option")].find((o) => o.value === WSL)!.disabled, "offline Side option disabled").toBe(true);

    // Removed from the configuration: the Tool view falls back to the Hub's local Side.
    replies["session.list"] = { sessions: [], projects: [], sides: [localSide()] };
    sessionsChanged({ type: "sessions.changed" });
    await settle();
    await vi.waitFor(() => expect(visibleMachineFs()?.dataset.side).toBe("local"), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.dataset.side, "removed Side falls back to local").toBe("local");
    expect.soft(location.search, "URL query updated to local").toBe("?side=local");
    expect.soft(page.el.querySelector('[data-testid="tool-view-side"].hidden[data-side="wsl:Ubuntu"]'), "removed Side view unmounted").toBeNull();
  });
});

describe("permissions and availability gates", () => {
  it("Filesystem keeps the Remote browser roots-only view (no whole-machine scope)", async () => {
    const remote = infoFor("local", { wholeMachine: false, roots: ["/home/u"], homeUsable: true, syntheticRoots: false });
    await mount({ sides: [localSide()], extra: { "machine.info": remote } });
    await click(fsButton());
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleMachineFs()?.querySelector('[data-testid="machine-fs-scope"]')?.textContent, "Remote scope label").toBe("Allowed folders");
    expect.soft(visibleMachineFs()?.querySelector('[data-testid="machine-fs-home"]')?.hasAttribute("disabled"), "HOME inside roots remains usable").toBe(false);
    expect.soft(
      sent.filter((m) => m.type === "machine.list").every((m) => m.side === "local" && (m.path === null || String(m.path).startsWith("/home/u"))),
      "every listing stays inside the allowlisted root",
    ).toBe(true);
  });

  it("HOME Terminal keeps the unavailable reason and Retry gate from machine.info", async () => {
    const unavailable = infoFor("local", { terminalUsable: false, reason: "home_outside_roots" });
    await mount({ sides: [localSide()], url: "/tools/home-terminal?side=local", extra: { "machine.info": unavailable } });
    await vi.waitFor(() => expect(visibleHomeTerminal()).not.toBeNull(), { timeout: 3000 });
    expect.soft(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-unavailable"]'), "unavailable gate shown").not.toBeNull();
    expect.soft(visibleHomeTerminal()?.querySelector('[data-testid="home-terminal-reason"]')?.textContent, "unavailable reason shown").toBe("HOME is outside the allowed folders.");
  });
});

describe("agent-deck open", () => {
  it("open <file> validates the path, opens the Filesystem Tool view on the local Side with the canonical path and locates the file in the in-page editor, never a file tab", async () => {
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
    expect.soft(location.pathname, "Filesystem route").toBe("/tools/filesystem");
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

  it("a #open-file= link validates the path, opens the Filesystem Tool view and locates the file; no standalone file tab is created", async () => {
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
    expect.soft(location.pathname, "Filesystem route").toBe("/tools/filesystem");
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

    // Ask + Open read-only: grant then open the Filesystem Tool view at the canonical path.
    await openPathCommand(file);
    await vi.waitFor(() => expect(doc('[data-testid="open-outside-confirm-dialog"]')).not.toBeNull(), { timeout: 3000 });
    await click(doc('[data-testid="open-outside-confirm-confirm"]')!);
    await vi.waitFor(() => expect(toolView()).not.toBeNull(), { timeout: 3000 });
    expect.soft(sent, "confirm sends the grant request").toContainEqual(expect.objectContaining({ type: "fs.outside", path: file, grant: true }));
    expect.soft(location.pathname, "Filesystem route after grant").toBe("/tools/filesystem");
    expect.soft(new URLSearchParams(location.search).get("side"), "local Side query").toBe("local");
    expect.soft(new URLSearchParams(location.search).get("path"), "granted path query").toBe(file);
    await vi.waitFor(() => expect(visibleMachineFs()).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(page.el.querySelector('[data-testid="machine-fs-tab"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(page.el.querySelector('[data-testid="machine-fs"] .cm-content')?.textContent, "granted file content shown").toContain("outside file");
    expect.soft(page.el.querySelector('[data-testid="editor-read-only"]')?.textContent, "outside-root path opens read-only").toBe("Read-only");
    expect.soft(page.el.querySelector('[data-tab-id^="file:"]'), "no top-level file tab").toBeNull();
  });
});
