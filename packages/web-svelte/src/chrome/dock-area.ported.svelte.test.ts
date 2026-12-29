// @module-tag user-visible
// Ported from packages/web/src/dock-area.test.tsx by scripts/codemods/react-test-to-svelte.ts; updated for the fixed pane panels.
import type { ComponentProps } from "svelte";
import { act, createRoot, settle, squash } from "@/lib/test-root.svelte.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DockHeader from "./dock-area.svelte";
import DropStrip from "./dock-area-drop-strip.svelte";
import { DOCKED_DRAG_TYPE } from "./dock-area.ts";
import type { DockArea } from "@web/layout.ts";

let el: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
});
afterEach(() => (act(() => root.unmount()), el.remove()));

const h = (area: DockArea, over: Partial<ComponentProps<typeof DockHeader>> = {}) => {
  const fns = { onSelect: vi.fn(), accepts: vi.fn(), onDropTab: vi.fn(), onDragDocked: vi.fn() };
  const props = { area, panes: (area === "side" ? ["changes", "files", "graph"] : ["terminal"]) as ComponentProps<typeof DockHeader>["panes"], active: (area === "side" ? "files" : "terminal") as ComponentProps<typeof DockHeader>["active"], changes: 3, ...fns, ...over };
  return { fns, render: () => act(async () => root.render(DockHeader, { ...props })) };
};
const doc = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

it("renders a labelled tablist with the active pane selected; click selects", async () => {
  const { fns, render } = h("side");
  await render();
  expect(el.querySelector('[role="tablist"]')!.getAttribute("aria-label")).toBe("Side panel");
  const tabs = [...el.querySelectorAll<HTMLElement>('[role="tab"]')];
  expect(tabs.map((t) => squash(t.textContent))).toEqual(["changes3", "files", "graph"]);
  expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
  tabs[0]!.click(); await settle();
  expect(fns.onSelect).toHaveBeenCalledWith("changes");
});

const fire = (target: Element, type: string, types: string[] = [], data = new Map<string, string>()) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { dataTransfer: { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types, dropEffect: "", effectAllowed: "" } });
  target.dispatchEvent(e);
  return e;
};

it("DropStrip accepts a strip tab drag only with `accepts`", async () => {
  const onDropTab = vi.fn();
  const onOver = vi.fn();
  const TAB = "application/x-agent-deck-tab";
  root.render(DropStrip, { area: "bottom", over: false, onOver, onLeave: () => {}, accepts: (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes(TAB), onDropTab }); await settle();
  expect(fire(el.firstElementChild!, "dragover", [TAB]).defaultPrevented).toBe(true);
  expect(onOver).toHaveBeenCalled();
  await fire(el.firstElementChild!, "drop", [TAB]); await settle();
  expect(onDropTab).toHaveBeenCalled();
});

// GH-401: docked sessions are tabs after the pane tabs; the docked tab context menu keeps keyboard focus management.
const sess = [
  { id: "s1", title: "First", cwd: "/p/a", unread: false, state: "running" as const },
  { id: "s2", title: "Second", cwd: "/p/b", unread: true },
  { id: "s3", title: "Third", cwd: "/p/c", unread: false, state: "needs_input" as const },
];
const sessionTabs = () => [...el.querySelectorAll<HTMLElement>("[data-docked-tab]")];

it("GH-401 sessions render a tab each after the pane tabs; the active one is selected; marks show; click selects", async () => {
  const onSelectSession = vi.fn();
  const { render } = h("side", { sessions: sess, activeSession: "s2", onSelectSession });
  await render();
  const tabs = [...el.querySelectorAll<HTMLElement>('[role="tab"]')];
  expect(tabs.map((t) => t.dataset.dockedTab ?? t.dataset.paneTab)).toEqual(["changes", "files", "graph", "s1", "s2", "s3"]);
  expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["false", "false", "false", "false", "true", "false"]);
  expect(sessionTabs().map((t) => squash(t.textContent))).toEqual(["Firstrunning", "BSecondunread", "Thirdneedsinput"]);
  sessionTabs()[0]!.click(); await settle();
  expect(onSelectSession).toHaveBeenCalledWith("s1");
});

it("GH-401 the session tab menu moves it to the other panel or the main area, or closes it", async () => {
  const onSessionCommand = vi.fn();
  const { render } = h("side", { sessions: sess, activeSession: "s1", onSessionCommand });
  await render();
  const open = () => act(async () => void sessionTabs()[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })));
  await open();
  expect(doc("docked-move").textContent).toBe("Move to bottom panel");
  doc("docked-move").click(); await settle();
  expect(onSessionCommand).toHaveBeenLastCalledWith("s2", "moveBottom");
  await open();
  doc("docked-move-main").click(); await settle();
  expect(onSessionCommand).toHaveBeenLastCalledWith("s2", "main");
  await open();
  doc("docked-close").click(); await settle();
  expect(onSessionCommand).toHaveBeenLastCalledWith("s2", "close");
});

it("GH-401 the bottom panel's session menu offers the side panel; without sessions the header is unchanged", async () => {
  const onSessionCommand = vi.fn();
  const b = h("bottom", { sessions: [sess[0]!], onSessionCommand });
  await b.render();
  sessionTabs()[0]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })); await settle();
  expect(doc("docked-move").textContent).toBe("Move to side panel");
  doc("docked-move").click(); await settle();
  expect(onSessionCommand).toHaveBeenCalledWith("s1", "moveSide");
  await h("bottom").render();
  expect(sessionTabs()).toHaveLength(0);
  expect([...el.querySelectorAll('[role="tab"]')].map((t) => squash(t.textContent))).toEqual(["terminal"]);
});

it("GH-402 a docked session tab is draggable, carries its id and reports the drag start and end", async () => {
  const onDragDocked = vi.fn();
  const { render } = h("side", { sessions: sess, activeSession: "s1", onDragDocked });
  await render();
  const data = new Map<string, string>();
  expect(sessionTabs()[0]!.getAttribute("draggable")).toBe("true");
  await fire(sessionTabs()[0]!, "dragstart", [], data); await settle();
  expect(data.get(DOCKED_DRAG_TYPE)).toBe("s1");
  expect(onDragDocked).toHaveBeenCalledWith("s1");
  await fire(sessionTabs()[0]!, "dragend", []); await settle();
  expect(onDragDocked).toHaveBeenLastCalledWith(undefined);
});

it("GH-512 a narrow side header puts the last panes into the more menu; the active pane stays a tab", { tags: ["regression"] }, async () => {
  const RO = globalThis.ResizeObserver;
  const ow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  const cw = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never;
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 60 });
  Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get: () => 200 });
  try {
    const { fns, render } = h("side", { panes: ["changes", "files", "graph", "plan", "artifacts"], active: "artifacts" });
    await render();
    expect([...el.querySelectorAll<HTMLElement>('[role="tab"]')].map((t) => t.dataset.paneTab)).toEqual(["changes", "artifacts"]);
    doc("pane-overflow").click(); await settle();
    expect([...document.querySelectorAll<HTMLElement>('[role="menuitem"][data-testid^="pane-"]')].map((i) => i.dataset.testid)).toEqual(["pane-files", "pane-graph", "pane-plan"]);
    doc("pane-graph").click(); await settle();
    expect(fns.onSelect).toHaveBeenCalledWith("graph");
  } finally {
    globalThis.ResizeObserver = RO;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", ow!);
    Object.defineProperty(Element.prototype, "clientWidth", cw!);
  }
});
