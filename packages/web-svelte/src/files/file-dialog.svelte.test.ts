// @module-tag user-visible
// The file editor popup (file-dialog.svelte): opened by clicking a file in the Files list.
import { act, collapse, createRoot, h as hx, settle, squash } from "@/lib/test-root.svelte.ts";
import { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { afterEach, expect, it, vi } from "vitest";
import type { connect } from "@web/client.ts";
import { createEditorStore } from "@web/editor-store.ts";
import { editorKey } from "@web/pane-ref.ts";
import FileDialog from "./file-dialog.svelte";
import Host from "./file-dialog-test-host.svelte";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
// No layout in jsdom: the selection menu's anchor is the line box at the selection head.
EditorView.prototype.coordsAtPos = () => ({ left: 10, right: 60, top: 100, bottom: 116 });
window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;

const el = document.createElement("div");
document.body.append(el);
const root = createRoot(el);
afterEach(() => {
  act(() => root.render(null));
  localStorage.clear();
});

const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`).join("\n");
type Req = { type: string; path?: string };
const files: Record<string, string> = { "/p/a.ts": lines(50), "/p/b.ts": "bee", "/o/out.ts": "outside" };
function fakeClient(handler?: (m: Req) => unknown) {
  const request = vi.fn(async (m: Req) => {
    const h = handler?.(m);
    if (h !== undefined) return h;
    if (m.type === "fs.list")
      return { entries: m.path === "/p" ? [{ name: "a.ts", path: "/p/a.ts", isDir: false }, { name: "b.ts", path: "/p/b.ts", isDir: false }] : [] };
    if (m.type === "fs.read") return { content: files[m.path!] ?? "", mtime: 1 };
    return {};
  });
  return Object.assign({ request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>, { calls: request });
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const q = <T extends Element = HTMLElement>(sel: string, within: ParentNode = document) => within.querySelector<T>(sel);
const qa = (sel: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>(sel)];
const click = (sel: string | HTMLElement) => act(async () => ((typeof sel === "string" ? q(sel)! : sel).click(), undefined));
const dlg = () => q("[data-testid=file-dialog]");
const side = () => q("[data-testid=side]")!;
const row = async (path: string) => {
  await vi.waitFor(() => expect(q(`[role=treeitem][data-path="${path}"]`)).not.toBeNull());
  return q<HTMLElement>(`[role=treeitem][data-path="${path}"]`)!;
};
const openFromTree = async (path: string) => {
  await click(await row(path));
  await flush();
};
const waitClosed = async () => {
  await vi.waitFor(() => expect(dlg()).toBeNull(), { timeout: 2000 });
  await flush();
};

/** The Files tab list and the file dialog on one store, as App wires them. */
type HarnessProps = { client: ReturnType<typeof fakeClient>; store: ReturnType<typeof createEditorStore>; onSend?: (m: string) => void; startOpen?: boolean };
const Harness = (p: HarnessProps) => hx(Host, p);
const tabTexts = (within: ParentNode) => qa("[data-testid=editor-tab] > button:first-child", within).map((t) => collapse(t.textContent));
const tabButton = (within: ParentNode, n: number) => qa("[data-testid=editor-tab] > button:first-child", within)[n]!;
const cmView = (within: ParentNode) => EditorView.findFromDOM(q(".cm-editor", within)!)!;
const type = (within: ParentNode, text: string) => act(async () => cmView(within).dispatch({ changes: { from: 0, insert: text } }));

async function setup(extra: Partial<Parameters<typeof Harness>[0]> = {}) {
  const client = fakeClient();
  const store = createEditorStore(() => client);
  root.render(Harness({ client: client, store: store, ...extra })); await settle();
  await flush();
  return { client, store };
}
const openTab = async (store: ReturnType<typeof createEditorStore>, path: string, o: { line?: number; outside?: boolean; preview?: boolean } = {}) => {
  await ((await store.open(path, { cwd: "/p", preview: false, ...o }))); await settle();
  await flush();
};

it("opening a file in the list pops the dialog over the shared store; tabs and drafts stay on close and reopen", async () => {
  const { store } = await setup();
  await openTab(store, "/p/b.ts");
  await openTab(store, "/p/a.ts");
  await openFromTree("/p/a.ts");
  expect(dlg()).not.toBeNull();
  expect(tabTexts(dlg()!)).toEqual(["b.ts", "a.ts"]);
  expect(q(".cm-content", dlg()!)!.textContent).toContain("l1");
  expect(q("[data-testid=code-editor]", side())).toBeNull();
  await type(dlg()!, "DRAFT ");
  expect(tabTexts(dlg()!)).toEqual(["b.ts", "a.ts ●"]);
  await click("[data-testid=viewer-close]");
  await waitClosed();
  expect(store.get().tabs[editorKey("local", "/p/a.ts")]!.draft).toContain("DRAFT l1");
  await openFromTree("/p/a.ts");
  expect(dlg()).not.toBeNull();
  expect(tabTexts(dlg()!)).toEqual(["b.ts", "a.ts ●"]);
  expect(q(".cm-content", dlg()!)!.textContent).toContain("DRAFT l1");
});

it("the Files tab renders no editor; edits in the dialog live in the shared store", async () => {
  const { store } = await setup();
  await openTab(store, "/p/a.ts");
  expect(q("[data-testid=code-editor]", side())).toBeNull();
  expect(qa("[data-testid=editor-tab]", side())).toHaveLength(0);
  await openFromTree("/p/a.ts");
  await type(dlg()!, "FROM-DIALOG ");
  await click("[data-testid=viewer-close]");
  await waitClosed();
  expect(store.get().tabs[editorKey("local", "/p/a.ts")]!.draft).toContain("FROM-DIALOG l1");
  await openFromTree("/p/a.ts");
  expect(q(".cm-content", dlg()!)!.textContent).toContain("FROM-DIALOG l1");
});

it("cursor and undo history survive closing and reopening the dialog", async () => {
  const { store } = await setup();
  await openTab(store, "/p/a.ts");
  await openFromTree("/p/a.ts");
  const first = cmView(dlg()!);
  await first.dispatch({ selection: { anchor: first.state.doc.line(3).from } }); await settle();
  await cmView(dlg()!).dispatch({ changes: { from: cmView(dlg()!).state.doc.line(3).from, insert: "x" } }); await settle();
  const head = cmView(dlg()!).state.selection.main.head;
  await click("[data-testid=viewer-close]");
  await waitClosed();
  await openFromTree("/p/a.ts");
  const inDialog = cmView(dlg()!);
  expect(inDialog.state.selection.main.head).toBe(head);
  const { undo } = await import("@codemirror/commands");
  await undo(inDialog); await settle();
  expect(inDialog.state.doc.line(3).text).toBe("l3");
});

it("the dialog lists tabs inside cwd and files opened from outside; it has no file tree and no Open in editor button", async () => {
  const { store } = await setup({ startOpen: true });
  await openTab(store, "/p/a.ts");
  await openTab(store, "/o/out.ts", { outside: true });
  expect(tabTexts(dlg()!)).toEqual(["a.ts", "out.ts"]);
  expect(q("[data-testid=file-tree]", dlg()!)).toBeNull();
  expect(q("[data-testid=open-in-editor]", dlg()!)).toBeNull();
  expect(q("[data-testid=file-tree]", side())).not.toBeNull();
  await click(tabButton(dlg()!, 1));
  await flush();
  expect(q(".cm-content", dlg()!)!.textContent).toContain("outside");
});

const pointer = (fine: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: fine && query.includes("pointer: fine"), media: query, addEventListener() {}, removeEventListener() {} })) as never;
};

it("opening a file with a mouse puts keyboard focus in the dialog's editor, so Ctrl+Z works without a click", async () => {
  pointer(true);
  try {
    const { store } = await setup();
    await openTab(store, "/p/a.ts");
    await openFromTree("/p/a.ts");
    await vi.waitFor(() => expect(document.activeElement).toBe(cmView(dlg()!).contentDOM));
  } finally {
    pointer(false);
  }
});

it("on touch the editor stays unfocused (the soft keyboard stays closed)", async () => {
  const { store } = await setup();
  await openTab(store, "/p/a.ts");
  await openFromTree("/p/a.ts");
  // Base UI moves the initial focus in a later frame (as the mouse case above waits for).
  await vi.waitFor(() => expect(dlg()!.contains(document.activeElement)).toBe(true));
  expect(document.activeElement).not.toBe(cmView(dlg()!).contentDOM);
});

it("opening at a line puts the cursor on it in the dialog", async () => {
  const { store } = await setup({ startOpen: true });
  await openTab(store, "/p/a.ts", { line: 40 });
  const v = cmView(dlg()!);
  expect(v.state.selection.main.head).toBe(v.state.doc.line(40).from);
});

it("a media file opens in the media viewer; binary, too large and non-UTF-8 files show their notice", async () => {
  const states: Record<string, [string, number]> = { "/p/a.bin": ["binary", 2048], "/p/big.log": ["too_large", 5 * 1024 ** 2], "/p/u16.txt": ["not_utf8", 10] };
  const client = fakeClient((m) => {
    if (m.type === "fs.media") return { url: "/media/x/p.png", mime: "image/png", size: 3, mtime: 1 };
    if (m.type === "fs.read") {
      const s = states[m.path!];
      if (s) throw Object.assign(new Error(`${s[0]} raw: ${m.path}`), { code: s[0], size: s[1] });
    }
    return undefined;
  });
  const store = createEditorStore(() => client);
  root.render(Harness({ client: client, store: store, startOpen: true })); await settle();
  await openTab(store, "/p/p.png");
  expect(q<HTMLImageElement>("[data-testid=media-image]", dlg()!)!.getAttribute("src")).toMatch(/\/media\/x\/p\.png$/);
  expect(client.calls.mock.calls.some(([m]) => m.type === "fs.read")).toBe(false);
  for (const [p, text] of [
    ["/p/a.bin", "Binary file, not shown (2 KB)"],
    ["/p/big.log", "File too large to show (5 MB)"],
    ["/p/u16.txt", "File is not UTF-8 text, not shown (10 B)"],
  ] as const) {
    await openTab(store, p);
    const notice = q("[data-testid=file-notice]", dlg()!)!;
    expect(notice.textContent).toContain(text);
    expect(dlg()!.textContent).not.toMatch(/raw:|too_large|not_utf8/);
  }
});

it("Esc handled by the search panel does not close the dialog; a second Esc does", async () => {
  const { store } = await setup({ startOpen: true });
  await openTab(store, "/p/a.ts");
  const v = cmView(dlg()!);
  await openSearchPanel(v); await settle();
  const esc = (target: Element) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await esc(q(".cm-search input", dlg()!)!);
  expect(dlg()).not.toBeNull();
  expect(q(".cm-search", dlg()!)).toBeNull();
  await esc(v.contentDOM);
  await vi.waitFor(() => expect(dlg()).toBeNull());
});

it("focus returns to the opener on close", async () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  const client = fakeClient();
  const store = createEditorStore(() => client);
  const Wrapper = () => {
    let open = $state(true); const setOpen = (next: boolean) => (open = next);
    return hx(FileDialog, { get open() { return open; }, opener: opener, client: client, cwd: "/p", store: store, get onClose() { return () => setOpen(false); }, onSend: () => {} });
  };
  root.render(Wrapper()); await settle();
  await flush();
  await click("[data-testid=viewer-close]");
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  opener.remove();
});

const menuBtn = (id: "add" | "quote") => q<HTMLButtonElement>(`[data-testid=selection-menu-${id}]`);
/** Selects lines 2-3 of the 50 lines "l1\nl2…" in the editor of `within` and waits for the menu's 150 ms. */
const selectLines23 = async (within: ParentNode) => {
  await cmView(within).dispatch({ selection: { anchor: 3, head: 8 } }); await settle();
  await ((await new Promise((r) => setTimeout(r, 200)))); await settle();
};

it("the editor has no Send selection button; a selection shows Add to chat and Quote, an empty one nothing", async () => {
  const { store } = await setup({ startOpen: true });
  await openTab(store, "/p/a.ts");
  expect(q("[data-testid=send-selection]")).toBeNull();
  expect(menuBtn("add")).toBeNull();
  await selectLines23(dlg()!);
  expect(squash(q("[data-testid=selection-menu]")!.textContent)).toBe("Add to chat".replace(/\s+/g, ""));
  await cmView(dlg()!).dispatch({ selection: { anchor: 3 } }); await settle();
  expect(menuBtn("add")).toBeNull();
});

it("Escape hides the menu; selecting the same range again shows it again", async () => {
  const { store } = await setup({ startOpen: true });
  await openTab(store, "/p/a.ts");
  await selectLines23(dlg()!);
  expect(menuBtn("add")).not.toBeNull();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await settle();
  expect(menuBtn("add")).toBeNull();
  await selectLines23(dlg()!);
  expect(menuBtn("add")).not.toBeNull();
});

it("a file in the dialog: Add to chat hands @path#lines to onSend and closes the dialog; the drafts stay in the store", async () => {
  const onSend = vi.fn();
  const { store } = await setup({ startOpen: true, onSend });
  await openTab(store, "/p/a.ts");
  await selectLines23(dlg()!);
  await click(menuBtn("add")!);
  expect(onSend).toHaveBeenCalledWith("@a.ts#L2-3");
  await vi.waitFor(() => expect(dlg()).toBeNull());
  expect(store.get().tabs[editorKey("local", "/p/a.ts")]).toBeDefined();
});

it("Alt+K with an empty selection hands the file mention to onSend", async () => {
  const onSend = vi.fn();
  const { store } = await setup({ startOpen: true, onSend });
  await openTab(store, "/p/a.ts");
  cmView(dlg()!).contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "k", altKey: true, bubbles: true, cancelable: true })); await settle();
  expect(onSend).toHaveBeenCalledWith("@a.ts");
});

it("closing with Esc or Close returns focus to the file row that opened the dialog", async () => {
  const { store } = await setup();
  await openTab(store, "/p/a.ts");
  for (const close of ["esc", "x"]) {
    const r = await row("/p/a.ts");
    r.focus();
    await click(r);
    await flush();
    expect(dlg()).not.toBeNull();
    if (close === "x") await click("[data-testid=viewer-close]");
    else { cmView(dlg()!).contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await settle(); }
    await vi.waitFor(() => expect(dlg()).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(q("[role=treeitem][data-path='/p/a.ts']")));
  }
});

it("a Read card for a file already open from another project's files shows it in the dialog, at the line", async () => {
  const { store } = await setup({ startOpen: true });
  await openTab(store, "/o/out.ts", { preview: false }); // opened without the flag, as project B's Files tab would
  await openTab(store, "/p/a.ts");
  await ((await store.open("/o/out.ts", { cwd: "/p", outside: true, line: 1 }))); await settle();
  await flush();
  expect(store.get().tabs[editorKey("local", "/o/out.ts")]!.outside).toBe(true);
  expect(q(".cm-content", dlg()!)!.textContent).toContain("outside");
});

it("the reopened editor scrolls its cursor into view", async () => {
  const { store } = await setup();
  await openTab(store, "/p/a.ts");
  await openFromTree("/p/a.ts");
  const v = cmView(dlg()!);
  const head = v.state.doc.line(40).from;
  await v.dispatch({ selection: { anchor: head } }); await settle();
  await click("[data-testid=viewer-close]");
  await waitClosed();
  const spy = vi.spyOn(EditorView.prototype, "dispatch");
  await openFromTree("/p/a.ts");
  const effects = spy.mock.calls.flatMap((c) => ((c[0] as { effects?: unknown })?.effects ? [(c[0] as { effects: unknown }).effects].flat() : [])) as { value?: { range?: { head: number } } }[];
  spy.mockRestore();
  expect(effects.some((e) => e.value?.range?.head === head)).toBe(true);
});
