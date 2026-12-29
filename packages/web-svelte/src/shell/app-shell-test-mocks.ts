// Shared mocks for whole-shell tests: jsdom has no xterm geometry, and the shell talks to the fake daemon client.
// Each test file registers them with `vi.mock` factories that import this module.
import { fakeConnect } from "./app-fake-daemon.ts";

/** Connection count and terminal writes observed by the mocked client / xterm. */
export const shellMockState = { connects: 0, writes: [] as string[] };

export function resetShellMockState() {
  shellMockState.connects = 0;
  shellMockState.writes.length = 0;
}

export function xtermModule() {
  return {
    Terminal: class {
      cols = 80;
      rows = 24;
      options: Record<string, unknown> = {};
      element?: HTMLElement;
      textarea?: HTMLTextAreaElement;
      data?: (d: string) => void;
      coreService = { triggerDataEvent: () => {} };
      constructor(options: Record<string, unknown> = {}) {
        this.options = { ...options };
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
        shellMockState.writes.push(typeof d === "string" ? d : new TextDecoder().decode(d));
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
      onData(f: (d: string) => void) {
        this.data = f;
      }
      onResize() {}
      get _core() {
        return { coreService: this.coreService };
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
  };
}

export function fitAddonModule() {
  return { FitAddon: class { fit() {} } };
}

export function clientModule(real: typeof import("@web/client.ts")) {
  return {
    ...real,
    connect: (opts: Parameters<typeof fakeConnect>[0]) => {
      shellMockState.connects += 1;
      return fakeConnect(opts);
    },
  };
}
