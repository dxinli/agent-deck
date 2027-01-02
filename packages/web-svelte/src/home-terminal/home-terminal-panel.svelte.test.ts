// @module-tag user-visible
import { MAX_TERMINAL_INPUT_BYTES, type MachineInfoResult, type TerminalInfo } from "@agent-deck/protocol";
import type { MachineTerminalMessage } from "@web/client.ts";
import { afterEach, expect, it, vi } from "vitest";
import { q, render, settle } from "@/git/dialogs-test-utils.svelte";
import type { Client } from "./home-terminal.types.ts";
import HomeTerminalPanel from "./home-terminal-panel.svelte";
import { dispatchMachineTerminal } from "./machine-terminal-events.svelte.ts";

// jsdom has no xterm: stub the terminal (the real TerminalView still mounts and drives attach/detach) and the fit addon.
type FakeTerm = {
  data?: (d: string) => void;
  resize?: (s: { cols: number; rows: number }) => void;
  writes: string[];
  coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
};
const xterm = vi.hoisted(() => ({
  all: [] as FakeTerm[],
  onWrite: undefined as ((t: FakeTerm, d: string) => void) | undefined,
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    element?: HTMLElement;
    textarea?: HTMLTextAreaElement;
    state: FakeTerm;
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options };
      this.state = { writes: [], coreService: { triggerDataEvent: () => {} } };
      this.state.coreService = { triggerDataEvent: (data) => this.state.data?.(data) };
      xterm.all.push(this.state);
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
      this.state.writes.push(String(d));
      xterm.onWrite?.(this.state, String(d));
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
    onData(f: (d: string) => void) { this.state.data = f; }
    onResize(f: (s: { cols: number; rows: number }) => void) { this.state.resize = f; }
    get _core() {
      return { coreService: this.state.coreService };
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

// jsdom has no layout: the terminal box is on screen (100x100) unless it or an ancestor is display:none.
Object.defineProperty(HTMLElement.prototype, "offsetParent", {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest(".hidden") ? null : document.body;
  },
});
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 100 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 100 });
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

type Request = {
  type: string;
  side?: string;
  terminalId?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  data?: string;
};

type SideSeed = {
  home: string;
  /** The Side's shared `home` Shell Terminal group before the page opens. */
  terminals?: TerminalInfo[];
  /** The scrollback replayed on machine.terminal.attach (default empty). */
  buffer?: string;
  /** Set: machine.info answers terminalUsable:false with this reason. */
  reason?: MachineInfoResult["reason"];
};

/** Minimal fake daemon behind the client: per-Side HOME Terminal groups + machine.info policy. No terminal.* exists. */
function fakeDaemon(seeds: Record<string, SideSeed>) {
  type Group = { home: string; terminals: TerminalInfo[]; buffer: string; reason?: MachineInfoResult["reason"]; created: number };
  const groups = new Map<string, Group>();
  for (const [side, seed] of Object.entries(seeds)) {
    groups.set(side, { home: seed.home, terminals: [...(seed.terminals ?? [])], buffer: seed.buffer ?? "", reason: seed.reason, created: 0 });
  }
  const requests: Request[] = [];
  const failOnce = new Map<string, string>();
  const listeners = new Set<(m: MachineTerminalMessage) => void>();
  const inputWaiters: (() => void)[] = [];
  let inputGated = false;
  const group = (side: string | undefined): Group => {
    const g = side ? groups.get(side) : undefined;
    if (!g) throw Object.assign(new Error(`unknown side ${side}`), { code: "unknown_side" });
    return g;
  };
  const request = vi.fn(async (m: Request): Promise<unknown> => {
    requests.push(m);
    const failure = failOnce.get(m.type);
    if (failure) {
      failOnce.delete(m.type);
      throw Object.assign(new Error(failure), { code: failure });
    }
    if (m.type === "machine.info") {
      const g = group(m.side);
      const usable = !g.reason;
      return {
        side: m.side!,
        platform: g.reason === "windows_unsupported" ? "win32" : "linux",
        home: g.home,
        roots: [g.home],
        wholeMachine: true,
        homeUsable: usable,
        terminalUsable: usable,
        ...(g.reason ? { reason: g.reason } : {}),
        syntheticRoots: false,
      } satisfies MachineInfoResult;
    }
    if (m.type === "machine.terminal.list") return { terminals: group(m.side).terminals.map(({ id, title }) => ({ id, title })) };
    if (m.type === "machine.terminal.create") {
      const g = group(m.side);
      const n = ++g.created;
      const terminal: TerminalInfo = { id: `${m.side}-c${n}`, title: `Terminal ${n}` };
      g.terminals.push(terminal);
      return { terminal };
    }
    if (m.type === "machine.terminal.attach") {
      return { buffer: group(m.side).buffer, cols: 80, rows: 24 };
    }
    if (m.type === "machine.terminal.close") {
      const g = group(m.side);
      const i = g.terminals.findIndex((t) => t.id === m.terminalId);
      if (i >= 0) g.terminals.splice(i, 1);
      return {};
    }
    if (m.type === "machine.terminal.detach" || m.type === "machine.terminal.resize") {
      group(m.side);
      return {};
    }
    if (m.type === "machine.terminal.input") {
      group(m.side);
      if (inputGated) await new Promise<void>((resolve) => inputWaiters.push(resolve));
      return {};
    }
    throw new Error(`unexpected request ${m.type}`);
  });
  const client = {
    request,
    onMachineTerminal: (listener: (m: MachineTerminalMessage) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as unknown as Client;
  return {
    client,
    requests,
    failNext: (type: string, code: string) => failOnce.set(type, code),
    emit: (m: MachineTerminalMessage) => {
      for (const listener of [...listeners]) listener(m);
    },
    gateInput: (on: boolean) => void (inputGated = on),
    releaseInput: () => void inputWaiters.shift()?.(),
    group,
  };
}

let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  xterm.all = [];
  xterm.onWrite = undefined;
});

const tabs = () => [...document.querySelectorAll<HTMLElement>('[data-testid="home-terminal-tab"]')];
const tabTitles = () => tabs().map((t) => t.textContent);
const selectedTab = () => tabs().find((t) => t.getAttribute("aria-selected") === "true")?.textContent;
const count = (daemon: ReturnType<typeof fakeDaemon>, type: string) => daemon.requests.filter((m) => m.type === type).length;

it("a restored page stays idle until active; the first open calls machine.info then machine.terminal.list and creates only an empty group's shell without cwd", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: false });
  await settle();

  // A restored/hidden page starts nothing: no machine.info, no list, no shell.
  expect(daemon.requests).toEqual([]);
  expect(q("home-terminal-loading")).not.toBeNull();

  view.props.active = true;
  await settle();

  expect(daemon.requests.slice(0, 3).map((m) => m.type)).toEqual(["machine.info", "machine.terminal.list", "machine.terminal.create"]);
  expect(daemon.requests.slice(0, 3).map((m) => m.side)).toEqual(["a", "a", "a"]);
  // The daemon starts the shell in the Side's HOME: the page never passes cwd.
  expect(daemon.requests[2]).not.toHaveProperty("cwd");
  expect(daemon.requests[2]).toEqual(expect.objectContaining({ type: "machine.terminal.create", side: "a", cols: 80, rows: 24 }));
  expect(tabTitles()).toEqual(["Terminal 1"]);
});

it("an existing home group is listed and attached without creating another shell", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Alpha shell" }] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  expect(daemon.requests.slice(0, 2).map((m) => m.type)).toEqual(["machine.info", "machine.terminal.list"]);
  expect(count(daemon, "machine.terminal.create")).toBe(0);
  expect(tabTitles()).toEqual(["Alpha shell"]);
  expect(daemon.requests.find((m) => m.type === "machine.terminal.attach")).toEqual(expect.objectContaining({ side: "a", terminalId: "a-t1" }));
});

it("creates a second shell, switches tabs, and shows the empty state with New terminal after the last shell exits", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();
  expect(tabTitles()).toEqual(["Terminal 1"]);

  q<HTMLButtonElement>("home-terminal-new")!.click();
  await settle();
  expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
  expect(selectedTab()).toBe("Terminal 2");
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.create").at(-1)).toEqual(expect.objectContaining({ side: "a", cols: 80, rows: 24 }));
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.create").at(-1)).not.toHaveProperty("cwd");

  // Switching tabs selects the clicked shell and attaches to it.
  tabs()[0]!.click();
  await settle();
  expect(selectedTab()).toBe("Terminal 1");
  expect(daemon.requests.find((m) => m.type === "machine.terminal.attach" && m.terminalId === "a-c1")).toEqual(expect.objectContaining({ side: "a" }));

  // The daemon ends one shell: the other stays.
  daemon.emit({ type: "machine.terminal.exit", terminalId: "a-c1", exitCode: 0 });
  await settle();
  expect(tabTitles()).toEqual(["Terminal 2"]);
  expect(q("home-terminal-empty")).toBeNull();

  // The last shell exits: the empty state stays with New terminal, and no shell is started automatically.
  const creates = count(daemon, "machine.terminal.create");
  daemon.emit({ type: "machine.terminal.exit", terminalId: "a-c2", exitCode: 0 });
  await settle();
  expect(tabTitles()).toEqual([]);
  expect(q("home-terminal-empty")).not.toBeNull();
  expect(count(daemon, "machine.terminal.create")).toBe(creates);
  const emptyNew = q<HTMLButtonElement>("home-terminal-empty-new");
  expect(emptyNew?.textContent).toBe("New terminal");

  // New terminal from the empty state starts a shell in this Side's HOME group again.
  emptyNew!.click();
  await settle();
  expect(tabTitles()).toEqual(["Terminal 3"]);
  expect(q("home-terminal-empty")).toBeNull();
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.create").at(-1)).toEqual(expect.objectContaining({ side: "a" }));
});

it("deactivating and unmounting detach the shell but never close it", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();
  expect(count(daemon, "machine.terminal.attach")).toBe(1);
  expect(count(daemon, "machine.terminal.detach")).toBe(0);

  // Leaving the page unmounts the view and releases only this browser's attachment.
  view.props.active = false;
  await settle();
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.detach")).toEqual([expect.objectContaining({ side: "a", terminalId: "a-t1" })]);
  expect(count(daemon, "machine.terminal.close")).toBe(0);

  // Re-entering re-attaches to the same shared shell; it is never re-created.
  view.props.active = true;
  await settle();
  expect(count(daemon, "machine.terminal.attach")).toBe(2);
  expect(count(daemon, "machine.terminal.create")).toBe(0);

  // Unmounting the page also only detaches.
  view.unmount();
  view = undefined;
  expect(count(daemon, "machine.terminal.detach")).toBe(2);
  expect(count(daemon, "machine.terminal.close")).toBe(0);
});

it("re-entering the page replays scrollback without answering old terminal queries into the shell; live replies still go out", { tags: ["regression"] }, async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }], buffer: "old\x1b[6n" } });
  const cpr = "\x1b[1;1R";
  // What xterm does while parsing the replayed output's DSR query: send an automatic answer.
  xterm.onWrite = (t) => t.coreService.triggerDataEvent(cpr, false);
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.input")).toEqual([]);

  // Switching to a session unmounts the page's terminal and coming back replays the whole buffer again.
  view.props.active = false;
  await settle();
  view.props.active = true;
  await settle();
  expect(count(daemon, "machine.terminal.attach")).toBe(2);
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.input")).toEqual([]);

  // A live query after the replay is answered as before.
  xterm.onWrite = (t, d) => d === "live" && t.coreService.triggerDataEvent(cpr, false);
  daemon.emit({ type: "machine.terminal.output", terminalId: "a-t1", data: "live" });
  await settle();
  expect(daemon.requests).toContainEqual(expect.objectContaining({ type: "machine.terminal.input", terminalId: "a-t1", data: cpr }));
});

it("uses the real connection status: while reconnecting it drops input/resize and attaches nothing; reconnect attaches and sends input once", { tags: ["regression"] }, async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true, status: "reconnecting" });
  await settle();
  expect(count(daemon, "machine.terminal.attach")).toBe(0);
  const t = xterm.all[0]!;
  t.data!("typed-offline");
  t.resize?.({ cols: 100, rows: 30 });
  await settle();
  expect(count(daemon, "machine.terminal.input")).toBe(0);
  expect(count(daemon, "machine.terminal.resize")).toBe(0);

  view.props.status = "connected";
  await settle();
  expect(count(daemon, "machine.terminal.attach")).toBe(1);
  expect(count(daemon, "machine.terminal.input")).toBe(0);
  t.data!("online");
  await settle();
  expect(daemon.requests.filter((m) => m.type === "machine.terminal.input")).toEqual([expect.objectContaining({ side: "a", terminalId: "a-t1", data: "online" })]);
});

it("sends a multi-part HOME paste strictly in order, one request at a time, stopping on the first failure", { tags: ["regression"] }, async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();
  const t = xterm.all[0]!;
  const inputs = () => daemon.requests.filter((m) => m.type === "machine.terminal.input").map((m) => m.data ?? "");
  const big = "a".repeat(Math.floor(MAX_TERMINAL_INPUT_BYTES / 3) - 1) + "😀" + "é".repeat(70_000);
  daemon.gateInput(true);
  t.data!(big);
  await settle();
  expect(inputs()).toHaveLength(1);
  for (let i = 0; i < 10; i++) {
    daemon.releaseInput();
    await settle();
  }
  expect(inputs().length).toBeGreaterThan(1);
  expect(inputs().join("")).toBe(big);
  for (const p of inputs()) expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(MAX_TERMINAL_INPUT_BYTES);

  // The first failing part stops the rest of the batch.
  daemon.gateInput(false);
  daemon.failNext("machine.terminal.input", "input_backlog");
  const before = inputs().length;
  t.data!(big);
  await settle();
  expect(inputs().length).toBe(before + 1);
});

it("throttles HOME Terminal resize to the last size in a 50 ms window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }] } });
    view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
    // Under fake timers dialogs-test-utils' settle() would wait on a faked setTimeout; flush microtasks with advanceTimersByTimeAsync(0).
    await vi.advanceTimersByTimeAsync(0);
    // Drain the attach size's own window.
    await vi.advanceTimersByTimeAsync(50);
    const before = count(daemon, "machine.terminal.resize");
    const t = xterm.all[0]!;
    t.resize?.({ cols: 100, rows: 30 });
    t.resize?.({ cols: 110, rows: 32 });
    t.resize?.({ cols: 120, rows: 34 });
    await vi.advanceTimersByTimeAsync(0);
    expect(count(daemon, "machine.terminal.resize")).toBe(before);
    await vi.advanceTimersByTimeAsync(50);
    const resizes = daemon.requests.filter((m) => m.type === "machine.terminal.resize");
    expect(resizes).toHaveLength(before + 1);
    expect(resizes.at(-1)).toEqual(expect.objectContaining({ side: "a", terminalId: "a-t1", cols: 120, rows: 34 }));
  } finally {
    vi.useRealTimers();
  }
});

it("delivers each machine.terminal.output to the terminal exactly once even when the legacy bus also fans it out", { tags: ["regression"] }, async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();
  const frame = { type: "machine.terminal.output", terminalId: "a-t1", data: "hello" } as const;
  daemon.emit(frame);
  // A distinct object on the legacy bus path must not reach the same callback a second time.
  dispatchMachineTerminal({ ...frame });
  await settle();
  expect(xterm.all[0]!.writes.filter((w) => w === "hello")).toEqual(["hello"]);
});

it("explicitly closing a shell in the page calls machine.terminal.close and does not detach that shell", async () => {
  const daemon = fakeDaemon({
    a: {
      home: "/home/alice",
      terminals: [
        { id: "a-t1", title: "Terminal 1" },
        { id: "a-t2", title: "Terminal 2" },
      ],
    },
  });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();
  expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);

  q<HTMLButtonElement>("home-terminal-close")!.click();
  await settle();

  expect(daemon.requests.filter((m) => m.type === "machine.terminal.close")).toEqual([expect.objectContaining({ side: "a", terminalId: "a-t1" })]);
  // The closed shell is gone on purpose: unmounting its view sends no detach.
  expect(daemon.requests.some((m) => m.type === "machine.terminal.detach" && m.terminalId === "a-t1")).toBe(false);
  expect(tabTitles()).toEqual(["Terminal 2"]);
  // The other shell stays alive: the page never closed it.
  expect(count(daemon, "machine.terminal.close")).toBe(1);
});

it.each([
  ["home_outside_roots", "HOME is outside the allowed folders."],
  ["no_home", "This Side has no HOME directory."],
  ["windows_unsupported", "The HOME Terminal is not supported on Windows."],
] as const)("shows the unavailable state with the localized %s reason and retries machine.info", async (reason, text) => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [], reason } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  expect(q("home-terminal-unavailable")).not.toBeNull();
  expect(q("home-terminal-reason")?.textContent).toBe(text);
  expect(q("home-terminal-reason")?.textContent).not.toContain(reason);
  expect(q("home-terminal-retry")).not.toBeNull();
  expect(count(daemon, "machine.terminal.list")).toBe(0);
  expect(count(daemon, "machine.terminal.create")).toBe(0);

  // Retry asks machine.info again; once the Side is usable the page lists and starts the first shell.
  daemon.group("a").reason = undefined;
  q<HTMLButtonElement>("home-terminal-retry")!.click();
  await settle();
  expect(count(daemon, "machine.info")).toBe(2);
  expect(q("home-terminal-unavailable")).toBeNull();
  expect(tabTitles()).toEqual(["Terminal 1"]);
});

it("shows an error state when machine.terminal.list fails and recovers on retry", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [] } });
  daemon.failNext("machine.terminal.list", "disconnected");
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  expect(q("home-terminal-unavailable")).not.toBeNull();
  expect(q("home-terminal-reason")?.textContent).toBe("Disconnected from the daemon.");
  expect(q("home-terminal-retry")).not.toBeNull();
  expect(count(daemon, "machine.terminal.create")).toBe(0);

  q<HTMLButtonElement>("home-terminal-retry")!.click();
  await settle();
  expect(count(daemon, "machine.info")).toBe(2);
  expect(q("home-terminal-unavailable")).toBeNull();
  expect(tabTitles()).toEqual(["Terminal 1"]);
});

it("shows an error state when machine.terminal.create fails and recovers on retry", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [] } });
  daemon.failNext("machine.terminal.create", "spawn_failed");
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  expect(q("home-terminal-unavailable")).not.toBeNull();
  expect(q("home-terminal-reason")?.textContent).toBe("Could not start the shell.");
  expect(q("home-terminal-retry")).not.toBeNull();

  q<HTMLButtonElement>("home-terminal-retry")!.click();
  await settle();
  expect(count(daemon, "machine.info")).toBe(2);
  expect(q("home-terminal-unavailable")).toBeNull();
  expect(tabTitles()).toEqual(["Terminal 1"]);
});

it("shows an error state when machine.terminal.attach fails and recovers on retry", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Terminal 1" }] } });
  daemon.failNext("machine.terminal.attach", "unknown_terminal");
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  expect(count(daemon, "machine.terminal.attach")).toBe(1);
  expect(q("home-terminal-unavailable")).not.toBeNull();
  expect(q("home-terminal-reason")?.textContent).toBe("That terminal is gone.");

  q<HTMLButtonElement>("home-terminal-retry")!.click();
  await settle();
  expect(count(daemon, "machine.terminal.attach")).toBe(2);
  expect(q("home-terminal-unavailable")).toBeNull();
  expect(tabTitles()).toEqual(["Terminal 1"]);
});

it("renders no per-region Side selector or static Side label; the page header owns Side selection", async () => {
  const daemon = fakeDaemon({ a: { home: "/home/alice", terminals: [] }, b: { home: "/home/bob", terminals: [] } });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  expect(q("home-terminal-side-select")).toBeNull();
  expect(q("home-terminal-side")).toBeNull();
  expect(daemon.requests.every((m) => m.side === "a")).toBe(true);
});

it("lists only this Side's home group and sends the explicit side on every request", async () => {
  const daemon = fakeDaemon({
    a: { home: "/home/alice", terminals: [{ id: "a-t1", title: "Alpha shell" }] },
    b: { home: "/home/bob", terminals: [{ id: "b-t1", title: "Beta shell" }] },
  });
  view = render(HomeTerminalPanel, { side: "a", client: daemon.client, active: true });
  await settle();

  // Only what machine.terminal.list returned for side a's `home` group is shown; Beta's shell is never listed.
  expect(tabTitles()).toEqual(["Alpha shell"]);
  expect(daemon.requests.some((m) => m.terminalId === "b-t1")).toBe(false);
  expect(daemon.requests.filter((m) => m.type.startsWith("terminal."))).toEqual([]);
  expect(daemon.requests.every((m) => m.side === "a")).toBe(true);
  expect(daemon.requests.find((m) => m.type === "machine.terminal.list")).toEqual(expect.objectContaining({ side: "a" }));
  expect(daemon.requests.find((m) => m.type === "machine.terminal.attach")).toEqual(expect.objectContaining({ side: "a", terminalId: "a-t1" }));

  // Another Side's exit frame does not touch this page.
  daemon.emit({ type: "machine.terminal.exit", terminalId: "b-t1", exitCode: 0 });
  await settle();
  expect(tabTitles()).toEqual(["Alpha shell"]);

  // Creating another shell in this page still names this page's Side explicitly.
  q<HTMLButtonElement>("home-terminal-new")!.click();
  await settle();
  expect(tabTitles()).toEqual(["Alpha shell", "Terminal 1"]);
  expect(daemon.requests.every((m) => m.side === "a")).toBe(true);
  expect(count(daemon, "machine.terminal.create")).toBe(1);
});
