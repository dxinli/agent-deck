// @module-tag user-visible
// The Files tab is a list: the file tree fills the pane; opening a file goes through `onOpenFile` (the file dialog).
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import { type ComponentProps } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { connect } from "@web/client.ts";
import FilesPanel from "./files-panel.svelte";

const ent = (path: string, isDir = false) => ({ name: path.split("/").at(-1)!, path, isDir });

const el = document.createElement("div");
document.body.append(el);
const root = createRoot(el);
afterEach(() => {
  act(() => root.render(null));
  localStorage.clear();
});
const q = <T extends Element = HTMLElement>(sel: string) => el.querySelector<T>(sel);
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

function fakeClient() {
  const request = vi.fn(async (m: { type: string; path?: string }) => {
    if (m.type === "fs.list") return { entries: m.path === "/p" ? [ent("/p/a.ts"), ent("/p/b.ts"), ent("/p/sub", true)] : m.path === "/p/sub" ? [ent("/p/sub/c.ts")] : [] };
    if (m.type === "fs.read") return { content: "one\ntwo", mtime: 1 };
    return {};
  });
  return { request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>;
}
async function show(p: Partial<ComponentProps<typeof FilesPanel>> = {}) {
  const onOpenFile = vi.fn();
  const props = { client: fakeClient(), cwd: "/p", onSend: () => {}, onOpenFile, showTree: true, onToggleTree: vi.fn(), ...p };
  root.render(FilesPanel, { ...props }); await settle();
  await flush();
  return { ...props, onOpenFile };
}

it("the Files tab is a list: the tree fills the panel and no editor, tabs, drawer or resizer renders", async () => {
  const props = await show();
  expect(q("nav#file-tree")).not.toBeNull();
  expect(q("nav#file-tree")!.className).toContain("flex-1");
  expect(q("[data-testid=file-tree-drawer]")).toBeNull();
  expect(q("[data-testid=file-tree-scrim]")).toBeNull();
  expect(q("[data-testid=files-tree-resizer]")).toBeNull();
  expect(q("[data-testid=editor-tab]")).toBeNull();
  expect(q("[data-testid=code-editor]")).toBeNull();
  expect(q("[data-testid=files-empty]")).toBeNull();
  // The header still has Collapse all / Reveal / Refresh; Reveal needs an open file.
  expect(q("[aria-label='Collapse all folders']")).not.toBeNull();
  expect(q<HTMLButtonElement>("[aria-label='Reveal active file in tree']")!.disabled).toBe(true);
  expect(q("[data-testid=files-refresh]")).not.toBeNull();
  expect(props.onOpenFile).not.toHaveBeenCalled();
});

it("clicking a file row opens it through onOpenFile (single click unpinned; double click pinned)", async () => {
  const props = await show();
  const row = () => q<HTMLElement>("[role=treeitem][data-path='/p/b.ts']")!;
  await vi.waitFor(() => expect(row()).not.toBeNull());
  row().click(); await settle();
  expect(props.onOpenFile).toHaveBeenLastCalledWith("/p/b.ts", {});
  row().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); await settle();
  expect(props.onOpenFile).toHaveBeenLastCalledWith("/p/b.ts", { pinned: true });
});

it("the tree follows showTree; the Files button asks to toggle it; the hidden tree leaves the hint", async () => {
  const props = await show({ showTree: false });
  const btn = () => q<HTMLElement>("[data-testid=toggle-tree]")!;
  expect(q("[data-testid=file-tree]")).toBeNull();
  expect(btn().getAttribute("aria-expanded")).toBe("false");
  expect(btn().getAttribute("aria-controls")).toBe("file-tree");
  expect(q("[data-testid=files-empty]")).not.toBeNull();
  btn().click(); await settle();
  expect(props.onToggleTree).toHaveBeenCalledOnce();
  await show({ showTree: true });
  expect(q("nav#file-tree")).not.toBeNull();
  expect(q("[data-testid=files-empty]")).toBeNull();
  expect(q("[data-testid=toggle-tree]")!.getAttribute("aria-expanded")).toBe("true");
});

it("revealPath expands the folder, reveals the row and tells the app; a hidden tree is turned on first", async () => {
  const onRevealed = vi.fn();
  const onToggleTree = vi.fn();
  const { client } = { client: fakeClient() };
  await show({ client, showTree: false, onToggleTree, revealPath: { path: "/p/sub/c.ts", seq: 1 }, onRevealed });
  expect(onRevealed).toHaveBeenCalledTimes(1);
  expect(onToggleTree).toHaveBeenCalledOnce();
  await show({ client, showTree: true, revealPath: { path: "/p/sub/c.ts", seq: 1 }, onRevealed });
  await vi.waitFor(
    async () => {
      await ((await new Promise((r) => requestAnimationFrame(r)))); await settle();
      expect(q("[role=treeitem][data-path='/p/sub']")!.getAttribute("aria-expanded")).toBe("true");
    },
    { timeout: 10_000, interval: 20 },
  );
  await flush();
  expect(q("[role=treeitem][data-path='/p/sub/c.ts']")).not.toBeNull();
});
