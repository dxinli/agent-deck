// @module-tag user-visible
import type { DockArea, PaneId } from "@web/layout.ts";
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import DockHeader from "./dock-area.svelte";
import SlotsHost from "./dock-area-slots-host.svelte";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
});

type Props = Record<string, unknown>;
const header = (area: DockArea, over: Props = {}) => {
  const onSelect = vi.fn();
  const props = { area, panes: (area === "side" ? ["changes", "files", "graph"] : ["terminal"]) as PaneId[], active: (area === "side" ? "files" : "terminal") as PaneId, changes: 3, onSelect, ...over };
  app = mount(DockHeader, { target: document.body, props: props as never });
  flushSync();
  return { onSelect };
};
const doc = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const tabEl = (pane: string) => document.querySelector<HTMLElement>(`[data-pane-tab="${pane}"]`)!;
const settle = async () => (await tick(), await new Promise((r) => setTimeout(r, 30)), flushSync());
const openContext = async (target: Element) => {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 4, clientY: 4 }));
  await settle();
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

  it("has no pane-move / flip / reset menu, no draggable or drop-target pane tabs, and no pane context menu", async () => {
    header("side");
    expect(doc("dock-menu-side")).toBeNull();
    expect(tabEl("files").hasAttribute("draggable")).toBe(false);
    expect(tabEl("files").hasAttribute("data-drop-before")).toBe(false);
    const drag = new Event("dragover", { bubbles: true, cancelable: true });
    Object.assign(drag, { dataTransfer: { types: ["application/x-agent-deck-tab"], dropEffect: "" } });
    tabEl("files").dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(false);
    await openContext(tabEl("graph"));
    for (const id of ["pane-move", "pane-move-main", "pane-reset", "dock-move", "dock-move-main", "dock-side-flip", "dock-reset"]) expect(doc(id)).toBeNull();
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
