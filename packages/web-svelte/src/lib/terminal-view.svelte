<script lang="ts" module>
  /** What a phone key bar may ask of the xterm (the same functions the context menu uses). */
  export type TerminalController = { hasSelection: () => boolean; copySelection: () => void };
  /** Keys that extend a terminal selection with Shift (the arrow keys; the same direction as a text editor). */
  const SELECTION_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
</script>

<script lang="ts">
  import "@xterm/xterm/css/xterm.css";
  import "@web/terminal-font.css";
  import { FitAddon } from "@xterm/addon-fit";
  import { Terminal } from "@xterm/xterm";
  import { untrack } from "svelte";
  import type { ConnectionStatus } from "@web/client.ts";
  import { leavesTerminal } from "@web/keymap.ts";
  import { ITEM, POPUP } from "@web/session-action.ts";
  import { openContextMenuFromKey } from "@web/tab-menu.ts";
  import { TERMINAL_FONT, loadTerminalFont, terminalFontSettled } from "@web/terminal-font.ts";
  import { inputParts } from "@web/terminal-panel-model.ts";
  import { cellRect, selectionAnchorCell, terminalSnippet } from "@web/terminal-snippet.ts";
  import { terminalTheme } from "@web/themes.ts";
  import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
  import { t } from "@/lib/runes/i18n.svelte";
  import { colorTheme, dark } from "@/lib/runes/theme.svelte";
  import SelectionMenu from "@/transcript/selection-menu.svelte";
  import { menuGate } from "@/transcript/selection-menu.svelte.ts";

  /**
   * The shared xterm view (DESIGN section 11): the shell terminal panel and the TUI Session pane both render it.
   * The pane's wire specifics are the callbacks: `attach` replies with the snapshot, `output` writes one frame,
   * `input` / `resize` send one message (gated on `active` when `focusedOnly`: only the focused tab drives the
   * TUI, C4), `detach` releases the connection. xterm init, font sequencing, selection, keys and cleanup live here.
   */
  interface Props {
    status: ConnectionStatus;
    /** Stable across renders (the pane's identity): a reconnect must not open a new xterm. */
    viewKey: string;
    title: string;
    cwd: string;
    /** The focused pane: only it sends input/resize (`focusedOnly`) and takes the keyboard focus. */
    active: boolean;
    /** On screen. Defaults to `active`: a split's non-focused pane is visible without being active (C4). */
    visible?: boolean;
    /** False: no attach, input or resize (an exited TUI Session keeps its last screen). */
    enabled?: boolean;
    focusShell: { current: boolean };
    focusTick: number;
    /** Bumped to attach again without a reconnect (the TUI Session restarted: a new runtime behind the same xterm). */
    reattachTick?: number;
    focusedOnly?: boolean;
    onSend?: (text: string) => void;
    attach(): Promise<{ scrollback: string }>;
    /** Registers the live-frame listener (UTF-8 text for the shell, bytes for the TUI); the view writes them into its own xterm. */
    subscribeOutput(listener: (data: string | Uint8Array) => void): () => void;
    /** The snapshot's wire form (UTF-8 for the shell, base64 for the TUI) back into what xterm writes. */
    replay(scrollback: string): string | Uint8Array;
    input(data: string): void;
    resize(cols: number, rows: number): void;
    detach(): void;
    /** The selection access a phone key bar needs (Ctrl+C copies when the xterm has a selection); set once the xterm is open. */
    controller?: TerminalController;
    /** The Ctrl latch of the phone key bar: the next typed letter goes out as its control byte (^A for a). */
    ctrlLatched?: boolean;
    /** The latch was used (or the next key was not a letter): the pane clears it. */
    onCtrlConsumed?: () => void;
    /** Shift+Enter sends ESC CR (the CLI's newline sequence) instead of a plain Enter (Enter submits). */
    shiftEnterNewline?: boolean;
    /** True: text selection stays xterm's own even when the app enables mouse tracking (drag selects, Ctrl+C copies,
     *  Ctrl+V pastes); false: the app's mouse reporting works (vim, tmux). */
    textSelection?: boolean;
  }
  let { status, title, cwd, active, visible, enabled = true, focusShell, focusTick, reattachTick, focusedOnly = false, onSend, viewKey, attach, subscribeOutput, replay, input, resize, detach, controller = $bindable(undefined), ctrlLatched = false, onCtrlConsumed, shiftEnterNewline = false, textSelection = false }: Props = $props();
  // A pane that is on screen but not focused still renders its terminal; it just never drives input/size (C4).
  const shown = $derived(visible ?? active);

  let box = $state.raw<HTMLDivElement>();
  let wrap = $state.raw<HTMLDivElement>();
  let term = $state.raw<{ t: Terminal; show: () => void }>();
  const isDark = dark();
  const theme = colorTheme();
  // Selection (GH-710): `selSeq` restarts the floating menu's delay on every change, `hasSel` mirrors xterm's, `tick` makes the menu read its anchor again after a scroll.
  let selSeq = $state(0);
  let hasSel = $state(false);
  let tick = $state(0);
  let menuOpen = $state(false);
  // xterm's selection when the context menu opened (a right click selects the word under it first).
  let ctxSel = $state(false);
  const gate = menuGate(
    () => String(selSeq),
    () => hasSel && active && !!onSend && !menuOpen,
  );
  let sentFromMenu = false;
  const canPaste = typeof navigator.clipboard?.readText === "function";

  /** Rect of the cell `pos` (buffer coordinates) in the screen, undefined when its row is not visible. */
  const cellAt = (tm: Terminal, pos: { x: number; y: number }) => {
    const screen = box?.querySelector(".xterm-screen")?.getBoundingClientRect();
    const r = screen && cellRect({ x: Math.min(pos.x, tm.cols - 1), y: pos.y }, screen, tm.cols, tm.rows, tm.buffer.active.viewportY);
    return r && new DOMRect(r.left, r.top, r.width, r.height);
  };
  /** The selection end cell, its row clamped into the visible rows so the menu stays while the end is scrolled out of view. */
  const selectionAnchor = () => {
    const tm = term?.t;
    const end = tm?.getSelectionPosition()?.end;
    return tm && end ? cellAt(tm, selectionAnchorCell(end, tm.cols, tm.rows, tm.buffer.active.viewportY)) : undefined;
  };
  /** Reads `tick` and `seq` so a scroll or a selection change makes the menu read its anchor again. */
  const anchored = (_tick: number, _seq: number) => selectionAnchor();
  const send = () => {
    const tm = term?.t;
    const snippet = tm && terminalSnippet(tm.getSelection(), { title, cwd });
    if (snippet) onSend?.(snippet);
  };
  const copy = () => {
    const tm = term?.t;
    if (tm?.hasSelection()) void navigator.clipboard?.writeText(tm.getSelection()).catch(() => {});
    tm?.focus();
  };
  const paste = () => {
    const tm = term?.t;
    void navigator.clipboard?.readText().then((text) => tm?.paste(text), () => {});
    tm?.focus();
  };
  /** The right click stays with an app that tracks the mouse (vim, tmux), and with Shift it is the browser's own menu. */
  const keepRightClick = (e: { shiftKey: boolean }) => e.shiftKey || (term?.t.modes.mouseTrackingMode ?? "none") !== "none";
  /** xterm's own scrollbar: dragging it scrolls, the selection stays, so the menu stays (GH-762). */
  const onScrollbar = (el: Element) => !!el.closest(".xterm .scrollbar");

  // Values of their own: `viewKey` is the pane's identity and `title` the keyed row's field: a reconnect (a status change) must not open a new xterm.
  const titleKey = $derived(title);
  const viewKeyR = $derived(viewKey);
  $effect(() => {
    const el = box;
    titleKey;
    viewKeyR;
    if (!el) return;
    return untrack(() => {
      // OpenCode terminal.tsx options.
      const tm = new Terminal({ cursorBlink: true, cursorStyle: "bar", fontSize: 14, scrollback: 10_000, fontFamily: TERMINAL_FONT });
      const fit = new FitAddon();
      tm.loadAddon(fit);
      // Opened once the box is on screen, then fitted to it. Opened in a hidden box (a tab not selected after a reload),
      // xterm measured no cell size and its fit on the first show left the viewport above the newest rows, frozen there.
      // Also not before the icon font is loaded (or 3 s passed): xterm caches the cell and glyph widths it measures at open.
      let fontReady = false;
      let disposed = false;
      const show = () => {
        // A box of 0 size (a split squeezed out): no open, no 2-col fit sent to the shell; the ResizeObserver calls again with the size.
        if (disposed || !fontReady || !el.offsetParent || !el.clientWidth || !el.clientHeight) return;
        if (!tm.element) tm.open(el);
        fit.fit();
      };
      term = { t: tm, show };
      // The key bar's selection access, live for this xterm (a reconnect replaces the terminal and this with it).
      controller = { hasSelection: () => tm.hasSelection(), copySelection: copy };
      let settled = false;
      void terminalFontSettled().then(() => (settled = true));
      void loadTerminalFont().then(() => {
        fontReady = true;
        show();
        // The focus asked for before the open (a new or clicked tab) did nothing: xterm has no textarea until it is open.
        if (active && focusShell.current && tm.element) tm.focus();
        // The wait ran out before the font did: measure again once it is there (xterm only does when the option changes) and refit.
        if (!settled && !disposed) void terminalFontSettled().then(() => !disposed && late());
      });
      const late = () => {
        if (!tm.element) return;
        tm.options.fontFamily = `${TERMINAL_FONT}, monospace`;
        tm.options.fontFamily = TERMINAL_FONT;
        fit.fit();
      };
      // Typed while offline it would arrive late, out of context: dropped. A focusedOnly pane (the TUI) sends only while active.
      tm.onData((data) => {
        if (status !== "connected" || !enabled || (focusedOnly && !active)) return;
        // The key bar's Ctrl latch: one typed letter becomes its control byte (^A .. ^Z), then the latch clears.
        if (ctrlLatched) {
          onCtrlConsumed?.();
          if (/^[A-Za-z]$/.test(data)) data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 0x1f);
        }
        for (const part of inputParts(data)) input(part);
      });
      tm.onResize(({ cols, rows }) => {
        if (status !== "connected" || !enabled || (focusedOnly && !active)) return;
        resize(cols, rows);
      });
      tm.onSelectionChange(() => ((selSeq += 1), (hasSel = tm.hasSelection())));
      tm.onScroll(() => (tick += 1));
      // OSC 52 (clipboard): xterm.js ignores it, so a TUI that copies with its own mouse selection (Claude Code) never
      // reaches the browser clipboard. `data` is `[selection];base64` (or bare base64); decode UTF-8 and copy it.
      // A TUI (Claude Code) turns mouse tracking on for its own drag-select/auto-copy, which disables xterm's
      // selection and makes Ctrl+C reach the app instead of copying. In the TUI pane the terminal keeps text
      // selection: drop the app's mouse-mode changes so dragging selects, Ctrl+C copies and Ctrl+V pastes.
      let mouseModeGuard: { dispose(): void } | undefined;
      if (textSelection && tm.parser) {
        const MOUSE_MODES = new Set([9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016]);
        const ignoreMouseMode = (params: (number | number[])[]) => {
          const flat = params.flatMap((p) => (Array.isArray(p) ? p : [p]));
          return flat.length > 0 && flat.every((n) => MOUSE_MODES.has(n));
        };
        mouseModeGuard = tm.parser.registerCsiHandler({ prefix: "?", final: "h" }, ignoreMouseMode);
      }
      const osc52 = tm.parser?.registerOscHandler(52, (data: string) => {
        const payload = data.includes(";") ? data.slice(data.indexOf(";") + 1) : data;
        if (!payload || payload === "?") return true;
        try {
          const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
          const text = new TextDecoder().decode(bytes);
          if (text) void navigator.clipboard?.writeText(text).catch(() => {});
        } catch {
          // Malformed or unavailable clipboard: ignore it like xterm ignores unknown OSC sequences.
        }
        return true;
      });
      // Keyboard selection: Shift+arrows extend a selection from the cursor (or from a mouse selection), like a text editor.
      // Positions are linear cell boundaries (row * cols + column, column 0..cols) in the xterm buffer.
      let keySel: { anchor: number; focus: number } | undefined;
      const lineAt = (pos: number) => ({ y: Math.floor(pos / tm.cols), x: pos % tm.cols });
      const cellWidthAt = (pos: number) => {
        const { y, x } = lineAt(pos);
        return tm.buffer.active.getLine(y)?.getCell(x)?.getWidth() ?? 1;
      };
      const selectionRange = () => {
        const p = tm.getSelectionPosition();
        if (!p) return undefined;
        const at = (c: { x: number; y: number }) => c.y * tm.cols + c.x;
        return { start: at(p.start), end: at(p.end) };
      };
      const moveSelectionFocus = (focus: number, key: string) => {
        const cols = tm.cols;
        if (!cols) return focus;
        const lines = Math.max(1, tm.buffer.active.length);
        const max = lines * cols;
        const clamp = (n: number) => Math.max(0, Math.min(max, n));
        if (key === "ArrowLeft" || key === "ArrowRight") {
          const dir = key === "ArrowLeft" ? -1 : 1;
          let p = clamp(focus + dir);
          // A wide character takes two cells: land on its far edge, not in the middle of it.
          if (p !== focus && p % cols !== 0 && cellWidthAt(p) === 0) p = clamp(p + dir);
          return p;
        }
        const line = lineAt(focus);
        if (key !== "ArrowUp" && key !== "ArrowDown") return focus;
        const nextY = Math.max(0, Math.min(lines - 1, line.y + (key === "ArrowUp" ? -1 : 1)));
        let x = line.x;
        if (x > 0 && x < cols && cellWidthAt(nextY * cols + x) === 0) x -= 1;
        return nextY * cols + x;
      };
      /** Characters in the xterm selection: each written cell of width > 0 (a wide character has one; its trailing
       *  cell and blank unwritten cells do not), plus a line break where the selection crosses lines that are not wrapped. */
      const selectionChars = () => {
        const range = tm.getSelectionPosition();
        if (!range) return 0;
        let n = 0;
        for (let y = range.start.y; y <= range.end.y; y++) {
          const line = tm.buffer.active.getLine(y);
          if (!line) continue;
          const from = y === range.start.y ? range.start.x : 0;
          const to = y === range.end.y ? range.end.x : tm.cols;
          for (let x = from; x < to; x++) {
            const cell = line.getCell(x);
            if (cell && cell.getWidth() > 0 && cell.getChars()) n++;
          }
          if (y < range.end.y && !tm.buffer.active.getLine(y + 1)?.isWrapped) n++;
        }
        return n;
      };
      /** Backspace/Delete over a selection deletes the selected input text like a text editor: send the app one delete
       *  per selected character, from the end the terminal cursor sits at (Backspace at the selection end, forward
       *  Delete at its start). A selection away from the cursor cannot be mapped to input edits, so it is left alone. */
      const deleteSelection = () => {
        const range = tm.getSelectionPosition();
        const cols = tm.cols;
        if (!range || !cols) return false;
        const buf = tm.buffer.active;
        const cursor = (buf.baseY + buf.cursorY) * cols + buf.cursorX;
        const start = range.start.y * cols + range.start.x;
        const end = range.end.y * cols + range.end.x;
        if (cursor !== start && cursor !== end) return false;
        const count = selectionChars();
        if (!count) return false;
        const seq = cursor === end ? "\x7f" : "\x1b[3~";
        tm.clearSelection();
        keySel = undefined;
        tm.input(seq.repeat(count));
        return true;
      };
      const extendKeyboardSelection = (key: string) => {
        const cols = tm.cols;
        if (!cols) return;
        const current = selectionRange();
        let sel = keySel;
        const keyRange = sel && { start: Math.min(sel.anchor, sel.focus), end: Math.max(sel.anchor, sel.focus) };
        const matches = !!sel && (current ? keyRange!.start === current.start && keyRange!.end === current.end : sel.anchor === sel.focus);
        if (!sel || !matches) {
          if (current) sel = { anchor: current.start, focus: current.end };
          else {
            const buf = tm.buffer.active;
            const cursor = (buf.baseY + buf.cursorY) * cols + buf.cursorX;
            sel = { anchor: cursor, focus: cursor };
          }
        }
        sel.focus = moveSelectionFocus(sel.focus, key);
        keySel = sel;
        const start = Math.min(sel.anchor, sel.focus);
        const end = Math.max(sel.anchor, sel.focus);
        if (start === end) tm.clearSelection();
        else {
          const from = lineAt(start);
          tm.select(from.x, from.y, end - start);
          const focusRow = Math.min(tm.buffer.active.length - 1, Math.floor(sel.focus / cols));
          const top = tm.buffer.active.viewportY;
          if (focusRow < top) tm.scrollToLine(focusRow);
          else if (focusRow >= top + tm.rows) tm.scrollToLine(focusRow - tm.rows + 1);
        }
      };
      tm.attachCustomKeyEventHandler((e) => {
        if (e.type !== "keydown") return true;
        // The ContextMenu key opens the menu next to the selection end, else the cursor. Shift+F10 stays the shell's.
        if (e.key === "ContextMenu" && wrap) {
          const sel = tm.getSelectionPosition()?.end;
          const at = sel ? selectionAnchorCell(sel, tm.cols, tm.rows, tm.buffer.active.viewportY) : { x: tm.buffer.active.cursorX, y: tm.buffer.active.cursorY + tm.buffer.active.baseY };
          const r = cellAt(tm, at);
          const host = wrap;
          // openContextMenuFromKey places the menu at the bottom-left of its target: a stand-in for the cell.
          const anchor = { getBoundingClientRect: () => r ?? host.getBoundingClientRect(), dispatchEvent: (ev: Event) => host.dispatchEvent(ev) } as HTMLElement;
          openContextMenuFromKey(e as never, anchor);
          return false;
        }
        // Left to the app's shortcuts (Toggle terminal, tab keys, ...), not a NUL for the shell.
        if (leavesTerminal(e)) return false;
        // Shift+arrows select text instead of moving the terminal cursor (or reaching the app).
        if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && SELECTION_KEYS.has(e.key)) {
          e.preventDefault();
          extendKeyboardSelection(e.key);
          return false;
        }
        // Backspace/Delete on a selection (Shift+arrows or mouse) removes the whole selected input text, not one character.
        if ((e.key === "Backspace" || e.key === "Delete") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && tm.hasSelection() && deleteSelection()) {
          e.preventDefault();
          return false;
        }
        // The CLI reads ESC CR as newline: xterm's own Enter handler would send a plain CR and submit.
        if (shiftEnterNewline && e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
          e.preventDefault();
          tm.input("\x1b\r");
          return false;
        }
        const mod = e.ctrlKey || e.metaKey;
        const k = e.key.toLowerCase();
        // Copy: Ctrl+Shift+C, Cmd+C, or Ctrl+C over a selection (without one it is the shell's interrupt).
        if (mod && k === "c" && (e.shiftKey || e.metaKey || tm.hasSelection())) {
          // No selection: the clipboard keeps what it has.
          if (tm.hasSelection()) void navigator.clipboard?.writeText(tm.getSelection()).catch(() => {});
          return false;
        }
        // Paste: the browser's paste event, which xterm turns into input (bracketed paste when the shell asks).
        return !(mod && k === "v");
      });
      const off = subscribeOutput((data) => tm.write(data));
      const ro = new ResizeObserver(show);
      ro.observe(el);
      return () => {
        disposed = true;
        ro.disconnect();
        off();
        mouseModeGuard?.dispose();
        osc52?.dispose();
        detach();
        tm.dispose();
        term = undefined;
        controller = undefined;
      };
    });
  });

  // Attach on mount and after every reconnect: the reply precedes the live output on the socket.
  // A new xterm (or a status change) attaches again while an older reply is pending: only the newest reply replays, an older one would write after the reset and double the output.
  let attachSeq = 0;
  $effect(() => {
    const s = status;
    const v0 = term;
    reattachTick; // a restart replaces the runtime behind this view: attach again, no reconnect needed
    // An exited TUI Session attaches nothing (A5). Untracked: the enabled flip on its own must not attach; the restart's
    // reattachTick is the one re-attach path (the existing view stays mounted while exited).
    if (s !== "connected" || !v0 || !untrack(() => enabled)) return;
    const seq = ++attachSeq;
    untrack(() =>
      attach().then(
        ({ scrollback }) => {
          const v = term;
          if (!v || seq !== attachSeq) return;
          v.t.reset();
          if (scrollback) v.t.write(replay(scrollback));
          // The daemon's size may be another browser's: send this view's.
          v.show();
          // Not opened (a 0-size box): xterm's default size is nobody's; the first fit sends the size.
          // A focusedOnly pane (the TUI) sends its size only while active: the focused tab is the single size source (C4).
          if (v.t.element && !(focusedOnly && !active)) resize(v.t.cols, v.t.rows);
        },
        () => {}, // gone (terminal.exit) or disconnected (attached again on reconnect)
      ),
    );
  });

  $effect(() => {
    const a = active;
    focusTick;
    const v = term;
    if (!a || !v) return;
    untrack(() => {
      v.show();
      if (focusShell.current) v.t.focus();
    });
  });

  $effect(() => {
    // OpenCode: selection = foreground at 25% (dark) / 20% (light); ANSI colors from the colour theme's palette (themes.ts).
    const d = isDark.current;
    const ct = theme.current;
    const v = term;
    if (v) v.t.options.theme = terminalTheme(ct, d ? "dark" : "light");
  });
</script>

{#snippet addIcon()}
  <span data-testid="terminal-view-addon"></span>
{/snippet}

<ContextMenu
  onOpenChange={(open) => {
    menuOpen = open;
    if (open) return void (ctxSel = !!term?.t.hasSelection());
    // Closed (an item, Escape, a click elsewhere): the shell takes the focus back, except after Add to chat (the prompt box has it).
    if (!sentFromMenu) requestAnimationFrame(() => term?.t.focus());
    sentFromMenu = false;
  }}
>
  <!-- FitAddon sizes xterm from its parent's width, padding included: the padding goes on a wrapper, not on the box.
       letter-spacing 0: xterm's DOM renderer adds the gap between its canvas and DOM measure of "W" (0.056px on Linux
       Chromium), which pushed a 51-column row 3px past its clip and cut the last glyph; the glyphs' own advance is the cell width. -->
  <ContextMenuTrigger>
    {#snippet child({ props })}
      <div {...props} class="min-h-0 flex-1 px-3.5 py-2 {shown ? '' : 'hidden'}" data-testid="terminal-view" bind:this={wrap} oncontextmenucapture={(e) => keepRightClick(e) && e.stopPropagation()}>
        <div bind:this={box} class="size-full [&_.xterm-rows]:[letter-spacing:0]!"></div>
      </div>
    {/snippet}
  </ContextMenuTrigger>
  <ContextMenuContent positionerClass="z-50" side="right" align="start" sideOffset={2} alignOffset={-5} collisionPadding={5} class={POPUP} aria-label={t("files.terminal.menu")} data-testid="terminal-menu" finalFocus={false}>
    <ContextMenuItem class={ITEM} disabled={!ctxSel} data-testid="terminal-menu-copy" onclick={copy}>{t("files.terminal.copy")}</ContextMenuItem>
    <ContextMenuItem class={ITEM} disabled={!canPaste} title={canPaste ? undefined : t("files.terminal.pasteUnavailable")} data-testid="terminal-menu-paste" onclick={paste}>{t("files.terminal.paste")}</ContextMenuItem>
    {#if onSend}
      <ContextMenuSeparator class="-mx-1 my-1 h-px bg-border" />
      <ContextMenuItem class={ITEM} disabled={!ctxSel} title={ctxSel ? undefined : t("files.terminal.needsSelection")} data-testid="terminal-menu-add" onclick={() => ((sentFromMenu = true), send())}>
        {t("common.selection.addToChat")}
      </ContextMenuItem>
    {/if}
  </ContextMenuContent>
</ContextMenu>
{#if gate.shown}
  <SelectionMenu
    testId="terminal-selection"
    source={() => box ?? null}
    onDismiss={gate.dismiss}
    anchor={() => anchored(tick, selSeq)}
    keepOnPointerDown={(el) => !!box?.contains(el) && onScrollbar(el)}
    actions={[{ id: "add", label: t("common.selection.addToChat"), icon: addIcon, onSelect: send }]}
  />
{/if}
