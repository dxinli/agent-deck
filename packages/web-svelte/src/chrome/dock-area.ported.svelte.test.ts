// @module-tag user-visible
// Ported from packages/web/src/dock-area.test.tsx by scripts/codemods/react-test-to-svelte.ts; updated for the fixed pane panels.
import type { ComponentProps } from "svelte";
import { act, createRoot, settle, squash } from "@/lib/test-root.svelte.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DockHeader from "./dock-area.svelte";
import DropStrip from "./dock-area-drop-strip.svelte";
import type { DockArea } from "@web/layout.ts";

let el: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  el = document.body.appendChild(document.createElement("div"));
  root = createRoot(el);
});
afterEach(() => (act(() => root.unmount()), el.remove()));

const h = (area: DockArea, over: Partial<ComponentProps<typeof DockHeader>> = {}) => {
  const fns = { onSelect: vi.fn(), accepts: vi.fn(), onDropTab: vi.fn() };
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

it("the panel header shows only its fixed pane tabs and has no session dock tabs or context menu", async () => {
  const { render } = h("bottom");
  await render();
  expect([...el.querySelectorAll<HTMLElement>('[role="tab"]')].map((t) => t.dataset.paneTab)).toEqual(["terminal"]);
  expect(el.querySelector("[data-docked-tab]")).toBeNull();
  expect(el.querySelector('[data-testid="docked-tab"]')).toBeNull();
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
