// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createRoot, h, settle } from "@/lib/test-root.svelte.ts";
import { MAX_TERMINAL_INPUT_BYTES, omittedImage, type ServerMessage, type SessionInfo } from "@agent-deck/protocol";
import { TEST_CAPABILITIES, TEST_CLI_FIELDS, TEST_GAP_CAPABILITIES } from "@web/test-fixtures.ts";
import type { SessionAction } from "@web/session-action.ts";
import SessionPaneTui from "./session-pane-tui.svelte";

// The TUI pane's wire path (the shared xterm view with the TUI callbacks): attach on mount and every reconnect,
// reset then replay the base64 snapshot, live frames decoded, input through terminal.input with the tui: id,
// resize only while active, detach on unmount.

const xterm = vi.hoisted(() => ({ all: [] as FakeTerm[], onWrite: undefined as ((t: FakeTerm, d: string) => void) | undefined }));
type FakeTerm = {
  written: string[];
  resets: number;
  cols: number;
  rows: number;
  selection: string;
  viewportY: number;
  mouse: string;
  pasted: string[];
  onSel?: () => void;
  onScroll?: () => void;
  data?: (d: string) => void;
  resize?: (s: { cols: number; rows: number }) => void;
  key?: (e: KeyboardEvent) => boolean;
  disposed: boolean;
  parent?: HTMLElement;
  textarea?: HTMLTextAreaElement;
  bufferType?: "normal" | "alternate";
  focused: number;
  fontSets: string[];
  options?: { fontFamily?: string };
  cursorX: number;
  cursorY: number;
  baseY: number;
  lines: number;
  selectCalls: { column: number; row: number; length: number }[];
  selStart?: { x: number; y: number };
  selLength: number;
  cleared: number;
  scrolled: number[];
  osc: Map<number, (data: string) => boolean | Promise<boolean>>;
  csi: Map<string, (params: (number | number[])[]) => boolean>;
  cellAt?: (x: number, y: number) => { width: number; chars: string } | undefined;
  lineText?: (y: number) => string;
  onRender?: () => void;
  paused: boolean;
  resumed: number;
  refreshed: number;
  resized: { cols: number; rows: number }[];
  ops: string[];
  coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
};
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    t: FakeTerm = { written: [], resets: 0, cols: 80, rows: 24, selection: "", viewportY: 0, mouse: "none", pasted: [], disposed: false, focused: 0, fontSets: [], cursorX: 2, cursorY: 1, baseY: 0, lines: 24, selectCalls: [], selLength: 0, cleared: 0, scrolled: [], osc: new Map(), csi: new Map(), paused: false, resumed: 0, refreshed: 0, resized: [], ops: [], coreService: { triggerDataEvent: () => {} } };
    options: { fontFamily?: string };
    constructor(options: { fontFamily?: string } = {}) {
      this.t.options = options;
      const t = this.t;
      t.coreService = { triggerDataEvent: (data) => t.data?.(data) };
      this.options = new Proxy(options, { set: (o, k, v) => (k === "fontFamily" && t.fontSets.push(v), Reflect.set(o, k, v)) });
      xterm.all.push(this.t);
    }
    get cols() { return this.t.cols; }
    get rows() { return this.t.rows; }
    get element() { return this.t.parent; }
    loadAddon() {}
    open(parent: HTMLElement) {
      this.t.parent = parent;
      this.t.ops.push("open");
      if (!parent.querySelector(".xterm-screen")) parent.append(Object.assign(document.createElement("div"), { className: "xterm-screen" }));
      // xterm's helper textarea (the real keyboard/IME target) and its mousedown->focus listener (bindMouse).
      if (!this.t.textarea) {
        const ta = document.createElement("textarea");
        ta.className = "xterm-helper-textarea";
        parent.append(ta);
        this.t.textarea = ta;
        parent.addEventListener("mousedown", () => this.focus());
      }
    }
    get textarea() { return this.t.textarea; }
    resize(cols: number, rows: number) {
      this.t.ops.push(`resize:${cols}x${rows}`);
      this.t.cols = cols;
      this.t.rows = rows;
      this.t.resized.push({ cols, rows });
      this.t.resize?.({ cols, rows });
    }
    focus() {
      if (!this.t.parent) return;
      this.t.textarea?.focus();
      if (!this.t.textarea || document.activeElement === this.t.textarea) this.t.focused++;
    }
    write(d: string | Uint8Array, cb?: () => void) { this.t.ops.push("write"); this.t.written.push(d as unknown as string); xterm.onWrite?.(this.t, String(d)); cb?.(); }
    reset() { this.t.resets++; this.t.ops.push("reset"); this.t.written = []; }
    get buffer() {
      const lines = this.t.lines;
      return {
        active: {
          type: this.t.bufferType ?? "normal",
          viewportY: this.t.viewportY,
          cursorX: this.t.cursorX,
          cursorY: this.t.cursorY,
          baseY: this.t.baseY,
          length: lines,
          getLine: (y: number) =>
            y >= 0 && y < lines
              ? {
                  isWrapped: false,
                  translateToString: (trim?: boolean) => {
                    const s = this.t.lineText?.(y) ?? "";
                    return trim ? s.trimEnd() : s;
                  },
                  getCell: (x: number) => {
                    const c = this.t.cellAt?.(x, y) ?? { width: 1, chars: "" };
                    return { getWidth: () => c.width, getChars: () => c.chars };
                  },
                }
              : undefined,
        },
      };
    }
    get modes() { return { mouseTrackingMode: this.t.mouse }; }
    get _core() {
      const t = this.t;
      return {
        coreService: t.coreService,
        _renderService: {
          get _isPaused() { return t.paused; },
          _handleIntersectionChange(e: { isIntersecting?: boolean }) {
            if (e.isIntersecting === false) return;
            t.paused = false;
            t.resumed++;
          },
        },
      };
    }
    refresh() { this.t.refreshed++; }
    getSelectionPosition() {
      if (!this.t.selection) return undefined;
      if (this.t.selStart) {
        const cols = this.t.cols;
        const start = this.t.selStart;
        const end = start.y * cols + start.x + this.t.selLength;
        return { start: { ...start }, end: { x: end % cols, y: Math.floor(end / cols) } };
      }
      return { start: { x: 0, y: 0 }, end: { x: 5, y: 3 } };
    }
    select(column: number, row: number, length: number) {
      this.t.selectCalls.push({ column, row, length });
      this.t.selection = "selected";
      this.t.selStart = { x: column, y: row };
      this.t.selLength = length;
      this.t.onSel?.();
    }
    clearSelection() {
      this.t.cleared++;
      this.t.selection = "";
      this.t.selStart = undefined;
      this.t.selLength = 0;
      this.t.onSel?.();
    }
    scrollToLine(line: number) { this.t.scrolled.push(line); }
    onSelectionChange(f: () => void) { this.t.onSel = f; }
    onScroll(f: () => void) { this.t.onScroll = f; }
    onRender(f: () => void) { this.t.onRender = f; return { dispose: () => { if (this.t.onRender === f) this.t.onRender = undefined; } }; }
    paste(s: string) { this.t.pasted.push(s); }
    getSelection() { return this.t.selection; }
    hasSelection() { return this.t.selection !== ""; }
    onData(f: (d: string) => void) { this.t.data = f; }
    input(d: string) { this.t.data?.(d); }
    onResize(f: (s: { cols: number; rows: number }) => void) { this.t.resize = f; }
    attachCustomKeyEventHandler(f: (e: KeyboardEvent) => boolean) { this.t.key = f; }
    get parser() {
      return {
        registerOscHandler: (ident: number, f: (data: string) => boolean | Promise<boolean>) => {
          this.t.osc.set(ident, f);
          return { dispose: () => void this.t.osc.delete(ident) };
        },
        registerCsiHandler: (id: { prefix?: string; intermediates?: string; final: string }, f: (params: (number | number[])[]) => boolean) => {
          const key = `${id.prefix ?? ""}${id.intermediates ?? ""}${id.final}`;
          this.t.csi.set(key, f);
          return { dispose: () => void this.t.csi.delete(key) };
        },
      };
    }
    dispose() { this.t.disposed = true; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

Object.defineProperty(HTMLElement.prototype, "offsetParent", { get: function () { return document.body; } });
const size = { w: 100 };
Object.defineProperty(HTMLElement.prototype, "clientWidth", { get: () => size.w });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { get: () => 100 });
window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
const baseMatchMedia = window.matchMedia;
/** A touch-primary phone (or back to the desktop stub). */
const coarse = (on: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: on && query.includes("pointer: coarse"), media: query, addEventListener() {}, removeEventListener() {} })) as never;
};
/** A phone-width viewport (below `md`, 48rem). */
const narrow = (on: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: on && query.includes("48rem"), media: query, addEventListener() {}, removeEventListener() {} })) as never;
};

const el = document.createElement("div");
document.body.append(el);
const root = createRoot(el);
afterEach(async () => {
  await act(() => root.render(null));
  await settle();
  xterm.all = [];
  xterm.onWrite = undefined;
  window.matchMedia = baseMatchMedia;
});

const session: SessionInfo = {
  ...TEST_CLI_FIELDS,
  id: "tui-s1",
  cwd: "/repo",
  state: "running",
  terminalId: "tui:tui-s1",
};
/** The Codex capability table: the daemon validates/quotes pasted image paths and answers tui.context. */
const CODEX_CAPABILITIES = {
  ...TEST_CAPABILITIES,
  imagePaste: { supported: true, daemonImageAttach: true as const },
  contextMeter: { supported: true, contextMeterQuery: true as const },
};
/** A Codex Session whose capability table asks the daemon to validate and quote pasted image paths. */
const daemonPasteSession: SessionInfo = { ...session, cli: "codex", capabilities: CODEX_CAPABILITIES };
const codexSession: SessionInfo = { ...session, cli: "codex", capabilities: CODEX_CAPABILITIES };
/** The Pi capability table: image paste attaches through this Session's Pi extension. */
const PI_CAPABILITIES = {
  ...TEST_CAPABILITIES,
  imagePaste: { supported: true, daemonImageAttach: true as const },
};
const piPasteSession: SessionInfo = { ...session, cli: "pi", capabilities: PI_CAPABILITIES };
const piGapSession: SessionInfo = { ...session, cli: "pi", capabilities: { ...PI_CAPABILITIES, imagePaste: { supported: false, reason: "Pi image attach needs Pi >= 1.11.0 on this platform." } } };

/** Fake client: records requests, answers tui.attach, tui.transcript and tui.context, drives the terminal.output listener.
 *  `context`: a fixed reply, a per-call reply function, or "unsupported" (an older daemon's unknown_type error). */
const fakeClient = (
  transcript: { parts: unknown[]; older?: string; title?: string; contextUsage?: unknown; transcriptId?: string; branchKey?: string } = { parts: [] },
  attachDims?: { cols: number; rows: number },
  context?: { contextUsage?: unknown } | (() => Promise<unknown>) | "unsupported",
  answers: {
    imagePaste?: (m: { sessionId: string; path: string }) => unknown;
    image?: (m: { sessionId: string; n: number; occurrence?: number }) => unknown;
    prompts?: (m: { type: string; sessionId?: string; cwd?: string; known?: unknown }) => unknown;
  } = {},
) => {
  const sent: Record<string, unknown>[] = [];
  const listeners = new Set<(m: ServerMessage) => void>();
  const request = vi.fn(async (m: { type: string; sessionId?: string; cwd?: string; path?: string; n?: number; occurrence?: number; partId?: string; index?: number; anchor?: string; after?: string; before?: string; known?: unknown }) => {
    if (m.type === "tui.attach") return { sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: Buffer.from("older\n").toString("base64"), ...(attachDims ?? {}) };
    if (m.type === "tui.transcript") return transcript;
    if (m.type === "tui.transcriptPrompts") return answers.prompts ? answers.prompts(m) : { transcriptId: "t", epoch: "prompt-epoch", reset: true, prompts: [] };
    if (m.type === "tui.context") {
      if (context === "unsupported") throw Object.assign(new Error("unknown message type tui.context"), { code: "unknown_type" });
      if (typeof context === "function") return context();
      if (context !== undefined) return context;
      return transcript.contextUsage !== undefined ? { contextUsage: transcript.contextUsage } : {};
    }
    sent.push(m);
    if (m.type === "tui.image") return answers.image ? answers.image(m as { sessionId: string; n: number; occurrence?: number }) : { url: `/media/x/${m.n}.png`, mime: "image/png", size: 1, mtime: 1 };
    if (m.type === "tui.imagePaste") return answers.imagePaste ? answers.imagePaste(m as { sessionId: string; path: string }) : {};
    if (m.type === "tui.transcriptMedia") return { url: `/media/t/${m.partId}/${m.index}.png`, mime: "image/png", size: 1, mtime: 1 };
    return {};
  });
  const onTerminal = (l: (m: ServerMessage) => void) => (listeners.add(l), () => void listeners.delete(l));
  const emit = (m: ServerMessage) => listeners.forEach((l) => l(m));
  return { request, onTerminal, sent: () => sent, emit } as unknown as {
    request: (m: { type: string; sessionId?: string }) => Promise<unknown>;
    onTerminal: (l: (m: ServerMessage) => void) => () => void;
    sent: () => Record<string, unknown>[];
    emit: (m: ServerMessage) => void;
  };
};

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
/** Past the pane's 50 ms resize window (C4). */
const resizeWindow = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
const render = (
  client: ReturnType<typeof fakeClient>,
  status: "connected" | "reconnecting" = "connected",
  active = true,
  tuiState: { state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown"; hookTrust?: "pending" } = { state: "running", attached: true },
  extra: {
    s?: SessionInfo;
    title?: string;
    card?: { cardId: string; tool: string; summary: string };
    transcriptTick?: number;
    visible?: boolean;
    onUpload?: (file: File) => Promise<string>;
    onHeaderAction?: (a: SessionAction) => void;
    connectionEpoch?: number;
    mode?: "tui" | "transcript";
    onModeChange?: (m: "tui" | "transcript") => void;
    transcriptScroll?: { anchor?: string; pinned: boolean };
    onTranscriptScroll?: (s: { anchor?: string; pinned: boolean }) => void;
  } = {},
) =>
  act(async () =>
    root.render(SessionPaneTui, {
      id: "tui-s1",
      s: session,
      client: client as never,
      status,
      tuiState,
      active,
      onHeaderAction: extra.onHeaderAction ?? (() => {}),
      ...extra,
    }),
  );
/** The decoded bytes of `text`, as xterm.write receives them (a Uint8Array of the raw bytes). */
const bytes = (text: string) => new Uint8Array(Buffer.from(text));
/** One raw byte sequence, as xterm.write receives it. */
const raw = (...n: number[]) => new Uint8Array(n);
/** A TouchEvent stand-in for jsdom (no TouchEvent constructor): touches as [{identifier, clientX, clientY}]. */
const touchEvent = (type: string, points: [number, number][]) => {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  const list = points.map(([clientX, clientY], i) => ({ identifier: i + 1, clientX, clientY }));
  Object.defineProperty(ev, "touches", { value: list });
  return ev;
};

it("attaches on mount: reset then the decoded snapshot, then live frames decoded", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  expect(c.request).toHaveBeenCalledWith(expect.objectContaining({ type: "tui.attach", sessionId: "tui-s1" }));
  const t = xterm.all[0]!;
  // The snapshot is base64 on the wire: xterm.write sees the decoded bytes, not the base64 text.
  expect(t.resets).toBe(1);
  expect(t.written).toEqual([bytes("older\n")]);
  // A live frame after the replay lands decoded too.
  c.emit({ type: "terminal.output", terminalId: "tui:tui-s1", data: Buffer.from("live\n").toString("base64") } as never);
  await settle();
  expect(t.written).toEqual([bytes("older\n"), bytes("live\n")]);
  // Non-ASCII bytes are written as they are: xterm reads a string as UTF-16 code points (C8), so the wire bytes
  // (CJK, an emoji, a lone 0xff) must reach it untouched.
  c.emit({ type: "terminal.output", terminalId: `tui:tui-s1`, data: Buffer.concat([Buffer.from("你好🎉"), Buffer.from([0xff])]).toString("base64") } as never);
  await settle();
  expect(t.written[2]).toEqual(new Uint8Array(Buffer.concat([Buffer.from("你好🎉"), Buffer.from([0xff])])));
  expect(t.written[2]![0]).toBe(0xe4); // the CJK lead byte, not U+00E4 as a string would make it
  expect(t.written[2]![t.written[2]!.length - 1]).toBe(0xff); // the lone 0xff is not U+FFFD
});

it("a reset frame from a paused slow listener re-attaches once through the existing snapshot replay path", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  expect(attaches(c)).toBe(1);
  expect(t.resets).toBe(1);
  expect(t.written).toEqual([bytes("older\n")]);
  // The daemon paused the stream and sent data: "" with reset: true; no bytes are written for it, instead the
  // controller runs its existing fresh tui.attach + snapshot replay path (the replay guard resets the terminal).
  c.emit({ type: "terminal.output", terminalId: "tui:tui-s1", data: "", reset: true } as never);
  await flush();
  expect(attaches(c)).toBe(2);
  expect(t.resets).toBe(2);
  expect(t.written).toEqual([bytes("older\n")]);
  // Live frames continue on the restored screen.
  c.emit({ type: "terminal.output", terminalId: "tui:tui-s1", data: Buffer.from("live\n").toString("base64") } as never);
  await flush();
  expect(t.written).toEqual([bytes("older\n"), bytes("live\n")]);
});

it("a refused attach surfaces its error in the header", async () => {
  const c = fakeClient();
  c.request = vi.fn(async () => {
    throw Object.assign(new Error("no TUI session tui-s1"), { code: "session_not_found" });
  });
  await render(c);
  await flush();
  expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toBe("no TUI session tui-s1");
});

it("sends typed input through terminal.input with the tui: id, and errors surface in the header", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  xterm.all[0]!.data!("hi\r");
  await settle();
  expect(c.sent()).toEqual([expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "hi\r" })]);
  // A refused input (input_backlog) shows in the header's error line.
  const failed = fakeClient();
  failed.request = vi.fn(async (m: { type: string }) => {
    if (m.type === "tui.attach") return { sessionId: "tui-s1", terminalId: "tui:tui-s1", scrollback: "" };
    throw Object.assign(new Error("the shell has not read"), { code: "input_backlog" });
  });
  await render(failed);
  await flush();
  xterm.all[0]!.data!("x");
  await settle();
  expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toBe("the shell has not read");
});

it("sends a multi-part paste strictly in order, one request at a time, stopping at the first failure", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  const base = c.request;
  const gates: (() => void)[] = [];
  const parts: string[] = [];
  c.request = vi.fn((m: { type: string; data?: string }) => {
    if (m.type === "terminal.input") {
      parts.push(m.data ?? "");
      return new Promise((resolve) => gates.push(() => resolve({})));
    }
    return base(m as never);
  }) as never;
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const big = "a".repeat(Math.floor(MAX_TERMINAL_INPUT_BYTES / 3) - 1) + "😀" + "é".repeat(30_000);
  t.data!(big);
  await settle();
  // Only the first 64 KiB-bounded part is in flight; the next waits for its reply.
  expect(parts).toHaveLength(1);
  for (let i = 0; i < 10 && gates.length; i++) {
    gates.shift()!();
    await settle();
  }
  expect(parts.length).toBeGreaterThan(1);
  expect(parts.join("")).toBe(big);
  for (const p of parts) expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(MAX_TERMINAL_INPUT_BYTES);
  expect(parts[0]!.at(-1)).toBe("a");

  // A failed part stops the remaining chunks of that batch and surfaces the existing error path.
  const failed = fakeClient();
  const failedBase = failed.request;
  const sent: string[] = [];
  failed.request = vi.fn(async (m: { type: string; data?: string }) => {
    if (m.type === "terminal.input") {
      sent.push(m.data ?? "");
      throw Object.assign(new Error("the shell has not read"), { code: "input_backlog" });
    }
    return failedBase(m as never);
  }) as never;
  await render(failed);
  await flush();
  xterm.all[0]!.data!(big);
  await settle();
  expect(sent).toHaveLength(1);
  expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toBe("the shell has not read");
});

it("drops TUI input while reconnecting and replays none after reconnect", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c, "reconnecting");
  await flush();
  const t = xterm.all[0]!;
  t.data!("typed-offline");
  await settle();
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
  await render(c, "connected");
  await flush();
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
  t.data!("online");
  await settle();
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "online" })]);
});

it("Shift+Enter sends ESC CR (the CLI's newline) instead of a plain Enter", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", shiftKey: true, cancelable: true });
  expect(t.key!(shiftEnter)).toBe(false);
  expect(shiftEnter.defaultPrevented).toBe(true);
  await settle();
  expect(c.sent()).toEqual([expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "\x1b\r" })]);
  // Plain Enter stays xterm's own.
  expect(t.key!(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", cancelable: true }))).toBe(true);
});

it("Shift+Left/Right select from the cursor and extend or shrink the selection; plain arrows stay the terminal's", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  t.cursorX = 10; t.cursorY = 2; t.baseY = 0;
  const shift = (key: string) => {
    const e = new KeyboardEvent("keydown", { key, code: key, shiftKey: true, cancelable: true });
    const handled = t.key!(e);
    expect(e.defaultPrevented).toBe(true);
    return handled;
  };
  expect(shift("ArrowLeft")).toBe(false);
  expect(t.selectCalls.at(-1)).toEqual({ column: 9, row: 2, length: 1 });
  expect(shift("ArrowLeft")).toBe(false);
  expect(t.selectCalls.at(-1)).toEqual({ column: 8, row: 2, length: 2 });
  expect(shift("ArrowRight")).toBe(false);
  expect(t.selectCalls.at(-1)).toEqual({ column: 9, row: 2, length: 1 });
  expect(shift("ArrowRight")).toBe(false);
  expect(t.selection).toBe("");
  expect(t.cleared).toBeGreaterThan(0);
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
  expect(t.key!(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", cancelable: true }))).toBe(true);
});

it("Backspace/Delete deletes every selected character (CJK wide chars included), not just the one next to the cursor", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  // "我是你的" on row 0: each wide character is a width-2 cell followed by a width-0 continuation cell.
  const cjk: [string, number][] = [["我", 2], ["", 0], ["是", 2], ["", 0], ["你", 2], ["", 0], ["的", 2], ["", 0]];
  t.cellAt = (x, y) => (y === 0 && x < cjk.length ? { width: cjk[x]![1], chars: cjk[x]![0] } : { width: 1, chars: "" });
  t.cursorX = 8; t.cursorY = 0; t.baseY = 0;
  const shift = (key: string) => t.key!(new KeyboardEvent("keydown", { key, code: key, shiftKey: true, cancelable: true }));
  shift("ArrowLeft");
  shift("ArrowLeft");
  expect(t.selectCalls.at(-1)).toEqual({ column: 4, row: 0, length: 4 });
  const inputs = () => c.sent().filter((m) => m.type === "terminal.input");
  // Cursor at the selection end (selected right-to-left): Backspace twice, one per character, not one per cell.
  const backspace = new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", cancelable: true });
  expect(t.key!(backspace)).toBe(false);
  expect(backspace.defaultPrevented).toBe(true);
  expect(t.selection).toBe("");
  await settle();
  expect(inputs()).toEqual([expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "\x7f\x7f" })]);

  // Cursor at the selection start (selected left-to-right): forward deletes, again one per character.
  t.cursorX = 4; t.cursorY = 0; t.baseY = 0;
  shift("ArrowRight");
  shift("ArrowRight");
  expect(t.selectCalls.at(-1)).toEqual({ column: 4, row: 0, length: 4 });
  const clear = c.sent().length;
  const del = new KeyboardEvent("keydown", { key: "Delete", code: "Delete", cancelable: true });
  expect(t.key!(del)).toBe(false);
  expect(del.defaultPrevented).toBe(true);
  await settle();
  expect(c.sent().slice(clear).filter((m) => m.type === "terminal.input")).toEqual([
    expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "\x1b[3~\x1b[3~" }),
  ]);

  // A selection away from the terminal cursor (e.g. mouse-selected scrollback) stays the normal key.
  t.selection = "picked";
  t.selStart = { x: 0, y: 0 };
  t.selLength = 2;
  t.cursorX = 20; t.cursorY = 0; t.baseY = 0;
  const before = c.sent().length;
  expect(t.key!(new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", cancelable: true }))).toBe(true);
  await settle();
  expect(c.sent().slice(before).filter((m) => m.type === "terminal.input")).toEqual([]);
});

it("window focus resumes the terminal's paused renderer after the browser window was occluded", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  t.paused = true;
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(t.paused).toBe(false);
  expect(t.resumed).toBe(1);
  expect(t.refreshed).toBeGreaterThan(0);
});

it("a hidden tab's paused renderer is not resumed by focus or the shared watchdog; showing it again lets focus resume it", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c, "connected", false, { state: "running" }, { visible: false });
  await flush();
  const t = xterm.all[0]!;
  t.paused = true;
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(t.paused).toBe(true);
  expect(t.resumed).toBe(0);
  // The same instance becomes visible: showing it and then focus now resume it.
  await render(c, "connected", true, { state: "running" }, { visible: true });
  await flush();
  const resumedAfterShow = t.resumed;
  t.paused = true;
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(t.paused).toBe(false);
  expect(t.resumed).toBe(resumedAfterShow + 1);
});

it("a renderer paused after focus (a stale off-screen entry) resumes on typing, clicking or wheel scrolling in the terminal", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
  // Typing in the focused terminal while the renderer is paused: the frame repaints instead of staying frozen until a reload.
  t.paused = true;
  screen.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  expect(t.paused).toBe(false);
  expect(t.refreshed).toBeGreaterThan(0);
  // Clicking (pointerdown) resumes it too, as does the mouse wheel.
  t.paused = true;
  screen.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(t.paused).toBe(false);
  t.paused = true;
  screen.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
  expect(t.paused).toBe(false);
});

it("the TUI pane leaves the app's mouse tracking on so wheel and clicks reach the TUI", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  // No private-mode filter: xterm's own parser handles the app's mouse-mode enables (Claude Code scrolls and selects
  // with the mouse), and Shift+drag still forces xterm text selection.
  expect(t.csi.get("?h")).toBeUndefined();
});

it("a vertical touch drag on the terminal becomes a wheel on xterm's screen and cancels the browser's pan/pull-to-refresh", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
  const screen = pane.querySelector<HTMLElement>(".xterm-screen")!;
  expect(pane.style.touchAction).toBe("none");
  const wheels: WheelEvent[] = [];
  pane.addEventListener("wheel", (e) => wheels.push(e as WheelEvent));
  // A tap (no move) is not cancelled: it still clicks and focuses the terminal.
  const tap = touchEvent("touchstart", [[100, 100]]);
  screen.dispatchEvent(tap);
  expect(tap.defaultPrevented).toBe(false);
  screen.dispatchEvent(touchEvent("touchend", []));
  // A vertical move under the threshold still cancels the browser's pan / pull-to-refresh (before its touch slop),
  // yet stays a tap when the finger lifts without crossing the scroll threshold.
  screen.dispatchEvent(touchEvent("touchstart", [[100, 100]]));
  const jitter = touchEvent("touchmove", [[100, 98]]);
  screen.dispatchEvent(jitter);
  expect(jitter.defaultPrevented).toBe(true);
  expect(wheels).toHaveLength(0);
  const lift = touchEvent("touchend", []);
  screen.dispatchEvent(lift);
  expect(lift.defaultPrevented).toBe(false);
  // Dragging further than a tap cancels the browser's scroll/pull-to-refresh; the first move only claims the gesture.
  screen.dispatchEvent(touchEvent("touchstart", [[100, 100]]));
  const claim = touchEvent("touchmove", [[100, 40]]);
  screen.dispatchEvent(claim);
  expect(claim.defaultPrevented).toBe(true);
  expect(wheels).toHaveLength(0);
  // Finger up -> positive wheel delta (scroll toward newer terminal content). Normal buffer (scrollback) takes pixels.
  const drag = touchEvent("touchmove", [[100, 20]]);
  screen.dispatchEvent(drag);
  expect(drag.defaultPrevented).toBe(true);
  expect(wheels).toHaveLength(1);
  expect(wheels[0]!.deltaY).toBe(20);
  expect(wheels[0]!.deltaMode).toBe(0);
  const end = touchEvent("touchend", []);
  screen.dispatchEvent(end);
  expect(end.defaultPrevented).toBe(true); // no synthetic click/tap after a scroll drag
  // A second finger cancels the drag (two-finger gestures are not ours).
  screen.dispatchEvent(touchEvent("touchstart", [[100, 100]]));
  screen.dispatchEvent(touchEvent("touchmove", [[100, 60]]));
  const pinch = touchEvent("touchmove", [[100, 80], [140, 80]]);
  screen.dispatchEvent(pinch);
  expect(pinch.defaultPrevented).toBe(false);
  expect(wheels).toHaveLength(1);
});

it("a scroll drag on a full-screen TUI sends one line-mode wheel per terminal row of travel (no fractional pixel loss)", { tags: ["regression"] }, async () => {
  coarse(true);
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  t.bufferType = "alternate";
  const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
  const screen = pane.querySelector<HTMLElement>(".xterm-screen")!;
  const wheels: WheelEvent[] = [];
  pane.addEventListener("wheel", (e) => wheels.push(e as WheelEvent));
  screen.dispatchEvent(touchEvent("touchstart", [[100, 100]]));
  screen.dispatchEvent(touchEvent("touchmove", [[100, 60]])); // first crossing claims the gesture, no stream jump
  expect(wheels).toHaveLength(0);
  screen.dispatchEvent(touchEvent("touchmove", [[100, 42]])); // 18px finger up -> one row
  expect(wheels).toHaveLength(1);
  expect(wheels[0]!.deltaMode).toBe(1);
  expect(wheels[0]!.deltaY).toBe(1);
  screen.dispatchEvent(touchEvent("touchmove", [[100, 6]])); // 36px -> two rows in one move
  expect(wheels).toHaveLength(3);
  expect(wheels.slice(1).map((w) => [w.deltaY, w.deltaMode])).toEqual([[1, 1], [1, 1]]);
  screen.dispatchEvent(touchEvent("touchmove", [[100, 24]])); // finger down -> negative rows
  expect(wheels).toHaveLength(4);
  expect(wheels[3]!.deltaY).toBe(-1);
  expect(wheels[3]!.deltaMode).toBe(1);
  expect(t.focused).toBe(0);
});

it("a scroll drag swallows the touch's compatibility mouse events: no focus and no stray mouse press to the TUI", { tags: ["regression"] }, async () => {
  coarse(true);
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
  const screen = pane.querySelector<HTMLElement>(".xterm-screen")!;
  let reached = 0;
  screen.addEventListener("mousedown", () => reached++);
  screen.addEventListener("click", () => reached++);
  screen.dispatchEvent(touchEvent("touchstart", [[100, 100]]));
  screen.dispatchEvent(touchEvent("touchmove", [[100, 62]]));
  screen.dispatchEvent(touchEvent("touchmove", [[100, 40]]));
  const end = touchEvent("touchend", []);
  screen.dispatchEvent(end);
  expect(end.defaultPrevented).toBe(true);
  const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  screen.dispatchEvent(md);
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  screen.dispatchEvent(click);
  expect(md.defaultPrevented).toBe(true);
  expect(click.defaultPrevented).toBe(true);
  expect(reached).toBe(0);
  expect(t.focused).toBe(0);
  expect(document.activeElement).not.toBe(t.textarea);
});

it("on a phone a TUI pane never focuses its hidden textarea by itself; the key bar's keyboard key opens and closes the IME", { tags: ["regression"] }, async () => {
  coarse(true);
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
  expect(t.focused).toBe(0);
  expect(document.activeElement).not.toBe(t.textarea);
  // A tap's compatibility mousedown must not raise the soft keyboard (xterm's mousedown->focus is ignored) ...
  const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  screen.dispatchEvent(md);
  expect(t.focused).toBe(0);
  expect(document.activeElement).not.toBe(t.textarea);
  // ... the key bar's keyboard key is the explicit way in, and pressing it again closes the keyboard.
  const keyboard = el.querySelector<HTMLButtonElement>('[data-testid="tui-key-keyboard"]')!;
  await act(() => keyboard.click());
  expect(document.activeElement).toBe(t.textarea);
  expect(t.focused).toBe(1);
  await act(() => keyboard.click());
  expect(document.activeElement).not.toBe(t.textarea);
});

it("Ctrl+C copies the xterm selection instead of interrupting the TUI; without one it reaches the TUI; Ctrl+V stays the browser's paste", async () => {
  const writeText = vi.fn(async () => {});
  Object.assign(navigator, { clipboard: { writeText } });
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const key = (k: string) => {
    const e = new KeyboardEvent("keydown", { key: k, code: `Key${k.toUpperCase()}`, ctrlKey: true, cancelable: true });
    return t.key!(e);
  };
  t.selection = "hello from TUI";
  expect(key("c")).toBe(false);
  expect(writeText).toHaveBeenCalledWith("hello from TUI");
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
  writeText.mockClear();
  t.selection = "";
  expect(key("c")).toBe(true);
  expect(writeText).not.toHaveBeenCalled();
  expect(key("v")).toBe(false);
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
});

it("never sends xterm's own terminal replies or focus reports into the TUI; only user input goes to tmux", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  // Output carrying a terminal query makes xterm answer automatically; in a tmux pane that answer would be typed in.
  xterm.onWrite = (ft, d) => ft.coreService.triggerDataEvent("\x1b[1;1R", false);
  c.emit({ type: "terminal.output", terminalId: "tui:tui-s1", data: Buffer.from("query\x1b[6n").toString("base64") } as never);
  await settle();
  xterm.onWrite = undefined;
  // Focus reporting is automatic data too (tmux owns the pane's focus events).
  t.coreService.triggerDataEvent("\x1b[I", false);
  t.coreService.triggerDataEvent("\x1b[O", false);
  await settle();
  expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);

  // Real user input (keys, paste, mouse reports all arrive as wasUserInput = true) still reaches the TUI.
  t.coreService.triggerDataEvent("x", true);
  await settle();
  expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "x" }));
});

it("does not apply OSC 52 clipboard copies from replayed scrollback; live copies still reach the clipboard", { tags: ["regression"] }, async () => {
  const writeText = vi.fn(async () => {});
  Object.assign(navigator, { clipboard: { writeText } });
  // The snapshot carries an old OSC 52; applying it on replay would overwrite the clipboard with stale content.
  xterm.onWrite = (t) => t.osc.get(52)!(`;${Buffer.from("stale").toString("base64")}`);
  const c = fakeClient();
  await render(c);
  await flush();
  expect(writeText).not.toHaveBeenCalled();
  xterm.onWrite = undefined;
  xterm.all[0]!.osc.get(52)!(`;${Buffer.from("live").toString("base64")}`);
  expect(writeText).toHaveBeenCalledWith("live");
});

it("OSC 52 copies UTF-8 text to the browser clipboard (the Claude TUI's mouse selection)", async () => {
  const writeText = vi.fn(async () => {});
  Object.assign(navigator, { clipboard: { writeText } });
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  const handle = t.osc.get(52)!;
  expect(handle).toBeTypeOf("function");
  // `data` is what xterm passes after `OSC 52;`: `[selection];base64`.
  expect(handle(`;${Buffer.from("你好 🎉").toString("base64")}`)).toBe(true);
  expect(writeText).toHaveBeenCalledWith("你好 🎉");
  writeText.mockClear();
  // Bare base64 and an empty selection both work; a query or malformed payload writes nothing.
  handle(Buffer.from("bare").toString("base64"));
  expect(writeText).toHaveBeenLastCalledWith("bare");
  writeText.mockClear();
  for (const data of [";?", "?", "", ";not base64!"]) expect(handle(data)).toBe(true);
  expect(writeText).not.toHaveBeenCalled();
});

it("Shift+Up/Down select across buffer lines and an existing mouse selection extends from its end", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const t = xterm.all[0]!;
  t.cursorX = 2; t.cursorY = 1; t.baseY = 0; t.lines = 24;
  const shift = (key: string) => t.key!(new KeyboardEvent("keydown", { key, code: key, shiftKey: true, cancelable: true }));
  shift("ArrowDown");
  expect(t.selectCalls.at(-1)).toEqual({ column: 2, row: 1, length: 80 });
  shift("ArrowDown");
  expect(t.selectCalls.at(-1)).toEqual({ column: 2, row: 1, length: 160 });
  shift("ArrowUp");
  expect(t.selectCalls.at(-1)).toEqual({ column: 2, row: 1, length: 80 });
  shift("ArrowRight");
  expect(t.selectCalls.at(-1)).toEqual({ column: 2, row: 1, length: 81 });
  // A mouse selection (start 0,0, end 5,3 in the fake) is extended from its end, not restarted at the cursor.
  t.selStart = undefined;
  t.selLength = 0;
  t.selection = "picked";
  t.cursorX = 2; t.cursorY = 1;
  shift("ArrowLeft");
  expect(t.selectCalls.at(-1)).toEqual({ column: 0, row: 0, length: 244 });
});

it("resize goes out only while the tab is active (focusedOnly, C4)", async () => {
  const c = fakeClient();
  await render(c, "connected", true);
  await flush();
  xterm.all[0]!.resize?.({ cols: 100, rows: 40 });
  await resizeWindow();
  expect(c.sent()).toEqual([expect.objectContaining({ type: "terminal.resize", terminalId: "tui:tui-s1", cols: 100, rows: 40 })]);

  const inactive = fakeClient();
  await render(inactive, "connected", false);
  await flush();
  xterm.all[0]!.resize?.({ cols: 120, rows: 36 });
  await resizeWindow();
  expect(inactive.sent()).toEqual([]);
});

it("a resize storm sends one size: the last one (C4, 50 ms throttle)", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  const resizes = () => c.sent().filter((m) => m.type === "terminal.resize");
  const before = resizes().length;
  for (const cols of [100, 110, 120, 130]) xterm.all[0]!.resize?.({ cols, rows: 40 });
  await resizeWindow();
  expect(resizes().length - before).toBe(1);
  expect(resizes().at(-1)).toMatchObject({ type: "terminal.resize", terminalId: "tui:tui-s1", cols: 130, rows: 40 });
});

it("sizes the terminal to the snapshot's own grid before replaying it (a hidden tab is not clipped)", { tags: ["regression"] }, async () => {
  const c = fakeClient({ parts: [] }, { cols: 120, rows: 40 });
  await render(c, "connected", false);
  await flush();
  const t = xterm.all[0]!;
  // The snapshot is laid out at 120x40: the grid is resized to it before reset/write, even while hidden/unopened.
  expect([t.cols, t.rows]).toEqual([120, 40]);
  expect(t.resized).toEqual([{ cols: 120, rows: 40 }]);
  expect(t.ops.indexOf("resize:120x40")).toBeLessThan(t.ops.indexOf("write"));
  // An inactive view sends no size: it never drives the shared tmux pane.
  await resizeWindow();
  expect(c.sent().filter((m) => m.type === "terminal.resize")).toEqual([]);
});

it("follows terminal.geometry for another view's resize without echoing terminal.resize", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  await render(c, "connected", true);
  await flush();
  await resizeWindow(); // drain the attach size
  const before = c.sent().filter((m) => m.type === "terminal.resize").length;
  const t = xterm.all[0]!;
  await act(async () => c.emit({ type: "terminal.geometry", terminalId: "tui:tui-s1", cols: 100, rows: 30 }));
  await flush();
  expect([t.cols, t.rows]).toEqual([100, 30]);
  await resizeWindow();
  expect(c.sent().filter((m) => m.type === "terminal.resize").length).toBe(before);
});

it("a size queued before the tab was hidden is never sent (A7 step 2)", async () => {
  const c = fakeClient();
  await render(c, "connected", true);
  await flush();
  await resizeWindow(); // drain the attach size
  const before = c.sent().filter((m) => m.type === "terminal.resize").length;
  xterm.all[0]!.resize?.({ cols: 100, rows: 40 });
  await render(c, "connected", false);
  await settle();
  await resizeWindow();
  expect(c.sent().filter((m) => m.type === "terminal.resize").length).toBe(before);
});

it("detaches on unmount; the tmux session keeps running (detach, not close)", async () => {
  const c = fakeClient();
  await render(c);
  await flush();
  await act(() => root.render(null));
  await settle();
  expect(c.sent()).toContainEqual(expect.objectContaining({ type: "tui.detach", sessionId: "tui-s1" }));
  expect(xterm.all[0]!.disposed).toBe(true);
});

it("re-attaches on reconnect (replay semantics: clear then replay)", async () => {
  const c = fakeClient();
  await render(c, "reconnecting");
  await flush();
  expect(c.sent()).toEqual([]); // no attach while the connection is down
  await render(c, "connected");
  await flush();
  expect(c.request).toHaveBeenCalledWith(expect.objectContaining({ type: "tui.attach", sessionId: "tui-s1" }));
  expect(xterm.all[0]!.written).toEqual([bytes("older\n")]);
});

it("a refused attach's error clears once a later attach succeeds", { tags: ["regression"] }, async () => {
  // A tab that attached before the daemon's startup reconcile finished was refused (no TUI session); a reconnect
  // after the reconcile attaches again and the header must not keep the stale error beside the live terminal.
  const c = fakeClient();
  let refuse = true;
  c.request = vi.fn(async (m: { type: string; sessionId?: string; n?: number; partId?: string; index?: number }) => {
    if (m.type === "tui.attach") {
      if (refuse) throw Object.assign(new Error("no TUI session tui-s1"), { code: "session_not_found" });
      return { sessionId: m.sessionId, terminalId: `tui:${m.sessionId}`, scrollback: Buffer.from("older\n").toString("base64") };
    }
    if (m.type === "tui.transcript") return { parts: [] };
    return {};
  });
  await render(c, "reconnecting");
  await render(c, "connected");
  await flush();
  expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toBe("no TUI session tui-s1");
  refuse = false;
  await render(c, "reconnecting");
  await render(c, "connected");
  await flush();
  expect(el.querySelector("[data-testid=tui-session-error]")).toBeNull();
  expect(xterm.all[0]!.written).toEqual([bytes("older\n")]);
});

/** The attaches in a fake client's request calls. */
const attaches = (c: ReturnType<typeof fakeClient>) =>
  (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.filter(([m]) => m.type === "tui.attach").length;

it("re-attaches on a new socket whose open keeps status connected (BFCache reconnect)", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  // A $state-backed getter updates only this prop: re-rendering via root.render() would invalidate every prop read.
  let epoch = $state(1);
  await act(async () =>
    root.render(h(SessionPaneTui, {
      id: "tui-s1",
      s: session,
      client: c as never,
      status: "connected",
      tuiState: { state: "running", attached: true },
      active: true,
      onHeaderAction: () => {},
      get connectionEpoch() {
        return epoch;
      },
    })),
  );
  await flush();
  expect(attaches(c)).toBe(1);
  // The old socket died while the page was frozen: status never left "connected", only the connection epoch moved.
  epoch = 2;
  await flush();
  expect(attaches(c)).toBe(2);
  expect(xterm.all[0]!.written).toEqual([bytes("older\n")]);
});

it("an attached pane attaches once more when the daemon reports attached: false, and does not loop", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  const st = $state<{ state: "running"; attached: boolean }>({ state: "running", attached: true });
  await act(async () =>
    root.render(h(SessionPaneTui, {
      id: "tui-s1",
      s: session,
      client: c as never,
      status: "connected",
      get tuiState() {
        return st;
      },
      active: true,
      onHeaderAction: () => {},
    })),
  );
  await flush();
  const before = attaches(c);
  expect(before).toBe(1);
  st.attached = false;
  await flush();
  expect(attaches(c)).toBe(before + 1);
  // A persistent attached: false is not a new edge: the pane does not keep re-attaching.
  await settle();
  expect(attaches(c)).toBe(before + 1);
});

it("a late old attach snapshot never overwrites the newer screen", async () => {
  const c = fakeClient();
  const original = c.request as unknown as (m: { type: string; sessionId?: string }) => Promise<unknown>;
  const pending: { resolve: (v: unknown) => void }[] = [];
  c.request = vi.fn((m: { type: string; sessionId?: string }) => {
    if (m.type === "tui.attach") return new Promise((resolve) => pending.push({ resolve }));
    return original(m);
  }) as never;
  let epoch = $state(1);
  await act(async () =>
    root.render(h(SessionPaneTui, {
      id: "tui-s1",
      s: session,
      client: c as never,
      status: "connected",
      tuiState: { state: "running", attached: true },
      active: true,
      onHeaderAction: () => {},
      get connectionEpoch() {
        return epoch;
      },
    })),
  );
  await flush();
  expect(pending).toHaveLength(1);
  // A reconnect (connectionEpoch) starts a newer attach while the old reply is still in flight.
  epoch = 2;
  await flush();
  expect(pending).toHaveLength(2);
  const t = xterm.all[0]!;
  pending[1]!.resolve({ sessionId: "tui-s1", terminalId: "tui:tui-s1", scrollback: Buffer.from("new\n").toString("base64") });
  await flush();
  expect(t.resets).toBe(1);
  expect(t.written).toEqual([bytes("new\n")]);
  // The older snapshot resolves after the newer one: it must not reset or write over the new screen.
  pending[0]!.resolve({ sessionId: "tui-s1", terminalId: "tui:tui-s1", scrollback: Buffer.from("old\n").toString("base64") });
  await flush();
  expect(t.resets).toBe(1);
  expect(t.written).toEqual([bytes("new\n")]);
  expect(attaches(c)).toBe(2);
});

it("each exited round-trip and combined trigger attaches exactly once", { tags: ["regression"] }, async () => {
  const c = fakeClient();
  const st = $state<{ state: "running" | "idle" | "exited"; attached?: boolean }>({ state: "running", attached: true });
  let epoch = $state(1);
  await act(async () =>
    root.render(h(SessionPaneTui, {
      id: "tui-s1",
      s: session,
      client: c as never,
      status: "connected",
      active: true,
      onHeaderAction: () => {},
      get tuiState() {
        return st;
      },
      get connectionEpoch() {
        return epoch;
      },
    })),
  );
  await flush();
  expect(attaches(c)).toBe(1);
  // A non-exit state change does not re-attach.
  st.state = "idle";
  await flush();
  expect(attaches(c)).toBe(1);
  st.state = "exited";
  await flush();
  expect(attaches(c)).toBe(1);
  // exited -> idle and a socket epoch bump land in the same update: one valid attach, not two.
  await act(async () => {
    st.state = "idle";
    epoch = 2;
  });
  await flush();
  expect(attaches(c)).toBe(2);
});

it("a late attach result after unmount writes nothing into the disposed terminal", async () => {
  const c = fakeClient();
  const pending: { resolve: (v: unknown) => void }[] = [];
  c.request = vi.fn((m: { type: string }) => {
    if (m.type === "tui.attach") return new Promise((resolve) => pending.push({ resolve }));
    return Promise.resolve({});
  }) as never;
  await render(c, "connected");
  await flush();
  expect(pending).toHaveLength(1);
  const t = xterm.all[0]!;
  await act(() => root.render(null));
  await settle();
  expect(t.disposed).toBe(true);
  pending[0]!.resolve({ sessionId: "tui-s1", terminalId: "tui:tui-s1", scrollback: Buffer.from("late\n").toString("base64") });
  await flush();
  expect(t.resets).toBe(0);
  expect(t.written).toEqual([]);
});

/** Opens the header's `...` session menu (the same menu as the sidebar row's). */
const headerMenu = async () => {
  el.querySelector<HTMLElement>('[data-testid="tui-header-menu"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
  await settle();
  await settle();
};

describe("the header's session menu (lifecycle only)", () => {
  it("a running session offers Close session and Delete, not Resume / Rename / Copy session ID", async () => {
    const onAction = vi.fn();
    await render(fakeClient(), "connected", true, { state: "running" }, { onHeaderAction: onAction });
    await flush();
    // No direct action buttons in the header: lifecycle actions live in the menu.
    expect(el.querySelector('[data-testid="tui-session-close-session"]')).toBeFalsy();
    expect(el.querySelector('[data-testid="tui-session-close"]')).toBeFalsy();
    await headerMenu();
    expect(document.querySelector('[data-testid="action-close-session"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="action-delete"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="action-restart"]')).toBeFalsy();
    expect(document.querySelector('[data-testid="action-rename"]')).toBeFalsy();
    expect(document.querySelector('[data-testid="action-copy-id"]')).toBeFalsy();
    document.querySelector<HTMLElement>('[data-testid="action-close-session"]')!.click();
    await settle();
    expect(onAction).toHaveBeenCalledWith("close");
  });

  it("an exited session offers Resume and Delete; the click is the shell's action, not a pane request", async () => {
    const onAction = vi.fn();
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" }, { onHeaderAction: onAction });
    await flush();
    await headerMenu();
    expect(document.querySelector('[data-testid="action-restart"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="action-close-session"]')).toBeFalsy();
    expect(document.querySelector('[data-testid="action-delete"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="action-rename"]')).toBeFalsy();
    expect(document.querySelector('[data-testid="action-copy-id"]')).toBeFalsy();
    document.querySelector<HTMLElement>('[data-testid="action-restart"]')!.click();
    await settle();
    expect(onAction).toHaveBeenCalledWith("restart");
    expect(c.sent().some((m) => m.type === "tui.restart")).toBe(false);
  });

  it("another tab's restart re-attaches this pane (exited → idle), with no request of its own", async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" });
    await flush();
    const before = attaches(c);
    await render(c, "connected", true, { state: "idle" });
    await flush();
    expect(attaches(c)).toBeGreaterThan(before);
    expect(c.sent().some((m) => m.type === "tui.restart")).toBe(false);
  });

  it("an external TUI has no session menu (the terminal owns the conversation)", async () => {
    await render(fakeClient(), "connected", true, { state: "exited" }, { s: { ...session, external: true } });
    await flush();
    expect(el.querySelector('[data-testid="tui-header-menu"]')).toBeFalsy();
    // GH-22: no lifecycle menu at all, so no Continue in SDK here either.
    expect(el.querySelector('[data-testid="action-handoff-sdk"]')).toBeFalsy();
  });
});

describe("M2 semantic side channel in the pane", () => {
  it("shows the CLI marker for the session's cli field generically", async () => {
    await render(fakeClient(), "connected", true, { state: "idle" }, { s: { ...session, cli: "claude" } });
    await flush();
    const claude = el.querySelector<HTMLElement>('[data-testid="session-cli-marker"]')!;
    expect(claude.dataset.cli).toBe("claude");
    expect(claude.textContent?.trim()).toBe("Claude");
    await render(fakeClient(), "connected", true, { state: "idle" }, { s: { ...session, cli: "codex" } });
    await flush();
    const codex = el.querySelector<HTMLElement>('[data-testid="session-cli-marker"]')!;
    expect(codex.dataset.cli).toBe("codex");
    expect(codex.textContent?.trim()).toBe("Codex");
  });

  it("shows the row title, the attention state and an icon-only stale-status warning", async () => {
    await render(fakeClient(), "connected", true, { state: "needs_input", hooks: "degraded" }, { title: "Fix the sidebar" });
    await flush();
    expect(el.querySelector("[data-testid=tui-session-name]")?.textContent).toBe("Fix the sidebar");
    expect(el.querySelector("[data-testid=tui-session-state]")?.textContent?.trim()).toBe("Needs input");
    expect(el.querySelector("[data-testid=tui-hooks-degraded]")?.getAttribute("aria-label")).toBe("Live status may be stale");
    expect(el.querySelector("[data-testid=tui-hook-trust-notice]")).toBeFalsy();
    // The header carries no mode badge, attached badge or raw hook activity line: only the state, the warning and controls.
    expect(el.querySelector("[data-testid=tui-session-mode]")).toBeFalsy();
    expect(el.querySelector("[data-testid=tui-session-attached]")).toBeFalsy();
    expect(el.querySelector("[data-testid=tui-session-activity]")).toBeFalsy();
  });

  it("shows a non-blocking hook-trust notice while hooks await trust and clears it when hooks arrive", async () => {
    await render(fakeClient(), "connected", true, { state: "idle", hooks: "degraded", hookTrust: "pending" });
    await flush();
    const notice = el.querySelector("[data-testid=tui-hook-trust-notice]")!;
    expect(notice.textContent).toContain("Hooks need review");
    expect(notice.textContent).toContain("Trust all and continue");
    expect(notice.querySelectorAll("button")).toHaveLength(0);
    // The trust-specific notice replaces the generic stale-status warning.
    expect(el.querySelector("[data-testid=tui-hooks-degraded]")).toBeFalsy();
    // Hooks start arriving: the notice disappears automatically.
    await render(fakeClient(), "connected", true, { state: "idle", hooks: "ok" });
    await flush();
    expect(el.querySelector("[data-testid=tui-hook-trust-notice]")).toBeFalsy();
  });

  it("an idle TUI shows no state pill: the terminal at its prompt is the status", async () => {
    await render(fakeClient(), "connected", true, { state: "idle", hooks: "ok" });
    await flush();
    expect(el.querySelector("[data-testid=tui-session-state]")).toBeFalsy();
  });

  it("a running TUI shows the Running pill without a loading spinner", async () => {
    await render(fakeClient(), "connected", true, { state: "running" });
    await flush();
    const pill = el.querySelector("[data-testid=tui-session-state]")!;
    expect(pill.textContent?.trim()).toBe("Running");
    expect(pill.querySelector("svg, .animate-spin")).toBeNull();
  });

  it("shows the display-only permission card with no answer buttons, and clears it when the card goes", async () => {
    const card = { cardId: "c1", tool: "Bash", summary: "Bash: touch /tmp/x" };
    await render(fakeClient(), "connected", true, { state: "needs_input" }, { card });
    await flush();
    const banner = el.querySelector("[data-testid=tui-permission-card]")!;
    expect(banner.textContent).toContain("Bash: touch /tmp/x");
    expect(banner.textContent).toContain("Answer in the terminal");
    expect(banner.querySelectorAll("button")).toHaveLength(0);
    // The daemon resolved it: no banner.
    await render(fakeClient(), "connected", true, { state: "running" }, { card: undefined });
    await flush();
    expect(el.querySelector("[data-testid=tui-permission-card]")).toBeFalsy();
  });

  it("switches between the interactive terminal and the full read-only Transcript; it requests tui.transcript and never sends an SDK subscribe", async () => {
    const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }] });
    await render(c);
    await flush();
    expect(el.querySelector("[data-testid=tui-transcript-panel]")).toBeFalsy();
    expect(el.querySelector('[data-testid="tui-mode-tui"]')!.getAttribute("aria-pressed")).toBe("true");
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(el.querySelector("[data-testid=tui-transcript-panel]")).toBeTruthy();
    const log = el.querySelector<HTMLElement>('[data-testid="tui-transcript-panel"] [role="log"]')!;
    expect(log.className).toContain("no-scrollbar");
    expect(log.className).toContain("overflow-y-auto");
    expect(el.querySelector('[data-testid="tui-mode-tui"]')!.getAttribute("aria-pressed")).toBe("false");
    expect((c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.some(([m]) => m.type === "tui.transcript")).toBe(true);
    expect((c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.some(([m]) => m.type === "session.subscribe")).toBe(false);
    // Transcript mode keeps the same xterm mounted and attached (hidden keepalive): no detach, no dispose, and
    // background output still reaches xterm while the terminal is hidden.
    expect(xterm.all).toHaveLength(1);
    expect(xterm.all[0]!.disposed).toBe(false);
    expect(c.sent().some((m) => m.type === "tui.detach")).toBe(false);
    const termView = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
    expect(termView.classList.contains("hidden")).toBe(true);
    c.emit({ type: "terminal.output", terminalId: "tui:tui-s1", data: Buffer.from("background\n").toString("base64") } as never);
    await flush();
    expect(xterm.all[0]!.written).toContainEqual(bytes("background\n"));
    // Input and resize are gated while the Transcript is shown.
    const inputsWhileHidden = c.sent().filter((m) => m.type === "terminal.input").length;
    xterm.all[0]!.data!("hidden\r");
    xterm.all[0]!.resize?.({ cols: 99, rows: 33 });
    await resizeWindow();
    expect(c.sent().filter((m) => m.type === "terminal.input").length).toBe(inputsWhileHidden);
    expect(c.sent().filter((m) => m.type === "terminal.resize")).toEqual([]);
    // Switching back restores the same continuously attached terminal: no duplicate xterm, no new attach, no detach.
    el.querySelector<HTMLElement>('[data-testid="tui-mode-tui"]')!.click();
    await settle();
    await flush();
    expect(el.querySelector("[data-testid=tui-transcript-panel]")).toBeFalsy();
    expect(xterm.all).toHaveLength(1);
    expect(xterm.all[0]!.disposed).toBe(false);
    expect(termView.classList.contains("hidden")).toBe(false);
    expect((c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.filter(([m]) => m.type === "tui.attach")).toHaveLength(1);
    expect(c.sent().some((m) => m.type === "tui.detach")).toBe(false);
    xterm.all[0]!.data!("hi\r");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "hi\r" }));
  });

  it("restores a saved Transcript anchor and falls back to the newest page when the saved anchor is stale", async () => {
    const parts = Array.from({ length: 30 }, (_, i) => ({ type: "user_text" as const, id: `p${i + 1}`, text: `part ${i + 1}`, images: [] }));
    const requests: { type: string; anchor?: string }[] = [];
    const clientFor = () => {
      const c = fakeClient();
      c.request = vi.fn(async (m: { type: string; anchor?: string; sessionId?: string }) => {
        if (m.type === "tui.attach") return { sessionId: "tui-s1", terminalId: "tui:tui-s1", scrollback: "" };
        if (m.type === "tui.transcript") {
          requests.push(m);
          if (m.anchor === "p10") return { parts: parts.slice(9), older: "p10", transcriptId: "T" };
          if (m.anchor === "stale") throw Object.assign(new Error("unknown anchor: stale"), { code: "bad_request" });
          return { parts, older: "p1", transcriptId: "T" };
        }
        if (m.type === "tui.transcriptPrompts") return { transcriptId: "T", epoch: "e1", reset: true, prompts: [] };
        if (m.type === "tui.context") return {};
        return {};
      }) as never;
      return c;
    };
    const saved = vi.fn();
    await render(clientFor(), "connected", true, { state: "running", attached: true }, { mode: "transcript", transcriptScroll: { anchor: "p10", pinned: false }, onTranscriptScroll: saved });
    await flush();
    await settle();
    expect.soft(requests.some((r) => r.anchor === "p10"), "anchored page requested on restore").toBe(true);
    await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({ anchor: "p10", pinned: false })), { timeout: 1000 });

    await act(() => root.render(null));
    await settle();
    requests.length = 0;
    saved.mockClear();
    await render(clientFor(), "connected", true, { state: "running", attached: true }, { mode: "transcript", transcriptScroll: { anchor: "stale", pinned: false }, onTranscriptScroll: saved });
    await flush();
    await settle();
    expect.soft(requests.slice(0, 2).map((r) => r.anchor), "stale anchor falls back to latest page").toEqual(["stale", undefined]);
    await vi.waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({ pinned: true })), { timeout: 1000 });
  });

  it("shows the Turn navigator in Transcript mode, previews a prompt and requests the anchored page for an unloaded prompt", async () => {
    const anchors = [
      { id: "u1", question: "first question", answer: "first answer", images: 0 },
      { id: "u2", question: "second question", images: 0 },
    ];
    const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "first question", images: [] }] }, undefined, undefined, {
      prompts: () => ({ transcriptId: "t", epoch: "e1", reset: true, prompts: anchors }),
    });
    await render(c);
    await flush();
    expect(el.querySelector('[data-testid="tui-turn-navigator"]')).toBeFalsy();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    const rail = el.querySelector<HTMLElement>('[data-testid="tui-turn-navigator"]')!;
    expect(rail).toBeTruthy();
    const ticks = [...rail.querySelectorAll<HTMLElement>('[data-testid="tui-turn-tick"]')];
    expect(ticks).toHaveLength(2);
    expect(ticks[0]!.getAttribute("aria-label")).toContain("first question");
    ticks[0]!.dispatchEvent(new MouseEvent("mouseenter"));
    await settle();
    const card = el.querySelector<HTMLElement>('[data-testid="tui-turn-card"]')!;
    expect(card.textContent).toContain("first question");
    expect(card.textContent).toContain("first answer");
    ticks[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    await flush();
    const calls = (c.request as unknown as { mock: { calls: [{ type: string; anchor?: string }][] } }).mock.calls;
    expect(calls.some(([m]) => m.type === "tui.transcript" && m.anchor === "u2")).toBe(true);
    expect(ticks[1]!.getAttribute("aria-current")).toBe("true");
  });

  it("phone: the Transcript Turn navigator is a floating button with a prompt sheet; tapping a prompt loads its anchored page", async () => {
    narrow(true);
    const anchors = [
      { id: "u1", question: "first question", answer: "first answer", images: 0 },
      { id: "u2", question: "second question", images: 0 },
    ];
    const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "first question", images: [] }] }, undefined, undefined, {
      prompts: () => ({ transcriptId: "t", epoch: "e1", reset: true, prompts: anchors }),
    });
    await render(c);
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(el.querySelector('[data-testid="tui-turn-rail"]')).toBeFalsy();
    const trigger = el.querySelector<HTMLElement>('[data-testid="tui-turn-navigator"]')!;
    trigger.click();
    await settle();
    const sheet = document.querySelector<HTMLElement>('[data-testid="tui-turn-sheet"]')!;
    const items = [...sheet.querySelectorAll<HTMLElement>('[data-testid="tui-turn-sheet-item"]')];
    expect(items).toHaveLength(2);
    items[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    await flush();
    const calls = (c.request as unknown as { mock: { calls: [{ type: string; anchor?: string }][] } }).mock.calls;
    expect(calls.some(([m]) => m.type === "tui.transcript" && m.anchor === "u2")).toBe(true);
  });

  it("omits the duplicate top image preview strip in the Transcript", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "look", images: [`data:image/png;base64,${png}`] }] });
    await render(c);
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    const panel = el.querySelector<HTMLElement>('[data-testid="tui-transcript-panel"]')!;
    expect(panel.querySelector('[data-testid="tui-transcript-images"]')).toBeNull();
    expect(panel.textContent).toContain("look");
  });

  it("shows the transcript's context meter when the CLI reports context usage (Codex token_count)", async () => {
    const c = fakeClient({
      parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }],
      contextUsage: { totalTokens: 1050, maxTokens: 10000, percentage: 11, categories: [{ name: "Used", tokens: 1050, kind: "used" }, { name: "Free", tokens: 8950, kind: "free" }] },
    });
    await render(c, "connected", true, { state: "running" }, { s: codexSession });
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    const meter = el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]')!;
    expect(meter).not.toBeNull();
    expect(meter.dataset.percent).toBe("11");
    expect(meter.textContent).toContain("11%");
    expect(meter.getAttribute("aria-label")).toContain("1,050");
    expect(meter.getAttribute("aria-label")).toContain("10,000");
  });

  it("shows the context meter in the TUI Session header while the Transcript panel is closed, and hides it without usage data", async () => {
    const usage = {
      totalTokens: 1050,
      maxTokens: 10000,
      percentage: 11,
      categories: [
        { name: "Used", tokens: 1050, kind: "used" },
        { name: "Free", tokens: 8950, kind: "free" },
      ],
    };
    const headerMeter = () => el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]');
    const c = fakeClient({ parts: [], contextUsage: usage });
    await render(c, "connected", true, { state: "idle" }, { s: codexSession });
    await flush();
    expect(el.querySelector('[data-testid="tui-transcript-panel"]')).toBeFalsy();
    expect(headerMeter()).not.toBeNull();
    expect(headerMeter()!.dataset.percent).toBe("11");
    expect(headerMeter()!.textContent).toContain("11%");
    expect(headerMeter()!.getAttribute("aria-label")).toContain("1,050");
    expect(headerMeter()!.getAttribute("aria-label")).toContain("10,000");

    // A CLI / rollout without usage data (e.g. Claude): no meter, no error.
    for (const c2 of [fakeClient({ parts: [] }), fakeClient({ parts: [] }, undefined, {})]) {
      await render(c2, "connected", true, { state: "idle" }, { s: codexSession });
      await flush();
      expect(headerMeter()).toBeNull();
      expect(el.querySelector("[data-testid=tui-session-error]")).toBeNull();
    }
  });

  it("shows the same latest context usage in the header and refreshes on transcript.changed", async () => {
    const usage = (totalTokens: number, percentage: number) => ({
      totalTokens,
      maxTokens: 10000,
      percentage,
      categories: [
        { name: "Used", tokens: totalTokens, kind: "used" },
        { name: "Free", tokens: 10000 - totalTokens, kind: "free" },
      ],
    });
    const transcript = { parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }], contextUsage: usage(1050, 11) };
    const c = fakeClient(transcript);
    const codex = codexSession;
    const headerMeter = () => el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]');
    await render(c, "connected", true, { state: "running" }, { s: codex });
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(headerMeter()?.dataset.percent).toBe("11");

    // A new turn (or compaction followed by usage) updates the shared header meter.
    transcript.contextUsage = usage(3200, 32);
    await render(c, "connected", true, { state: "running" }, { s: codex, transcriptTick: 1 });
    await settle();
    await vi.waitFor(() => expect(headerMeter()?.dataset.percent).toBe("32"), { timeout: 500 });
  });

  it("shows input, output, cached input and reasoning tokens separately in the context meter breakdown", async () => {
    const usage = {
      totalTokens: 1050,
      maxTokens: 10000,
      percentage: 11,
      categories: [
        { name: "Used", tokens: 1050, kind: "used" },
        { name: "Free", tokens: 8950, kind: "free" },
      ],
      breakdown: { inputTokens: 900, outputTokens: 150, cachedInputTokens: 400, reasoningTokens: 25 },
    };
    const c = fakeClient({ parts: [], contextUsage: usage });
    await render(c, "connected", true, { state: "idle" }, { s: codexSession });
    await flush();
    const meter = el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]')!;
    const label = meter.getAttribute("aria-label") ?? "";
    expect(meter.getAttribute("title")).toBe(label);
    expect(label).toContain("Input 900");
    expect(label).toContain("Output 150");
    expect(label).toContain("Cached input 400");
    expect(label).toContain("Reasoning 25");
    // The breakdown never changes the used/window totals.
    expect(label).toContain("1,050");
    expect(label).toContain("10,000");
  });

  it("queries context usage only for the shown Session and clears it on a Session switch", async () => {
    const usage = (percentage: number) => ({
      totalTokens: percentage * 100,
      maxTokens: 10000,
      percentage,
      categories: [
        { name: "Used", tokens: percentage * 100, kind: "used" },
        { name: "Free", tokens: 10000 - percentage * 100, kind: "free" },
      ],
    });
    const transcript = { parts: [], contextUsage: usage(11) };
    const c = fakeClient(transcript);
    const contextCalls = () =>
      (c.request as unknown as { mock: { calls: [{ type: string; sessionId?: string; cwd?: string }][] } }).mock.calls.map((x) => x[0]).filter((m) => m.type === "tui.context");
    const headerMeter = () => el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]');
    const codex = codexSession;

    // Hidden tab: no query, no meter.
    await render(c, "connected", false, { state: "idle" }, { s: codex });
    await flush();
    expect(contextCalls()).toEqual([]);

    // Shown: one query for this Session only.
    await render(c, "connected", true, { state: "idle" }, { s: codex });
    await flush();
    expect(contextCalls()).toEqual([expect.objectContaining({ type: "tui.context", sessionId: "tui-s1", cwd: "/repo" })]);
    expect(headerMeter()?.dataset.percent).toBe("11");

    // Switching Sessions queries the new shown Session and replaces the old value.
    transcript.contextUsage = usage(32);
    await render(c, "connected", true, { state: "idle" }, { s: { ...codex, id: "tui-s2" } });
    await settle();
    await flush();
    expect(contextCalls().map((m) => m.sessionId)).toEqual(["tui-s1", "tui-s2"]);
    expect(headerMeter()?.dataset.percent).toBe("32");

    // Switching to a hidden Session queries nothing.
    await render(c, "connected", false, { state: "idle" }, { s: { ...codex, id: "tui-s3" } });
    await settle();
    await flush();
    expect(contextCalls().map((m) => m.sessionId)).toEqual(["tui-s1", "tui-s2"]);
  });

  it("sends no tui.context for Claude Sessions while Codex queries, and clears the meter when switching", async () => {
    const usage = {
      totalTokens: 1050,
      maxTokens: 10000,
      percentage: 11,
      categories: [
        { name: "Used", tokens: 1050, kind: "used" },
        { name: "Free", tokens: 8950, kind: "free" },
      ],
    };
    const c = fakeClient({ parts: [], contextUsage: usage });
    const contextCalls = () =>
      (c.request as unknown as { mock: { calls: [{ type: string; sessionId?: string }][] } }).mock.calls.map((x) => x[0]).filter((m) => m.type === "tui.context");
    const headerMeter = () => el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]');
    // A Claude Session (its capability table has no session-scoped context query): no request, no header meter.
    await render(c, "connected", true, { state: "idle" }, { s: session });
    await flush();
    expect(contextCalls()).toEqual([]);
    expect(headerMeter()).toBeNull();
    // Codex queries once.
    await render(c, "connected", true, { state: "idle" }, { s: codexSession });
    await settle();
    await flush();
    expect(contextCalls().map((m) => m.sessionId)).toEqual(["tui-s1"]);
    expect(headerMeter()?.dataset.percent).toBe("11");
    // Switching back to a Claude Session clears the meter and adds no request.
    await render(c, "connected", true, { state: "idle" }, { s: { ...session, id: "tui-claude" } });
    await settle();
    await flush();
    expect(contextCalls().map((m) => m.sessionId)).toEqual(["tui-s1"]);
    expect(headerMeter()).toBeNull();
  });

  it("lifts the Transcript's usage to the header on an older daemon without the query capability", async () => {
    const usage = {
      totalTokens: 1050,
      maxTokens: 10000,
      percentage: 11,
      categories: [
        { name: "Used", tokens: 1050, kind: "used" },
        { name: "Free", tokens: 8950, kind: "free" },
      ],
    };
    const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }], contextUsage: usage });
    const legacyCodex = { ...session, cli: "codex" as const };
    const contextCalls = () =>
      (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.map((x) => x[0]).filter((m) => m.type === "tui.context");
    await render(c, "connected", true, { state: "idle" }, { s: legacyCodex });
    await flush();
    expect(el.querySelector('[data-testid="tui-session-header"] [data-testid="context-meter"]')).toBeNull();
    expect(el.querySelector("[data-testid=tui-session-error]")).toBeNull();
    expect(contextCalls()).toEqual([]);
    // The Transcript's tui.transcript page carries usage on an older daemon; the Session header shows it.
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]')?.dataset.percent).toBe("11");
  });

  it("stops querying when a daemon that advertises tui.context rejects it as unknown_type", async () => {
    const c = fakeClient({ parts: [] }, undefined, "unsupported");
    const contextCalls = () =>
      (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.map((x) => x[0]).filter((m) => m.type === "tui.context");
    await render(c, "connected", true, { state: "idle" }, { s: codexSession });
    await flush();
    expect(contextCalls()).toHaveLength(1);
    await render(c, "connected", true, { state: "idle" }, { s: codexSession, transcriptTick: 2 });
    await settle();
    await flush();
    expect(contextCalls()).toHaveLength(1);
    expect(el.querySelector("[data-testid=tui-session-error]")).toBeNull();
  });

  it("shares the tui.context result in the header for a Pi Session and hides the meter without usage", async () => {
    const usage = (totalTokens: number, percentage: number) => ({
      totalTokens,
      maxTokens: 10000,
      percentage,
      categories: [
        { name: "Used", tokens: totalTokens, kind: "used" },
        { name: "Free", tokens: 10000 - totalTokens, kind: "free" },
      ],
    });
    const piSession: SessionInfo = { ...session, cli: "pi", capabilities: { ...TEST_CAPABILITIES, contextMeter: { supported: true, contextMeterQuery: true as const } } };
    const headerMeter = () => el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]');
    const contextSessionIds = (client: ReturnType<typeof fakeClient>) =>
      (client.request as unknown as { mock: { calls: [{ type: string; sessionId?: string }][] } }).mock.calls.map((x) => x[0]).filter((m) => m.type === "tui.context").map((m) => m.sessionId);

    // The transcript page carries an older value; the shared tui.context answer wins on both surfaces.
    const transcript = { parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }], contextUsage: usage(1100, 11) };
    const c = fakeClient(transcript, undefined, { contextUsage: usage(4200, 42) });
    await render(c, "connected", true, { state: "idle" }, { s: piSession });
    await flush();
    expect(headerMeter()?.dataset.percent).toBe("42");
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(headerMeter()?.dataset.percent).toBe("42");
    expect(headerMeter()?.getAttribute("aria-label")).toContain("4,200");
    expect(contextSessionIds(c)).toEqual(["tui-s1"]);

    // No trustworthy usage (the query answers empty): both surfaces hide the meter instead of showing zero.
    const empty = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }] }, undefined, {});
    await render(empty, "connected", true, { state: "idle" }, { s: { ...piSession, id: "tui-s2" } });
    await settle();
    await flush();
    expect(headerMeter()).toBeNull();
    expect(contextSessionIds(empty)).toEqual(["tui-s2"]);
  });

  it("shows no header context meter when the CLI capability table lacks contextMeter", async () => {
    const c = fakeClient({
      parts: [],
      contextUsage: {
        totalTokens: 1050,
        maxTokens: 10000,
        percentage: 11,
        categories: [
          { name: "Used", tokens: 1050, kind: "used" },
          { name: "Free", tokens: 8950, kind: "free" },
        ],
      },
    });
    await render(c, "connected", true, { state: "idle" }, { s: { ...session, cli: "codex", capabilities: TEST_GAP_CAPABILITIES } });
    await flush();
    expect(el.querySelector('[data-testid="tui-session-header"] [data-testid="context-meter"]')).toBeNull();
  });

  it("loads a transcript image a page left out from the transcript file (prompt strip and Read card)", async () => {
    const c = fakeClient({
      parts: [
        { type: "user_text", id: "u1", text: "look", images: [omittedImage("image/png", 1024)] },
        { type: "tool_call", id: "t1", toolUseId: "t1", tool: "Read", input: { file_path: "/repo/a.png" }, status: "done" },
        { type: "tool_result", id: "t1:result", toolUseId: "t1", isError: false, output: [{ type: "image", source: { type: "omitted", media_type: "image/png", bytes: 1024 } }] },
      ],
    });
    await render(c);
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    // The Read card is collapsed until opened.
    el.querySelector<HTMLElement>('[data-testid="tool-card"] button')!.click();
    await settle();
    await flush();
    await vi.waitFor(() => {
      expect(c.sent()).toContainEqual({ type: "tui.transcriptMedia", sessionId: "tui-s1", partId: "u1", index: 0, cwd: "/repo" });
      expect(c.sent()).toContainEqual({ type: "tui.transcriptMedia", sessionId: "tui-s1", partId: "t1:result", index: 0, cwd: "/repo" });
      const srcs = [...el.querySelectorAll("img")].map((i) => i.getAttribute("src"));
      expect(srcs).toContain("/media/t/u1/0.png");
      expect(srcs).toContain("/media/t/t1:result/0.png");
    });
  });

  it("refetches the transcript on a transcript.changed tick", async () => {
    const c = fakeClient({ parts: [] });
    await render(c, "connected", true, { state: "running" }, { transcriptTick: 0 });
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    const transcripts = () => (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.filter(([m]) => m.type === "tui.transcript").length;
    const before = transcripts();
    await render(c, "connected", true, { state: "running" }, { transcriptTick: 1 });
    await settle();
    await vi.waitFor(() => expect(transcripts()).toBeGreaterThan(before), { timeout: 500 });
  });

  it("renders a Codex transcript (titles, messages, Bash card, errors, compaction, subagent) through the same read-only panel", async () => {
    const parts = [
      { type: "user_text", id: "item_u1", text: "say hi", images: [] },
      { type: "tool_call", id: "call_1", toolUseId: "call_1", tool: "Bash", input: { command: "echo hi-from-codex", workdir: "/repo" }, status: "done" },
      { type: "tool_result", id: "call_1:result", toolUseId: "call_1", output: "hi-from-codex\n", isError: false },
      { type: "assistant_text", id: "msg_a1", text: "done with the shell", streaming: false },
      { type: "notice", id: "error:turn-2", level: "warning", text: "stream disconnected before completion" },
      { type: "compaction", id: "compaction:1", summary: "Summary of the earlier conversation." },
      { type: "subagent", id: "call_spawn_1", toolUseId: "call_spawn_1", description: "Do a tiny side task", status: "done", startedAt: 1797590000800, endedAt: 1797590000900 },
      { type: "user_text", id: "item_child_u1", text: "side prompt", images: [], parentId: "call_spawn_1" },
      { type: "assistant_text", id: "msg_ca1", text: "subok", streaming: false, parentId: "call_spawn_1" },
    ];
    const c = fakeClient({ parts, title: "say hi" });
    await render(c, "connected", true, { state: "running" }, { s: { ...session, cli: "codex" }, title: "say hi" });
    await flush();
    expect(el.querySelector("[data-testid=tui-session-name]")?.textContent).toBe("say hi");
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    await vi.waitFor(() => {
      expect(el.textContent).toContain("say hi");
      expect(el.textContent).toContain("done with the shell");
      expect(el.textContent).toContain("stream disconnected before completion");
      expect(el.querySelector('[data-testid="notice"]')?.textContent).toContain("stream disconnected before completion");
      expect(el.querySelector('[data-testid="compaction"]')).toBeTruthy();
      expect(el.querySelector('[data-testid="compaction-summary"]')?.textContent).toContain("Summary of the earlier conversation.");
      expect(el.querySelector('[data-testid="tool-card"]')).toBeTruthy();
      expect(el.querySelector('[data-testid="subagent"]')).toBeTruthy();
    });
    // Tool cards are collapsed until opened; the Bash body shows the command and its output.
    el.querySelector<HTMLElement>('[data-testid="tool-card"] button')!.click();
    await settle();
    await flush();
    expect(el.querySelector('[data-testid="bash-command"]')?.textContent).toContain("echo hi-from-codex");
    expect(el.querySelector('[data-testid="tool-card"]')?.textContent).toContain("hi-from-codex");
    // The subagent run opens to its child rollout parts.
    el.querySelector<HTMLElement>('[data-testid="subagent"] button')!.click();
    await settle();
    await flush();
    expect(el.querySelector('[data-testid="subagent"]')?.textContent).toContain("Do a tiny side task");
    expect(el.querySelector('[data-testid="subagent"]')?.textContent).toContain("subok");
  });
});

describe("M3 phone key bar in the pane", () => {
  const press = (id: string) => el.querySelector<HTMLElement>(`[data-testid="tui-key-${id}"]`)!.click();

  it("sends Esc, Tab and the arrows through the one terminal.input path on the tui: id", async () => {
    const c = fakeClient();
    await render(c);
    await flush();
    press("esc");
    press("tab");
    press("right");
    await settle();
    expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([
      expect.objectContaining({ terminalId: "tui:tui-s1", data: "\x1b" }),
      expect.objectContaining({ terminalId: "tui:tui-s1", data: "\t" }),
      expect.objectContaining({ terminalId: "tui:tui-s1", data: "\x1b[C" }),
    ]);
  });

  it("a hidden tab sends nothing: neither typed xterm input nor a key-bar key (focusedOnly, C4)", async () => {
    const c = fakeClient();
    await render(c, "connected", false);
    await flush();
    // The xterm itself (a hardware keyboard) must be refused too, not only the bar.
    xterm.all[0]!.data!("x");
    press("esc");
    press("ctrl-c");
    await settle();
    expect(c.sent().filter((m) => m.type === "terminal.input")).toEqual([]);
  });

  it("Ctrl+C copies a selection and interrupts without one", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText, readText: async () => "" } });
    const c = fakeClient();
    await render(c);
    await flush();
    const t = xterm.all[0]!;
    press("ctrl-c");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", data: "\x03" }));
    t.selection = "picked text";
    press("ctrl-c");
    await settle();
    expect(writeText).toHaveBeenCalledWith("picked text");
    expect(c.sent().filter((m) => m.type === "terminal.input" && m.data === "\x03")).toHaveLength(1);
  });

  it("the Ctrl latch turns the next typed letter into its control byte and clears itself", async () => {
    const c = fakeClient();
    await render(c);
    await flush();
    press("ctrl");
    await settle();
    expect(el.querySelector('[data-testid="tui-key-ctrl"]')!.getAttribute("aria-pressed")).toBe("true");
    xterm.all[0]!.data!("a");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", data: "\x01" }));
    // The latch is used: the next letter is ordinary.
    xterm.all[0]!.data!("b");
    await settle();
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", data: "b" }));
  });

  it("an exited session has no key bar (Resume replaces it)", async () => {
    await render(fakeClient(), "connected", true, { state: "exited" });
    await flush();
    expect(el.querySelector('[data-testid="tui-mobile-keys"]')).toBeFalsy();
  });
});

describe("A5 exited sessions never attach", () => {
  it("an exited session on mount shows the header + Resume menu and sends no tui.attach (no session_not_found)", async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" });
    await flush();
    expect(attaches(c)).toBe(0);
    expect(el.querySelector('[data-testid="tui-header-menu"]')).toBeTruthy();
    await headerMenu();
    expect(document.querySelector('[data-testid="action-restart"]')).toBeTruthy();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    // The daemon's restart frame is the fresh runtime's live state: idle at the CLI prompt, not running.
    await render(c, "connected", true, { state: "idle" });
    await flush();
    // The exited → idle frame re-attaches (reattachTick); the same xterm keeps the pane.
    expect(attaches(c)).toBeGreaterThanOrEqual(1);
    expect(c.sent().some((m) => m.type === "tui.detach")).toBe(false);
    expect(xterm.all).toHaveLength(1);
  });

  it("an exited session's body shows a Resume button: the same shell action as the header menu", async () => {
    const onAction = vi.fn();
    await render(fakeClient(), "connected", true, { state: "exited" }, { onHeaderAction: onAction });
    await flush();
    const bar = el.querySelector<HTMLElement>('[data-testid="tui-closed-bar"]')!;
    expect(bar).toBeTruthy();
    expect(bar.textContent).toContain("Session closed");
    const button = bar.querySelector<HTMLButtonElement>('[data-testid="tui-resume"]')!;
    expect(button.textContent).toContain("Resume");
    button.click();
    await settle();
    // The pane sends no request of its own: the shell's tui.restart handler owns the lifecycle (and opens the tab).
    expect(onAction).toHaveBeenCalledWith("restart");
  });

  it("no Resume bar while running; an external row gets Resume instead", async () => {
    await render(fakeClient(), "connected", true, { state: "running" });
    await flush();
    expect(el.querySelector('[data-testid="tui-closed-bar"]')).toBeFalsy();
    await render(fakeClient(), "connected", true, { state: "exited" }, { s: { ...session, external: true } });
    await flush();
    // An external row has no record to restart: its exited state offers the adoption action, not Resume.
    expect(el.querySelector('[data-testid="tui-closed-bar"]')).toBeFalsy();
    expect(el.querySelector('[data-testid="tui-external-exited"]')).toBeTruthy();
  });

  it("an external conversation whose terminal exited offers Resume instead of the running notice", async () => {
    const onAction = vi.fn();
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" }, { s: { ...session, external: true }, onHeaderAction: onAction });
    await flush();
    expect(el.querySelector('[data-testid="tui-external-notice"]')).toBeFalsy();
    const bar = el.querySelector<HTMLElement>('[data-testid="tui-external-exited"]')!;
    expect(bar.textContent).toContain("Resume");
    const button = bar.querySelector<HTMLButtonElement>('[data-testid="tui-continue"]')!;
    expect(button.textContent).toContain("Resume");
    button.click();
    await settle();
    expect(onAction).toHaveBeenCalledWith("restart");
    expect(c.sent().some((m) => m.type === "tui.create")).toBe(false);
  });

  it("an exited external conversation whose CLI lacks continueInTui is shown read-only without a Resume button", async () => {
    const caps = { ...session.capabilities, continueInTui: { supported: false, reason: "no holder probe" } };
    await render(fakeClient(), "connected", true, { state: "exited" }, { s: { ...session, external: true, cli: "pi", capabilities: caps } });
    await flush();
    expect(el.querySelector('[data-testid="tui-external-exited"]')).toBeFalsy();
    expect(el.querySelector('[data-testid="tui-continue"]')).toBeFalsy();
    expect(el.querySelector('[data-testid="tui-external-readonly-notice"]')?.textContent).toContain("read-only");
  });

  it("an exited external Pi conversation whose holder probe is available offers Resume", async () => {
    const onAction = vi.fn();
    const caps = { ...session.capabilities, continueInTui: { supported: true } };
    await render(fakeClient(), "connected", true, { state: "exited" }, { s: { ...session, external: true, cli: "pi", capabilities: caps }, onHeaderAction: onAction });
    await flush();
    expect(el.querySelector('[data-testid="tui-external-readonly-notice"]')).toBeFalsy();
    const bar = el.querySelector<HTMLElement>('[data-testid="tui-external-exited"]')!;
    expect(bar).toBeTruthy();
    bar.querySelector<HTMLButtonElement>('[data-testid="tui-continue"]')!.click();
    await settle();
    expect(onAction).toHaveBeenCalledWith("restart");
  });

  it("a live external Pi conversation (held state) shows the read-only terminal notice without Continue", async () => {
    const caps = { ...session.capabilities, continueInTui: { supported: true } };
    await render(fakeClient(), "connected", true, { state: "idle" }, { s: { ...session, external: true, cli: "pi", state: "idle", capabilities: caps } });
    await flush();
    expect(el.querySelector('[data-testid="tui-external-notice"]')).toBeTruthy();
    expect(el.querySelector('[data-testid="tui-external-exited"]')).toBeFalsy();
    expect(el.querySelector('[data-testid="tui-continue"]')).toBeFalsy();
  });
});

describe("A3 pasted/dropped files become terminal input paths", () => {
  const file = (name = "shot.png") => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
  const event = (type: "paste" | "drop", f: File) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { files: [f] } });
    Object.defineProperty(e, "dataTransfer", { value: { files: [f], types: ["Files"] } });
    return e;
  };
  const pane = () => el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;

  it("a pasted image is uploaded and its local path + space is sent into terminal.input (never screen-parsed)", async () => {
    const onUpload = vi.fn(async () => "/uploads/u-1/shot.png");
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await flush();
    expect(onUpload).toHaveBeenCalledWith(expect.objectContaining({ name: "shot.png" }));
    expect(c.sent()).toContainEqual(expect.objectContaining({ type: "terminal.input", terminalId: "tui:tui-s1", data: "/uploads/u-1/shot.png " }));
  });

  it("a dropped file takes the same path; a failed upload surfaces its error", async () => {
    const onUpload = vi.fn(async () => Promise.reject(new Error("too large")));
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("drop", file("big.png"))));
    await flush();
    expect(onUpload).toHaveBeenCalledTimes(1);
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toContain("too large");
  });

  it("an exited session accepts no file (there is no terminal to type into)", async () => {
    const onUpload = vi.fn(async () => "/u/x.png");
    const c = fakeClient();
    await render(c, "connected", true, { state: "exited" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await flush();
    expect(onUpload).not.toHaveBeenCalled();
  });

  it("a session whose CLI lacks image paste takes no pasted or dropped file (GH-54)", async () => {
    const onUpload = vi.fn(async () => "/u/x.png");
    const c = fakeClient();
    const codex = { ...session, cli: "codex" as const, capabilities: TEST_GAP_CAPABILITIES };
    await render(c, "connected", true, { state: "running" }, { s: codex, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await act(async () => pane().dispatchEvent(event("drop", file())));
    await flush();
    expect(onUpload).not.toHaveBeenCalled();
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
  });

  it("a Claude session keeps file paste (GH-54)", async () => {
    const onUpload = vi.fn(async () => "/u/x.png");
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await flush();
    expect(onUpload).toHaveBeenCalledTimes(1);
  });
});

describe("Codex image paste attaches through the daemon", () => {
  const file = (name = "shot.png") => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
  const event = (type: "paste" | "drop", f: File) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { files: [f] } });
    Object.defineProperty(e, "dataTransfer", { value: { files: [f], types: ["Files"] } });
    return e;
  };
  const pane = () => el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;

  it("a pasted image asks the daemon to attach the uploaded path instead of typing it", async () => {
    const onUpload = vi.fn(async () => "/uploads/u-1/Screenshot 2026.png");
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => ({}) });
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await flush();
    expect(onUpload).toHaveBeenCalledWith(expect.objectContaining({ name: "shot.png" }));
    expect(c.sent()).toContainEqual({ type: "tui.imagePaste", sessionId: "tui-s1", path: "/uploads/u-1/Screenshot 2026.png" });
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")).toBeFalsy();
  });

  it("a dropped image takes the same daemon attach path", async () => {
    const onUpload = vi.fn(async () => "/uploads/u-1/dropped.png");
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => ({}) });
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("drop", file("dropped.png"))));
    await flush();
    expect(c.sent()).toContainEqual({ type: "tui.imagePaste", sessionId: "tui-s1", path: "/uploads/u-1/dropped.png" });
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
  });

  it("a refused attachment leaves the prompt text unchanged and shows the daemon's error", async () => {
    const onUpload = vi.fn(async () => "/uploads/u-1/notes.bmp");
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => Promise.reject(new Error("Codex can only attach PNG, JPEG, GIF or WebP images: notes.bmp")) });
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file("notes.bmp"))));
    await flush();
    expect(c.sent()).toContainEqual({ type: "tui.imagePaste", sessionId: "tui-s1", path: "/uploads/u-1/notes.bmp" });
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toContain("PNG, JPEG, GIF or WebP");
  });

  it("an upload failure shows its error without asking to attach or touching the prompt", async () => {
    const onUpload = vi.fn(async () => Promise.reject(new Error("too large")));
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => ({}) });
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("drop", file("big.png"))));
    await flush();
    expect(onUpload).toHaveBeenCalledTimes(1);
    expect(c.sent().some((m) => m.type === "tui.imagePaste" || m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toContain("too large");
  });
});

describe("Pi image paste attaches through the daemon bridge", () => {
  const file = (name = "shot.png") => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
  const event = (type: "paste" | "drop", f: File) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "clipboardData", { value: { files: [f] } });
    Object.defineProperty(e, "dataTransfer", { value: { files: [f], types: ["Files"] } });
    return e;
  };
  const pane = () => el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;

  it.each(["paste", "drop"] as const)("a Pi session %s asks the daemon to attach the uploaded image instead of typing its path", async (kind) => {
    const onUpload = vi.fn(async () => `/uploads/session-1/${kind}.png`);
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => ({}) });
    await render(c, "connected", true, { state: "running" }, { s: piPasteSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event(kind, file(`${kind}.png`))));
    await flush();
    expect(onUpload).toHaveBeenCalledWith(expect.objectContaining({ name: `${kind}.png` }));
    expect(c.sent()).toContainEqual({ type: "tui.imagePaste", sessionId: "tui-s1", path: `/uploads/session-1/${kind}.png` });
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")).toBeFalsy();
  });

  it("a paste on xterm's hidden textarea is caught before xterm's own paste handler stops propagation", async () => {
    const onUpload = vi.fn(async () => "/uploads/session-1/textarea.png");
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => ({}) });
    await render(c, "connected", true, { state: "running" }, { s: piPasteSession, onUpload });
    await flush();
    const ta = el.querySelector<HTMLTextAreaElement>("textarea.xterm-helper-textarea")!;
    // xterm's paste listener on its textarea stops propagation and only pastes text; the pane must see the paste first.
    ta.addEventListener("paste", (e) => e.stopPropagation());
    await act(async () => ta.dispatchEvent(event("paste", file("textarea.png"))));
    await flush();
    expect(onUpload).toHaveBeenCalledWith(expect.objectContaining({ name: "textarea.png" }));
    expect(c.sent()).toContainEqual({ type: "tui.imagePaste", sessionId: "tui-s1", path: "/uploads/session-1/textarea.png" });
  });

  it("a Pi session shows the daemon's validation error without sending terminal input", async () => {
    const onUpload = vi.fn(async () => "/uploads/session-1/anim.png");
    const c = fakeClient({ parts: [] }, undefined, undefined, { imagePaste: () => Promise.reject(new Error("Pi can only attach PNG, JPEG, GIF or WebP images: fake.png")) });
    await render(c, "connected", true, { state: "running" }, { s: piPasteSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file("fake.png"))));
    await flush();
    expect(c.sent()).toContainEqual({ type: "tui.imagePaste", sessionId: "tui-s1", path: "/uploads/session-1/anim.png" });
    expect(c.sent().some((m) => m.type === "terminal.input")).toBe(false);
    expect(el.querySelector("[data-testid=tui-session-error]")?.textContent).toContain("Pi can only attach PNG, JPEG, GIF or WebP images");
  });

  it("a Pi session with the imagePaste capability gap blocks paste/drop", async () => {
    const onUpload = vi.fn(async () => "/uploads/session-1/shot.png");
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { s: piGapSession, onUpload });
    await flush();
    await act(async () => pane().dispatchEvent(event("paste", file())));
    await act(async () => pane().dispatchEvent(event("drop", file("dropped.png"))));
    await flush();
    expect(onUpload).not.toHaveBeenCalled();
    expect(c.sent().some((m) => m.type === "tui.imagePaste" || m.type === "terminal.input")).toBe(false);
  });
});

it("an external TUI row shows the read-only transcript and never attaches (the terminal owns the PTY)", async () => {
  const c = fakeClient({ parts: [{ type: "user_text", id: "u1", text: "hello", images: [] }] });
  await render(c, "connected", true, { state: "idle" }, { s: { ...session, state: "idle", external: true } });
  await flush();
  expect(document.querySelector('[data-testid="tui-external-notice"]')).toBeTruthy();
  const calls = (c.request as unknown as { mock: { calls: [{ type: string; cwd?: string }][] } }).mock.calls.map((x) => x[0]);
  expect(calls.some((m) => m.type === "tui.attach")).toBe(false);
  expect(calls.some((m) => m.type === "tui.transcript" && m.cwd === "/repo")).toBe(true);
  expect(xterm.all.length).toBe(0);
  // The timeline sits in a flex column that gives it the panel's height: a plain block let it grow to the whole
  // transcript, so the panel did not scroll and the newest messages were out of reach.
  const log = document.querySelector('[data-testid="tui-transcript-panel"] [role="log"]');
  expect(log?.parentElement?.parentElement?.className).toContain("flex");
});


describe("terminal [Image #N] previews", () => {
  const rect = (w: number, h: number) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const frame = () => act(async () => void (await new Promise<void>((r) => requestAnimationFrame(() => r()))));

  it("underlines the placeholder, shows a thumbnail after hover and opens the lightbox on click", async () => {
    const c = fakeClient();
    await render(c);
    await flush();
    const t = xterm.all[0]!;
    t.lineText = (y) => (y === 0 ? "x [Image #1] y" : "");
    const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
    const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
    screen.getBoundingClientRect = () => rect(800, 240); // 80 cols × 24 rows = 10 px cells
    pane.getBoundingClientRect = () => rect(800, 240);
    await act(async () => t.onRender?.());
    await frame();
    expect(el.querySelectorAll('[data-testid="terminal-image-link"]')).toHaveLength(1);
    expect(el.querySelector<HTMLElement>('[data-testid="terminal-image-link"]')?.dataset.imageN).toBe("1");

    // Column 4 is inside `[Image #1]` ("x " is columns 0-1, the placeholder is 2-11).
    await act(async () => void pane.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 45, clientY: 5, pointerType: "mouse" })));
    await act(async () => void (await new Promise((r) => setTimeout(r, 180))));
    expect(c.sent()).toContainEqual({ type: "tui.image", sessionId: "tui-s1", n: 1, occurrence: 0 });
    const thumb = el.querySelector<HTMLElement>('[data-testid="terminal-image-thumb"]');
    expect(thumb).not.toBeNull();
    expect(thumb!.querySelector("img")?.getAttribute("src")).toBe("/media/x/1.png");

    await act(async () => {
      pane.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 45, clientY: 5 }));
      pane.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, clientX: 45, clientY: 5 }));
    });
    await vi.waitFor(() => expect(document.querySelector('[data-testid="image-lightbox"] img')?.getAttribute("src")).toBe("/media/x/1.png"));

    // Leaving hides the thumbnail.
    await act(async () => void pane.dispatchEvent(new PointerEvent("pointerleave")));
    expect(el.querySelector('[data-testid="terminal-image-thumb"]')).toBeNull();
  });

  it("puts the underline on the placeholder's cell columns after wide (CJK) text", async () => {
    const c = fakeClient();
    await render(c);
    await flush();
    const t = xterm.all[0]!;
    const text = "功能 [Image #1]";
    const cells = [
      { width: 2, chars: "功" },
      { width: 0, chars: "" },
      { width: 2, chars: "能" },
      { width: 0, chars: "" },
      { width: 1, chars: " " },
      ...[..."[Image #1]"].map((chars) => ({ width: 1, chars })),
    ];
    t.lineText = (y) => (y === 0 ? text : "");
    t.cellAt = (x, y) => (y === 0 ? cells[x] : { width: 1, chars: "" });
    const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
    const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
    screen.getBoundingClientRect = () => rect(800, 240); // 80 cols × 24 rows = 10 px cells
    pane.getBoundingClientRect = () => rect(800, 240);
    await act(async () => t.onRender?.());
    await frame();
    const link = el.querySelector<HTMLElement>('[data-testid="terminal-image-link"]')!;
    expect(link.dataset.imageN).toBe("1");
    expect(link.style.left).toBe("50px"); // 2 wide cells + 1 space = 5 columns
    expect(link.style.width).toBe("100px"); // 10 columns
  });

  it("a hidden tab clears overlays and skips cell scans on render/scroll, then rescans when visible again", { tags: ["regression"] }, async () => {
    const c = fakeClient();
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession, visible: true });
    await flush();
    const t = xterm.all[0]!;
    const lineText = vi.fn((y: number) => (y === 0 ? "› [Image #1]" : ""));
    t.lineText = lineText;
    const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
    const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
    screen.getBoundingClientRect = () => rect(800, 240);
    pane.getBoundingClientRect = () => rect(800, 240);
    await act(async () => t.onRender?.());
    await frame();
    expect(el.querySelectorAll('[data-testid="terminal-image-link"]')).toHaveLength(1);
    // Hide the tab: the overlay goes away and neither render nor scroll scans the terminal cells.
    await render(c, "connected", false, { state: "running" }, { s: daemonPasteSession, visible: false });
    await flush();
    expect(el.querySelectorAll('[data-testid="terminal-image-link"]')).toHaveLength(0);
    lineText.mockClear();
    await act(async () => {
      t.onRender?.();
      t.onScroll?.();
    });
    await frame();
    expect(lineText).not.toHaveBeenCalled();
    expect(el.querySelectorAll('[data-testid="terminal-image-link"]')).toHaveLength(0);
    // Visible again: the overlay rescans without needing a new render/scroll event.
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession, visible: true });
    await flush();
    await frame();
    await frame();
    expect(lineText).toHaveBeenCalled();
    expect(el.querySelectorAll('[data-testid="terminal-image-link"]')).toHaveLength(1);
  });

  const hoverFirstImage = async (c: ReturnType<typeof fakeClient>, s: SessionInfo = daemonPasteSession) => {
    await render(c, "connected", true, { state: "running" }, { s });
    await flush();
    const t = xterm.all[0]!;
    t.lineText = (y) => (y === 0 ? "› [Image #1]" : "");
    const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
    const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
    screen.getBoundingClientRect = () => rect(800, 240);
    pane.getBoundingClientRect = () => rect(800, 240);
    await act(async () => t.onRender?.());
    await frame();
    // Column 4 is inside `[Image #1]`.
    await act(async () => void pane.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 45, clientY: 5, pointerType: "mouse" })));
    await act(async () => void (await new Promise((r) => setTimeout(r, 180))));
  };

  it("shows a Codex pasted-image thumbnail when the daemon resolves a validated image file", async () => {
    const c = fakeClient();
    await hoverFirstImage(c);
    expect(c.sent()).toContainEqual({ type: "tui.image", sessionId: "tui-s1", n: 1, occurrence: 0 });
    const thumb = el.querySelector<HTMLElement>('[data-testid="terminal-image-thumb"]');
    expect(thumb?.querySelector("img")?.getAttribute("src")).toBe("/media/x/1.png");
  });

  it("shows a Pi pasted-image thumbnail through the same [Image #N] preview", async () => {
    const c = fakeClient();
    await hoverFirstImage(c, piPasteSession);
    expect(c.sent()).toContainEqual({ type: "tui.image", sessionId: "tui-s1", n: 1, occurrence: 0 });
    expect(el.querySelector<HTMLElement>('[data-testid="terminal-image-thumb"] img')?.getAttribute("src")).toBe("/media/x/1.png");
  });

  it("asks for the hovered marker occurrence when two turns reuse [Image #1]", async () => {
    const c = fakeClient({ parts: [] }, undefined, undefined, {
      image: (m) => ({ url: `/media/x/${m.n}-${m.occurrence}.png`, mime: "image/png", size: 1, mtime: 1 }),
    });
    await render(c, "connected", true, { state: "running" }, { s: daemonPasteSession });
    await flush();
    const t = xterm.all[0]!;
    t.lineText = (y) => (y === 0 ? "› [Image #1] first" : y === 1 ? "› [Image #1] second" : "");
    const screen = el.querySelector<HTMLElement>(".xterm-screen")!;
    const pane = el.querySelector<HTMLElement>('[data-testid="terminal-view"]')!;
    screen.getBoundingClientRect = () => rect(800, 240);
    pane.getBoundingClientRect = () => rect(800, 240);
    await act(async () => t.onRender?.());
    await frame();
    // Hover the first marker on row 0: occurrence 0.
    await act(async () => void pane.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 45, clientY: 5, pointerType: "mouse" })));
    await act(async () => void (await new Promise((r) => setTimeout(r, 180))));
    expect(c.sent()).toContainEqual({ type: "tui.image", sessionId: "tui-s1", n: 1, occurrence: 0 });
    expect(el.querySelector<HTMLElement>('[data-testid="terminal-image-thumb"] img')?.getAttribute("src")).toBe("/media/x/1-0.png");
    // Hover the second marker on row 1: occurrence 1 resolves its own turn's image.
    await act(async () => void pane.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 45, clientY: 15, pointerType: "mouse" })));
    await act(async () => void (await new Promise((r) => setTimeout(r, 180))));
    expect(c.sent()).toContainEqual({ type: "tui.image", sessionId: "tui-s1", n: 1, occurrence: 1 });
    expect(el.querySelector<HTMLElement>('[data-testid="terminal-image-thumb"] img')?.getAttribute("src")).toBe("/media/x/1-1.png");
  });

  it("shows no thumbnail and no error when the daemon cannot resolve the marker's image", async () => {
    const c = fakeClient({ parts: [] }, undefined, undefined, { image: () => Promise.reject(new Error("not_found")) });
    await hoverFirstImage(c);
    expect(c.sent()).toContainEqual({ type: "tui.image", sessionId: "tui-s1", n: 1, occurrence: 0 });
    expect(el.querySelector('[data-testid="terminal-image-thumb"]')).toBeNull();
    expect(document.querySelector('[data-testid="image-lightbox"]')).toBeNull();
    expect(el.querySelector('[data-testid="tui-session-error"]')).toBeNull();
  });
});

describe("transcript visibility and coalesced refresh", () => {
  const countType = (c: ReturnType<typeof fakeClient>, type: string) =>
    (c.request as unknown as { mock: { calls: [{ type: string }][] } }).mock.calls.filter(([m]) => m.type === type).length;
  const usage = (percentage: number) => ({
    totalTokens: percentage * 100,
    maxTokens: 10000,
    percentage,
    categories: [
      { name: "Used", tokens: percentage * 100, kind: "used" },
      { name: "Free", tokens: 10000 - percentage * 100, kind: "free" },
    ],
  });
  const userText = (id: string, text: string) => ({ type: "user_text", id, text, images: [] });

  it("keeps a hidden Transcript panel completely quiet and catches up once with the latest content on visible", async () => {
    vi.useFakeTimers();
    try {
      const transcript: { parts: unknown[]; contextUsage?: unknown; transcriptId?: string } = { parts: [userText("u1", "first")], contextUsage: usage(11), transcriptId: "t" };
      const c = fakeClient(transcript);
      await render(c, "connected", true, { state: "running" }, { s: codexSession, transcriptTick: 0 });
      await settle();
      expect(countType(c, "tui.context")).toBe(1);
      el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
      await settle();
      expect(countType(c, "tui.transcript")).toBe(1);
      expect(countType(c, "tui.transcriptPrompts")).toBe(1);

      // Hidden tab: ticks only mark dirty, no transcript/prompts/context requests, no merge.
      await render(c, "connected", false, { state: "running" }, { s: codexSession, transcriptTick: 0, visible: false });
      await settle();
      const before = { t: countType(c, "tui.transcript"), p: countType(c, "tui.transcriptPrompts"), ctx: countType(c, "tui.context") };
      transcript.parts = [userText("u1", "first"), userText("u2", "latest while hidden")];
      for (let i = 1; i <= 5; i++) await render(c, "connected", false, { state: "running" }, { s: codexSession, transcriptTick: i, visible: false });
      await settle();
      await vi.advanceTimersByTimeAsync(500);
      await settle();
      expect(el.querySelector('[data-testid="tui-transcript-panel"]')?.textContent).not.toContain("latest while hidden");
      expect(countType(c, "tui.transcript")).toBe(before.t);
      expect(countType(c, "tui.transcriptPrompts")).toBe(before.p);
      expect(countType(c, "tui.context")).toBe(before.ctx);

      // Visible again: one coalesced catch-up round of all three requests, showing the latest page.
      await render(c, "connected", true, { state: "running" }, { s: codexSession, transcriptTick: 5, visible: true });
      await settle();
      await vi.advanceTimersByTimeAsync(150);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before.t + 1);
      expect(countType(c, "tui.transcriptPrompts")).toBe(before.p + 1);
      expect(countType(c, "tui.context")).toBe(before.ctx + 1);
      expect(el.querySelector('[data-testid="tui-transcript-panel"]')?.textContent).toContain("latest while hidden");
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces 20 visible transcript.changed ticks within 100 ms into one round of transcript, prompts and context", async () => {
    vi.useFakeTimers();
    try {
      const transcript: { parts: unknown[]; contextUsage?: unknown; transcriptId?: string } = { parts: [userText("u1", "one")], contextUsage: usage(11), transcriptId: "t" };
      const c = fakeClient(transcript);
      await render(c, "connected", true, { state: "running" }, { s: codexSession, transcriptTick: 0 });
      await settle();
      el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
      await settle();
      const before = { t: countType(c, "tui.transcript"), p: countType(c, "tui.transcriptPrompts"), ctx: countType(c, "tui.context") };
      for (let i = 1; i <= 20; i++) {
        transcript.contextUsage = usage(11 + i);
        await render(c, "connected", true, { state: "running" }, { s: codexSession, transcriptTick: i });
      }
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before.t);
      await vi.advanceTimersByTimeAsync(99);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before.t);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before.t + 1);
      expect(countType(c, "tui.transcriptPrompts")).toBe(before.p + 1);
      expect(countType(c, "tui.context")).toBe(before.ctx + 1);
      expect(el.querySelector<HTMLElement>('[data-testid="tui-session-header"] [data-testid="context-meter"]')?.dataset.percent).toBe("31");
      // A non-external Transcript panel has no extra 3 s poll on top of the coalesced tick refresh.
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before.t + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses the External terminal conversation poll while hidden and catches up once on visible with a single interval", async () => {
    vi.useFakeTimers();
    try {
      const transcript: { parts: unknown[]; transcriptId?: string } = { parts: [userText("u1", "ext one")], transcriptId: "t" };
      const c = fakeClient(transcript);
      const externalSession: SessionInfo = { ...session, external: true, state: "idle" };
      await render(c, "connected", true, { state: "idle" }, { s: externalSession });
      await settle();
      expect(countType(c, "tui.transcript")).toBe(1);
      expect(countType(c, "tui.transcriptPrompts")).toBe(1);
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(2);

      // Hidden pane: interval is cleared, zero requests.
      await render(c, "connected", false, { state: "idle" }, { s: externalSession, visible: false });
      await settle();
      const hidden = { t: countType(c, "tui.transcript"), p: countType(c, "tui.transcriptPrompts") };
      transcript.parts = [userText("u1", "ext one"), userText("u2", "ext latest")];
      await vi.advanceTimersByTimeAsync(9000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(hidden.t);
      expect(countType(c, "tui.transcriptPrompts")).toBe(hidden.p);

      // Visible again: immediate single catch-up, then exactly one interval (3000 ms -> one round).
      await render(c, "connected", true, { state: "idle" }, { s: externalSession, visible: true });
      await settle();
      await vi.advanceTimersByTimeAsync(0);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(hidden.t + 1);
      expect(countType(c, "tui.transcriptPrompts")).toBe(hidden.p + 1);
      expect(el.querySelector('[data-testid="tui-transcript-panel"]')?.textContent).toContain("ext latest");
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(hidden.t + 2);
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(hidden.t + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers open <details> and tool-card state across a Transcript panel remount", async () => {
    const c = fakeClient({
      parts: [
        { type: "assistant_text", id: "a1", text: "<details>\n<summary>Plan</summary>\n\nHidden plan body\n\n</details>\n", streaming: false },
        { type: "tool_call", id: "t1", toolUseId: "t1", tool: "Bash", input: { command: "echo persisted-open" }, status: "done" },
        { type: "tool_result", id: "t1:result", toolUseId: "t1", output: "persisted-open\n", isError: false },
      ],
      transcriptId: "t",
    });
    await render(c, "connected", true, { state: "running" }, { transcriptTick: 0 });
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(el.querySelector("[data-details]")?.textContent).not.toContain("Hidden plan body");
    el.querySelector<HTMLElement>("[data-details] button")!.click();
    await settle();
    await flush();
    expect(el.querySelector("[data-details]")?.textContent).toContain("Hidden plan body");
    el.querySelector<HTMLElement>('[data-testid="tool-card"] button')!.click();
    await settle();
    await flush();
    expect(el.querySelector('[data-testid="tool-card"]')?.textContent).toContain("persisted-open");
    // Leave Transcript mode (unmounts the panel) and return: the open choices are remembered.
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    el.querySelector<HTMLElement>('[data-testid="tui-transcript-toggle"]')!.click();
    await settle();
    await flush();
    expect(el.querySelector("[data-details]")?.textContent).toContain("Hidden plan body");
    expect(el.querySelector('[data-testid="tool-card"]')?.textContent).toContain("persisted-open");
  });

  it("pauses the External terminal conversation poll while the document is hidden and resumes immediately on visible", async () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let vis: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
    try {
      const transcript: { parts: unknown[]; transcriptId?: string } = { parts: [userText("u1", "ext")], transcriptId: "t" };
      const c = fakeClient(transcript);
      const externalSession: SessionInfo = { ...session, external: true, state: "idle" };
      await render(c, "connected", true, { state: "idle" }, { s: externalSession });
      await settle();
      expect(countType(c, "tui.transcript")).toBe(1);
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(2);

      vis = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      const before = countType(c, "tui.transcript");
      await vi.advanceTimersByTimeAsync(9000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before);

      transcript.parts = [userText("u1", "ext"), userText("u2", "doc returned")];
      vis = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      await vi.advanceTimersByTimeAsync(0);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before + 1);
      expect(el.querySelector('[data-testid="tui-transcript-panel"]')?.textContent).toContain("doc returned");
      await vi.advanceTimersByTimeAsync(3000);
      await settle();
      expect(countType(c, "tui.transcript")).toBe(before + 2);
    } finally {
      if (original) Object.defineProperty(document, "visibilityState", original);
      else Reflect.deleteProperty(document, "visibilityState");
      vi.useRealTimers();
    }
  });
});
