// A render helper for the tests of the whole shell (port of packages/web/src/app.test.tsx 1-133). The fake daemon is in app-fake-daemon.ts.
import { flushSync, mount, unmount } from "svelte";
import AppRoot from "./app-root.svelte";
import { screen } from "./app-fake-daemon.ts";

export * from "./app-fake-daemon.ts";

Element.prototype.scrollIntoView ??= () => {};

type MediaListener = () => void;
const mediaLists = new Set<{ media: string; listeners: Set<MediaListener> }>();
const pxOf = (value: string, unit: string) => (unit === "rem" ? Number.parseFloat(value) * 16 : Number.parseFloat(value));
/** The media queries the app shell asks about, answered from `screen.width`. */
const mediaMatches = (query: string, width: number): boolean => {
  const min = /min-width:\s*([\d.]+)(px|rem)/.exec(query);
  if (min) return width >= pxOf(min[1]!, min[2]!);
  const max = /max-width:\s*([\d.]+)(px|rem)/.exec(query);
  if (max) return width <= pxOf(max[1]!, max[2]!);
  const lt = /width\s*<\s*([\d.]+)(px|rem)/.exec(query);
  if (lt) return width < pxOf(lt[1]!, lt[2]!);
  const lte = /width\s*<=\s*([\d.]+)(px|rem)/.exec(query);
  if (lte) return width <= pxOf(lte[1]!, lte[2]!);
  const gt = /width\s*>\s*([\d.]+)(px|rem)/.exec(query);
  if (gt) return width > pxOf(gt[1]!, gt[2]!);
  const gte = /width\s*>=\s*([\d.]+)(px|rem)/.exec(query);
  if (gte) return width >= pxOf(gte[1]!, gte[2]!);
  return false;
};

window.matchMedia = ((query: string) => {
  // Live like a real MediaQueryList: `resize` tells the registered listeners when the answer changes.
  const entry = { media: query, listeners: new Set<MediaListener>() };
  mediaLists.add(entry);
  const add = (cb: MediaListener) => void entry.listeners.add(cb);
  const remove = (cb: MediaListener) => void entry.listeners.delete(cb);
  return {
    get matches() {
      return mediaMatches(query, screen.width);
    },
    media: query,
    addEventListener: (_type: string, cb: MediaListener) => add(cb),
    removeEventListener: (_type: string, cb: MediaListener) => remove(cb),
    addListener: add,
    removeListener: remove,
  };
}) as never;

/** Changes the viewport width (the `min-width` / `width <` media queries answer it) and notifies their listeners. */
export const resize = (width: number) => {
  const before = screen.width;
  screen.width = width;
  if (before !== width)
    for (const entry of [...mediaLists])
      if (mediaMatches(entry.media, before) !== mediaMatches(entry.media, width)) for (const cb of [...entry.listeners]) cb();
  flushSync();
};

/** Mounts the app into the document; `unmount()` tears it down. */
export function renderApp() {
  const el = document.body.appendChild(document.createElement("div"));
  const app = mount(AppRoot, { target: el });
  flushSync();
  let mounted = true;
  return {
    el,
    unmount() {
      if (!mounted) return;
      mounted = false;
      void unmount(app);
      el.remove();
    },
  };
}

/** Lets timers, microtasks and the effects they trigger run. */
export const settle = async (ms = 40) => {
  flushSync();
  await new Promise((r) => setTimeout(r, ms));
  flushSync();
};
export const tabIds = (el: ParentNode) => [...el.querySelectorAll<HTMLElement>('[data-testid="tab-strip"] [data-testid="tab"]')].map((t) => t.dataset.tabId);
export const toast = (el: ParentNode) => el.querySelector<HTMLElement>('[data-testid="toast"]');
export const press = async (init: KeyboardEventInit, target: EventTarget = document.body) => {
  target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  await settle(0);
};
