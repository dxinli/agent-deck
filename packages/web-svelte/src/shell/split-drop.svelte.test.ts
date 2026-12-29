// @module-tag user-visible
// Ported from packages/web/src/split-drop.test.tsx by scripts/codemods/react-test-to-svelte.ts.
import { act } from "@/lib/test-root.svelte.ts";
import { flushSync } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import { DOCKED_DRAG_TYPE } from "@/chrome/dock-area.ts";
import type { Drag } from "@web/pane-drop.ts";
import { TAB_DRAG_TYPE } from "@web/tab-status.ts";
import { splitDrop } from "@/lib/runes/split-drop.svelte.ts";

let stop: (() => void) | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  host?.remove();
});

function mount(on: Parameters<typeof splitDrop>[0]) {
  host = document.createElement("div");
  document.body.append(host);
  const area = document.createElement("div");
  host.append(area);
  let drop!: ReturnType<typeof splitDrop>;
  stop = $effect.root(() => {
    drop = splitDrop(on);
    $effect(() => drop.attach(area));
  });
  flushSync();
  return { area, state: () => drop.state };
}
const ev = (type: string, dt: Record<string, string>) => {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown; clientX: number; clientY: number };
  e.dataTransfer = { types: Object.keys(dt), getData: (k: string) => dt[k] ?? "", dropEffect: "" };
  e.clientX = 0;
  e.clientY = 0;
  return e;
};

it("GH-402 a docked session drag over the area shows the overlay with the refusal; dragend clears it", () => {
  const refuse = vi.fn((d: Drag) => ("docked" in d && d.docked === "s1" ? ("session" as const) : undefined));
  const { area, state } = mount({ enabled: () => true, onDrop: vi.fn(), refuse, dragged: () => ({ docked: "s1" }) });
  act(() => void area.dispatchEvent(ev("dragover", { [DOCKED_DRAG_TYPE]: "" })));
  expect(state()?.refused).toBe("session");
  act(() => void window.dispatchEvent(new Event("dragend")));
  expect(state()).toBeUndefined();
});

it("GH-402 drop passes the docked drag to onDrop unless refused", () => {
  const onDrop = vi.fn();
  const { area } = mount({ enabled: () => true, onDrop, refuse: () => undefined });
  act(() => void area.dispatchEvent(ev("drop", { [DOCKED_DRAG_TYPE]: "s1" })));
  expect(onDrop.mock.calls.map((c) => c[0])).toEqual([{ docked: "s1" }]);
});

it("GH-402 a disabled area ignores the drag", () => {
  const onDrop = vi.fn();
  const { area } = mount({ enabled: () => false, onDrop });
  act(() => void area.dispatchEvent(ev("drop", { [DOCKED_DRAG_TYPE]: "s1" })));
  expect(onDrop).not.toHaveBeenCalled();
});

it("a drag the area does not accept (a non-session tab) shows no split-drop target and is not dropped", () => {
  const onDrop = vi.fn();
  const { area, state } = mount({ enabled: () => true, accept: (d) => ("tab" in d ? d.tab === "a" : true), onDrop, refuse: () => undefined });
  act(() => void area.dispatchEvent(ev("dragover", { [TAB_DRAG_TYPE]: "file:@local:/x/a.ts" })));
  expect(state()).toBeUndefined();
  act(() => void area.dispatchEvent(ev("drop", { [TAB_DRAG_TYPE]: "file:@local:/x/a.ts" })));
  expect(onDrop).not.toHaveBeenCalled();
  act(() => void area.dispatchEvent(ev("drop", { [TAB_DRAG_TYPE]: "a" })));
  expect(onDrop.mock.calls.map((c) => c[0])).toEqual([{ tab: "a" }]);
});

it("GH-555 a file tree row drag (application/x-agent-deck-entry) is neither shown nor dropped by the split area", () => {
  const onDrop = vi.fn();
  const { area, state } = mount({ enabled: () => true, onDrop, refuse: () => undefined });
  const over = ev("dragover", { "application/x-agent-deck-entry": "{}", "text/plain": "/p/a.ts" });
  act(() => void area.dispatchEvent(over));
  act(() => void area.dispatchEvent(ev("drop", { "application/x-agent-deck-entry": "{}", "text/plain": "/p/a.ts" })));
  expect(over.defaultPrevented).toBe(false);
  expect(state()).toBeUndefined();
  expect(onDrop).not.toHaveBeenCalled();
});
