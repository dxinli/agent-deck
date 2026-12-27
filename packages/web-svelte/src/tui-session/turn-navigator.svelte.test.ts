// @module-tag user-visible
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptAnchor } from "@agent-deck/protocol";
import TurnNavigator from "./turn-navigator.svelte";

// The Transcript Turn navigator: one tick per human prompt, hover/focus card with question + answer preview, roving
// tabindex keyboard navigation, click/keyboard jump, and the image-only label.

const anchors: PromptAnchor[] = [
  { id: "u1", question: "first question", answer: "first answer", images: 0 },
  { id: "u2", question: "", answer: "image answer", images: 2 },
  { id: "u3", question: "third question", images: 0 },
];

const render = (props: { anchors: readonly PromptAnchor[]; activeId?: string; onJump: (id: string, keyboard: boolean) => void }) => {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(TurnNavigator, { target, props });
  return { target, done: () => unmount(app) };
};

const ticks = (el: ParentNode) => [...el.querySelectorAll<HTMLButtonElement>('[data-testid="tui-turn-tick"]')];
const originalMatchMedia = window.matchMedia;
const narrow = (on: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: on && query.includes("48rem"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as never;
};
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

describe("Turn navigator", () => {
  it("renders one tick per prompt, marks the active tick, and uses roving tabindex", () => {
    const r = render({ anchors, activeId: "u2", onJump: () => {} });
    const all = ticks(r.target);
    expect(all).toHaveLength(3);
    expect(all[0]!.getAttribute("aria-label")).toContain("first question");
    expect(all[1]!.getAttribute("aria-label")).toContain("Image prompt");
    expect(all[1]!.getAttribute("aria-current")).toBe("true");
    expect(all.map((b) => b.getAttribute("tabindex"))).toEqual(["-1", "0", "-1"]);
    // The tick has the bubble hover expansion styling.
    const tickVisual = all[0]!.querySelector("span.relative")!;
    expect(tickVisual.className).toContain("group-hover:w-4");
    expect(tickVisual.className).toContain("transition-");
    // The scrollable rail hides its scrollbar and centers a short tick list vertically.
    const rail = r.target.querySelector<HTMLElement>('[data-testid="tui-turn-rail"]')!;
    expect(rail.className).toContain("no-scrollbar");
    expect(rail.className).toContain("overflow-y-auto");
    const inner = rail.firstElementChild!;
    expect(inner.className).toContain("min-h-full");
    expect(inner.className).toContain("justify-center");
    r.done();
  });

  it("shows the question + answer card on hover/focus and hides it on mouseleave/Escape", async () => {
    const r = render({ anchors, activeId: "u1", onJump: () => {} });
    const all = ticks(r.target);
    all[0]!.dispatchEvent(new MouseEvent("mouseenter"));
    await tick();
    const card = () => r.target.querySelector<HTMLElement>('[data-testid="tui-turn-card"]');
    expect(card()?.textContent).toContain("first question");
    expect(card()?.textContent).toContain("first answer");
    expect(card()?.classList.contains("turn-card")).toBe(true);
    r.target.querySelector("nav")!.dispatchEvent(new MouseEvent("mouseleave"));
    await tick();
    expect(card()).toBeNull();

    all[1]!.focus();
    await tick();
    expect(card()?.textContent).toContain("Image prompt");
    expect(card()?.textContent).toContain("image answer");
    all[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    expect(card()).toBeNull();
    r.done();
  });

  it("moves focus with arrows/Home/End and reports jumps as mouse or keyboard", async () => {
    const jumps: [string, boolean][] = [];
    const r = render({ anchors, activeId: "u1", onJump: (id, keyboard) => jumps.push([id, keyboard]) });
    const all = ticks(r.target);
    all[0]!.focus();
    await tick();
    all[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await tick();
    expect(document.activeElement).toBe(all[1]);
    all[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await tick();
    expect(document.activeElement).toBe(all[2]);
    all[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await tick();
    expect(document.activeElement).toBe(all[0]);
    all[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    all[2]!.click(); // jsdom click detail 0 = keyboard activation
    expect(jumps).toEqual([
      ["u1", false],
      ["u3", true],
    ]);
    r.done();
  });

  it("narrow: replaces the rail with a floating button and a bottom sheet; tapping a prompt jumps and closes it", async () => {
    narrow(true);
    const jumps: [string, boolean][] = [];
    const r = render({ anchors, activeId: "u2", onJump: (id, keyboard) => jumps.push([id, keyboard]) });
    await settle();
    expect(r.target.querySelector('[data-testid="tui-turn-rail"]')).toBeNull();
    const trigger = r.target.querySelector<HTMLButtonElement>('[data-testid="tui-turn-navigator"]')!;
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("aria-label")).toContain("3");
    expect(trigger.className).toContain("absolute");
    expect(trigger.className).toContain("h-11");
    trigger.click();
    await settle();
    const sheet = document.querySelector<HTMLElement>('[data-testid="tui-turn-sheet"]')!;
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.className).toContain("inset-x-0");
    const items = [...sheet.querySelectorAll<HTMLButtonElement>('[data-testid="tui-turn-sheet-item"]')];
    expect(items.map((b) => b.getAttribute("data-anchor-id"))).toEqual(["u1", "u2", "u3"]);
    expect(items[0]!.textContent).toContain("first question");
    expect(items[0]!.textContent).toContain("first answer");
    expect(items[1]!.getAttribute("aria-current")).toBe("true");
    expect(items[0]!.className).toContain("min-h-12");
    expect(document.activeElement).toBe(items[1]);
    items[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    expect(jumps).toEqual([["u3", false]]);
    expect(document.querySelectorAll('[data-testid="tui-turn-sheet-item"]')).toHaveLength(0);
    r.done();
  });
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  document.body.innerHTML = "";
});
