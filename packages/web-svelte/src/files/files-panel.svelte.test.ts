// @module-tag user-visible
import type { connect } from "@web/client.ts";
import { createEditorStore } from "@web/editor-store.ts";
import { afterEach, expect, it, vi } from "vitest";
import { q, render, settle } from "@/git/dialogs-test-utils.svelte";
import FilesPanel from "./files-panel.svelte";

let view: ReturnType<typeof render> | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  localStorage.clear();
});

const base = { cwd: "/p", onSend: () => {}, onOpenFile: () => {}, showTree: true, onToggleTree: () => {} };

it("the header Refresh re-lists the file tree", async () => {
  const request = vi.fn(async (m: { type: string }) => (m.type === "fs.list" ? { entries: [] } : {}));
  const client = { request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>;
  view = render(FilesPanel, { ...base, client });
  await settle();
  const lists = () => request.mock.calls.filter(([m]) => (m as { type: string }).type === "fs.list").length;
  const before = lists();
  document.querySelector<HTMLButtonElement>("[data-testid=files-refresh]")!.click();
  await settle();
  expect(lists()).toBeGreaterThan(before);
});

it("a file opened in the shared store renders no editor in the Files tab; only the list shows", async () => {
  const request = vi.fn(async (m: { type: string }) => (m.type === "fs.list" ? { entries: [{ name: "a.ts", path: "/p/a.ts", isDir: false }] } : m.type === "fs.read" ? { content: "x", mtime: 1 } : {}));
  const client = { request, onFsChanged: () => () => {} } as unknown as ReturnType<typeof connect>;
  const store = createEditorStore(() => client);
  await store.open("/p/a.ts", { cwd: "/p", preview: false });
  view = render(FilesPanel, { ...base, client, editors: store });
  await settle();
  expect(q("editor-tab")).toBeNull();
  expect(q("code-editor")).toBeNull();
  expect(document.querySelector("[data-testid=code-editor]")).toBeNull();
  expect(document.querySelector("[data-testid=editor-tab]")).toBeNull();
  expect(document.querySelector("[data-testid=files-panel] nav#file-tree")).not.toBeNull();
});
