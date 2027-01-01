// @module-tag user-visible
// A Side TUI Session in the whole shell (ADR-0048): selecting the Side and opening its session attaches through the Hub
// route, types/resizes with the tui:<sessionId> terminal id and receives the Side's streaming output and geometry.
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { pickSide } from "@/chrome/settings-test-utils.svelte";
import { emitTerminal, replies, renderApp, resetFakeDaemon, resize, sent, sessionsChanged, settle, tabIds, tuiState } from "./app-test-utils.svelte.ts";

const xterm = vi.hoisted(() => ({
  all: [] as { writes: (string | Uint8Array)[]; resizes: { cols: number; rows: number }[]; data?: (d: string) => void; resize?: (s: { cols: number; rows: number }) => void }[],
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    t = {
      writes: [] as (string | Uint8Array)[],
      resizes: [] as { cols: number; rows: number }[],
      data: undefined as ((d: string) => void) | undefined,
      resize: undefined as ((s: { cols: number; rows: number }) => void) | undefined,
    };
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    constructor() {
      xterm.all.push(this.t);
    }
    get element() {
      return undefined;
    }
    loadAddon() {}
    open() {}
    focus() {}
    write(d: Uint8Array) {
      this.t.writes.push(d);
    }
    reset() {
      this.t.writes = [];
    }
    onData(f: (d: string) => void) {
      this.t.data = f;
    }
    onResize(f: (s: { cols: number; rows: number }) => void) {
      this.t.resize = f;
    }
    resize(cols: number, rows: number) {
      this.t.resizes.push({ cols, rows });
      this.cols = cols;
      this.rows = rows;
    }
    onSelectionChange() {}
    onScroll() {}
    attachCustomKeyEventHandler() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    paste() {}
    get buffer() {
      return { active: { viewportY: 0, cursorX: 0, cursorY: 0, baseY: 0 } };
    }
    get modes() {
      return { mouseTrackingMode: "none" };
    }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@web/client.ts", async (orig) => ({ ...(await orig<typeof import("@web/client.ts")>()), connect: (await import("./app-fake-daemon.ts")).fakeConnect }));

const ADDON = {
  name: "example",
  source: { kind: "local", path: "/x" },
  approved: ["ui.pane"],
  state: "enabled",
  base: "/addon/n/example/",
  manifest: { name: "example", version: "1", description: "", capabilities: ["ui.pane"], themes: [], views: [{ id: "stats", title: "Stats", entry: "pane.html", kind: "pane" }], commands: [], renderers: [] },
};
const LOCAL = "44444444-2222-3333-4444-555555555555";
const SIDE = "88888888-2222-3333-4444-555555555555";
const localSide: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
const wslSide: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" };
const localRow: SessionListItem = { ...TEST_CLI_FIELDS, id: LOCAL, cwd: "/p/local", state: "running", terminalId: `tui:${LOCAL}`, title: "Local work", lastActivity: 1, transcript: false };
const sideRow: SessionListItem = { ...TEST_CLI_FIELDS, id: SIDE, cwd: "/srv/ubuntu", state: "running", terminalId: `tui:${SIDE}`, title: "Ubuntu work", lastActivity: 1, transcript: false };
const bySideList = (m: { side?: string }) =>
  m.side === "wsl:Ubuntu" ? { sessions: [sideRow], projects: ["/srv/ubuntu"] } : { sessions: [localRow], projects: ["/p/local"] };
const sideSelect = () => document.querySelector<HTMLButtonElement>('[data-testid="sidebar-side-select"]')!;
const chooseSide = async (value: string) => {
  await pickSide(sideSelect(), value);
  await settle();
};

let page: ReturnType<typeof renderApp>;
type Req = { type: string; [k: string]: unknown };
const asks = () => (sent as (Req | undefined)[]).filter((m): m is Req => !!m);
const frames = async () => {
  await settle();
  flushSync();
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 60));
    flushSync();
  }
  await settle();
};

beforeEach(() => {
  resetFakeDaemon();
  xterm.all = [];
  clearDrafts();
  localStorage.clear();
  Object.assign(replies, {
    "side.list": { sides: [localSide, wslSide] },
    "session.list": (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? { sessions: [sideRow], projects: ["/srv/ubuntu"] } : { sessions: [], projects: ["/p/demo"] }),
    "tui.attach": (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: Buffer.from("older\n").toString("base64"), cols: 100, rows: 40 }),
    "tui.transcript": { parts: [] },
    "terminal.list": { terminals: [] },
    "git.repos": { repos: [] },
    "fs.list": { entries: [] },
    "fs.search": { paths: [] },
  });
});

afterEach(() => {
  page?.unmount();
  history.replaceState(null, "", "/");
  location.hash = "";
  document.body.innerHTML = "";
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe("Side TUI session in the shell", () => {
  it("opens a Side session from its sidebar list, attaches, sends input/size and renders live output and geometry", async () => {
    location.hash = "";
    page = renderApp();
    await settle();
    await chooseSide("wsl:Ubuntu");
    const row = () => document.querySelector<HTMLElement>(`[data-testid="session-item"][data-session-id="${SIDE}"]`);
    await vi.waitFor(() => expect(row()).not.toBeNull(), { timeout: 3000 });
    row()!.click();
    await frames();
    await vi.waitFor(() => expect(xterm.all).toHaveLength(1), { timeout: 3000 });
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.attach", sessionId: SIDE }));
    expect(asks().some((m) => m.type === "session.subscribe")).toBe(false);

    // Typing and resizing use the tui:<sessionId> terminal id (the Hub resolves its Side by session ownership).
    xterm.all[0]!.data!("hi");
    await settle();
    expect(asks().filter((m) => m.type === "terminal.input")).toEqual([expect.objectContaining({ terminalId: `tui:${SIDE}`, data: "hi" })]);
    xterm.all[0]!.resize?.({ cols: 101, rows: 41 });
    await new Promise((r) => setTimeout(r, 80));
    await settle();
    expect(asks().filter((m) => m.type === "terminal.resize").at(-1)).toMatchObject({ terminalId: `tui:${SIDE}`, cols: 101, rows: 41 });

    // Live output and geometry streamed from the Side reach the terminal.
    emitTerminal({ type: "terminal.output", terminalId: `tui:${SIDE}`, data: Buffer.from("side out\n").toString("base64"), side: "wsl:Ubuntu" });
    await settle();
    expect(xterm.all[0]!.writes.map((w) => Buffer.from(w).toString()).join("")).toContain("side out\n");
    emitTerminal({ type: "terminal.geometry", terminalId: `tui:${SIDE}`, cols: 120, rows: 44, side: "wsl:Ubuntu" });
    await settle();
    expect(xterm.all[0]!.resizes.at(-1)).toEqual({ cols: 120, rows: 44 });

    // Side-stamped hooks / Activity state reaches the pane (degraded hook channel warning shown).
    tuiState({ type: "tui.state", sessionId: SIDE, state: "running", activity: "Bash: ls", hooks: "degraded", side: "wsl:Ubuntu" });
    await settle();
    expect(document.querySelector('[data-testid="tui-hooks-degraded"]')).not.toBeNull();
  });

  it("a deep-link hash to a Side session switches the sidebar Side selector to that Side and attaches", async () => {
    replies["session.list"] = bySideList;
    localStorage.setItem("agent-deck.sidebarSide", "local");
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("wsl:Ubuntu");
    expect(tabIds(page.el)).toContain(SIDE);
    expect(JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}")[SIDE]).toMatchObject({ side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(document.querySelector(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "tui.attach" && m.sessionId === SIDE)).toBe(true), { timeout: 3000 });
  });

  it("a deep-link hash to a Hub session while a Side was remembered makes the sidebar selector local, never a Side", async () => {
    replies["session.list"] = bySideList;
    localStorage.setItem("agent-deck.sidebarSide", "wsl:Ubuntu");
    location.hash = `#${LOCAL}`;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("Hub"), { timeout: 3000 });
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("local");
    expect(tabIds(page.el)).toContain(LOCAL);
    expect(JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}")[LOCAL]).toMatchObject({ side: "local" });
  });

  it("worker entries auto-switch the sidebar selector: a Side session to its Side, a Hub session back to this machine", async () => {
    replies["session.list"] = bySideList;
    const listeners = new Set<(e: MessageEvent) => void>();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        addEventListener: (t: string, l: (e: MessageEvent) => void) => void (t === "message" && listeners.add(l)),
        removeEventListener: (_t: string, l: (e: MessageEvent) => void) => void listeners.delete(l),
      },
    });
    localStorage.setItem("agent-deck.sidebarSide", "wsl:Ubuntu");
    location.hash = "";
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    const open = (data: Record<string, unknown>) => {
      for (const l of listeners) l(new MessageEvent("message", { data }));
    };
    // A Hub session without a side hint is resolved from the Hub list and makes the selector local, never a Side.
    open({ type: "open", sessionId: LOCAL });
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("Hub"), { timeout: 3000 });
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("local");
    expect(tabIds(page.el)).toContain(LOCAL);
    // A Side session (with the optional side hint) switches to its Side.
    open({ type: "open", sessionId: SIDE, side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    expect(tabIds(page.el)).toContain(SIDE);
    expect(JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}")[SIDE]).toMatchObject({ side: "wsl:Ubuntu" });
  });

  it("keeps Hub and Side tabs open together, saves side/title snapshots and makes the active tab drive the panels and Tool view", async () => {
    replies["session.list"] = bySideList;
    replies["fs.list"] = { entries: [] };
    replies["git.repos"] = { repos: [] };
    replies["terminal.list"] = { terminals: [] };
    replies["databases.list"] = (m: { side?: string }) => ({
      machine: { status: "ok", platform: "linux", sources: [] },
      projects: {
        status: "ok",
        sources:
          m.side === "wsl:Ubuntu"
            ? [{ key: "project:/srv/ubuntu:docker-compose.yml:db", kind: "postgres", status: "not_running", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432", projectCwd: "/srv/ubuntu", composeRel: "docker-compose.yml", service: "db" }]
            : [],
      },
    });
    await import("@/files/files-panel.svelte");
    location.hash = `#${LOCAL}`;
    page = renderApp();
    await frames();
    // Open the Side session from its sidebar list (selector switches to the Side already at #189).
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(document.querySelector(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)!.click();
    await frames();
    expect(tabIds(page.el)).toEqual([LOCAL, SIDE]);
    const meta = JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}");
    expect(meta[LOCAL]).toMatchObject({ side: "local", title: "Local work" });
    expect(meta[SIDE]).toMatchObject({ side: "wsl:Ubuntu", title: "Ubuntu work" });
    expect(localStorage.getItem("agent-deck.tabs")).toBe(JSON.stringify([LOCAL, SIDE]));

    // Sidebar selector local while the Side tab stays active: the Side panel still targets the Side and loads its files.
    await chooseSide("local");
    document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!.click();
    await settle();
    expect(document.querySelector<HTMLElement>('[data-testid="side-panel"]')?.dataset.side).toBe("wsl:Ubuntu");
    await vi.waitFor(() => expect(asks().some((m) => m.type === "fs.list" && m.path === "/srv/ubuntu" && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    // The Bottom panel (Project Databases) is also scoped to the active tab's Side and scans that Side's Project sources.
    document.querySelector<HTMLElement>('[data-testid="side-databases-toggle"]')!.click();
    await settle();
    expect(document.querySelector<HTMLElement>('[data-testid="bottom-panel"]')?.dataset.side).toBe("wsl:Ubuntu");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="project-databases-source"]')?.getAttribute('data-source-key')).toBe("project:/srv/ubuntu:docker-compose.yml:db"), { timeout: 3000 });
    expect.soft(asks().some((m) => m.type === "databases.list" && m.side === "wsl:Ubuntu"), "Project Databases scans the active Side").toBe(true);

    // Tool view also follows the active tab's Side while the sidebar selector stays on this Hub.
    document.querySelector<HTMLElement>('[data-testid="tools-toggle"]')!.click();
    await settle();
    expect(location.pathname).toBe("/tools");
    expect(new URLSearchParams(location.search).get("side")).toBe("wsl:Ubuntu");
    document.querySelector<HTMLElement>('[data-testid="tool-view-back"]')!.click();
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await frames();

    // Sidebar selector Side while switching to the local tab: the panels follow the active tab (local), not the selector.
    await chooseSide("wsl:Ubuntu");
    document.querySelector<HTMLElement>(`[data-tab-id="${LOCAL}"] [role="tab"]`)!.click();
    await settle();
    expect(sideSelect().textContent?.trim()).toBe("WSL: Ubuntu");
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>('[data-testid="side-panel"]')?.dataset.side).toBe("local"), { timeout: 3000 });
    expect.soft(document.querySelector<HTMLElement>('[data-testid="bottom-panel"]')?.dataset.side, "bottom panel follows the local tab").toBe("local");
    await vi.waitFor(() => expect(asks().some((m) => m.type === "fs.list" && m.path === "/p/local" && !("side" in m))).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "databases.list" && !("side" in m))).toBe(true), { timeout: 3000 });

    // Tool view follows the active tab's side (local here despite the Side selector).
    document.querySelector<HTMLElement>('[data-testid="tools-toggle"]')!.click();
    await settle();
    expect(location.pathname).toBe("/tools");
    expect(new URLSearchParams(location.search).get("side")).toBe("local");
    document.querySelector<HTMLElement>('[data-testid="tool-view-back"]')!.click();
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await frames();
    // Switching back to the Side tab flips the Tool view target to the Side.
    document.querySelector<HTMLElement>(`[data-tab-id="${SIDE}"] [role="tab"]`)!.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>('[data-testid="side-panel"]')?.dataset.side).toBe("wsl:Ubuntu"), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tools-toggle"]')!.click();
    await settle();
    expect(new URLSearchParams(location.search).get("side")).toBe("wsl:Ubuntu");
  });

  it("the narrow Pane sheet also targets the active tab's Side and keeps its files request on that Side", async () => {
    replies["session.list"] = bySideList;
    replies["fs.list"] = { entries: [] };
    replies["git.repos"] = { repos: [] };
    replies["terminal.list"] = { terminals: [] };
    await import("@/files/files-panel.svelte");
    resize(390);
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="panes-button"]')!.click();
    await settle();
    const sheet = document.querySelector<HTMLElement>('[data-testid="pane-sheet"]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.dataset.side).toBe("wsl:Ubuntu");
    await vi.waitFor(() => expect(asks().some((m) => m.type === "fs.list" && m.path === "/srv/ubuntu" && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
  });

  it("restores multi-Side tabs with their title snapshots after reload and hydrates the inactive Side's rows", async () => {
    replies["session.list"] = bySideList;
    replies["fs.list"] = { entries: [] };
    replies["git.repos"] = { repos: [] };
    replies["terminal.list"] = { terminals: [] };
    location.hash = `#${LOCAL}`;
    page = renderApp();
    await frames();
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(document.querySelector(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)!.click();
    await frames();
    expect(tabIds(page.el)).toEqual([LOCAL, SIDE]);
    page.unmount();
    document.body.innerHTML = "";
    // Reload with the remembered local selector and no hash: both tabs restore from storage with their snapshots.
    localStorage.setItem("agent-deck.sidebarSide", "local");
    location.hash = "";
    sent.length = 0;
    page = renderApp();
    await settle();
    expect(tabIds(page.el)).toEqual([LOCAL, SIDE]);
    expect(sideSelect().textContent?.trim()).toBe("Hub");
    expect(document.querySelector(`[data-tab-id="${SIDE}"]`)!.textContent).toContain("Ubuntu work");
    expect(document.querySelector(`[data-tab-id="${LOCAL}"]`)!.textContent).toContain("Local work");
    // Clicking the Side tab makes it active; its session row comes from the hydrated Side list, not a switch of the sidebar selector.
    document.querySelector<HTMLElement>(`[data-tab-id="${SIDE}"] [role="tab"]`)!.click();
    await frames();
    expect(sideSelect().textContent?.trim()).toBe("Hub");
    expect(document.querySelector('[data-testid="tui-session-header"]')).not.toBeNull();
    await vi.waitFor(() => expect(asks().some((m) => m.type === "tui.attach" && m.sessionId === SIDE)).toBe(true), { timeout: 3000 });
  });

  it("restores a split of a Hub tab and a Side tab after reload, hydrating the inactive Side and switching context with the active split", async () => {
    replies["session.list"] = bySideList;
    replies["fs.list"] = { entries: [] };
    replies["git.repos"] = { repos: [] };
    replies["terminal.list"] = { terminals: [] };
    localStorage.setItem("agent-deck.tabs", JSON.stringify([LOCAL, SIDE]));
    localStorage.setItem("agent-deck.tab-meta", JSON.stringify({ [LOCAL]: { side: "local", title: "Local work" }, [SIDE]: { side: "wsl:Ubuntu", title: "Ubuntu work" } }));
    localStorage.setItem("agent-deck.split", JSON.stringify({ dir: "row", ids: [LOCAL, SIDE], at: 0, ratio: 0.5 }));
    localStorage.setItem("agent-deck.sidebarSide", "local");
    location.hash = `#${LOCAL}`;
    page = renderApp();
    await frames();
    expect(sideSelect().textContent?.trim()).toBe("Hub");
    await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="split"]').length).toBe(2), { timeout: 3000 });
    expect(document.querySelector(`[data-tab-id="${SIDE}"]`)!.textContent).toContain("Ubuntu work");
    await vi.waitFor(() => expect(asks().some((m) => m.type === "tui.attach" && m.sessionId === SIDE)).toBe(true), { timeout: 3000 });
    expect(document.querySelector<HTMLElement>('[data-testid="side-panel"]')?.dataset.side).toBe("local");
    // Focus the Side split: the active tab's side (Side) takes over the panels while the sidebar selector stays local.
    document.querySelector<HTMLElement>(`[data-testid="split"][data-session-id="${SIDE}"]`)!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    await settle();
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>('[data-testid="side-panel"]')?.dataset.side).toBe("wsl:Ubuntu"), { timeout: 3000 });
    expect(sideSelect().textContent?.trim()).toBe("Hub");
  });

  it("Side session's Bottom panel Shell Terminal creates, attaches, inputs, resizes, streams, closes and detaches on the owning Side", async () => {
    replies["session.list"] = bySideList;
    let sideCreated = false;
    replies["terminal.list"] = (m: { side?: string }) => (m.side === "wsl:Ubuntu" && sideCreated ? { terminals: [{ id: "st1", title: "Terminal 1", side: "wsl:Ubuntu" }] } : { terminals: [] });
    replies["terminal.create"] = (m: { side?: string; cwd: string }) => {
      if (m.side === "wsl:Ubuntu") {
        sideCreated = true;
        return { terminal: { id: "st1", title: "Terminal 1", side: "wsl:Ubuntu" } };
      }
      return { terminal: { id: "lt1", title: "Local 1" } };
    };
    replies["terminal.attach"] = { buffer: "" };
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    // Open the Side panel header's Terminal toggle to mount the Shell Terminal in the Bottom panel.
    document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!.click();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="terminal-panel"]')).not.toBeNull(), { timeout: 5000 });
    expect(document.querySelector<HTMLElement>('[data-testid="terminal-panel"]')!.dataset.side).toBe("wsl:Ubuntu");
    await vi.waitFor(() => expect(asks()).toContainEqual(expect.objectContaining({ type: "terminal.create", cwd: "/srv/ubuntu", side: "wsl:Ubuntu" })), { timeout: 5000 });
    await vi.waitFor(() => expect(asks()).toContainEqual(expect.objectContaining({ type: "terminal.attach", terminalId: "st1", side: "wsl:Ubuntu" })), { timeout: 5000 });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="terminal-tab"]')?.textContent).toBe("Terminal 1"), { timeout: 5000 });
    const terminalRequests = () => asks().filter((m) => m.type.startsWith("terminal.") && m.type !== "terminal.detach");
    expect(terminalRequests().length).toBeGreaterThan(0);
    expect(terminalRequests().every((m) => m.side === "wsl:Ubuntu")).toBe(true);
    expect(asks().some((m) => m.type === "terminal.create" && !("side" in m))).toBe(false);

    // Streaming output from the Side reaches the shell xterm (not the TUI terminal); output for another Side is ignored.
    emitTerminal({ type: "terminal.output", terminalId: "st1", data: "wrong side\n", side: "wsl:Debian" });
    emitTerminal({ type: "terminal.output", terminalId: "st1", data: "remote shell\n", side: "wsl:Ubuntu" });
    await settle();
    await vi.waitFor(() => expect(xterm.all.some((t) => t.writes.some((w) => String(w).includes("remote shell")))).toBe(true), { timeout: 3000 });
    const shell = xterm.all.find((t) => t.writes.some((w) => String(w).includes("remote shell")))!;
    expect(shell.writes.some((w) => String(w).includes("wrong side"))).toBe(false);
    shell.data!("echo hi\r");
    await settle();
    expect(asks()).toContainEqual({ type: "terminal.input", terminalId: "st1", data: "echo hi\r", side: "wsl:Ubuntu" });
    shell.resize?.({ cols: 100, rows: 30 });
    await new Promise((r) => setTimeout(r, 80));
    await settle();
    expect(asks().filter((m) => m.type === "terminal.resize").at(-1)).toMatchObject({ terminalId: "st1", cols: 100, rows: 30, side: "wsl:Ubuntu" });

    const close = [...document.querySelector('[data-testid="terminal"]')!.querySelectorAll<HTMLElement>("button")].find((b) => b.getAttribute("aria-label") === "Close Terminal 1")!;
    close.click();
    await vi.waitFor(() => expect(asks()).toContainEqual(expect.objectContaining({ type: "terminal.close", terminalId: "st1", side: "wsl:Ubuntu" })), { timeout: 3000 });
    await vi.waitFor(() => expect(asks()).toContainEqual(expect.objectContaining({ type: "terminal.detach", terminalId: "st1", side: "wsl:Ubuntu" })), { timeout: 3000 });
  });

  it("the Bottom panel Shell Terminal follows the active tab's side: a Side terminal stays on its Side and a Hub terminal stays local", async () => {
    replies["session.list"] = bySideList;
    replies["terminal.list"] = (m: { cwd?: string; side?: string }) => {
      if (m.side === "wsl:Ubuntu") return { terminals: [{ id: "st1", title: "Side Terminal", side: "wsl:Ubuntu" }] };
      return { terminals: m.cwd === "/p/local" ? [{ id: "lt1", title: "Local Terminal" }] : [] };
    };
    replies["terminal.attach"] = { buffer: "" };
    location.hash = `#${LOCAL}`;
    page = renderApp();
    await frames();
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(document.querySelector(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>(`[data-testid="sidebar"] [data-session-id="${SIDE}"]`)!.click();
    await frames();
    expect(tabIds(page.el)).toEqual([LOCAL, SIDE]);

    document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!.click();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>('[data-testid="terminal-panel"]')?.dataset.side).toBe("wsl:Ubuntu"), { timeout: 5000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "terminal.list" && m.cwd === "/srv/ubuntu" && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="terminal-tab"]')?.textContent).toBe("Side Terminal"), { timeout: 3000 });

    // Switching to the Hub tab makes the same mounted Shell Terminal re-list the Hub folder without a side.
    document.querySelector<HTMLElement>(`[data-tab-id="${LOCAL}"] [role="tab"]`)!.click();
    await settle();
    await frames();
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>('[data-testid="terminal-panel"]')?.dataset.side).toBe("local"), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "terminal.list" && m.cwd === "/p/local" && !("side" in m))).toBe(true), { timeout: 3000 });
    expect(asks().filter((m) => m.type === "terminal.list" && m.cwd === "/p/local").every((m) => !("side" in m))).toBe(true);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="terminal-tab"]')?.textContent).toBe("Local Terminal"), { timeout: 3000 });

    // Back to the Side tab: the Side's terminal and side requests again.
    document.querySelector<HTMLElement>(`[data-tab-id="${SIDE}"] [role="tab"]`)!.click();
    await settle();
    await frames();
    await vi.waitFor(() => expect(document.querySelector<HTMLElement>('[data-testid="terminal-panel"]')?.dataset.side).toBe("wsl:Ubuntu"), { timeout: 3000 });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="terminal-tab"]')?.textContent).toBe("Side Terminal"), { timeout: 3000 });
  });

  it("shows a clear error for an offline Side Shell Terminal, never falls back to the Hub, and re-lists and re-attaches after reconnect", async () => {
    replies["session.list"] = bySideList;
    let offline = false;
    replies["terminal.list"] = (m: { side?: string }) => {
      if (m.side === "wsl:Ubuntu") {
        if (offline) throw Object.assign(new Error("wsl:Ubuntu is not running. Start it in Settings › Sides."), { code: "side_not_ready" });
        return { terminals: [{ id: "st1", title: "Terminal 1", side: "wsl:Ubuntu" }] };
      }
      return { terminals: [] };
    };
    replies["terminal.attach"] = { buffer: "" };
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!.click();
    await settle();
    document.querySelector<HTMLElement>('[data-testid="side-terminal-toggle"]')!.click();
    await settle();
    await vi.waitFor(() => expect(asks().filter((m) => m.type === "terminal.attach" && m.side === "wsl:Ubuntu").length).toBeGreaterThan(0), { timeout: 5000 });
    const attachesBefore = asks().filter((m) => m.type === "terminal.attach" && m.side === "wsl:Ubuntu").length;
    const panel = () => document.querySelector<HTMLElement>('[data-testid="terminal-panel"]');

    // The Side goes offline (its explicit Side status signal refreshes side.list): the Shell Terminal asks that Side and shows its clear error.
    offline = true;
    replies["side.list"] = { sides: [localSide, { ...wslSide, state: "off" }] };
    sessionsChanged({ type: "sessions.changed", side: "local" });
    await frames();
    await vi.waitFor(() => expect(panel()?.querySelector("[role=alert]")?.textContent).toBe("wsl:Ubuntu is not running. Start it in Settings › Sides."), { timeout: 3000 });
    expect(asks().filter((m) => m.type === "terminal.list" && m.cwd === "/srv/ubuntu").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
    expect(asks().some((m) => m.type === "terminal.create" && !("side" in m))).toBe(false);

    // The Side reconnects: the Shell Terminal re-lists and re-attaches on that Side.
    offline = false;
    replies["side.list"] = { sides: [localSide, wslSide] };
    sessionsChanged({ type: "sessions.changed", side: "local" });
    await frames();
    await vi.waitFor(() => expect(panel()?.querySelector("[role=alert]")).toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().filter((m) => m.type === "terminal.attach" && m.side === "wsl:Ubuntu").length).toBeGreaterThan(attachesBefore), { timeout: 3000 });
    expect(asks().filter((m) => m.type === "terminal.list" && m.cwd === "/srv/ubuntu").every((m) => m.side === "wsl:Ubuntu")).toBe(true);
  });

  it("an addon pane in a Side session gets that session's side and cwd in its init context while addons stay Hub-level", async () => {
    replies["session.list"] = bySideList;
    replies["addons.list"] = { addons: [ADDON], picks: {} };
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect()?.textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="panel-toggle"]')!.click();
    await settle();
    const tab = () => document.querySelector<HTMLElement>('[data-testid="pane-addon:example:stats"]');
    await vi.waitFor(() => expect(tab()).not.toBeNull(), { timeout: 3000 });
    tab()!.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="addon-frame-example-pane"]')).not.toBeNull(), { timeout: 3000 });
    expect(asks().filter((m) => m.type === "addons.list").every((m) => !("side" in m))).toBe(true);
    const iframe = document.querySelector<HTMLIFrameElement>('[data-testid="addon-frame-example-pane"]')!;
    const posted: Record<string, unknown>[] = [];
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: { postMessage: (m: Record<string, unknown>) => posted.push(m) } });
    iframe.dispatchEvent(new Event("load"));
    await settle();
    expect(posted).toContainEqual(expect.objectContaining({ v: 1, type: "init", addon: "example", role: "pane", view: "stats", session: SIDE, side: "wsl:Ubuntu", cwd: "/srv/ubuntu" }));
  });

  it("keeps a removed Side's tab with its snapshot without switching Sides or requesting the removed Side", async () => {
    replies["session.list"] = bySideList;
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    page.unmount();
    document.body.innerHTML = "";
    replies["side.list"] = { sides: [localSide] };
    localStorage.setItem("agent-deck.sidebarSide", "local");
    location.hash = `#${SIDE}`;
    sent.length = 0;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tab-offline"]')).not.toBeNull(), { timeout: 3000 });
    expect(tabIds(page.el)).toEqual([SIDE]);
    expect(sideSelect().textContent?.trim()).toBe("Hub");
    expect(document.querySelector('[data-testid="tab-offline"]')!.getAttribute("data-side")).toBe("wsl:Ubuntu");
    expect(asks().some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(false);
    expect(JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}")[SIDE]).toMatchObject({ side: "wsl:Ubuntu", title: "Ubuntu work" });
  });

  it("keeps an offline Side tab with its side and title snapshot without switching Sides or rendering another Side's content", async () => {
    replies["session.list"] = bySideList;
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    expect(sideSelect().textContent?.trim()).toBe("WSL: Ubuntu");
    page.unmount();
    document.body.innerHTML = "";
    // Reload with the Side offline and the local selector remembered: the tab stays, selector falls back to this Hub, no Side request.
    replies["side.list"] = { sides: [localSide, { ...wslSide, state: "off" }] };
    replies["session.list"] = (m: { side?: string }) => (m.side ? { sessions: [sideRow], projects: ["/srv/ubuntu"] } : { sessions: [localRow], projects: ["/p/local"] });
    localStorage.setItem("agent-deck.sidebarSide", "local");
    location.hash = `#${SIDE}`;
    sent.length = 0;
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tab-offline"]')).not.toBeNull(), { timeout: 3000 });
    expect(tabIds(page.el)).toEqual([SIDE]);
    expect(sideSelect().textContent?.trim()).toBe("Hub");
    expect(document.querySelector('[data-testid="tab-offline"]')!.textContent).toContain("Ubuntu work");
    expect(document.querySelector('[data-testid="tab-offline"]')!.getAttribute("data-side")).toBe("wsl:Ubuntu");
    expect(document.querySelector('[data-testid="empty-main"]')).toBeNull();
    expect(localStorage.getItem("agent-deck.sidebarSide")).toBe("local");
    expect(JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}")[SIDE]).toMatchObject({ side: "wsl:Ubuntu", title: "Ubuntu work" });
    expect(asks().some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(false);
    expect(document.querySelector('[data-testid="side-panel"]')).toBeNull();
  });

  it("runs restart / close / rename / delete, external Resume and Missing-cwd Resume on the Side with explicit side and clear errors", async () => {
    const EXITED = "99999999-2222-3333-4444-555555555551";
    const EXT = "99999999-2222-3333-4444-555555555552";
    const CREATED = "99999999-2222-3333-4444-555555555553";
    const MISSING = "99999999-2222-3333-4444-555555555554";
    const mk = (id: string, title: string, extra: Partial<SessionListItem> = {}): SessionListItem => ({ ...TEST_CLI_FIELDS, id, cwd: "/srv/ubuntu", state: "running", terminalId: `tui:${id}`, title, lastActivity: 1, transcript: false, ...extra });
    const running = mk(SIDE, "Ubuntu work");
    const exited = mk(EXITED, "Exited side", { state: "exited", terminalId: `tui:${EXITED}` });
    const external = mk(EXT, "External side", { external: true, cli: "codex", cliSessionId: EXT, state: "exited", transcript: true, terminalId: undefined });
    const missing = mk(MISSING, "Missing side", { cwd: "/srv/ubuntu/.claude/worktrees/gone", state: "exited" });
    const sideList = {
      sessions: [running, exited, external, missing],
      projects: ["/srv/ubuntu"],
      worktrees: { "/srv/ubuntu": [{ path: "/srv/ubuntu", main: true, branch: "main" }, { path: "/srv/ubuntu/.claude/worktrees/wt", main: false, branch: "wt" }, { path: "/srv/ubuntu/.claude/worktrees/gone", main: false, missing: true }] },
    };
    replies["session.list"] = (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? sideList : { sessions: [], projects: [] });
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "", cols: 100, rows: 40 });
    replies["tui.restart"] = (m: { sessionId: string; cwd?: string }) => ({ session: { ...(sideList.sessions.find((x) => x.id === m.sessionId) ?? running), state: "running", ...(m.cwd && { cwd: m.cwd }) }, resumed: true });
    replies["tui.create"] = (m: { cwd: string; name: string }) => ({ session: { ...running, id: CREATED, cwd: m.cwd, title: m.name, terminalId: `tui:${CREATED}` } });
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-testid="sidebar"] [data-session-id="${id}"]`);
    const menuOpen = async (title: string) => {
      const trigger = document.querySelector<HTMLElement>(`[data-testid="session-menu"][aria-label="Actions for ${title}"]`)!;
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      await settle(0);
      await settle(0);
    };
    location.hash = "";
    page = renderApp();
    await settle();
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(row(SIDE)).not.toBeNull(), { timeout: 3000 });

    await menuOpen("Ubuntu work");
    document.querySelector<HTMLElement>('[data-testid="action-close-session"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.close", sessionId: SIDE, side: "wsl:Ubuntu" }));

    await menuOpen("Ubuntu work");
    document.querySelector<HTMLElement>('[data-testid="action-rename"]')!.click();
    flushSync();
    await settle(0);
    const field = document.querySelector<HTMLInputElement>('[data-testid="rename-input"]')!;
    field.value = "Renamed on Side";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.rename", sessionId: SIDE, name: "Renamed on Side", side: "wsl:Ubuntu" }));

    await menuOpen("Renamed on Side");
    document.querySelector<HTMLElement>('[data-testid="action-delete"]')!.click();
    flushSync();
    await settle(0);
    document.querySelector<HTMLElement>('[data-testid="delete-confirm"]')!.click();
    flushSync();
    await settle(0);
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.delete", sessionId: SIDE, side: "wsl:Ubuntu" }));

    // Exited TUI Session restart on its Side.
    row(EXITED)!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: EXITED, side: "wsl:Ubuntu" }));

    // External conversation Resume/Continue on its Side.
    row(EXT)!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks().filter((m) => m.type === "tui.create")).toEqual([expect.objectContaining({ type: "tui.create", cwd: "/srv/ubuntu", side: "wsl:Ubuntu", cli: "codex", resumeSessionId: EXT })]);

    // Missing-cwd Session: the picker lists the Side's own Projects / worktrees and sends tui.restart with the chosen cwd.
    document.querySelector<HTMLElement>('[data-testid="sidebar-search-toggle"]')!.click();
    await settle(0);
    const search = document.querySelector<HTMLInputElement>('[data-testid="session-search"]')!;
    search.value = "@status=missing ";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    await settle(0);
    await vi.waitFor(() => expect(row(MISSING)).not.toBeNull(), { timeout: 3000 });
    row(MISSING)!.click();
    flushSync();
    await settle();
    await settle();
    expect(document.querySelector('[data-testid="directory-picker"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="directory-picker-option"][data-path="/srv/ubuntu/.claude/worktrees/wt"]')).not.toBeNull();
    document.querySelector<HTMLElement>('[data-testid="directory-picker-option"][data-path="/srv/ubuntu/.claude/worktrees/wt"]')!.click();
    flushSync();
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: MISSING, cwd: "/srv/ubuntu/.claude/worktrees/wt", side: "wsl:Ubuntu" }));

    // A Side error code shows the clear user-facing message.
    document.querySelector<HTMLElement>('[data-testid="sidebar-search-close"]')?.click();
    await settle(0);
    if (sideSelect().textContent?.trim() !== "WSL: Ubuntu") await chooseSide("wsl:Ubuntu");
    replies["tui.restart"] = () => Promise.reject(Object.assign(new Error("raw busy detail"), { code: "session_running" }));
    await vi.waitFor(() => expect(row(EXITED)).not.toBeNull(), { timeout: 3000 });
    row(EXITED)!.click();
    flushSync();
    await settle();
    await settle();
    expect(page.el.textContent).toContain("That conversation is running in a terminal or another CLI; exit it first");
  });

  it("shows an offline / reconnect overlay for a Side tab with a cached row, offers Retry, and re-fetches and re-attaches when the Side returns", async () => {
    replies["session.list"] = bySideList;
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "", cols: 100, rows: 40 });
    location.hash = `#${SIDE}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(asks().some((m) => m.type === "tui.attach" && m.sessionId === SIDE)).toBe(true), { timeout: 3000 });
    expect(document.querySelector('[data-testid="tab-offline"]')).toBeNull();

    // Offline: the cached row is not rendered as an operable session; the tab shows the overlay and asks no Side list.
    replies["side.list"] = { sides: [localSide, { ...wslSide, state: "reconnecting" }] };
    sent.length = 0;
    sessionsChanged({ type: "sessions.changed", side: "local" });
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tab-offline"]')).not.toBeNull(), { timeout: 3000 });
    expect(document.querySelector('[data-testid="tab-offline"]')!.getAttribute("data-side")).toBe("wsl:Ubuntu");
    expect(document.querySelector('[data-testid="tab-offline"]')!.textContent).toContain("Ubuntu work");
    expect(document.querySelector('[data-testid="tab-offline"]')!.textContent).toContain("Reconnecting");
    expect(document.querySelector('[data-testid="tui-session-header"]')).toBeNull();
    expect(asks().some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(false);

    // An off Side offers Retry (side.start).
    replies["side.list"] = { sides: [localSide, { ...wslSide, state: "off" }] };
    sessionsChanged({ type: "sessions.changed", side: "local" });
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tab-offline-retry"]')).not.toBeNull(), { timeout: 3000 });
    sent.length = 0;
    document.querySelector<HTMLButtonElement>('[data-testid="tab-offline-retry"]')!.click();
    await settle();
    expect(sent).toContainEqual(expect.objectContaining({ type: "side.start", side: "wsl:Ubuntu" }));

    // The Side returns: its list is fetched again (new title) and the session attaches again.
    const updated = { ...sideRow, title: "Ubuntu work v2" };
    replies["session.list"] = (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? { sessions: [updated], projects: ["/srv/ubuntu"] } : { sessions: [localRow], projects: ["/p/local"] });
    replies["side.list"] = { sides: [localSide, wslSide] };
    sent.length = 0;
    sessionsChanged({ type: "sessions.changed", side: "local" });
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tab-offline"]')).toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(asks().some((m) => m.type === "tui.attach" && m.sessionId === SIDE)).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-session-name"]')?.textContent).toContain("Ubuntu work v2"), { timeout: 3000 });
  });

  it("resolves a Side project's CLI override as the new-session default on that Side", async () => {
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = bySideList;
    replies["settings.get"] = { settings: { sessions: { defaultCli: "claude" }, projects: { overrides: { "wsl:Ubuntu": { "/srv/ubuntu": { cli: "codex" } } } }, labels: { projects: {}, sides: {} } } };
    replies["tui.create"] = (m: { cwd: string; name: string; side?: string }) => ({ session: { ...sideRow, id: "99999999-2222-3333-4444-555555555559", cwd: m.cwd, title: m.name, terminalId: "tui:99999999-2222-3333-4444-555555555559" } });
    location.hash = "";
    page = renderApp();
    await settle();
    await chooseSide("wsl:Ubuntu");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="sidebar"] [data-session-id="' + SIDE + '"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tab-new"]')!.click();
    flushSync();
    await settle();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-launch-cli"]')?.textContent).toContain("Codex"), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tui-launch-start"]')!.click();
    flushSync();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/srv/ubuntu", side: "wsl:Ubuntu", cli: "codex" }));
  });

  it("a notification new-window deep link with ?side keeps an offline Side tab identity without requesting that Side", async () => {
    replies["side.list"] = { sides: [localSide, { ...wslSide, state: "off" }] };
    replies["session.list"] = (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? { sessions: [sideRow], projects: ["/srv/ubuntu"] } : { sessions: [localRow], projects: ["/p/local"] });
    history.replaceState(null, "", "/?side=wsl%3AUbuntu#%s".replace("%s", SIDE));
    sent.length = 0;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tab-offline"]')).not.toBeNull(), { timeout: 3000 });
    expect(document.querySelector('[data-testid="tab-offline"]')!.getAttribute("data-side")).toBe("wsl:Ubuntu");
    expect(tabIds(page.el)).toEqual([SIDE]);
    expect(sideSelect().textContent?.trim()).toBe("Hub");
    expect(location.search).toBe("");
    expect(JSON.parse(localStorage.getItem("agent-deck.tab-meta") ?? "{}")[SIDE]).toMatchObject({ side: "wsl:Ubuntu" });
    expect(asks().some((m) => m.type === "session.list" && m.side === "wsl:Ubuntu")).toBe(false);
    expect(localStorage.getItem("agent-deck.sidebarSide") ?? "local").toBe("local");
  });

  it("resumes a Missing-cwd Side session from its active tab while the sidebar selector is local", async () => {
    const MISSING = "99999999-2222-3333-4444-555555555560";
    const WT = "/srv/ubuntu/.claude/worktrees/wt";
    const missing = { ...TEST_CLI_FIELDS, id: MISSING, cwd: "/srv/ubuntu/.claude/worktrees/gone", state: "exited" as const, terminalId: `tui:${MISSING}`, title: "Missing side", lastActivity: 1, transcript: false };
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = (m: { side?: string }) =>
      m.side === "wsl:Ubuntu"
        ? { sessions: [missing], projects: ["/srv/ubuntu"], worktrees: { "/srv/ubuntu": [{ path: "/srv/ubuntu", main: true, branch: "main" }, { path: WT, main: false, branch: "wt" }, { path: missing.cwd, main: false, missing: true }] } }
        : { sessions: [localRow], projects: ["/p/local"] };
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" });
    replies["tui.restart"] = (m: { cwd?: string }) => ({ session: { ...missing, cwd: m.cwd ?? missing.cwd, state: "running" }, resumed: true });
    location.hash = `#${MISSING}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect().textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    await chooseSide("local");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-resume"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tui-resume"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(document.querySelector('[data-testid="directory-picker"]')).not.toBeNull();
    const opt = document.querySelector<HTMLElement>(`[data-testid="directory-picker-option"][data-path="${WT}"]`);
    expect(opt).not.toBeNull();
    opt!.click();
    flushSync();
    document.querySelector<HTMLElement>('[data-testid="directory-picker-confirm"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.restart", sessionId: MISSING, cwd: WT, side: "wsl:Ubuntu" }));
  });

  it("continues an External Side conversation from its active tab while the sidebar selector is local", async () => {
    const EXT = "99999999-2222-3333-4444-555555555561";
    const CREATED = "99999999-2222-3333-4444-555555555562";
    const external = { ...TEST_CLI_FIELDS, id: EXT, cwd: "/srv/ubuntu", state: "exited" as const, cli: "codex", cliSessionId: EXT, external: true, transcript: true, terminalId: undefined, title: "External side", lastActivity: 1 };
    replies["side.list"] = { sides: [localSide, wslSide] };
    replies["session.list"] = (m: { side?: string }) => (m.side === "wsl:Ubuntu" ? { sessions: [external], projects: ["/srv/ubuntu"] } : { sessions: [localRow], projects: ["/p/local"] });
    replies["tui.attach"] = (m: { sessionId: string }) => ({ sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: "" });
    replies["tui.create"] = (m: { cwd: string; name: string }) => ({ session: { ...sideRow, id: CREATED, cwd: m.cwd, title: m.name, terminalId: `tui:${CREATED}` } });
    location.hash = `#${EXT}`;
    page = renderApp();
    await frames();
    await vi.waitFor(() => expect(sideSelect().textContent?.trim()).toBe("WSL: Ubuntu"), { timeout: 3000 });
    await chooseSide("local");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="tui-continue"]')).not.toBeNull(), { timeout: 3000 });
    document.querySelector<HTMLElement>('[data-testid="tui-continue"]')!.click();
    flushSync();
    await settle();
    await settle();
    expect(asks()).toContainEqual(expect.objectContaining({ type: "tui.create", cwd: "/srv/ubuntu", side: "wsl:Ubuntu", cli: "codex", resumeSessionId: EXT }));
  });
});
