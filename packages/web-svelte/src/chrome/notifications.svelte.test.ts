// @module-tag user-visible
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Card, Described } from "@web/notify.ts";
import Host from "./notifications-host.svelte";
import type { CardItem } from "./notifications.types.ts";

let app: ReturnType<typeof mount> | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const item = (sessionId: string, kind: Card["kind"] = "finished", text = "Done", d: Partial<Described> = {}, c: Partial<Card> = {}): CardItem => ({
  card: { sessionId, kind, since: 0, text, ...c },
  d: { kind, extra: 0, summary: text, body: text, ...d },
  title: `Session ${sessionId}`,
  place: "proj",
  cwd: "/p",
});
function show(items: CardItem[], h: Record<string, unknown> = {}) {
  const props = $state<Record<string, unknown>>({ items, now: 0, focusTick: 0, hidden: false, onOpenSession: vi.fn(), onDismiss: vi.fn(), onOpenAll: vi.fn(), restoreFocus: vi.fn(), ...h });
  app = mount(Host, { target: document.body, props: { props } });
  flushSync();
  return props as Record<string, ReturnType<typeof vi.fn>> & { items: CardItem[]; focusTick: number; hidden: boolean };
}
const q = (s: string) => document.querySelector<HTMLElement>(s)!;
const key = (target: Element, k: string) => (target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })), flushSync());
const advance = async (ms: number) => (vi.advanceTimersByTime(ms), await tick(), flushSync());

describe("NotificationStack", () => {
  it("is a Notifications landmark only while it holds a card, and the cards are not live regions", () => {
    show([]);
    expect(document.querySelector("section")).toBeNull();
    unmount(app!);
    document.body.innerHTML = "";
    show([item("b")]);
    const region = q('section[aria-label="Notifications"]');
    expect(region.querySelector('[role="status"], [aria-live]')).toBeNull();
    expect(region.querySelector("article")).not.toBeNull();
  });

  it("a finished card shows title, project, state word and Open session; a question card too", () => {
    show([item("b", "finished", "All done"), item("c", "question", "Needs input")]);
    const cards = [...document.querySelectorAll("article")];
    expect(cards).toHaveLength(2);
    const text = cards.map((c) => c.textContent).join(" ");
    expect(text).toContain("Session c");
    expect(text).toContain("proj");
    expect(text).toContain("Needs input");
    expect(text).toContain("Finished");
    expect(text).toContain("All done");
  });

  it("Open session and dismiss call their handlers with the card/session", () => {
    const props = show([item("b")]);
    const card = q("article");
    const open = [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("Open session"))!;
    open.click();
    expect(props.onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "b" }));
    card.querySelector<HTMLButtonElement>('button[aria-label^="Dismiss"]')!.click();
    expect(props.onDismiss).toHaveBeenCalledWith("b");
  });

  it("a finished card hides after 8 s; a question card never hides", async () => {
    const props = show([item("b"), item("c", "question", "Needs input")]);
    await advance(7999);
    expect(props.onDismiss).not.toHaveBeenCalled();
    await advance(1);
    expect(props.onDismiss).toHaveBeenCalledWith("b");
    expect(props.onDismiss).not.toHaveBeenCalledWith("c");
  });

  it("the finished timer waits while the pointer is over the region", async () => {
    const props = show([item("b")]);
    vi.spyOn(q("section"), "matches").mockReturnValue(true);
    await advance(9000);
    expect(props.onDismiss).not.toHaveBeenCalled();
  });

  it("Esc on a focused card dismisses it and never reaches the page; Esc outside the region is left alone", () => {
    const props = show([item("b")]);
    key(q("article"), "Escape");
    expect(props.onDismiss).toHaveBeenCalledWith("b");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(props.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("the go-to-notifications command (focusTick) focuses the newest card's action", async () => {
    const props = show([item("b")]);
    props.focusTick = 1;
    await advance(0);
    expect(document.activeElement?.closest("article")).not.toBeNull();
  });

  it("more than three waiting cards: three show and the pill calls onOpenAll", () => {
    const props = show([item("a", "question", "Needs input"), item("b", "question", "Needs input"), item("c", "question", "Needs input"), item("d", "question", "Needs input")]);
    expect(document.querySelectorAll("article")).toHaveLength(3);
    q('[data-testid="notifications-more"]').click();
    expect(props.onOpenAll).toHaveBeenCalledTimes(1);
  });

  it("hidden (drawer or a dialog is open): nothing is shown, the cards come back after", async () => {
    const props = show([item("a")], { hidden: true });
    expect(document.querySelector("article")).toBeNull();
    props.hidden = false;
    await advance(0);
    expect(document.querySelector("article")).not.toBeNull();
  });

  it("touch targets: buttons and the X are 44px on a coarse pointer or below sm", () => {
    show([item("b")]);
    for (const b of document.querySelectorAll<HTMLElement>("article button")) expect(b.className).toMatch(/pointer-coarse:(h|size|min-h)-11|max-sm:h-11/);
  });
});
