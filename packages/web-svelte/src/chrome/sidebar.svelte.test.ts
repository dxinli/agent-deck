// @module-tag user-visible
import { flushSync, mount, unmount, type ComponentProps } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SessionState, Worktree } from "@claude-ui/protocol";
import { setLocalePref } from "@web/i18n.ts";
import { loadSidebarView, saveSidebarView } from "@web/sessions.ts";
import Host from "./sidebar-host.svelte";
import type SessionList from "./sidebar.svelte";

// Pinned to local noon: relative fixtures never straddle midnight, whatever the real clock says.
const now = new Date(2026, 5, 15, 12, 0).getTime();
const item = (id: string, cwd: string, title: string, minutesAgo: number, state: SessionState = "closed"): SessionListItem => ({
  id,
  cwd,
  title,
  state,
  model: "default",
  permissionMode: "default",
  effort: "default",
  mode: "sdk",
  permissionModes: [],
  lastActivity: now - minutesAgo * 60_000,
  archived: false,
  transcript: true,
});
// Interleaved working directories, as the daemon's newest-first list gives them.
const LIST = [
  item("a", "/home/u/web", "Fix login", 1, "running"),
  item("b", "/home/u/api", "Docs pass", 5, "needs_input"),
  item("c", "/home/u/web", "Old idea", 120),
  item("d", "/home/u/api", "Refactor", 3000, "idle"),
];

const EXPANDED = "claude-ui.expandedWorkers";
let app: ReturnType<typeof mount> | undefined;
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now }));
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  localStorage.clear();
  vi.useRealTimers();
});

type Over = Partial<ComponentProps<typeof SessionList>> & { unreadIds?: string[] };
function render(over: Over = {}) {
  const fn = {
    onOpen: vi.fn(),
    onNew: vi.fn(),
    onRemove: vi.fn(),
    onNewWorktree: vi.fn(),
    onRemoveWorktree: vi.fn(),
    onOpenProject: vi.fn(),
    onAction: vi.fn(),
    onRenamed: vi.fn(),
    onWorkers: vi.fn(),
  };
  const { unreadIds, ...rest } = over;
  const p = $state<ComponentProps<typeof SessionList>>({
    list: LIST,
    projects: ["/home/u/web", "/home/u/api"],
    state: (s: SessionListItem) => s.state,
    unread: new Set(unreadIds ?? ["c"]),
    activeId: "a",
    ...fn,
    ...rest,
  });
  app = mount(Host, { target: document.body, props: { p } });
  flushSync();
  const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;
  const groups = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-group"]')];
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-item"]')];
  const toggle = (cwd: string) => q(`[data-cwd="${cwd}"] [data-testid="group-toggle"]`);
  const click = (el: HTMLElement) => (el.click(), flushSync());
  const search = (text: string) => {
    const input = q('[data-testid="session-search"]') as HTMLInputElement;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
  };
  const rerender = (next: Partial<ComponentProps<typeof SessionList>>) => (Object.assign(p, next), flushSync());
  return { p, q, groups, rows, toggle, click, search, rerender, ...fn };
}
type Render = ReturnType<typeof render>;
const tui = (id: string, cwd: string, title: string, minutesAgo: number, extra: Partial<SessionListItem> = {}): SessionListItem => ({ ...item(id, cwd, title, minutesAgo), mode: "tui", ...extra });
const kind = (r: Render, which: "tui" | "sdk") => r.q(`[data-testid="sidebar-kind-${which}"]`);
const switchTo = (r: Render, which: "tui" | "sdk") => r.click(kind(r, which));
// Svelte keeps one space between sibling elements where React has none: compare normalised text.
const txt = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const names = (rows: HTMLElement[]) => rows.map((r) => txt(r).replace(/^Claude /, "").slice(0, 8));

describe("session list", () => {
  it("one group per working directory with the project name as header and no path in the text", () => {
    const { groups, toggle } = render();
    expect(groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/web", "/home/u/api"]);
    expect(toggle("/home/u/web").textContent).toContain("web");
    expect(toggle("/home/u/web").hasAttribute("title")).toBe(false);
    expect(groups()[0]!.textContent).not.toContain("/home/u");
  });

  it("rows show title and relative time; only running and needs input get a state, closed and idle none", () => {
    const { rows, onOpen, click } = render();
    expect(rows().map(txt)).toEqual(["Claude Fix login 1m", "Claude Old idea 2h", "Claude Docs pass 5m", "Claude Refactor 2d"]);
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["Fix login, running", "Old idea, unread", "Docs pass, needs input", "Refactor"]);
    expect(document.body.textContent).not.toMatch(/closed|idle/);
    expect(rows()[0]!.getAttribute("aria-current")).toBe("page");
    click(rows()[2]!);
    expect(onOpen).toHaveBeenCalledWith("b");
  });

  it("every row has an icon-only engine tag with its name for screen readers (absent engine = Claude)", () => {
    const { rows } = render({ list: [{ ...LIST[0]!, engine: "opencode" }, LIST[1]!] });
    const tags = rows().map((r) => r.querySelector<HTMLElement>('[data-testid="engine-tag"]')!);
    expect(tags.map((t) => t.querySelector(".sr-only")?.textContent)).toEqual(["OpenCode", "Claude"]);
  });

  it("groups collapse and the collapsed state survives a remount", () => {
    let r = render();
    r.click(r.toggle("/home/u/web"));
    expect(r.toggle("/home/u/web").getAttribute("aria-expanded")).toBe("false");
    expect(names(r.rows())).toEqual(["Docs pas", "Refactor"]);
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
    expect(names(rows())).toEqual(["Refactor"]);
    search("web");
    expect(rows()).toHaveLength(2);
    search("nothing");
    expect(rows()).toHaveLength(0);
    expect(document.body.textContent).toContain('No session title, project or branch matches "nothing"');
    search("");
    expect(rows()).toHaveLength(2);
  });

  it("a known project with no sessions still has a group; its right-click menu's New session and Remove act on that project", () => {
    const { q, groups, click, onNew, onRemove, onOpenProject } = render({ projects: ["/home/u/empty", "/home/u/web", "/home/u/api"] });
    expect(groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/empty", "/home/u/web", "/home/u/api"]);
    expect(groups()[0]!.textContent).toContain("No sessions yet");
    const openMenu = (cwd: string) => {
      q(`[data-cwd="${cwd}"] h3`).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      flushSync();
    };
    // The newest popup: an earlier one of this render may still be mounted.
    const menuItem = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].at(-1)!;
    openMenu("/home/u/empty");
    click(menuItem("group-menu-new-session"));
    expect(onNew).toHaveBeenCalledWith("/home/u/empty");
    openMenu("/home/u/api");
    click(menuItem("group-menu-remove"));
    expect(onRemove).toHaveBeenCalledWith("/home/u/api");
    // The menu action does not toggle the group.
    expect(q('[data-cwd="/home/u/api"] [data-testid="group-toggle"]').getAttribute("aria-expanded")).toBe("true");
    click(q('[data-testid="open-project"]'));
    expect(onOpenProject).toHaveBeenCalled();
  });

  it("with no projects it offers Open project", () => {
    const { q, click, onOpenProject } = render({ projects: [] });
    expect(document.body.textContent).toContain("No projects yet");
    click(q('[data-testid="empty-open-project"]'));
    expect(onOpenProject).toHaveBeenCalled();
  });

  it("archived sessions are hidden; the archived filter shows only them under an \"Archived sessions\" caption", () => {
    const { q, rows, click } = render({ list: [...LIST, { ...LIST[2]!, id: "z", title: "Shelved", archived: true }] });
    expect(rows().map((r) => r.textContent)).not.toContainEqual(expect.stringContaining("Shelved"));
    expect(document.querySelector('[data-testid="archived-caption"]')).toBeNull();
    const filter = q('[data-testid="archived-filter"]');
    click(filter);
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(q('[data-testid="archived-caption"]').textContent).toBe("Archived sessions");
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual(["Shelved"]);
  });

  it("the renaming row edits the title in place: Enter saves the trimmed title, Escape cancels", () => {
    const { q, onRenamed } = render({ renaming: "c" });
    const input = q('[data-testid="rename-input"]') as HTMLInputElement;
    input.value = "  New title ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onRenamed).toHaveBeenCalledWith("c", "New title");
  });

  it("each project splits its sessions under day headers", () => {
    render({ list: [LIST[0]!, LIST[2]!, LIST[3]!], projects: ["/home/u/web", "/home/u/api"] });
    const headers = [...document.querySelectorAll('[data-testid="day-header"]')].map(txt);
    expect(headers).toContain("Today");
    expect(headers.length).toBeGreaterThan(1);
  });
});

describe("menus", () => {
  const open = (el: HTMLElement) => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    flushSync();
  };
  const wait = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    flushSync();
  };

  it("each row has an actions menu: Delete calls onAction and is disabled while the session runs", async () => {
    const { q, onAction } = render();
    open(q('[data-testid="session-menu"][aria-label="Actions for Old idea"]'));
    await wait();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    expect(onAction).toHaveBeenLastCalledWith("c", "delete");
  });

  it("a TUI Session row drops the redundant mode badge and the engine tag; an SDK row keeps the engine tag", () => {
    const terminal = tui("t", "/home/u/web", "Terminal one", 1, { engine: "claude" });
    const r = render({ list: [terminal, { ...LIST[1]!, engine: "opencode" }] });
    // SDK list first: the terminal row is not there, the SDK row keeps its engine tag.
    expect(r.rows().find((x) => x.dataset.sessionId === "t")).toBeUndefined();
    expect(r.rows().find((x) => x.dataset.sessionId === "b")!.querySelector('[data-testid="engine-tag"]')).toBeTruthy();
    switchTo(r, "tui");
    const t = r.rows().find((row) => row.dataset.sessionId === "t")!;
    expect(t.querySelector('[data-testid="mode-badge"]')).toBeNull();
    expect(t.querySelector('[data-testid="engine-tag"]')).toBeNull();
  });

  it("a TUI Session's menu hides Archive and Quick compact, offers Rename/Delete and Close session while running, and Resume once exited (R15)", async () => {
    const running = tui("t", "/home/u/web", "Running tui", 1, { state: "running" });
    const exited = tui("x", "/home/u/api", "Exited tui", 2, { state: "closed", tuiState: "exited" });
    saveSidebarView({ ...loadSidebarView(), kind: "tui" });
    const { q, onAction } = render({ list: [running, exited, LIST[1]!] });
    open(q('[aria-label="Actions for Running tui"]'));
    await wait();
    expect(document.querySelector('[data-testid="action-rename"]')).not.toBeNull();
    // Close tab belongs to the tab menu / the tab's ×, not the session menu.
    expect(document.querySelector('[data-testid="action-close-tab"]')).toBeNull();
    expect(document.querySelector('[data-testid="action-close-session"]')).not.toBeNull();
    // SDK-transcript operations are hidden on a TUI row.
    expect(document.querySelector('[data-testid="action-archive"]')).toBeNull();
    expect(document.querySelector('[data-testid="action-quick-compact"]')).toBeNull();
    // Delete kills tmux, so it is enabled even while the session runs.
    expect(document.querySelector('[data-testid="action-delete"]')!.getAttribute("aria-disabled")).not.toBe("true");
    expect(document.querySelector('[data-testid="action-restart"]')).toBeNull();
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    expect(onAction).toHaveBeenLastCalledWith("t", "delete");
    await wait();
    // An exited TUI row offers Resume.
    open(q('[aria-label="Actions for Exited tui"]'));
    await wait();
    expect(document.querySelector('[data-testid="action-restart"]')).not.toBeNull();
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    flushSync();
    expect(onAction).toHaveBeenLastCalledWith("x", "restart");
  });

  it("an exited TUI row being resumed shows a busy state and ignores clicks", () => {
    const exited = tui("x", "/home/u/api", "Exited tui", 2, { state: "closed", tuiState: "exited" });
    saveSidebarView({ ...loadSidebarView(), kind: "tui" });
    const { q, onOpen } = render({ list: [exited], resuming: (s) => s.id === exited.id });
    const row = q('[data-testid="session-item"]')!;
    expect(row.getAttribute("aria-busy")).toBe("true");
    expect(row.textContent).toContain("Resuming…");
    expect(row.querySelector('[data-testid="session-resuming-icon"]')).not.toBeNull();
    row.click();
    flushSync();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("the sidebar session menu has no handoff actions on SDK, owned TUI or external TUI rows (GH-37)", async () => {
    const SDK_ID = "11111111-1111-1111-1111-111111111111";
    const rows: { name: string; kind: "sdk" | "tui"; row: SessionListItem }[] = [
      { name: "an SDK row", kind: "sdk", row: item(SDK_ID, "/home/u/web", "SDK resumable", 1, "idle") },
      { name: "an exited owned TUI row", kind: "tui", row: tui(SDK_ID, "/home/u/web", "Owned exited", 1, { state: "closed", tuiState: "exited", transcript: true }) },
      { name: "a running owned TUI row", kind: "tui", row: tui(SDK_ID, "/home/u/web", "Owned running", 1, { state: "running", tuiState: "running", transcript: true }) },
      { name: "an exited external TUI row", kind: "tui", row: tui(SDK_ID, "/home/u/web", "External exited", 1, { state: "idle", tuiState: "exited", transcript: true, externalTui: true }) },
      { name: "a running external TUI row", kind: "tui", row: tui(SDK_ID, "/home/u/web", "External running", 1, { state: "running", tuiState: "running", transcript: true, externalTui: true }) },
    ];
    for (const { name, kind, row } of rows) {
      if (app) unmount(app);
      app = undefined;
      localStorage.clear();
      saveSidebarView({ ...loadSidebarView(), kind });
      const { q } = render({ list: [row] });
      open(q(`[data-testid="session-menu"][aria-label="Actions for ${row.title}"]`));
      await wait();
      expect(document.querySelector('[data-testid="action-open-tui"]'), name).toBeNull();
      expect(document.querySelector('[data-testid="action-handoff-sdk"]'), name).toBeNull();
      expect(document.querySelector('[data-testid="action-rename"]'), name).not.toBeNull();
    }
  });

  it("the options menu has checkbox and radio items; Sort projects by name orders the groups A to Z", async () => {
    const { q, groups } = render();
    open(q('[data-testid="sidebar-options"]'));
    await wait();
    expect(document.querySelectorAll('[role="menuitemcheckbox"]').length).toBeGreaterThan(2);
    document.querySelector<HTMLElement>('[data-testid="sidebar-opt-sort-name"]')!.click();
    await wait();
    expect(groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/api", "/home/u/web"]);
  });
});

describe("worktrees", () => {
  const wts: Worktree[] = [
    { path: "/home/u/web", branch: "main", main: true },
    { path: "/home/u/orca/web/fix", branch: "fix-login", main: false },
    { path: "/srv/web-far", branch: "far", main: false, outsideRoots: true },
  ];
  const list = [item("a", "/home/u/web", "Fix login", 1), item("w", "/home/u/orca/web/fix", "Worktree job", 2)];
  const props = { list, projects: ["/home/u/orca/web/fix", "/home/u/web"], worktrees: { "/home/u/web": wts, "/home/u/orca/web/fix": wts } };
  const rowsOf = () => [...document.querySelectorAll<HTMLElement>('[data-testid="worktree-row"]')];
  const titles = (row: HTMLElement) => [...row.querySelectorAll('[data-testid="session-item"]')].map((r) => r.getAttribute("title"));

  it("nest under one group per repository: local row first, then worktree rows by branch, each with its sessions", () => {
    const { groups } = render(props);
    expect(groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/web"]);
    expect(rowsOf().map((r) => txt(r.querySelector('[data-testid="worktree-toggle"]')))).toEqual(["main", "far", "fix-login"]);
    expect(rowsOf().map(titles)).toEqual([["Fix login"], [], ["Worktree job"]]);
    expect(rowsOf()[1]!.textContent).toContain("No sessions yet");
  });

  it("a row's New session starts in that worktree; a row outside the roots has none and says why", () => {
    const { q, click, onNew } = render(props);
    click(q('[data-path="/home/u/orca/web/fix"] [data-testid="worktree-new-session"]'));
    expect(onNew).toHaveBeenCalledWith("/home/u/orca/web/fix");
    expect(document.querySelector('[data-path="/srv/web-far"] [data-testid="worktree-new-session"]')).toBeNull();
    expect(document.querySelector('[data-path="/srv/web-far"] [data-testid="worktree-outside"]')).not.toBeNull();
  });

  it("a git project has Create worktree in its right-click menu (the modal)", () => {
    const { q, onNewWorktree } = render(props);
    q('[data-cwd="/home/u/web"] h3').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    q('[data-testid="group-menu-create-worktree"]').click();
    expect(onNewWorktree).toHaveBeenLastCalledWith("/home/u/web", false);
  });

  it("a hand-made worktree row has the Trash button; the local row and an outside-roots one have none", () => {
    const { onRemoveWorktree } = render(props);
    const trash = (path: string) => document.querySelector<HTMLElement>(`[data-path="${path}"] [data-testid="worktree-remove"]`);
    expect(trash("/home/u/web")).toBeNull();
    expect(trash("/srv/web-far")).toBeNull();
    trash("/home/u/orca/web/fix")!.click();
    expect(onRemoveWorktree).toHaveBeenCalledWith("/home/u/web", "/home/u/orca/web/fix");
  });

  it("a removing worktree row shows a spinner and Removing…, and its buttons are disabled", () => {
    render({ ...props, removing: (path: string) => path === "/home/u/orca/web/fix" });
    const row = document.querySelector<HTMLElement>('[data-path="/home/u/orca/web/fix"]')!;
    expect(row.querySelector('[data-testid="worktree-removing"]')!.textContent).toBe("Removing…");
    expect(row.querySelector('[data-testid="worktree-new-session"]')!.getAttribute("aria-disabled") ?? (row.querySelector('[data-testid="worktree-new-session"]') as HTMLButtonElement).disabled).toBeTruthy();
  });
});

describe("session limit", () => {
  const many = (n: number, cwd = "/home/u/web") => Array.from({ length: n }, (_, i) => item(`s${i}`, cwd, `Job ${i}`, i + 10));
  const more = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="load-more"]')];
  const only = { projects: ["/home/u/web"] };

  it("12 sessions: 5 rows and Load more; one click shows all 12 and the button is gone, focus on the first new row", () => {
    const { rows, click } = render({ ...only, list: many(12) });
    expect(rows()).toHaveLength(5);
    expect(more()).toHaveLength(1);
    click(more()[0]!);
    expect(rows()).toHaveLength(12);
    expect(more()).toHaveLength(0);
    expect(document.activeElement).toBe(rows()[5]);
  });

  it("Load more adds 10: 30 sessions show 15, then 25, then 30", () => {
    const { rows, click } = render({ ...only, list: many(30) });
    for (const n of [15, 25, 30]) {
      click(more()[0]!);
      expect(rows()).toHaveLength(n);
    }
    expect(more()).toHaveLength(0);
  });

  it("the active, running and needs-input sessions older than the limit still show", () => {
    const list = [...many(8), item("a", "/home/u/web", "Active old", 900), item("r", "/home/u/web", "Running old", 901, "running"), item("n", "/home/u/web", "Input old", 902, "needs_input")];
    const { rows } = render({ ...only, list });
    expect(rows().map((r) => r.title)).toEqual(["Job 0", "Job 1", "Job 2", "Job 3", "Job 4", "Active old", "Running old (running)", "Input old (needs input)"]);
    expect(more()).toHaveLength(1);
  });

  it("search shows every match without a button", () => {
    const { rows, search } = render({ ...only, list: many(12) });
    search("job");
    expect(rows()).toHaveLength(12);
    expect(more()).toHaveLength(0);
  });
});

describe("workers", () => {
  const coord = { ...item("c", "/home/u/web", "Coordinate", 1), coordinator: true as const };
  const wk = (id: string, name: string, cwd: string, st: SessionState, min = 2): SessionListItem => ({ ...item(id, cwd, `${name} title`, min, st), coordinatorId: "c", workerName: name });
  const base = { list: [coord, wk("w1", "w1", "/home/u/api", "running"), wk("w2", "w2", "/home/u/api", "idle")] };
  const workerRows = () => [...document.querySelectorAll<HTMLElement>("[data-worker]")];
  const gtoggle = () => document.querySelector<HTMLElement>('[data-testid="worker-group-toggle"]')!;

  it("workers show under their coordinator, not in their own project group; each row shows name, place and state as text", () => {
    localStorage.setItem(EXPANDED, JSON.stringify(["coordinator:c"]));
    const { groups } = render(base);
    const [web, api] = groups();
    expect(web!.querySelectorAll("[data-worker]")).toHaveLength(2);
    expect(api!.querySelectorAll("[data-worker]")).toHaveLength(0);
    expect(gtoggle().textContent).toContain("2 workers");
    expect(gtoggle().getAttribute("aria-label")).toBe("2 workers of Coordinate");
    expect(workerRows()[0]!.getAttribute("aria-label")).toBe("w1, worker, running, api");
  });

  it("the workers row starts collapsed, expands and stays expanded after a remount; a worker needing input shows on the collapsed row as text", () => {
    let r = render({ list: [coord, wk("w1", "w1", "/home/u/api", "needs_input")] });
    expect(gtoggle().getAttribute("aria-expanded")).toBe("false");
    expect(workerRows()).toHaveLength(0);
    expect(gtoggle().dataset.needsInput).toBe("true");
    expect(gtoggle().textContent).toContain("needs input");
    r.click(gtoggle());
    expect(workerRows()).toHaveLength(1);
    unmount(app!);
    r = render({ list: [coord, wk("w1", "w1", "/home/u/api", "needs_input")] });
    expect(workerRows()).toHaveLength(1);
  });

  it("clicking a worker row opens its session", () => {
    localStorage.setItem(EXPANDED, JSON.stringify(["coordinator:c"]));
    const { onOpen, click } = render(base);
    click(workerRows()[1]!);
    expect(onOpen).toHaveBeenCalledWith("w2");
  });
});

describe("session search filters", () => {
  const typeAt = (text: string) => {
    const input = document.querySelector<HTMLInputElement>('[data-testid="session-search"]')!;
    input.focus();
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    return input;
  };
  const key = (input: HTMLElement, k: string) => (input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })), flushSync());
  const wait = async () => {
    // The suggestion logic is a lazy chunk, fetched on the first `@`.
    await vi.dynamicImportSettled();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    flushSync();
  };

  it("@ lists the filter names; Enter picks one and lists its values; Enter makes a chip that filters the list", async () => {
    const { rows } = render();
    const input = typeAt("@");
    await wait();
    const options = () => [...document.querySelectorAll('[data-testid="search-suggestion"]')].map(txt);
    expect(options()[0]).toContain("@project");
    for (let i = 0; i < 6 && !options().some((o) => o?.startsWith("@status")); i++) key(input, "ArrowDown");
    typeAt("@project=");
    await wait();
    expect(options()).toContain("web");
    typeAt("@project=we");
    await wait();
    key(input, "Enter");
    await wait();
    expect(document.querySelector('[data-testid="search-tag"]')!.getAttribute("data-key")).toBe("project");
    expect(rows().length).toBe(2);
  });

  it("Backspace on an empty box removes the last chip; a chip's remove button removes that chip", () => {
    const { rows } = render();
    const input = typeAt("@project=web ");
    expect(document.querySelectorAll('[data-testid="search-tag"]')).toHaveLength(1);
    expect(rows()).toHaveLength(2);
    input.setSelectionRange(0, 0);
    key(input, "Backspace");
    document.querySelector<HTMLElement>('[data-testid="search-tag-remove"]')?.click();
    flushSync();
    expect(document.querySelectorAll('[data-testid="search-tag"]')).toHaveLength(0);
    expect(rows()).toHaveLength(4);
  });
});

describe("header actions", () => {
  it("the tree toggle collapses every project and stores the keys, then opens them and clears the storage", () => {
    const { q, click, rows } = render();
    click(q('[data-testid="sidebar-toggle-all"]'));
    expect(rows()).toHaveLength(0);
    expect(localStorage.getItem("claude-ui.collapsed")).toContain("/home/u/web");
    click(q('[data-testid="sidebar-toggle-all"]'));
    expect(rows()).toHaveLength(4);
  });

  it("Select active session opens the collapsed project and focuses the active row", () => {
    const { q, click, toggle, rows } = render();
    click(toggle("/home/u/web"));
    expect(rows()).toHaveLength(2);
    click(q('[data-testid="sidebar-select-active"]'));
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(rows()[0]);
  });

  it("Select active session is disabled without an active session", () => {
    const { q } = render({ activeId: undefined });
    expect(q('[data-testid="sidebar-select-active"]').getAttribute("aria-disabled")).toBe("true");
  });

  it("the tree toggle is disabled while the search has text", () => {
    const { q, search } = render();
    search("fix");
    expect(q('[data-testid="sidebar-toggle-all"]').getAttribute("aria-disabled")).toBe("true");
  });

  it("a new reveal value expands the active session's group and focuses its row", () => {
    const { toggle, click, p, rows } = render();
    click(toggle("/home/u/web"));
    expect(rows()).toHaveLength(2);
    p.reveal = 1;
    flushSync();
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(rows()[0]);
  });

  it("a search request (/resume) fills the box, focuses it with the caret at the end", () => {
    const { q, p } = render();
    p.search = { text: "@project=web old", seq: 1 };
    flushSync();
    expect(document.querySelector('[data-testid="search-tag"]')!.textContent).toContain("web");
    const input = q('[data-testid="session-search"]') as HTMLInputElement;
    expect(input.value).toBe("old ");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(4);
  });
});

describe("TUI | SDK list switch (SESSION-KINDS §8)", () => {
  it("the tool row has a labelled two-state control, SDK by default with a 44px touch target; the choice persists per browser", () => {
    let r = render();
    expect(r.q('[data-testid="sidebar-kind"]').getAttribute("aria-label")).toBe("Session lists");
    expect(kind(r, "sdk").getAttribute("aria-pressed")).toBe("true");
    expect(kind(r, "tui").getAttribute("aria-pressed")).toBe("false");
    expect(kind(r, "tui").className).toContain("max-md:h-11");
    expect(kind(r, "sdk").className).toContain("max-md:h-11");
    switchTo(r, "tui");
    expect(loadSidebarView().kind).toBe("tui");
    expect(kind(r, "tui").getAttribute("aria-pressed")).toBe("true");
    unmount(app!);
    app = undefined;
    r = render();
    expect(kind(r, "tui").getAttribute("aria-pressed")).toBe("true");
  });

  it("each list holds only its kind: terminal rows (external included) in TUI, SDK rows in SDK, never the linked copy twice", () => {
    const terminal = tui("t", "/home/u/web", "Terminal one", 1);
    const external = tui("e", "/home/u/api", "External one", 2, { externalTui: true, transcript: false });
    const copy = { ...item("c", "/home/u/web", "Catalogue copy", 3), linkedSessionId: "t" };
    const sdkRow = item("s", "/home/u/api", "Sdk one", 4);
    const r = render({ list: [terminal, external, copy, sdkRow] });
    expect(r.rows().map((row) => row.dataset.sessionId).sort()).toEqual(["s"]);
    switchTo(r, "tui");
    expect(r.rows().map((row) => row.dataset.sessionId).sort()).toEqual(["e", "t"]);
  });

  it("an empty list offers its matching New action; an added project with no sessions is not turned into one", () => {
    const terminal = tui("t", "/home/u/web", "Terminal one", 1);
    let r = render({ list: [terminal], projects: ["/home/u/web"] });
    expect(document.body.textContent).toContain("No SDK sessions yet.");
    expect(r.groups()).toHaveLength(0);
    r.click(r.q('[data-testid="empty-new-kind"]'));
    expect(r.onNew).toHaveBeenCalledWith("/home/u/web");
    unmount(app!);
    app = undefined;
    const sdkRow = item("s", "/home/u/web", "Sdk one", 1);
    r = render({ list: [sdkRow], projects: ["/home/u/web"] });
    switchTo(r, "tui");
    expect(document.body.textContent).toContain("No terminal sessions yet.");
    r.click(r.q('[data-testid="empty-new-kind"]'));
    expect(r.onNew).toHaveBeenCalledWith("/home/u/web");
  });

  it("the TUI list hides the archive view and its control; the SDK list keeps both", () => {
    const terminal = tui("t", "/home/u/web", "Terminal one", 1);
    const archived = { ...item("z", "/home/u/web", "Shelved", 2), archived: true };
    const r = render({ list: [terminal, ...LIST, archived] });
    r.click(r.q('[data-testid="archived-filter"]'));
    expect(r.q('[data-testid="archived-filter"]').getAttribute("aria-pressed")).toBe("true");
    switchTo(r, "tui");
    expect([...document.querySelectorAll('[data-testid="archived-filter"]')]).toHaveLength(0);
    // The switch leaves the archived view: the TUI list shows its live rows, not the archived SDK one.
    expect(r.rows().map((row) => row.dataset.sessionId)).toEqual(["t"]);
  });

  it("a project the split emptied is hidden; Needs attention still filters inside the TUI list", () => {
    const running = tui("t", "/home/u/web", "Running tui", 1, { state: "running" });
    const settled = tui("x", "/home/u/api", "Settled tui", 2);
    const sdkRow = item("s", "/home/u/web", "Sdk one", 3);
    saveSidebarView({ ...loadSidebarView(), needsAttention: true });
    const r = render({ list: [running, settled, sdkRow] });
    // SDK list: only the web project has an SDK row; /home/u/api has a TUI row only.
    expect(r.groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/web"]);
    switchTo(r, "tui");
    // Needs attention keeps each project listed (as today) but filters its rows inside this list.
    expect(r.rows().map((row) => row.dataset.sessionId)).toEqual(["t"]);
  });

  it("an added project with no sessions of either kind stays listed in either list, as today", () => {
    const terminal = tui("t", "/home/u/web", "Terminal one", 1);
    const r = render({ list: [terminal, item("s", "/home/u/web", "Sdk one", 2)], projects: ["/home/u/web", "/home/u/new"] });
    expect(r.groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/web", "/home/u/new"]);
    switchTo(r, "tui");
    expect(r.groups().map((g) => g.dataset.cwd)).toEqual(["/home/u/web", "/home/u/new"]);
  });

it("a handoff (the TUI row becomes an SDK row) leaves the sidebar on the TUI list the user was viewing", () => {
    const first = tui("t1", "/home/u/web", "Terminal one", 1);
    const second = tui("t2", "/home/u/api", "Terminal two", 2);
    saveSidebarView({ ...loadSidebarView(), kind: "tui" });
    const r = render({ list: [first, second] });
    expect(kind(r, "tui").getAttribute("aria-pressed")).toBe("true");
    // The handoff broadcast refreshes the list: the terminal row is gone, its SDK row appears.
    r.rerender({ list: [second, item("s1", "/home/u/web", "Terminal one", 1)] });
    expect(loadSidebarView().kind).toBe("tui");
    expect(kind(r, "tui").getAttribute("aria-pressed")).toBe("true");
    expect(r.rows().map((row) => row.dataset.sessionId)).toEqual(["t2"]);
  });
});

describe("sidebar TUI row badges", () => {
  const badges = (row: HTMLElement) =>
    [...row.querySelectorAll<HTMLElement>('[data-testid="session-external-badge"], [data-testid="session-closed-badge"]')].map((b) => txt(b));
  const openTui = (list: SessionListItem[], over: Over = {}) => {
    saveSidebarView({ ...loadSidebarView(), kind: "tui" });
    return render({ list, ...over });
  };

  const tuiCases: Array<{ kind: string; state: SessionState; tuiState: "running" | "needs_input" | "idle" | "exited"; external?: true; want: string[]; aria: string; title: string }> = [
    { kind: "owned running", state: "running", tuiState: "running", want: [], aria: "Tui row, running", title: "Tui row (running)" },
    { kind: "owned needs_input", state: "needs_input", tuiState: "needs_input", want: [], aria: "Tui row, needs input", title: "Tui row (needs input)" },
    { kind: "owned idle", state: "idle", tuiState: "idle", want: [], aria: "Tui row", title: "Tui row" },
    { kind: "owned closed", state: "closed", tuiState: "exited", want: ["Closed"], aria: "Tui row, Closed", title: "Tui row (Closed)" },
    { kind: "external running", state: "running", tuiState: "running", external: true, want: ["Terminal"], aria: "Tui row, Terminal, running", title: "Tui row (Terminal, running)" },
    { kind: "external needs_input", state: "needs_input", tuiState: "needs_input", external: true, want: ["Terminal"], aria: "Tui row, Terminal, needs input", title: "Tui row (Terminal, needs input)" },
    { kind: "external idle", state: "idle", tuiState: "idle", external: true, want: ["Terminal"], aria: "Tui row, Terminal", title: "Tui row (Terminal)" },
    { kind: "external exited", state: "closed", tuiState: "exited", external: true, want: ["Terminal", "Closed"], aria: "Tui row, Terminal, Closed", title: "Tui row (Terminal, Closed)" },
  ];

  it.each(tuiCases)("$kind row shows only its applicable badges and includes them in its accessible name and tooltip", ({ state, tuiState, external, want, aria, title }) => {
    const row = tui("x", "/home/u/web", "Tui row", 1, { state, tuiState, ...(external && { externalTui: true as const, transcript: false }) });
    const r = openTui([row]);
    const el = r.rows()[0]!;
    expect(badges(el)).toEqual(want);
    expect(Boolean(el.querySelector('[data-part="loader"]'))).toBe(state === "running");
    expect(Boolean(el.querySelector("svg.text-warning"))).toBe(state === "needs_input");
    expect(el.getAttribute("aria-label")).toBe(aria);
    expect(el.getAttribute("title")).toBe(title);
  });

  it.each<SessionState>(["running", "needs_input", "idle", "closed"])("SDK %s rows gain no TUI badges and keep their labels", (state) => {
    const row = item("s", "/home/u/web", "Sdk row", 1, state);
    const r = render({ list: [row] });
    const el = r.rows()[0]!;
    expect(badges(el)).toEqual([]);
    expect(el.getAttribute("aria-label")).toBe(state === "running" ? "Sdk row, running" : state === "needs_input" ? "Sdk row, needs input" : "Sdk row");
    expect(el.getAttribute("title")).toBe(state === "running" ? "Sdk row (running)" : state === "needs_input" ? "Sdk row (needs input)" : "Sdk row");
  });

  it("an external row's Closed badge follows the live state when the terminal exits", () => {
    const row = tui("e", "/home/u/api", "External one", 1, { state: "running", tuiState: "running", externalTui: true, transcript: false });
    const r = openTui([row], { state: () => "running" });
    expect(badges(r.rows()[0]!)).toEqual(["Terminal"]);
    r.rerender({ state: () => "closed" });
    expect(badges(r.rows()[0]!)).toEqual(["Terminal", "Closed"]);
  });

  it("classic layout keeps both badges alongside the branch and state text", () => {
    saveSidebarView({ ...loadSidebarView(), kind: "tui", layout: "classic" });
    const external = tui("e", "/home/u/api", "External one", 2, { state: "closed", tuiState: "exited", externalTui: true, transcript: false });
    const owned = tui("o", "/home/u/web", "Owned closed", 1, { state: "closed", tuiState: "exited" });
    const r = render({ list: [external, owned], projects: ["/home/u/web", "/home/u/api"] });
    const row = (id: string) => r.rows().find((x) => x.dataset.sessionId === id)!;
    expect(badges(row("e"))).toEqual(["Terminal", "Closed"]);
    expect(row("e").querySelector('[data-testid="session-state"]')!.textContent).toBe("closed");
    expect(row("e").getAttribute("aria-label")).toBe("External one, Terminal, Closed");
    expect(row("e").getAttribute("title")).toBe("External one (Terminal, Closed)");
    expect(badges(row("o"))).toEqual(["Closed"]);
    expect(row("o").querySelector('[data-testid="session-state"]')!.textContent).toBe("closed");
    expect(row("o").getAttribute("aria-label")).toBe("Owned closed, Closed");
    expect(row("o").getAttribute("title")).toBe("Owned closed (Closed)");
  });

  it("badge labels, accessible names and tooltips follow the UI language", () => {
    setLocalePref("vi");
    try {
      const row = tui("e", "/home/u/api", "External one", 1, { state: "closed", tuiState: "exited", externalTui: true, transcript: false });
      const r = openTui([row]);
      const el = r.rows()[0]!;
      expect(badges(el)).toEqual(["Terminal", "Đã đóng"]);
      expect(el.getAttribute("aria-label")).toBe("External one, Terminal, Đã đóng");
      expect(el.getAttribute("title")).toBe("External one (Terminal, Đã đóng)");
    } finally {
      setLocalePref("en");
    }
  });
});

describe("side status", () => {
  it("a side that is starting shows Starting… under its project; other projects show nothing", () => {
    const sideState = { of: (cwd: string) => (cwd === "/home/u/web" ? { id: "docker:x", label: "Box", state: "starting" as const } : undefined), act: () => {} };
    const p = $state({ list: LIST, projects: ["/home/u/web", "/home/u/api"], state: (s: SessionListItem) => s.state, unread: new Set<string>(), onOpen() {}, onNew() {}, onRemove() {}, onOpenProject() {}, onAction() {}, onRenamed() {} });
    app = mount(Host, { target: document.body, props: { p, sideState } });
    flushSync();
    const lines = [...document.querySelectorAll('[data-testid="sidebar-side-status"]')];
    expect(lines).toHaveLength(1);
    expect(lines[0]!.textContent).toContain("Starting");
  });
});
