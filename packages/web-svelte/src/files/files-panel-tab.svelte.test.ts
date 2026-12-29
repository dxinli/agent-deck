// @module-tag user-visible
// Files pane editor tabs and the legacy item-tab hand-off; standalone / machine top-level file tabs are removed (ADR-0040).
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { afterEach, expect, it, vi } from "vitest";
import type { connect } from "@web/client.ts";
import { createEditorStore } from "@web/editor-store.ts";
import { editorKey } from "@web/pane-ref.ts";
import FilesPanel from "./files-panel.svelte";

// CodeMirror measures text on an animation frame; jsdom has no Range geometry.
const rangeProto = Range.prototype as { getClientRects?: () => unknown; getBoundingClientRect?: () => unknown };
rangeProto.getClientRects ??= () => Object.assign([], { item: () => null });
rangeProto.getBoundingClientRect ??= () => new DOMRect();
const FILES: Record<string, string> = { "/p/a.ts": "a", "/p/b.md": "# b", "/o/x.ts": "x", "/p/a.html": "<p>a</p>", "/p/b.htm": "<p>b</p>" };
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

function setup() {
  const request = vi.fn(async (m: { type: string; path?: string }) => {
    if (m.type === "fs.list") return { entries: [{ name: "a.ts", path: "/p/a.ts", isDir: false }] };
    if (m.type === "fs.read") return { content: FILES[m.path!] ?? "", mtime: 1 };
    if (m.type === "fs.htmlPreview") return { url: `/artifact/${"a".repeat(32)}/${m.path!.split("/").pop()}?v=1`, size: 1, mtime: 1 };
    return {};
  });
  const client = { request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>;
  const store = createEditorStore(() => client);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  return { client, store, el, request };
}
const q = (el: Element, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
// Tabs are keyed by editor key (`editorKey(side, path)`); these fixtures are on the local Side.
const k = (path: string) => editorKey("local", path);
const drawPanel = async (el: HTMLElement, client: ReturnType<typeof setup>["client"], store: ReturnType<typeof setup>["store"], extra: Record<string, unknown> = {}) => {
  await act(async () => root!.render(FilesPanel, { client, status: "connected", cwd: "/p", editors: store, onSend: () => {}, showTree: true, onToggleTree: () => {}, sync: false, ...extra }));
  await settle();
};

it("an item tab is not an editor tab of Files, in the panel or the dialog; Files' other tabs show", async () => {
  const { client, store, el } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/b.md", { cwd: "/p", preview: false, item: true });
  for (const surface of ["panel", "dialog"] as const) {
    await drawPanel(el, client, store, { surface });
    expect([...el.querySelectorAll("[data-testid=editor-tab]")].map((t) => t.getAttribute("title"))).toEqual(["/p/a.ts"]);
  }
});

it("the panel header has no Open in tab button and opening a file keeps it in Files", async () => {
  const { client, store, el } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await drawPanel(el, client, store);
  expect(q(el, "open-in-tab")).toBeNull();
  expect([...el.querySelectorAll("[data-testid=editor-tab]")].map((t) => t.getAttribute("title"))).toEqual(["/p/a.ts"]);
});

it("the editor tab's context menu: Close, Copy path, Copy relative path; no Open in tab; a middle click still closes", async () => {
  const { client, store, el } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  const onCopy = vi.fn();
  await drawPanel(el, client, store, { onCopy });
  const open = async () => {
    const tab = q(el, "editor-tab")!;
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })); await settle();
    return [...document.querySelectorAll<HTMLElement>('[data-testid="editor-tab-menu"] [role=menuitem]')];
  };
  const items = await open();
  expect(items.map((i) => i.textContent)).toEqual(["Close", "Copy path", "Copy relative path"]);
  items[1]!.click(); await settle();
  expect(onCopy).toHaveBeenCalledWith("/p/a.ts", "path");
  const again = await open();
  again[2]!.click(); await settle();
  expect(onCopy).toHaveBeenLastCalledWith("a.ts", "relative path");
  expect(document.querySelector('[data-testid="editor-tab-menu-openTab"]')).toBeNull();
  el.querySelector<HTMLElement>("[data-testid=editor-tab] button")!.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })); await settle();
  expect(q(el, "editor-tab")).toBeNull();
});

it("the tree's file menu has no Open in tab and a middle click on a file row creates no tab", async () => {
  const { client, store, el } = setup();
  await drawPanel(el, client, store);
  const row = () => el.querySelector<HTMLElement>('[data-testid="tree-entry"][data-path="/p/a.ts"]')!;
  row().dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })); await settle();
  expect(store.get().tabs).toEqual({});
  row().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 5 })); await settle();
  const ids = [...document.querySelectorAll<HTMLElement>('[data-testid^="tree-menu-"]')].map((i) => i.dataset.testid);
  expect(ids).toContain("tree-menu-open");
  expect(ids).not.toContain("tree-menu-openTab");
});

it("opening a path that is a store item tab brings it into Files as one editor tab", async () => {
  const { client, store, el } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false, item: true });
  await drawPanel(el, client, store, { openPath: "/p/a.ts", onOpened: () => {} });
  expect(store.get().tabs[k("/p/a.ts")]!.item).toBeUndefined();
  expect(el.querySelectorAll("[data-testid=editor-tab]")).toHaveLength(1);
  expect(q(el, "editor-tab")!.getAttribute("title")).toBe("/p/a.ts");
});

it("revealPath reveals once and tells the app (onRevealed) so a later mount does not reveal it again", async () => {
  const { client, store } = setup();
  const onRevealed = vi.fn();
  const draw = (seq: number) => act(async () => root!.render(FilesPanel, { client: client, status: "connected", cwd: "/p", editors: store, revealPath: { path: "/p/a.ts", seq }, onRevealed: onRevealed, onSend: () => {}, showTree: true, onToggleTree: () => {} }));
  await draw(1);
  expect(onRevealed).toHaveBeenCalledTimes(1);
  await draw(1);
  expect(onRevealed).toHaveBeenCalledTimes(1);
});

it("an HTML file tab has Source and Preview (Source by default); only .html/.htm; the choice is per tab (GH-1020)", async () => {
  const { client, store, el, request } = setup();
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  await store.open("/p/a.html", { cwd: "/p", preview: false });
  await store.open("/p/b.htm", { cwd: "/p", preview: false });
  await drawPanel(el, client, store, { openPath: "/p/a.ts", onOpened: () => {} });
  request.mockClear();
  const pressed = (id: string) => q(el, id)!.getAttribute("aria-pressed");
  expect(q(el, "html-view-preview")).toBeNull();
  await act(async () => store.setActive(k("/p/a.html"))); await settle();
  expect([pressed("html-view-source"), pressed("html-view-preview")]).toEqual(["true", "false"]);
  expect(el.querySelector("iframe")).toBeNull();
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ type: "fs.htmlPreview" }));
  q(el, "html-view-preview")!.click(); await settle();
  expect(pressed("html-view-preview")).toBe("true");
  expect(request).toHaveBeenCalledWith({ type: "fs.htmlPreview", path: "/p/a.html", cwd: "/p" });
  expect(el.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(el.querySelector(".cm-editor")?.closest(".hidden")).not.toBeNull(); // the editor stays mounted
  await act(async () => store.setActive(k("/p/b.htm"))); await settle();
  expect(pressed("html-view-source")).toBe("true");
  expect(el.querySelector("iframe")).toBeNull();
  await act(async () => store.setActive(k("/p/a.html"))); await settle();
  expect(pressed("html-view-preview")).toBe("true");
  expect(store.get().tabs[k("/p/a.html")]?.htmlView).toBe("preview");
  expect(store.get().tabs[k("/p/b.htm")]?.htmlView).toBeUndefined();
});

it("the HTML preview shows the saved file: an unsaved edit is said so (GH-1020)", async () => {
  const { client, store, el } = setup();
  await store.open("/p/a.html", { cwd: "/p", preview: false });
  await drawPanel(el, client, store, { openPath: "/p/a.html", onOpened: () => {} });
  store.setHtmlView(k("/p/a.html"), "preview");
  await settle();
  expect(el.textContent).not.toContain("Preview shows the saved file");
  await store.update(k("/p/a.html"), (t) => ({ ...t, draft: "<p>edited</p>" })); await settle();
  expect(el.textContent).toContain("Preview shows the saved file. Save to see your edits.");
});

it("a restored draft shows the draft, dirty, and does not re-read the file clean (GH-366)", async () => {
  const { client, el, request } = setup();
  const store = createEditorStore(() => client, { load: () => ({ tabs: [{ path: "/p/a.ts", side: "local" }], recent: [], drafts: { [k("/p/a.ts")]: { draft: "mine", mtime: 1 } } }), write: () => {} });
  await store.restore();
  request.mockClear();
  await drawPanel(el, client, store, { openPath: "/p/a.ts", onOpened: () => {} });
  await settle();
  expect(store.get().tabs[k("/p/a.ts")]).toMatchObject({ disk: "a", draft: "mine" });
  expect(el.textContent).toContain("mine");
  expect(request.mock.calls.filter(([m]) => m.type === "fs.read")).toHaveLength(0);
});

it("a read-only tab (permission failure) shows the read-only badge and Save instead of writing", async () => {
  const { client, store, el } = setup();
  await store.open("/o/x.ts", { cwd: "/o", preview: false, readOnly: true });
  await act(async () => root!.render(FilesPanel, { client, status: "connected", cwd: "/o", editors: store, onSend: () => {}, showTree: true, onToggleTree: () => {} }));
  await settle();
  expect(q(el, "editor-read-only")?.textContent).toBe("Read-only");
  expect(q(el, "editor-save")).toBeNull();
  expect(store.get().tabs[k("/o/x.ts")]?.readOnly).toBe(true);
});
