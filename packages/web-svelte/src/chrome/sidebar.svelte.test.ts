// @module-tag user-visible
// The single TUI-only sidebar session list: grouping, search, menus, worktrees, badges and header actions.
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SessionState, Worktree } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { loadSidebarView, saveSidebarView } from "@web/sessions.ts";
import type { OpenExternal } from "@web/open-external-menu.ts";
import Host from "./sidebar-host.svelte";
import type SessionList from "./sidebar.svelte";

const now = new Date(2026, 5, 15, 12, 0).getTime();
const item = (id: string, cwd: string, title: string, minutesAgo: number, state: SessionState = "exited", extra: Partial<SessionListItem> = {}): SessionListItem => ({
  ...TEST_CLI_FIELDS,
  id,
  cwd,
  title,
  state,
  lastActivity: now - minutesAgo * 60_000,
  transcript: true,
  ...extra,
});
const LIST: SessionListItem[] = [
  item("a", "/home/u/web", "Fix login", 1, "running", { terminalId: "tui:a" }),
  item("b", "/home/u/api", "Docs pass", 5, "needs_input", { terminalId: "tui:b" }),
  item("c", "/home/u/web", "Old idea", 120),
  item("d", "/home/u/api", "Refactor", 3000, "idle", { terminalId: "tui:d" }),
];

let app: ReturnType<typeof mount> | undefined;
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"], now });
});
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
  vi.useRealTimers();
});

type Over = Partial<ComponentProps<typeof SessionList>> & { unreadIds?: string[]; openExternal?: OpenExternal };
function render(over: Over = {}) {
  const fn = { onOpen: vi.fn(), onNew: vi.fn(), onRemove: vi.fn(), onNewWorktree: vi.fn(), onRemoveWorktree: vi.fn(), onOpenProject: vi.fn(), onAction: vi.fn(), onRenamed: vi.fn() };
  const { unreadIds, openExternal, ...rest } = over;
  const p = $state<ComponentProps<typeof SessionList>>({
    list: LIST,
    projects: ["/home/u/web", "/home/u/api"],
    state: (s: SessionListItem) => s.state,
    unread: new Set(unreadIds ?? ["c"]),
    activeId: "a",
    ...fn,
    ...rest,
  });
  app = mount(Host, { target: document.body, props: { p, openExternal } });
  flushSync();
  const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;
  const groups = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-group"]')];
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-item"]')];
  const toggle = (cwd: string) => q(`[data-cwd="${cwd}"] [data-testid="group-toggle"]`);
  const click = (el: HTMLElement) => (el.click(), flushSync());
  const search = (text: string) => {
    if (!document.querySelector('[data-testid="session-search"]')) click(q('[data-testid="sidebar-search-toggle"]'));
    const input = q('[data-testid="session-search"]') as HTMLInputElement;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
  };
  return { p, q, groups, rows, toggle, click, search, ...fn };
}
const txt = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

describe("session list", () => {
  it("one group per working directory with the project name as header and no path in the text", () => {
    const { groups, toggle } = render();
    expect(groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/web", "/home/u/api"]);
    expect(toggle("/home/u/web").textContent).toContain("web");
    expect(toggle("/home/u/web").hasAttribute("title")).toBe(false);
    expect(groups()[0]!.textContent).not.toContain("/home/u");
  });

  it("rows show TUI-only state, time and unread marker; clicking opens; no kind switch or engine tag", () => {
    const { rows, onOpen, click, q } = render();
    expect(txt(rows()[0])).toContain("Fix login");
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["Fix login, running", "Old idea, Closed, unread", "Docs pass, needs input", "Refactor"]);
    expect(rows()[0]!.dataset.state).toBe("running");
    expect(rows()[3]!.dataset.state).toBe("idle");
    expect(document.querySelector('[data-testid="engine-tag"]')).toBeNull();
    expect(document.querySelector('[data-testid="sidebar-kind"]')).toBeNull();
    expect(q('[data-testid="unread-marker"]')).not.toBeNull();
    click(rows()[2]!);
    expect(onOpen).toHaveBeenCalledWith("b");
  });

  it("shows the CLI marker from the row's cli field generically", () => {
    const { q } = render({
      list: [
        item("a", "/home/u/web", "Claude row", 1, "idle", { cli: "claude", terminalId: "tui:a" }),
        item("b", "/home/u/web", "Codex row", 2, "idle", { cli: "codex", terminalId: "tui:b" }),
      ],
    });
    const claude = q('[data-session-id="a"] [data-testid="session-cli-marker"]');
    expect(claude.dataset.cli).toBe("claude");
    expect(txt(claude)).toBe("Claude");
    const codex = q('[data-session-id="b"] [data-testid="session-cli-marker"]');
    expect(codex.dataset.cli).toBe("codex");
    expect(txt(codex)).toBe("Codex");
  });

  it("shows the CLI marker from the row's cli field generically", () => {
    const { q } = render({
      list: [
        item("a", "/home/u/web", "Claude row", 1, "idle", { cli: "claude", terminalId: "tui:a" }),
        item("b", "/home/u/web", "Codex row", 2, "idle", { cli: "codex", terminalId: "tui:b" }),
      ],
    });
    const claude = q('[data-session-id="a"] [data-testid="session-cli-marker"]');
    expect(claude.dataset.cli).toBe("claude");
    expect(txt(claude)).toBe("Claude");
    const codex = q('[data-session-id="b"] [data-testid="session-cli-marker"]');
    expect(codex.dataset.cli).toBe("codex");
    expect(txt(codex)).toBe("Codex");
  });

  it("groups collapse and the collapsed state survives a remount", () => {
    let r = render();
    r.click(r.toggle("/home/u/web"));
    expect(r.toggle("/home/u/web").getAttribute("aria-expanded")).toBe("false");
    expect(r.rows().map((x) => txt(x))).toEqual(["Docs pass Claude 5m", "Refactor Claude 2d"]);
    unmount(app!);
    r = render();
    expect(r.toggle("/home/u/web").getAttribute("aria-expanded")).toBe("false");
    r.click(r.toggle("/home/u/web"));
    expect(r.rows()).toHaveLength(4);
  });

  it("search filters by session title and project name, also inside collapsed groups", () => {
    const { toggle, click, rows, search } = render();
    click(toggle("/home/u/api"));
    search("refac");
    expect(rows().map((x) => txt(x))).toEqual(["Refactor Claude 2d"]);
    search("web");
    expect(rows()).toHaveLength(2);
    search("nothing");
    expect(rows()).toHaveLength(0);
    search("");
    expect(rows()).toHaveLength(2);
  });

  it("a project row's menu offers Open in <app>: only VS Code/Cursor on an SSH Side, no custom editor or reveal", () => {
    const run = vi.fn();
    const runOnSide = vi.fn();
    const openExternal: OpenExternal = {
      editors: [{ id: "code", label: "VS Code" }, { id: "cursor", label: "Cursor" }, { id: "idea", label: "IntelliJ IDEA" }, { id: "custom", label: "My Editor" }],
      canOpen: (cwd) => cwd === "/home/u/remote",
      isLocal: () => false,
      isRemote: (cwd) => cwd === "/home/u/remote",
      run,
      runOnSide,
    };
    const { q, click } = render({ list: [item("r1", "/home/u/remote", "Remote work", 1)], projects: ["/home/u/remote"], openExternal });
    q(`[data-cwd="/home/u/remote"] h3`).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    const menuItem = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].at(-1)!;
    expect(menuItem("group-menu-ext-menu-code").textContent).toContain("Open in VS Code");
    expect(menuItem("group-menu-ext-menu-cursor")).not.toBeNull();
    expect(document.querySelector('[data-testid="group-menu-ext-menu-idea"]')).toBeNull();
    expect(document.querySelector('[data-testid="group-menu-ext-menu-custom"]')).toBeNull();
    expect(document.querySelector('[data-testid="group-menu-ext-menu-reveal"]')).toBeNull();
    click(menuItem("group-menu-ext-menu-code"));
    expect(run).toHaveBeenCalledWith("/home/u/remote", "code", "/home/u/remote", { isDir: true });
    expect(runOnSide).not.toHaveBeenCalled();
  });

  it("a known project with no sessions still has a group; its right-click menu's New session and Remove act on that project", () => {
    const { q, groups, click, onNew, onRemove, onOpenProject } = render({ projects: ["/home/u/empty", "/home/u/web", "/home/u/api"] });
    expect(groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/empty", "/home/u/web", "/home/u/api"]);
    expect(groups()[0]!.textContent).toContain("No sessions yet");
    const openMenu = (cwd: string) => {
      q(`[data-cwd="${cwd}"] h3`).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      flushSync();
    };
    const menuItem = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].at(-1)!;
    openMenu("/home/u/empty");
    click(menuItem("group-menu-new-session"));
    expect(onNew).toHaveBeenCalledWith("/home/u/empty");
    openMenu("/home/u/api");
    click(menuItem("group-menu-remove"));
    expect(onRemove).toHaveBeenCalledWith("/home/u/api");
    // The check item's mark sits at the right edge so its label starts at the same left inset as the other items.
    openMenu("/home/u/api");
    const check = menuItem("group-menu-needs-attention");
    expect(check.textContent).toContain("Needs attention only");
    expect(check.firstElementChild?.className).toContain("ml-auto");
    expect(q('[data-cwd="/home/u/api"] [data-testid="group-toggle"]').getAttribute("aria-expanded")).toBe("true");
    click(q('[data-testid="open-project"]'));
    expect(onOpenProject).toHaveBeenCalled();
  });

  it("right-clicking another row closes the context menu that was open", async () => {
    const { q, click, onRemove } = render();
    const openMenu = (cwd: string) => {
      q(`[data-cwd="${cwd}"] h3`).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      flushSync();
    };
    openMenu("/home/u/web");
    openMenu("/home/u/api");
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
    const menus = [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu"]')];
    expect(menus).toHaveLength(1);
    // The one left is the second row's: its Remove removes the api project.
    click(menus[0]!.querySelector<HTMLElement>('[data-testid="group-menu-remove"]')!);
    expect(onRemove).toHaveBeenCalledWith("/home/u/api");
  });

  it("with no projects it offers Open project", () => {
    const { q, click, onOpenProject } = render({ projects: [] });
    expect(document.body.textContent).toContain("No projects yet");
    click(q('[data-testid="empty-open-project"]'));
    expect(onOpenProject).toHaveBeenCalled();
  });

  it("the renaming row edits the title in place: Enter saves the trimmed title", () => {
    const { q, onRenamed } = render({ renaming: "c" });
    const input = q('[data-testid="rename-input"]') as HTMLInputElement;
    input.value = "  New title ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onRenamed).toHaveBeenCalledWith("c", "New title");
  });

  it("each project splits its sessions under day headers", () => {
    render({ list: [LIST[0]!, LIST[2]!, LIST[3]!] });
    const headers = [...document.querySelectorAll('[data-testid="day-header"]')].map(txt);
    expect(headers).toContain("Today");
    expect(headers.length).toBeGreaterThan(1);
  });
});

describe("session menus", () => {
  const open = (el: HTMLElement) => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    flushSync();
  };
  const wait = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    flushSync();
  };
  const menuItem = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].at(-1)!;

  it("an owned running row offers Rename, Copy session ID, Close session and Delete", async () => {
    const { q, onAction } = render();
    open(q('[data-testid="session-menu"][aria-label="Actions for Fix login"]'));
    await wait();
    expect(menuItem("action-rename")).toBeTruthy();
    expect(menuItem("action-copy-id")).toBeTruthy();
    expect(menuItem("action-close-session")).toBeTruthy();
    expect(menuItem("action-delete")).toBeTruthy();
    expect(document.querySelector('[data-testid="action-restart"]')).toBeNull();
    menuItem("action-close-session").click();
    expect(onAction).toHaveBeenCalledWith("a", "close");
  });

  it("an owned exited row offers Resume instead of Close session", async () => {
    const { q, onAction } = render({ list: [item("e", "/home/u/web", "Exited", 1, "exited")], projects: ["/home/u/web"] });
    open(q('[data-testid="session-menu"][aria-label="Actions for Exited"]'));
    await wait();
    expect(menuItem("action-restart")).toBeTruthy();
    expect(document.querySelector('[data-testid="action-close-session"]')).toBeNull();
    menuItem("action-restart").click();
    expect(onAction).toHaveBeenCalledWith("e", "restart");
  });

  it("a session row's right-click opens the session menu at the pointer instead of the browser menu", async () => {
    const { q, onAction } = render();
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 });
    q('[data-testid="session-item"][data-session-id="a"]').dispatchEvent(ev);
    flushSync();
    expect(ev.defaultPrevented).toBe(true);
    await wait();
    expect(menuItem("action-close-session")).toBeTruthy();
    menuItem("action-close-session").click();
    expect(onAction).toHaveBeenCalledWith("a", "close");
  });

  it("an exited external terminal conversation offers Resume and Delete, but no Rename", async () => {
    const extId = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
    const ext = item(extId, "/home/u/web", "External", 1, "exited", { external: true, cliSessionId: extId, terminalId: undefined });
    const { q, onAction } = render({ list: [ext], projects: ["/home/u/web"] });
    open(q('[data-testid="session-menu"][aria-label="Actions for External"]'));
    await wait();
    expect(document.querySelector('[data-testid="action-rename"]')).toBeNull();
    expect(menuItem("action-restart")).toBeTruthy();
    expect(menuItem("action-delete")).toBeTruthy();
    menuItem("action-restart").click();
    expect(onAction).toHaveBeenCalledWith(extId, "restart");
  });

  it("an exited external row whose CLI cannot resume still offers Delete but no Resume", async () => {
    const extId = "yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy";
    const ext = item(extId, "/home/u/web", "External Pi", 1, "exited", {
      external: true,
      cli: "pi",
      cliSessionId: extId,
      terminalId: undefined,
      capabilities: { ...TEST_CLI_FIELDS.capabilities, continueInTui: { supported: false, reason: "no holder probe" } },
    });
    const { q } = render({ list: [ext], projects: ["/home/u/web"] });
    open(q('[data-testid="session-menu"][aria-label="Actions for External Pi"]'));
    await wait();
    expect(document.querySelector('[data-testid="action-restart"]')).toBeNull();
    expect(document.querySelector('[data-testid="action-delete"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="action-copy-id"]')).toBeTruthy();
  });

  it("an exited external Pi row whose holder probe is available offers Resume and Delete; a held (live) row stays read-only", async () => {
    const extId = "tttttttt-tttt-tttt-tttt-tttttttttttt";
    const free = item(extId, "/home/u/web", "External Pi", 1, "exited", {
      external: true,
      cli: "pi",
      cliSessionId: extId,
      terminalId: undefined,
      capabilities: { ...TEST_CLI_FIELDS.capabilities, continueInTui: { supported: true } },
    });
    const first = render({ list: [free], projects: ["/home/u/web"] });
    open(first.q('[data-testid="session-menu"][aria-label="Actions for External Pi"]'));
    await wait();
    expect(menuItem("action-restart")).toBeTruthy();
    expect(menuItem("action-delete")).toBeTruthy();
    expect(document.querySelector('[data-testid="action-rename"]')).toBeNull();
    menuItem("action-restart").click();
    expect(first.onAction).toHaveBeenCalledWith(extId, "restart");
    unmount(app!);
    app = undefined;
    document.body.innerHTML = "";
    const held = item(extId, "/home/u/web", "External Pi", 1, "idle", {
      external: true,
      cli: "pi",
      cliSessionId: extId,
      terminalId: undefined,
      capabilities: { ...TEST_CLI_FIELDS.capabilities, continueInTui: { supported: true } },
    });
    const second = render({ list: [held], projects: ["/home/u/web"] });
    open(second.q('[data-testid="session-menu"][aria-label="Actions for External Pi"]'));
    await wait();
    expect(document.querySelector('[data-testid="action-restart"]')).toBeNull();
    expect(document.querySelector('[data-testid="action-delete"]')).toBeNull();
    expect(document.querySelector('[data-testid="action-copy-id"]')).toBeTruthy();
  });
});

describe("worktrees", () => {
  const wt = (path: string, branch: string, main = false, outsideRoots = false): Worktree => ({ path, branch, main, ...(outsideRoots && { outsideRoots }) });
  const worktrees: Record<string, Worktree[]> = {
    "/home/u/web": [wt("/home/u/web", "main", true), wt("/home/u/orca/web/fix", "fix"), wt("/srv/web-far", "far", false, true)],
  };
  const props: Over = {
    worktrees,
    list: [LIST[0]!, item("w", "/home/u/orca/web/fix", "WT session", 2)],
    projects: ["/home/u/web"],
  };

  it("worktree rows nest under their repository with New session and Trash actions", () => {
    const { q, click, onNew, onRemoveWorktree } = render(props);
    expect(document.querySelectorAll('[data-testid="worktree-row"]')).toHaveLength(3);
    click(q('[data-path="/home/u/orca/web/fix"] [data-testid="worktree-new-session"]'));
    expect(onNew).toHaveBeenCalledWith("/home/u/orca/web/fix");
    expect(document.querySelector('[data-path="/srv/web-far"] [data-testid="worktree-new-session"]')).toBeNull();
    expect(document.querySelector('[data-path="/srv/web-far"] [data-testid="worktree-outside"]')).not.toBeNull();
    q('[data-path="/home/u/orca/web/fix"] [data-testid="worktree-remove"]')!.click();
    expect(onRemoveWorktree).toHaveBeenCalledWith("/home/u/web", "/home/u/orca/web/fix");
  });

  it("a removing worktree row shows Removing… and disables its actions", () => {
    render({ ...props, removing: (path: string) => path === "/home/u/orca/web/fix" });
    const row = document.querySelector<HTMLElement>('[data-path="/home/u/orca/web/fix"]')!;
    expect(row.querySelector('[data-testid="worktree-removing"]')!.textContent).toBe("Removing…");
    expect(row.hasAttribute("data-removing") || !!row.closest("[data-removing]") || row.querySelector("[data-removing]")).toBeTruthy();
  });
});

describe("missing worktrees and Missing-cwd Sessions", () => {
  const P = "/home/u/web";
  const GONE = "/home/u/web/.claude/worktrees/gone";
  const worktrees: Record<string, Worktree[]> = {
    [P]: [
      { path: P, branch: "main", main: true },
      { path: GONE, main: false, missing: true },
    ],
  };
  const base: Over = {
    projects: [P],
    worktrees,
    list: [item("live", P, "Live session", 1, "idle"), item("gone", GONE, "Gone session", 2)],
  };

  it("hides Missing worktree rows and their sessions by default; the missing status filter shows them", () => {
    const { rows, search } = render(base);
    expect(document.querySelector(`[data-path="${GONE}"]`)).toBeNull();
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["live"]);
    search("Gone");
    expect(rows().map((r) => r.dataset.sessionId)).toEqual([]);
    search("@status=missing ");
    expect(document.querySelector(`[data-path="${GONE}"]`)).not.toBeNull();
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["gone"]);
  });

  it("Show missing sessions includes Missing worktree rows and their sessions alongside normal ones; off by default", async () => {
    const { q, rows } = render(base);
    expect(loadSidebarView().showMissing).toBe(false);
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["live"]);
    expect(document.querySelector(`[data-path="${GONE}"]`)).toBeNull();
    q('[data-testid="sidebar-options"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
    const item = [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-opt-missing"]')].at(-1)!;
    item.click();
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
    expect(loadSidebarView().showMissing).toBe(true);
    expect(document.querySelector(`[data-path="${GONE}"]`)).not.toBeNull();
    expect(rows().map((r) => r.dataset.sessionId).sort()).toEqual(["gone", "live"]);
  });

  it("Show missing sessions is remembered and @status=missing stays the missing-only filter", () => {
    saveSidebarView({ ...loadSidebarView(), showMissing: true });
    const { rows, search } = render(base);
    expect(rows().map((r) => r.dataset.sessionId).sort()).toEqual(["gone", "live"]);
    search("@status=missing ");
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["gone"]);
  });

  it("classic layout hides Missing-cwd Sessions by default and shows them under the original Project with the filter", () => {
    saveSidebarView({ ...loadSidebarView(), layout: "classic" });
    const { groups, rows, search } = render(base);
    expect(groups().map((g) => g.dataset.cwd)).toEqual([P]);
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["live"]);
    search("@status=missing ");
    expect(groups().map((g) => g.dataset.cwd)).toEqual([P]);
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["gone"]);
    expect(document.querySelector('[data-session-id="gone"] [data-testid="session-branch"]')?.textContent).toBe("gone");
  });

  it("hides a fallback Missing-cwd Session group by default and shows it with the missing filter", () => {
    const fallback = "/home/u/fallback";
    const { groups, rows, search } = render({ projects: [P, fallback], worktrees: {}, list: [item("fb", fallback, "Fallback session", 1, "exited", { missing: true })] });
    const heading = (g: HTMLElement) => txt(g.querySelector('[data-testid="group-toggle"]'));
    expect(groups().map((g) => g.dataset.cwd)).toEqual([P]);
    expect(heading(groups()[0]!)).toContain("web");
    expect(heading(groups()[0]!)).not.toContain("fallback");
    expect(document.querySelector(`[data-cwd="${fallback}"]`)).toBeNull();
    expect(rows()).toEqual([]);
    search("@status=missing ");
    expect(groups().map((g) => g.dataset.cwd)).toEqual([fallback]);
    expect(heading(groups()[0]!)).toContain("fallback");
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["fb"]);
  });

  it("classic layout hides a fallback Missing-cwd Session group by default and shows it with the missing filter", () => {
    saveSidebarView({ ...loadSidebarView(), layout: "classic" });
    const fallback = "/home/u/fallback";
    const { groups, rows, search } = render({ projects: [P, fallback], worktrees: {}, list: [item("fb", fallback, "Fallback session", 1, "exited", { missing: true })] });
    expect(groups().map((g) => g.dataset.cwd)).toEqual([P]);
    expect(rows()).toEqual([]);
    search("@status=missing ");
    expect(groups().map((g) => g.dataset.cwd)).toEqual([fallback]);
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["fb"]);
  });

  it("a Missing-cwd Session row stays clickable so the app can open its resume directory picker", () => {
    const { rows, search, click, onOpen } = render(base);
    search("@status=missing ");
    click(rows()[0]!);
    expect(onOpen).toHaveBeenCalledWith("gone");
  });

  it("lists an External conversation under its Missing worktree row; an exited row keeps Resume and Delete", async () => {
    const extId = "ext-gone";
    const ext = item(extId, GONE, "External gone", 2, "exited", { external: true, cliSessionId: extId, terminalId: undefined });
    const { q, rows, search, click, onOpen } = render({ ...base, list: [item("live", P, "Live session", 1, "idle"), ext] });
    expect(document.querySelector(`[data-path="${GONE}"]`)).toBeNull();
    expect(rows().map((r) => r.dataset.sessionId)).toEqual(["live"]);
    search("@status=missing ");
    expect(document.querySelector(`[data-path="${GONE}"]`)).not.toBeNull();
    expect(rows().map((r) => r.dataset.sessionId)).toEqual([extId]);
    expect(document.querySelector(`[data-session-id="${extId}"] [data-testid="session-external-badge"]`)).not.toBeNull();
    click(rows()[0]!);
    expect(onOpen).toHaveBeenCalledWith(extId);
    q(`[data-testid="session-menu"][aria-label="Actions for External gone"]`).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    flushSync();
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    flushSync();
    const menuItem = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].at(-1)!;
    expect(menuItem("action-restart")).toBeTruthy();
    expect(menuItem("action-delete")).toBeTruthy();
  });

  it("a held External conversation under a Missing worktree row stays read-only: no Resume or Delete", async () => {
    const extId = "ext-held";
    const ext = item(extId, GONE, "External held", 2, "idle", { external: true, cliSessionId: extId, terminalId: undefined });
    const { q, search } = render({ ...base, list: [item("live", P, "Live session", 1, "idle"), ext] });
    search("@status=missing ");
    expect(document.querySelector(`[data-session-id="${extId}"]`)).not.toBeNull();
    q(`[data-testid="session-menu"][aria-label="Actions for External held"]`).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    flushSync();
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    flushSync();
    const menuItem = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].at(-1)!;
    expect(document.querySelector('[data-testid="action-restart"]')).toBeNull();
    expect(document.querySelector('[data-testid="action-delete"]')).toBeNull();
    expect(menuItem("action-copy-id")).toBeTruthy();
  });

  it("marks a Missing worktree row as missing and offers no New session or Delete worktree actions", () => {
    const { search, onNew, onRemoveWorktree } = render(base);
    search("@status=missing ");
    const row = document.querySelector<HTMLElement>(`[data-path="${GONE}"]`)!;
    expect(row.dataset.missing).toBe("true");
    expect(row.querySelector('[data-testid="worktree-missing"]')?.textContent).toContain("Missing");
    const toggle = row.querySelector<HTMLElement>('[data-testid="worktree-toggle"]')!;
    expect(toggle.getAttribute("aria-label")).toContain("Missing worktree");
    expect(toggle.className).toContain("opacity-60");
    expect(row.querySelector('[data-testid="worktree-new-session"]')).toBeNull();
    expect(row.querySelector('[data-testid="worktree-remove"]')).toBeNull();
    toggle.click();
    flushSync();
    expect(onNew).not.toHaveBeenCalled();
    row.firstElementChild!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    expect(document.querySelector('[data-testid="worktree-context-menu"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="worktree-context-new-session"]')).toBeNull();
    expect(document.querySelector('[data-testid="worktree-context-remove"]')).toBeNull();
    expect(document.querySelector('[data-testid="worktree-context-cleanup"]')).toBeNull();
    expect(onRemoveWorktree).not.toHaveBeenCalled();
  });
});

describe("session limit", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => item(`s${i}`, "/home/u/web", `Job ${i}`, i + 10, "idle"));
  const more = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="load-more"]')];
  const only = { projects: ["/home/u/web"] };

  it("12 sessions: 5 rows and Load more; one click shows all 12", () => {
    const { rows, click } = render({ ...only, list: many(12) });
    expect(rows()).toHaveLength(5);
    expect(more()).toHaveLength(1);
    click(more()[0]!);
    expect(rows()).toHaveLength(12);
    expect(more()).toHaveLength(0);
    expect(document.activeElement).toBe(rows()[5]);
  });

  it("the active, running and needs-input sessions older than the limit still show", () => {
    const list = [...many(8), item("a", "/home/u/web", "Active old", 900, "idle"), item("r", "/home/u/web", "Running old", 901, "running"), item("n", "/home/u/web", "Input old", 902, "needs_input")];
    const { rows } = render({ ...only, list });
    expect(rows().map((r) => r.title)).toEqual(["Job 0", "Job 1", "Job 2", "Job 3", "Job 4", "Active old", "Running old (running)", "Input old (needs input)"]);
  });

  it("search shows every match without a button", () => {
    const { rows, search } = render({ ...only, list: many(12) });
    search("job");
    expect(rows()).toHaveLength(12);
    expect(more()).toHaveLength(0);
  });

  it("a large search renders the first matches at once and mounts the rest as they scroll into view", () => {
    type Entry = { target: Element; isIntersecting: boolean };
    const observed: Element[] = [];
    let notify: (entries: Entry[]) => void = () => {};
    const FakeObserver = class {
      constructor(cb: (entries: Entry[]) => void) {
        notify = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      unobserve() {}
      disconnect() {}
    };
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    try {
      const { rows, search } = render({ ...only, list: many(120) });
      search("job");
      // The first screenful is in the DOM; every other match is a placeholder until it comes near the viewport.
      expect(rows()).toHaveLength(20);
      const placeholders = [...document.querySelectorAll<HTMLElement>("[data-lazy-row]")];
      expect(placeholders).toHaveLength(100);
      expect(observed.length).toBeGreaterThanOrEqual(100);
      notify(placeholders.map((target) => ({ target, isIntersecting: true })));
      flushSync();
      expect(rows()).toHaveLength(120);
      expect(document.querySelectorAll("[data-lazy-row]")).toHaveLength(0);
      expect(more()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("header actions and badges", () => {
  it("Select active session opens the collapsed project and focuses the active row; a new reveal expands it too", () => {
    const { q, click, toggle, rows, p } = render();
    click(toggle("/home/u/web"));
    expect(rows()).toHaveLength(2);
    click(q('[data-testid="sidebar-select-active"]'));
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(rows()[0]);
    click(toggle("/home/u/web"));
    p.reveal = 1;
    flushSync();
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(rows()[0]);
  });

  it("the tree toggle collapses and expands all groups", () => {
    const { q, click, rows } = render();
    click(q('[data-testid="sidebar-toggle-all"]'));
    expect(rows()).toHaveLength(0);
    click(q('[data-testid="sidebar-toggle-all"]'));
    expect(rows()).toHaveLength(4);
  });

  it("a search request (/resume) opens the box, fills it and focuses it with the caret at the end", async () => {
    const { q, p } = render();
    expect(document.querySelector('[data-testid="session-search"]')).toBeNull();
    p.search = { text: "@project=web old", seq: 1 };
    flushSync();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(document.querySelector('[data-testid="search-tag"]')!.textContent).toContain("web");
    const input = q('[data-testid="session-search"]') as HTMLInputElement;
    expect(input.value).toBe("old ");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(4);
  });

  it("search starts as an icon right of Open project; opening gives the box the rest of the header, and closing clears the filter", async () => {
    const { q, click, rows } = render();
    expect(document.querySelector('[data-testid="session-search"]')).toBeNull();
    const toggle = q('[data-testid="sidebar-search-toggle"]');
    expect(toggle.previousElementSibling).toBe(q('[data-testid="open-project"]'));
    click(toggle);
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    const box = q('[data-testid="session-search-box"]');
    expect(box.nextElementSibling).toBe(q('[data-testid="sidebar-search-close"]'));
    expect(document.querySelector('[data-testid="open-project"]')).toBeNull();
    const input = q('[data-testid="session-search"]') as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    input.value = "refac";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    expect(rows().map(txt)).toEqual(["Refactor Claude 2d"]);
    click(q('[data-testid="sidebar-search-close"]'));
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(document.querySelector('[data-testid="session-search"]')).toBeNull();
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(q('[data-testid="sidebar-search-toggle"]'));
    expect(q('[data-testid="sidebar-search-toggle"]').previousElementSibling).toBe(q('[data-testid="open-project"]'));
  });

  it("Escape or an empty blur returns the search to its icon", async () => {
    const { q, click } = render();
    click(q('[data-testid="sidebar-search-toggle"]'));
    const input = q('[data-testid="session-search"]') as HTMLInputElement;
    input.value = "old";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(document.querySelector('[data-testid="session-search"]')).toBeNull();
    expect(q('[data-testid="sidebar-search-toggle"]')).toBeTruthy();

    click(q('[data-testid="sidebar-search-toggle"]'));
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    (q('[data-testid="session-search"]') as HTMLInputElement).blur();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
    expect(document.querySelector('[data-testid="session-search"]')).toBeNull();
  });

  it("exited rows show no closed icon; open rows show a right-aligned green dot; external rows keep the Terminal icon", () => {
    const extId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
    const ext = item(extId, "/home/u/web", "External one", 1, "exited", { external: true, cliSessionId: extId, terminalId: undefined });
    const owned = item("o", "/home/u/web", "Owned closed", 2, "exited");
    const open = item("open", "/home/u/web", "Open one", 3, "idle");
    const { rows } = render({ list: [ext, owned, open], projects: ["/home/u/web"] });
    const row = (id: string) => rows().find((x) => x.dataset.sessionId === id)!;
    // The closed marker is gone (the state stays in the accessible name and tooltip).
    expect(row(extId).querySelector('[data-testid="session-closed-badge"]')).toBeNull();
    expect(row("o").querySelector('[data-testid="session-closed-badge"]')).toBeNull();
    expect(row(extId).getAttribute("aria-label")).toContain("Terminal");
    expect(row(extId).getAttribute("aria-label")).toContain("Closed");
    expect(row("o").getAttribute("aria-label")).toContain("Closed");
    expect(row("o").querySelector('[data-testid="session-open-dot"]')).toBeNull();
    expect(row(extId).querySelector('[data-testid="session-open-dot"]')).toBeNull();
    // Open rows get a compact green dot, right-aligned after the title.
    const dot = row("open").querySelector('[data-testid="session-open-dot"]')!;
    expect(dot.className).toContain("size-2");
    expect(dot.className).toContain("bg-success");
    expect(dot.parentElement!.className).toContain("ml-auto");
    // External rows keep their compact Terminal icon; the label stays for screen readers and tooltips.
    const extBadge = row(extId).querySelector('[data-testid="session-external-badge"]')!;
    expect(extBadge.parentElement!.className).toContain("ml-auto");
    expect(extBadge.className).toContain("size-4");
    expect(extBadge.querySelector("svg")).not.toBeNull();
    expect(extBadge.querySelector(".sr-only")!.textContent).toBe("Terminal");
  });

  it("the options menu sorts projects by name", async () => {
    const { q } = render();
    q('[data-testid="sidebar-options"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
    const item = [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar-opt-sort-name"]')].at(-1)!;
    item.click();
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
    expect(loadSidebarView().sort).toBe("name");
  });

  it("a side that is starting shows Starting… under its project", () => {
    const sideState = { of: (cwd: string) => (cwd === "/home/u/web" ? { id: "docker:x", label: "Box", state: "starting" as const } : undefined), act: () => {} };
    const p = $state({ list: LIST, projects: ["/home/u/web", "/home/u/api"], state: (s: SessionListItem) => s.state, unread: new Set<string>(), onOpen() {}, onNew() {}, onRemove() {}, onOpenProject() {}, onAction() {}, onRenamed() {} });
    app = mount(Host, { target: document.body, props: { p, sideState } });
    flushSync();
    const lines = [...document.querySelectorAll('[data-testid="sidebar-side-status"]')];
    expect(lines).toHaveLength(1);
    expect(lines[0]!.textContent).toContain("Starting");
  });
});
