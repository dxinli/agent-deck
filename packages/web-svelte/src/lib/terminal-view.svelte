<script lang="ts" module>
  /** What a phone key bar may ask of the xterm (the same functions the context menu uses): whether there is a
   *  selection, copying it, and opening/closing the soft keyboard by focusing the hidden textarea. */
  export type TerminalController = { hasSelection: () => boolean; copySelection: () => void; toggleKeyboard: () => void };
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
  import { imageLineFromCells, imageLinkAt, imageLinksOnLine, type TerminalCell, type TerminalImageLink } from "@web/terminal-image-links.ts";
  import { cellRect, selectionAnchorCell, terminalSnippet } from "@web/terminal-snippet.ts";
  import { createRowStepper, createTouchScroll } from "@web/terminal-touch.ts";
  import { terminalTheme } from "@web/themes.ts";
  import { isSoftwareWebgl } from "@web/webgl.ts";
  import {
    createTerminalSessionController,
    sharedTerminalTicker,
    type TerminalSessionController,
    type TerminalSessionEffect,
    type TerminalSessionInputs,
  } from "@web/terminal-session-controller.ts";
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
    /** Bumped to attach again without a reconnect (shell terminal panel retry / Side re-ready). */
    reattachTick?: number;
    /** TUI Session `tuiState.attached`: the controller re-attaches once on its true → false fallback edge. */
    attached?: boolean;
    /** TUI Session `tuiState.state`: `exited` disables attaching and an exited → live restart re-attaches once. */
    sessionState?: string;
    /** Bumped on every socket open: attach again even when `status` is still "connected" (a reconnect that never flipped it). */
    connectionEpoch?: number;
    focusedOnly?: boolean;
    /** The output mirrors a pane another terminal emulator owns (a TUI Session's tmux pane): xterm must not send its
     *  own terminal replies (DA/DSR/color/window queries, focus reports) back as input, because tmux already answers the
     *  pane and the browser's replies would land in the pane as stray keystrokes; only user input goes to the PTY. */
    mirrorOutput?: boolean;
    onSend?: (text: string) => void;
    /** `cols`/`rows`: the grid the snapshot and live frames are laid out for (a TUI attach result). The view resizes its
     *  xterm to that grid before writing the snapshot, so a snapshot of a wider/taller pane is never clipped. */
    attach(): Promise<{ scrollback: string; cols?: number; rows?: number }>;
    /** Registers the live-frame listener (UTF-8 text for the shell, bytes for the TUI); the view writes them into its own xterm.
     *  `onReset` is called for a slow-listener reset frame (data: "" with reset: true): the controller re-attaches and
     *  replays a fresh snapshot through the existing attach/replay path. */
    subscribeOutput(listener: (data: string | Uint8Array) => void, onReset?: () => void): () => void;
    /** Registers the pane-geometry listener (a TUI session resized by another view): its live frames are laid out for the
     *  new `cols` x `rows`, so the terminal grid follows without sending a resize. */
    subscribeGeometry?(listener: (cols: number, rows: number) => void): () => void;
    /** The snapshot's wire form (UTF-8 for the shell, base64 for the TUI) back into what xterm writes. */
    replay(scrollback: string): string | Uint8Array;
    input(data: string): void;
    resize(cols: number, rows: number): void;
    detach(): void;
    /** The selection/keyboard access a phone key bar needs; set once the xterm is open. */
    controller?: TerminalController;
    /** A pane with an on-screen keyboard key (the mobile TUI key bar): on a touch-primary device the terminal never
     *  takes focus by itself (no soft keyboard on mount, tab switch or touch); the key bar's keyboard key opens it. */
    explicitKeyboard?: boolean;
    /** The Ctrl latch of the phone key bar: the next typed letter goes out as its control byte (^A for a). */
    ctrlLatched?: boolean;
    /** The latch was used (or the next key was not a letter): the pane clears it. */
    onCtrlConsumed?: () => void;
    /** Shift+Enter sends ESC CR (the CLI's newline sequence) instead of a plain Enter (Enter submits). */
    shiftEnterNewline?: boolean;
    /** `[Image #N]` preview: resolves the paste number (and its 0-based occurrence among markers of that number) to a
     *  viewable image URL (undefined: no preview); absent: plain text. */
    imageSrc?: (n: number, occurrence?: number) => Promise<string | undefined>;
  }
  let { status, title, cwd, active, visible, enabled = true, focusShell, focusTick, reattachTick, connectionEpoch, attached, sessionState, focusedOnly = false, mirrorOutput = false, onSend, viewKey, attach, subscribeOutput, subscribeGeometry, replay, input, resize, detach, controller = $bindable(undefined), explicitKeyboard = false, ctrlLatched = false, onCtrlConsumed, shiftEnterNewline = false, imageSrc }: Props = $props();
  // A pane that is on screen but not focused still renders its terminal; it just never drives input/size (C4).
  const shown = $derived(visible ?? active);

  let box = $state.raw<HTMLDivElement>();
  let wrap = $state.raw<HTMLDivElement>();
  let term = $state.raw<{ t: Terminal; show: () => void; setGrid: (cols: number, rows: number) => void }>();
  // The pure attach/replay controller and its effect runner live for one xterm instance (created inside the xterm
  // effect below). Non-reactive: `term` changing is what wakes the sync effect after a new xterm is ready.
  let attachController: TerminalSessionController | undefined;
  let applyAttachEffects: ((effects: TerminalSessionEffect[]) => void) | undefined;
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

  // TUI `[Image #N]` previews: an underline over each visible placeholder, a hover thumbnail after 150 ms and a click lightbox.
  type ImageBox = { key: string; n: number; left: number; top: number; width: number; height: number };
  let imageBoxes = $state.raw<ImageBox[]>([]);
  let hoveredImage = $state.raw<{ n: number; occurrence: number; box: ImageBox }>();
  let thumb = $state.raw<{ n: number; url: string; left: number; top: number; above: boolean }>();
  let lightbox = $state.raw<{ n: number; url: string }>();
  const imageUrls = new Map<string, Promise<string | undefined>>();
  let imageTimer: ReturnType<typeof setTimeout> | undefined;
  let imageSeq = 0;
  let imageFrame = 0;
  let pointerDown: { x: number; y: number; hadSel: boolean } | undefined;
  const IMAGE_HOVER_MS = 150;
  const IMAGE_CARD_W = 208;
  const resolveImage = (n: number, occurrence: number): Promise<string | undefined> => {
    const fn = imageSrc;
    if (!fn) return Promise.resolve(undefined);
    const key = `${n}:${occurrence}`;
    let p = imageUrls.get(key);
    if (!p) {
      p = fn(n, occurrence).then(
        (url) => {
          if (!url) imageUrls.delete(key);
          return url || undefined;
        },
        () => {
          imageUrls.delete(key);
          return undefined;
        },
      );
      imageUrls.set(key, p);
    }
    return p;
  };
  const lineText = (tm: Terminal, y: number): string => {
    const line = tm.buffer.active.getLine(y);
    if (!line) return "";
    const t = line as unknown as { translateToString?: (trim?: boolean) => string };
    if (typeof t.translateToString === "function") return t.translateToString(true);
    let s = "";
    for (let x = 0; x < tm.cols; x++) s += line.getCell(x)?.getChars() ?? "";
    return s.trimEnd();
  };
  const IMAGE_MARKER = "[Image #";
  /** Fast row prefilter: a marker's cells are printable ASCII, so a row whose text has no `[Image #` cannot hold one.
   *  Scanning every cell of every row on every render was thousands of getCell calls per frame during streaming. */
  const rowMayHaveImage = (tm: Terminal, y: number): boolean => {
    const line = tm.buffer.active.getLine(y);
    if (!line) return false;
    const t = line as unknown as { translateToString?: (trim?: boolean) => string };
    return typeof t.translateToString === "function" ? t.translateToString(true).includes(IMAGE_MARKER) : true;
  };
  /** The line as cell columns (`imageLineFromCells`): a wide character before `[Image #N]` must not shift its box left. */
  const imageLine = (tm: Terminal, y: number): string => {
    const line = tm.buffer.active.getLine(y);
    if (!line) return "";
    const cells: TerminalCell[] = [];
    let hasChars = false;
    for (let x = 0; x < tm.cols; x++) {
      const cell = line.getCell(x);
      const chars = cell?.getChars() ?? "";
      if (chars) hasChars = true;
      cells.push({ chars, width: cell?.getWidth() ?? 1 });
    }
    return hasChars ? imageLineFromCells(cells) : lineText(tm, y);
  };
  /** 0-based occurrence of this marker among `[Image #N]` markers of the same number in the terminal buffer, in line
   *  order: Codex resets marker numbers per prompt, so turn order disambiguates reused numbers. */
  const markerOccurrence = (tm: Terminal, y: number, link: TerminalImageLink): number => {
    let occurrence = 0;
    for (let lineY = 0; lineY <= y; lineY++) {
      if (!rowMayHaveImage(tm, lineY)) continue;
      for (const other of imageLinksOnLine(imageLine(tm, lineY))) {
        if (other.n !== link.n) continue;
        if (lineY === y && other.start === link.start && other.end === link.end) return occurrence;
        occurrence++;
      }
    }
    return occurrence;
  };
  const refreshImageBoxes = () => {
    const tm = term?.t;
    if (!imageSrc || !tm) {
      if (imageBoxes.length) imageBoxes = [];
      return;
    }
    // Scan the buffer before touching layout: the common TUI frame has no placeholder, and reading rects after xterm's
    // DOM write would force a reflow every animation frame (it made streaming visibly slower).
    const found: { row: number; y: number; link: TerminalImageLink }[] = [];
    const viewportY = tm.buffer.active.viewportY;
    for (let row = 0; row < tm.rows; row++) {
      const y = viewportY + row;
      if (!rowMayHaveImage(tm, y)) continue;
      for (const link of imageLinksOnLine(imageLine(tm, y))) found.push({ row, y, link });
    }
    if (!found.length) {
      if (imageBoxes.length) imageBoxes = [];
      return;
    }
    const screen = box?.querySelector(".xterm-screen")?.getBoundingClientRect();
    const host = wrap?.getBoundingClientRect();
    if (!screen || !host || !screen.width || !screen.height || !tm.cols || !tm.rows) {
      if (imageBoxes.length) imageBoxes = [];
      return;
    }
    const cw = screen.width / tm.cols;
    const ch = screen.height / tm.rows;
    const out: ImageBox[] = found.map(({ row, y, link }) => ({
      key: `${y}:${link.start}:${link.n}`,
      n: link.n,
      left: screen.left - host.left + link.start * cw,
      top: screen.top - host.top + row * ch,
      width: (link.end - link.start) * cw,
      height: ch,
    }));
    // Keep the previous array when nothing moved: assigning an equal array re-renders the overlay on every frame.
    const same = out.length === imageBoxes.length && out.every((b, i) => {
      const p = imageBoxes[i]!;
      return b.key === p.key && b.n === p.n && b.left === p.left && b.top === p.top && b.width === p.width && b.height === p.height;
    });
    if (!same) imageBoxes = out;
  };
  const scheduleImageBoxes = () => {
    if (!imageSrc || imageFrame) return;
    imageFrame = requestAnimationFrame(() => {
      imageFrame = 0;
      refreshImageBoxes();
    });
  };
  const imageAtPoint = (clientX: number, clientY: number): { n: number; occurrence: number; box: ImageBox } | undefined => {
    const tm = term?.t;
    const screen = box?.querySelector(".xterm-screen")?.getBoundingClientRect();
    const host = wrap?.getBoundingClientRect();
    if (!tm || !imageSrc || !screen || !host || !screen.width || !screen.height || !tm.cols || !tm.rows) return undefined;
    const col = Math.floor(((clientX - screen.left) / screen.width) * tm.cols);
    const row = Math.floor(((clientY - screen.top) / screen.height) * tm.rows);
    if (col < 0 || col >= tm.cols || row < 0 || row >= tm.rows) return undefined;
    const y = tm.buffer.active.viewportY + row;
    if (!rowMayHaveImage(tm, y)) return undefined;
    const link = imageLinkAt(imageLine(tm, y), col);
    if (!link) return undefined;
    const cw = screen.width / tm.cols;
    const ch = screen.height / tm.rows;
    const linkBox: ImageBox = { key: `${y}:${link.start}:${link.n}`, n: link.n, left: screen.left - host.left + link.start * cw, top: screen.top - host.top + row * ch, width: (link.end - link.start) * cw, height: ch };
    return { n: link.n, occurrence: markerOccurrence(tm, y, link), box: linkBox };
  };
  const clearThumb = () => {
    clearTimeout(imageTimer);
    imageTimer = undefined;
    imageSeq++;
    thumb = undefined;
  };
  const onImageMove = (e: PointerEvent) => {
    if (!imageSrc || e.pointerType === "touch") return;
    const hit = imageAtPoint(e.clientX, e.clientY);
    if (!hit) {
      if (hoveredImage) hoveredImage = undefined;
      if (thumb || imageTimer) clearThumb();
      return;
    }
    if (hoveredImage?.n === hit.n && hoveredImage.box.key === hit.box.key) return;
    hoveredImage = hit;
    clearTimeout(imageTimer);
    const seq = ++imageSeq;
    imageTimer = setTimeout(async () => {
      const url = await resolveImage(hit.n, hit.occurrence);
      if (seq !== imageSeq || !url) return;
      const hostRect = wrap?.getBoundingClientRect();
      if (!hostRect) return;
      const clientLeft = hostRect.left + hit.box.left;
      const clientTop = hostRect.top + hit.box.top;
      const left = Math.max(8, Math.min(window.innerWidth - IMAGE_CARD_W - 8, clientLeft + hit.box.width / 2 - IMAGE_CARD_W / 2));
      const above = clientTop > 240;
      thumb = { n: hit.n, url, left, top: above ? clientTop - 8 : clientTop + hit.box.height + 8, above };
    }, IMAGE_HOVER_MS);
  };
  const onImageLeave = () => {
    hoveredImage = undefined;
    clearThumb();
  };
  const openImage = async (n: number, occurrence: number) => {
    const url = await resolveImage(n, occurrence);
    if (url) lightbox = { n, url };
  };
  const onImagePointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !imageSrc) return;
    pointerDown = { x: e.clientX, y: e.clientY, hadSel: !!term?.t.hasSelection() };
  };
  const onImageClick = (e: MouseEvent) => {
    const down = pointerDown;
    pointerDown = undefined;
    if (!imageSrc || !down || e.button !== 0) return;
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
    // A drag that selected text is not a click on the placeholder.
    if (!down.hadSel && term?.t.hasSelection()) return;
    const hit = imageAtPoint(e.clientX, e.clientY);
    if (hit) void openImage(hit.n, hit.occurrence);
  };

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
  /** Phones and tablets (the primary pointer is a finger): focusing the hidden textarea opens the soft keyboard. */
  const touchPrimary = () => !!window.matchMedia?.("(pointer: coarse)").matches;
  const copy = () => {
    const tm = term?.t;
    if (tm?.hasSelection()) void navigator.clipboard?.writeText(tm.getSelection()).catch(() => {});
    if (!touchPrimary()) tm?.focus();
  };
  const paste = () => {
    const tm = term?.t;
    void navigator.clipboard?.readText().then((text) => tm?.paste(text), () => {});
    if (!touchPrimary()) tm?.focus();
  };
  /** The right click stays with an app that tracks the mouse (vim, tmux), and with Shift it is the browser's own menu. */
  const keepRightClick = (e: { shiftKey: boolean }) => e.shiftKey || (term?.t.modes.mouseTrackingMode ?? "none") !== "none";
  /** xterm's own scrollbar: dragging it scrolls, the selection stays, so the menu stays (GH-762). */
  const onScrollbar = (el: Element) => !!el.closest(".xterm .scrollbar");

  // xterm 6 pauses its renderer while its IntersectionObserver reports the terminal off screen. On Windows, Chrome's
  // window-occlusion tracking reports a browser window covered by another app as not intersecting; the terminal then
  // stops repainting after returning (input still reaches the TUI, wheel scrolling seems dead), until a real show/hide
  // or a reload. xterm exposes no public resume, so its observer callback is called defensively when the window or the
  // tab is visible again (the fields are read through optional chains: a future xterm that renames them is a no-op).
  type PausableRenderService = {
    readonly _isPaused?: boolean;
    _handleIntersectionChange?: (entry: { isIntersecting: boolean; intersectionRatio: number }) => void;
  };
  const resumePausedRenderer = (tm: Terminal) => {
    const rs = (tm as unknown as { _core?: { _renderService?: PausableRenderService } })._core?._renderService;
    if (!rs?._isPaused || typeof rs._handleIntersectionChange !== "function") return false;
    rs._handleIntersectionChange({ isIntersecting: true, intersectionRatio: 1 });
    return true;
  };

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
      // xterm's DOM renderer rewrites the visible rows as spans on every frame. On a GPU the WebGL renderer draws the
      // same screen much faster; on a software rasterizer (SwiftShader, llvmpipe, the basic display driver) it is
      // several times slower than the DOM renderer and blocks the main thread, so keep the DOM renderer there. Upgrade
      // once open; if WebGL2 is unavailable or the context is lost, disposing the addon restores the DOM renderer.
      let webgl: { dispose(): void } | undefined;
      let webglLoading = false;
      const enableWebgl = async () => {
        if (webgl || webglLoading || typeof WebGL2RenderingContext === "undefined" || isSoftwareWebgl()) return;
        webglLoading = true;
        try {
          const { WebglAddon } = await import("@xterm/addon-webgl");
          if (disposed || !tm.element) return;
          const addon = new WebglAddon();
          addon.onContextLoss(() => {
            addon.dispose();
            if (webgl === addon) webgl = undefined;
          });
          try {
            tm.loadAddon(addon);
            webgl = addon;
          } catch {
            addon.dispose();
          }
        } catch {
          // No WebGL2 (or the lazy chunk failed): keep xterm's DOM renderer.
        } finally {
          webglLoading = false;
        }
      };
      let opened = false;
      // Coalesce fit.fit() storms (ResizeObserver, font settle, snapshot replay) into one fit per animation frame.
      let fitFrame = 0;
      let fitScheduled = false;
      const scheduleFit = () => {
        if (disposed || fitScheduled) return;
        fitScheduled = true;
        fitFrame = requestAnimationFrame(() => {
          fitScheduled = false;
          fitFrame = 0;
          if (!disposed) fit.fit();
        });
      };
      // A hidden box (an inactive tab) is display:none; when it returns, the WebGL canvas may present an empty buffer.
      let wasHidden = true;
      // Adopting the daemon's pane geometry (snapshot or another view's resize) must not echo a terminal.resize back.
      let syncingGeometry = false;
      // A snapshot/scrollback replay is historical output: xterm must not answer the terminal queries or apply the OSC 52
      // clipboard copies captured in it (they would be written into the live PTY / clipboard as stale side effects).
      // The controller owns the replay sequence; `replaying` only gates xterm's auto-replies/clipboard while its write parses.
      let replaying = false;
      // xterm's automatic replies (queries, focus reports, window reports) are `wasUserInput = false`; keys, paste and
      // mouse reports are true. In a mirrored pane those auto replies are wrong input (tmux already answers its pane);
      // during a replay they are stale (a shell's xterm is the real terminal only for the live output that follows).
      type TriggerData = { triggerDataEvent(data: string, wasUserInput?: boolean): void };
      const coreService = (tm as unknown as { _core?: { coreService?: TriggerData } })._core?.coreService;
      const originalTriggerDataEvent = coreService?.triggerDataEvent;
      if (coreService && originalTriggerDataEvent) {
        coreService.triggerDataEvent = (data, wasUserInput) => {
          if (wasUserInput !== true && (mirrorOutput || replaying)) return;
          originalTriggerDataEvent.call(coreService, data, wasUserInput);
        };
      }
      const applyGeometry = (cols: number, rows: number) => {
        if (disposed || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 1000) return;
        if (tm.cols === cols && tm.rows === rows) return;
        syncingGeometry = true;
        try {
          tm.resize(cols, rows);
        } finally {
          syncingGeometry = false;
        }
      };
      const boxVisible = () => !disposed && !!tm.element && !!el.offsetParent && !!el.clientWidth && !!el.clientHeight;
      /** Repaint a visible terminal whose renderer was paused while the browser window was occluded. */
      const repaint = () => {
        if (!boxVisible() || document.visibilityState === "hidden") return;
        resumePausedRenderer(tm);
        tm.refresh?.(0, tm.rows - 1);
      };
      // xterm's IntersectionObserver can also report the focused, on-screen terminal as not intersecting (Windows
      // window occlusion, or a stale entry delivered after the window regained focus) and nothing else resumes it: the
      // frame stays frozen while keystrokes and wheel reports still reach the TUI, until a reload. Resume on any user
      // activity in the box (a genuine occlusion gets no events), and with a short watchdog while the window has
      // focus, so a stale pause never sticks (a covered window stays paused as xterm intends).
      const resumeIfPaused = () => {
        if (!boxVisible() || document.visibilityState === "hidden") return;
        if (resumePausedRenderer(tm)) tm.refresh?.(0, tm.rows - 1);
      };
      const activityEvents = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
      for (const ev of activityEvents) el.addEventListener(ev, resumeIfPaused, { capture: true, passive: true });
      // Phone keyboard: xterm's hidden textarea is what opens the soft keyboard. A pane with the on-screen keyboard
      // key never lets a touch (or the mount/tab-switch auto focus) focus it: only the key bar's keyboard key does.
      // The guard wraps the textarea's focus() because xterm's own mousedown handler and public focus() both call it.
      let allowKeyboardFocus = false;
      let focusGuarded = false;
      const guardKeyboard = () => {
        if (!explicitKeyboard || focusGuarded) return;
        const ta = tm.textarea;
        if (!ta) return;
        focusGuarded = true;
        const nativeFocus = ta.focus.bind(ta);
        ta.focus = ((options?: FocusOptions) => {
          if (allowKeyboardFocus || !touchPrimary()) nativeFocus(options);
        }) as typeof ta.focus;
      };
      const focusKeyboard = () => {
        if (!tm.textarea) return;
        allowKeyboardFocus = true;
        try {
          tm.focus();
        } finally {
          allowKeyboardFocus = false;
        }
      };
      const show = () => {
        // A box of 0 size (a split squeezed out): no open, no 2-col fit sent to the shell; the ResizeObserver calls again with the size.
        if (disposed || !fontReady || !el.offsetParent || !el.clientWidth || !el.clientHeight) {
          wasHidden = true;
          return;
        }
        if (!tm.element) {
          tm.open(el);
          opened = true;
          guardKeyboard();
        }
        scheduleFit();
        // A hidden tab or an occluded window can leave xterm's renderer paused: resume before repainting.
        resumePausedRenderer(tm);
        // Repaint a view that was hidden: fit only renders when the size changed, and a re-shown canvas may be blank.
        if (wasHidden) tm.refresh?.(0, tm.rows - 1);
        wasHidden = false;
        if (opened) void enableWebgl();
      };
      // Thin adapter over the pure attach/replay controller: phases, monotonic attach/replay sequences and late-result
      // dropping live in the controller; this closure executes its descriptive effects with xterm and the wire props.
      const attachCtl = createTerminalSessionController();
      const runAttachEffects = (effects: TerminalSessionEffect[]) => {
        for (const effect of effects) {
          switch (effect.type) {
            case "attach": {
              if (disposed) break;
              const seq = effect.seq;
              void attach().then(
                ({ scrollback, cols, rows }) => {
                  if (disposed) return;
                  const data = scrollback ? replay(scrollback) : undefined;
                  runAttachEffects(attachCtl.send({ type: "attachResult", seq, snapshot: { data, cols, rows } }));
                },
                () => {
                  if (disposed) return;
                  runAttachEffects(attachCtl.send({ type: "attachFailed", seq }));
                },
              );
              break;
            }
            case "resetTerminal": {
              if (disposed) break;
              replaying = true;
              tm.reset();
              break;
            }
            case "writeSnapshot": {
              if (disposed) break;
              const { snapshot, replaySeq } = effect;
              // The snapshot is laid out at the pane's own geometry with autowrap off: size the grid to it before writing,
              // or a wider/taller pane (or a hidden tab still at the default 80x24) is clipped. Only then fit the view to
              // its box: if that differs, the resize makes the pane repaint; if it matches, the snapshot is already whole.
              if (snapshot.cols !== undefined && snapshot.rows !== undefined) applyGeometry(snapshot.cols, snapshot.rows);
              if (snapshot.data !== undefined) {
                // The callback runs right after xterm parses this chunk, before any live frame queued behind it.
                tm.write(snapshot.data, () => {
                  if (disposed) return;
                  runAttachEffects(attachCtl.send({ type: "snapshotWritten", replaySeq }));
                });
              } else {
                runAttachEffects(attachCtl.send({ type: "snapshotWritten", replaySeq }));
              }
              show();
              // The daemon's size may be another browser's: send this view's.
              // A focusedOnly pane (the TUI) sends its size only while active: the focused tab is the single size source (C4).
              if (tm.element && !(focusedOnly && !active)) resize(tm.cols, tm.rows);
              break;
            }
            case "replayComplete": {
              if (disposed) break;
              replaying = false;
              break;
            }
            case "detach": {
              detach();
              break;
            }
          }
        }
      };
      attachController = attachCtl;
      applyAttachEffects = runAttachEffects;
      // Shared singleton watchdog/focus ticker across every mounted terminal (hidden boxes are skipped).
      const offTicker = sharedTerminalTicker().subscribe({
        visible: () => boxVisible() && document.visibilityState !== "hidden",
        onTick: resumeIfPaused,
        onWake: repaint,
      });
      const offGeometry = subscribeGeometry?.((cols, rows) => applyGeometry(cols, rows));
      term = { t: tm, show, setGrid: applyGeometry };
      // The key bar's selection/keyboard access, live for this xterm (a reconnect replaces the terminal and this with it).
      controller = {
        hasSelection: () => tm.hasSelection(),
        copySelection: copy,
        toggleKeyboard: () => {
          if (tm.textarea && document.activeElement === tm.textarea) tm.textarea.blur();
          else focusKeyboard();
        },
      };
      let settled = false;
      void terminalFontSettled().then(() => (settled = true));
      void loadTerminalFont().then(() => {
        fontReady = true;
        show();
        guardKeyboard();
        // The focus asked for before the open (a new or clicked tab) did nothing: xterm has no textarea until it is open.
        // On a touch-primary device the keyboard stays closed until the user asks for it (the key bar's keyboard key).
        if (active && focusShell.current && tm.element && !touchPrimary()) tm.focus();
        // The wait ran out before the font did: measure again once it is there (xterm only does when the option changes) and refit.
        if (!settled && !disposed) void terminalFontSettled().then(() => !disposed && late());
      });
      const late = () => {
        if (!tm.element) return;
        tm.options.fontFamily = `${TERMINAL_FONT}, monospace`;
        tm.options.fontFamily = TERMINAL_FONT;
        scheduleFit();
      };
      // Typed while offline it would arrive late, out of context: dropped. A focusedOnly pane (the TUI) sends only while active.
      tm.onData((data) => {
        if (status !== "connected" || !enabled || (focusedOnly && !active)) return;
        // The key bar's Ctrl latch: one typed letter becomes its control byte (^A .. ^Z), then the latch clears.
        if (ctrlLatched) {
          onCtrlConsumed?.();
          if (/^[A-Za-z]$/.test(data)) data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 0x1f);
        }
        // The input adapter slices into 64 KiB parts and awaits each part in order.
        input(data);
      });
      tm.onResize(({ cols, rows }) => {
        if (syncingGeometry) return;
        if (status !== "connected" || !enabled || (focusedOnly && !active)) return;
        resize(cols, rows);
      });
      tm.onSelectionChange(() => ((selSeq += 1), (hasSel = tm.hasSelection())));
      tm.onScroll(() => ((tick += 1), scheduleImageBoxes()));
      const renderSub = tm.onRender?.(scheduleImageBoxes);
      // OSC 52 (clipboard): xterm.js ignores it, so a TUI that copies with its own mouse selection (Claude Code) never
      // reaches the browser clipboard. `data` is `[selection];base64` (or bare base64); decode UTF-8 and copy it.
      // The app's mouse tracking stays on: wheel and clicks reach the TUI (its own scrolling and selection); holding
      // Shift while dragging keeps xterm's text selection (Ctrl+C copies it).
      const osc52 = tm.parser?.registerOscHandler(52, (data: string) => {
        if (replaying) return true;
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
      const off = subscribeOutput(
        (data) => tm.write(data),
        () => runAttachEffects(attachCtl.send({ type: "reset" })),
      );
      // Touch input (phones): the terminal owns every one-finger drag (the wrapper and xterm layers have touch-action: none).
      // A vertical drag is cancelled from its first
      // movement (the browser's touch slop must not claim it for pan, pull-to-refresh or a page reload), and its travel
      // becomes wheel events on xterm's screen — the same path a desktop wheel takes, so a TUI with mouse tracking
      // scrolls its own transcript and xterm scrolls its scrollback otherwise. The alternate screen (a full-screen TUI)
      // gets one line-mode wheel report per terminal row of finger travel: xterm's pixel mode scales short deltas by
      // 0.3 and accumulates fractions, which made touch scrolling sluggish and direction-fickle. The browser's
      // compatibility mouse events after a drag are swallowed in the capture phase: xterm's mousedown would focus the
      // hidden textarea (raising the soft keyboard) and send a press/click to the TUI (one stray input per scroll).
      const touchScroll = createTouchScroll();
      const rowStepper = createRowStepper();
      const touchPoints = (list: TouchList) => Array.from(list, (t) => ({ identifier: t.identifier, clientX: t.clientX, clientY: t.clientY }));
      let lastTouchAt = Number.NEGATIVE_INFINITY;
      let blockDragMouse = false;
      let dragMouseTimer: ReturnType<typeof setTimeout> | undefined;
      const dispatchWheel = (deltaY: number, deltaMode: number, t: Touch) => {
        // Dispatch on `.xterm-screen`: xterm listens for wheel there (scrollback) and on `.xterm` (mouse protocol).
        const target = tm.element?.querySelector<HTMLElement>(".xterm-screen") ?? tm.element;
        if (!target) return;
        target.dispatchEvent(new WheelEvent("wheel", { deltaY, deltaMode, clientX: t.clientX, clientY: t.clientY, bubbles: true, cancelable: true }));
      };
      const onTouchStart = (e: TouchEvent) => {
        lastTouchAt = performance.now();
        // A new touch (even a quick tap right after a drag) owns its own compatibility mouse events.
        blockDragMouse = false;
        clearTimeout(dragMouseTimer);
        rowStepper.reset();
        touchScroll.start(touchPoints(e.touches));
      };
      const onTouchMove = (e: TouchEvent) => {
        lastTouchAt = performance.now();
        const r = touchScroll.move(touchPoints(e.touches));
        if (!r.prevent) return;
        if (e.cancelable) e.preventDefault();
        const t = e.touches[0];
        if (!r.dy || !t || !tm.element) return;
        if (tm.buffer.active.type === "alternate") {
          for (const step of rowStepper.push(r.dy)) dispatchWheel(step, WheelEvent.DOM_DELTA_LINE, t);
        } else {
          dispatchWheel(r.dy, WheelEvent.DOM_DELTA_PIXEL, t);
        }
      };
      const onTouchEnd = (e: TouchEvent) => {
        lastTouchAt = performance.now();
        const scrolling = touchScroll.end();
        rowStepper.reset();
        if (!scrolling) return;
        // Keep the browser's synthesized click/mousedown from reaching xterm (some mobile browsers ignore
        // touchend's preventDefault): a scroll drag must never focus the terminal or send a mouse press to the TUI.
        blockDragMouse = true;
        clearTimeout(dragMouseTimer);
        dragMouseTimer = setTimeout(() => (blockDragMouse = false), 1000);
        if (e.cancelable) e.preventDefault();
      };
      const onTouchCancel = () => {
        lastTouchAt = performance.now();
        touchScroll.cancel();
        rowStepper.reset();
      };
      const touchHost = wrap ?? el;
      // Compatibility mouse events synthesized from a touch: Chromium flags them with sourceCapabilities; elsewhere a
      // touch within the last moment is the signal. Desktop mouse events are never touched.
      const fromTouchMouse = (e: MouseEvent) => {
        const sc = (e as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities;
        return sc?.firesTouchEvents === true || performance.now() - lastTouchAt < 700;
      };
      const onCompatMouse = (e: MouseEvent) => {
        if (!blockDragMouse || !fromTouchMouse(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      touchHost.addEventListener("touchstart", onTouchStart, { passive: true });
      touchHost.addEventListener("touchmove", onTouchMove, { passive: false });
      touchHost.addEventListener("touchend", onTouchEnd, { passive: false });
      touchHost.addEventListener("touchcancel", onTouchCancel, { passive: true });
      touchHost.addEventListener("mousedown", onCompatMouse, true);
      touchHost.addEventListener("mouseup", onCompatMouse, true);
      touchHost.addEventListener("click", onCompatMouse, true);
      const ro = new ResizeObserver(show);
      ro.observe(el);
      return () => {
        disposed = true;
        replaying = false;
        if (coreService && originalTriggerDataEvent) coreService.triggerDataEvent = originalTriggerDataEvent;
        ro.disconnect();
        clearTimeout(dragMouseTimer);
        touchHost.removeEventListener("touchstart", onTouchStart);
        touchHost.removeEventListener("touchmove", onTouchMove);
        touchHost.removeEventListener("touchend", onTouchEnd);
        touchHost.removeEventListener("touchcancel", onTouchCancel);
        touchHost.removeEventListener("mousedown", onCompatMouse, true);
        touchHost.removeEventListener("mouseup", onCompatMouse, true);
        touchHost.removeEventListener("click", onCompatMouse, true);
        offGeometry?.();
        for (const ev of activityEvents) el.removeEventListener(ev, resumeIfPaused, { capture: true });
        offTicker();
        off();
        renderSub?.dispose();
        osc52?.dispose();
        webgl?.dispose();
        webgl = undefined;
        clearTimeout(imageTimer);
        cancelAnimationFrame(imageFrame);
        imageFrame = 0;
        if (fitFrame) cancelAnimationFrame(fitFrame);
        fitFrame = 0;
        fitScheduled = false;
        imageBoxes = [];
        hoveredImage = undefined;
        thumb = undefined;
        imageUrls.clear();
        // The controller turns dispose into one detach effect; a disposed controller ignores late attach/replay replies.
        runAttachEffects(attachCtl.send({ type: "dispose" }));
        if (attachController === attachCtl) attachController = undefined;
        if (applyAttachEffects === runAttachEffects) applyAttachEffects = undefined;
        tm.dispose();
        term = undefined;
        controller = undefined;
      };
    });
  });

  // Thin adapter for the pure attach/replay controller: one sync per reactive update, so a state flip that changes
  // several signals together (exited→live plus a socket epoch bump) is one transition and at most one attach request.
  $effect(() => {
    const v = term;
    const ctl = attachController;
    const apply = applyAttachEffects;
    if (!v || !ctl || !apply) return;
    const inputs: Partial<TerminalSessionInputs> = { status, connectionEpoch, enabled, sessionState, attached, reattachTick };
    untrack(() => {
      apply(ctl.send({ type: "sync", inputs }));
    });
  });

  $effect(() => {
    const a = active;
    focusTick;
    const v = term;
    if (!a || !v) return;
    untrack(() => {
      v.show();
      if (focusShell.current && !touchPrimary()) v.t.focus();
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
    // Closed (an item, Escape, a click elsewhere): the shell takes the focus back, except after Add to chat (the prompt
    // box has it) and on touch (the soft keyboard stays closed).
    if (!sentFromMenu && !touchPrimary()) requestAnimationFrame(() => term?.t.focus());
    sentFromMenu = false;
  }}
>
  <!-- FitAddon sizes xterm from its parent's width, padding included: the padding goes on a wrapper, not on the box.
       letter-spacing 0: xterm's DOM renderer adds the gap between its canvas and DOM measure of "W" (0.056px on Linux
       Chromium), which pushed a 51-column row 3px past its clip and cut the last glyph; the glyphs' own advance is the cell width. -->
  <ContextMenuTrigger>
    {#snippet child({ props })}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        {...props}
        class="relative min-h-0 flex-1 px-3.5 py-2 {shown ? '' : 'hidden'}"
        data-testid="terminal-view"
        style="touch-action: none"
        bind:this={wrap}
        oncontextmenucapture={(e) => keepRightClick(e) && e.stopPropagation()}
        onpointermovecapture={onImageMove}
        onpointerleave={onImageLeave}
        onpointerdowncapture={onImagePointerDown}
        onclickcapture={onImageClick}
      >
        <div bind:this={box} class="size-full [&_.xterm-rows]:[letter-spacing:0]!"></div>
        {#if imageSrc && imageBoxes.length}
          <div class="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true" data-testid="terminal-image-links">
            {#each imageBoxes as b (b.key)}
              <div
                class="absolute border-b border-dotted {hoveredImage?.box.key === b.key ? 'border-foreground/80' : 'border-muted-foreground/60'}"
                style:left="{b.left}px"
                style:top="{b.top + b.height - 1}px"
                style:width="{b.width}px"
                data-testid="terminal-image-link"
                data-image-n={b.n}
              ></div>
            {/each}
          </div>
        {/if}
        {#if thumb}
          <div
            class="pointer-events-none fixed z-50 rounded-md border bg-background p-1.5 shadow-md"
            style:left="{thumb.left}px"
            style:top="{thumb.top}px"
            style:transform={thumb.above ? "translateY(-100%)" : undefined}
            data-testid="terminal-image-thumb"
          >
            <img src={thumb.url} alt={t("files.image.n", { n: thumb.n })} class="block max-h-48 max-w-48 object-contain" />
          </div>
        {/if}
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
{#if lightbox}
  {@const lb = lightbox}
  {#await import("@/tui-session/terminal-image-lightbox.svelte") then m}
    <m.default n={lb.n} url={lb.url} onClose={() => (lightbox = undefined)} />
  {/await}
{/if}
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
