// @module-tag user-visible
// A Side TUI Session in the whole shell (ADR-0046): selecting the Side and opening its session attaches through the Hub
// route, types/resizes with the tui:<sessionId> terminal id and receives the Side's streaming output and geometry.
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, SideInfo } from "@agent-deck/protocol";
import { TEST_CLI_FIELDS } from "@web/test-fixtures.ts";
import { clearDrafts } from "@web/drafts.ts";
import { emitTerminal, replies, renderApp, resetFakeDaemon, sent, settle } from "./app-test-utils.svelte.ts";

const xterm = vi.hoisted(() => ({
  all: [] as { writes: Uint8Array[]; resizes: { cols: number; rows: number }[]; data?: (d: string) => void; resize?: (s: { cols: number; rows: number }) => void }[],
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    t = {
      writes: [] as Uint8Array[],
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

const SIDE = "88888888-2222-3333-4444-555555555555";
const localSide: SideInfo = { id: "local", label: "Linux", state: "ready", hostname: "hubbox" };
const wslSide: SideInfo = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready" };
const sideRow: SessionListItem = { ...TEST_CLI_FIELDS, id: SIDE, cwd: "/srv/ubuntu", state: "running", terminalId: `tui:${SIDE}`, title: "Ubuntu work", lastActivity: 1, transcript: false };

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
  location.hash = "";
  document.body.innerHTML = "";
});

describe("Side TUI session in the shell", () => {
  it("opens a Side session from its sidebar list, attaches, sends input/size and renders live output and geometry", async () => {
    location.hash = "";
    page = renderApp();
    await settle();
    const select = () => document.querySelector<HTMLSelectElement>('[data-testid="sidebar-side-select"]')!;
    select().value = "wsl:Ubuntu";
    select().dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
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
  });
});
