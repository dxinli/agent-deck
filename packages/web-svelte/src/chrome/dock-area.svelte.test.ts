// @module-tag user-visible
import type { DockArea, PaneId } from "@web/layout.ts";
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOCKED_DRAG_TYPE } from "./dock-area.ts";
import DockHeader from "./dock-area.svelte";
import DropStrip from "./dock-area-drop-strip.svelte";
import SlotsHost from "./dock-area-slots-host.svelte";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
});

type Props = Record<string, unknown>;
const header = (area: DockArea, over: Props = {}) => {
  const fns = { onSelect: vi.fn(), accepts: vi.fn(), onDropTab: vi.fn(), onDragDocked: vi.fn() };
  const props = { area, panes: (area === "side" ? ["changes", "files", "graph"] : ["terminal"]) as PaneId[], active: (area === "side" ? "files" : "terminal") as PaneId, changes: 3, ...fns, ...over };
  app = mount(DockHeader, { target: document.body, props: props as never });
  flushSync();
  return fns;
};
const doc = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const tabEl = (pane: string) => document.querySelector<HTMLElement>(`[data-pane-tab="${pane}"]`)!;
const settle = async () => (await tick(), await new Promise((r) => setTimeout(r, 30)), flushSync());
const openContext = async (target: Element) => {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 4, clientY: 4 }));
  await settle();
};
const choose = async (id: string) => (doc(id).click(), await settle());

const fire = (target: Element, type: string, types: string[] = [], data = new Map<string, string>()) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { dataTransfer: { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types, dropEffect: "", effectAllowed: "" } });
  target.dispatchEvent(e);
  flushSync();
  return e;
};

describe("DockHeader", () => {
  it("renders a labelled tablist with the active pane selected; click selects", () => {
    const fns = header("side");
    expect(document.querySelector('[role="tablist"]')!.getAttribute("aria-label")).toBe("Side panel");
    const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((t) => t.textContent!.replace(/\s+/g, ""))).toEqual(["changes3", "files", "graph"]);
    expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    tabs[0]!.click();
    expect(fns.onSelect).toHaveBeenCalledWith("changes");
  });

  it("shows the terminal text entry after the pane tabs when given, pressed while the terminal is in sight, and calls back", () => {
    const onClick = vi.fn();
    header("side", { panes: ["changes", "files", "graph", "artifacts"], active: "files", terminalEntry: { label: "terminal", pressed: false, command: "terminal.toggle", onClick } });
    const entry = doc("terminal-tab");
    expect(entry.textContent!.trim()).toBe("terminal");
    expect(entry.getAttribute("aria-pressed")).toBe("false");
    expect(entry.getAttribute("data-command")).toBe("terminal.toggle");
    const tablist = document.querySelector('[role="tablist"]')!;
    expect(entry.closest('[role="tablist"]')).toBeNull();
    expect(tablist.compareDocumentPosition(entry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    entry.click();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("the terminal text entry shows its pressed state", () => {
    header("side", { terminalEntry: { label: "terminal", pressed: true, command: "terminal.toggle", onClick: vi.fn() } });
    expect(doc("terminal-tab").getAttribute("aria-pressed")).toBe("true");
  });

  it("has no terminal text entry by default", () => {
    header("side");
    expect(doc("terminal-tab")).toBeNull();
  });

  it("has no pane-move / flip / reset menu, no draggable pane tabs, and no pane context menu", async () => {
    header("side");
    expect(doc("dock-menu-side")).toBeNull();
    expect(tabEl("files").hasAttribute("draggable")).toBe(false);
    expect(tabEl("files").hasAttribute("data-drop-before")).toBe(false);
    await openContext(tabEl("graph"));
    for (const id of ["pane-move", "pane-move-main", "pane-reset", "dock-move", "dock-move-main", "dock-side-flip", "dock-reset"]) expect(doc(id)).toBeNull();
  });

  it("accepts strip tab drags on pane tabs through `accepts`; drop calls onDropTab without an insertion point", () => {
    const TAB = "application/x-agent-deck-tab";
    const onDropTab = vi.fn();
    const accepts = vi.fn((e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes(TAB));
    header("side", { accepts, onDropTab });
    expect(fire(tabEl("changes"), "dragover", [TAB]).defaultPrevented).toBe(true);
    fire(tabEl("changes"), "drop", [TAB]);
    expect(onDropTab).toHaveBeenCalledWith(expect.anything());
    expect(accepts).toHaveBeenCalled();
  });

  it("without `accepts` a strip tab drag stays ignored on pane tabs", () => {
    const fns = header("side");
    expect(fire(tabEl("changes"), "dragover", ["application/x-agent-deck-tab"]).defaultPrevented).toBe(false);
    expect(fns.onDropTab).not.toHaveBeenCalled();
  });

  describe("docked sessions", () => {
    const sess = [
      { id: "s1", title: "First", cwd: "/p/a", unread: false, state: "running" as const },
      { id: "s2", title: "Second", cwd: "/p/b", unread: true },
      { id: "s3", title: "Third", cwd: "/p/c", unread: false, state: "needs_input" as const },
    ];
    const sessionTabs = () => [...document.querySelectorAll<HTMLElement>("[data-docked-tab]")];

    it("render a tab each after the pane tabs; the active one is selected; marks show; click selects", () => {
      const onSelectSession = vi.fn();
      header("side", { sessions: sess, activeSession: "s2", onSelectSession });
      const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
      expect(tabs.map((t) => t.dataset.dockedTab ?? t.dataset.paneTab)).toEqual(["changes", "files", "graph", "s1", "s2", "s3"]);
      expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["false", "false", "false", "false", "true", "false"]);
      expect(sessionTabs().map((t) => t.querySelector(".sr-only")?.textContent)).toEqual(["running", "unread", "needs input"]);
      sessionTabs()[0]!.click();
      expect(onSelectSession).toHaveBeenCalledWith("s1");
    });

    it("the tab menu moves it to the other panel or the main area, or closes it", async () => {
      const onSessionCommand = vi.fn();
      header("side", { sessions: sess, activeSession: "s1", onSessionCommand });
      await openContext(sessionTabs()[1]!);
      expect(doc("docked-move").textContent!.trim()).toBe("Move to bottom panel");
      await choose("docked-move");
      expect(onSessionCommand).toHaveBeenLastCalledWith("s2", "moveBottom");
      await openContext(sessionTabs()[1]!);
      await choose("docked-move-main");
      expect(onSessionCommand).toHaveBeenLastCalledWith("s2", "main");
      await openContext(sessionTabs()[1]!);
      await choose("docked-close");
      expect(onSessionCommand).toHaveBeenLastCalledWith("s2", "close");
    });

    it("a docked session tab is draggable, carries its id and reports the drag start and end", () => {
      const onDragDocked = vi.fn();
      header("side", { sessions: sess, activeSession: "s1", onDragDocked });
      const data = new Map<string, string>();
      expect(sessionTabs()[0]!.getAttribute("draggable")).toBe("true");
      fire(sessionTabs()[0]!, "dragstart", [], data);
      expect(data.get(DOCKED_DRAG_TYPE)).toBe("s1");
      expect(onDragDocked).toHaveBeenCalledWith("s1");
      fire(sessionTabs()[0]!, "dragend", []);
      expect(onDragDocked).toHaveBeenLastCalledWith(undefined);
    });
  });
});

describe("DropStrip", () => {
  const mountStrip = (over: Props = {}) => {
    const fns = { onOver: vi.fn(), onLeave: vi.fn(), onDropTab: vi.fn() };
    app = mount(DropStrip, { target: document.body, props: { area: "bottom" as DockArea, over: false, ...fns, ...over } as never });
    flushSync();
    return { fns, strip: document.body.firstElementChild! };
  };
  const TAB = "application/x-agent-deck-tab";

  it("names its area and ignores strip tab drags without `accepts`", () => {
    const { fns, strip } = mountStrip();
    expect(strip.textContent!.trim()).toBe("Bottom panel");
    expect(fire(strip, "dragover", [TAB]).defaultPrevented).toBe(false);
    fire(strip, "drop", [TAB]);
    expect(fns.onDropTab).not.toHaveBeenCalled();
  });

  it("takes a strip tab drag with `accepts`", () => {
    const { fns, strip } = mountStrip({ accepts: (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes(TAB) });
    expect(fire(strip, "dragover", [TAB]).defaultPrevented).toBe(true);
    expect(fns.onOver).toHaveBeenCalled();
    fire(strip, "drop", [TAB]);
    expect(fns.onDropTab).toHaveBeenCalled();
  });
});

describe("PaneSlot", () => {
  it("a pane host moves between slots without remounting its content", () => {
    let files!: HTMLElement;
    const props = $state<{ slot: 0 | 1; onHosts: (h: Record<string, HTMLElement>) => void }>({ slot: 0, onHosts: (h) => (files = h.files!) });
    app = mount(SlotsHost, { target: document.body, props: props as never });
    flushSync();
    const content = files.appendChild(document.createElement("span"));
    expect(document.querySelector('[data-testid="a"]')!.contains(content)).toBe(true);
    props.slot = 1;
    flushSync();
    expect(document.querySelector('[data-testid="b"]')!.contains(content)).toBe(true);
    expect(files.firstElementChild).toBe(content);
  });
});
