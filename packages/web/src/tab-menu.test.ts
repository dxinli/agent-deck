// @module-tag user-visible
// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { openContextMenuFromKey, tabMenuSections } from "./tab-menu.ts";

const all = { session: true, first: false, last: false, canOthers: true, canRight: true, canAll: true, canReopen: true, hasCwd: true };

it("GH-359 session tab sections: move, close block, copy and reveal in order with labels; no pin items", () => {
  expect(tabMenuSections(all).map((s) => s.map((x) => x.label))).toEqual([
    ["Move left", "Move right"],
    ["Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"],
    ["Copy cwd path", "Reveal in sidebar"],
  ]);
  expect(tabMenuSections(all)[1]![1]!.testId).toBe("tab-menu-closeOthers");
  expect(tabMenuSections(all).flat().map((x) => x.id)).not.toContain("pin");
  expect(tabMenuSections({ ...all, pane: { label: "Plan" } }).flat().map((x) => x.id)).not.toContain("pin");
});

it("GH-401 a session tab never offers moving into a dock, even with a legacy dock flag; the New session tab and pane tabs are unchanged", () => {
  const sections = tabMenuSections(all);
  expect(sections.map((s) => s.map((x) => x.label))).toEqual([
    ["Move left", "Move right"],
    ["Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"],
    ["Copy cwd path", "Reveal in sidebar"],
  ]);
  const legacy = { ...all, dock: true };
  expect(tabMenuSections(legacy)).toEqual(sections);
  for (const x of [...sections.flat(), ...tabMenuSections(legacy).flat()]) expect(["moveSide", "moveBottom"]).not.toContain(x.id);
  const legacyNew = { ...all, session: false, dock: true };
  expect(tabMenuSections(legacyNew)).toHaveLength(2);
  const pane = { ...all, pane: { label: "Plan" } };
  const legacyPane = { ...pane, dock: true };
  expect(tabMenuSections(legacyPane)).toEqual(tabMenuSections(pane));
});

it("GH-359 the New session tab has the move and close sections only", () => {
  expect(tabMenuSections({ ...all, session: false })).toHaveLength(2);
});

it("GH-359 disabled flags follow the can* and position flags", () => {
  const off = tabMenuSections({ session: true, first: true, last: true, canOthers: false, canRight: false, canAll: false, canReopen: false, hasCwd: false });
  expect(off.flat().filter((x) => x.disabled).map((x) => x.id)).toEqual(["moveLeft", "moveRight", "closeOthers", "closeRight", "closeAll", "reopen", "copyCwd"]);
  expect(tabMenuSections(all).flat().some((x) => x.disabled)).toBe(false);
});

it("GH-359 Shift+F10 and the ContextMenu key dispatch contextmenu at the bottom-left; F10 alone and Ctrl+Shift+F10 do not", () => {
  const el = document.createElement("button");
  el.getBoundingClientRect = () => ({ left: 10, bottom: 40 }) as DOMRect;
  const seen = vi.fn();
  el.addEventListener("contextmenu", (ev) => seen((ev as MouseEvent).clientX, (ev as MouseEvent).clientY));
  const key = (init: Partial<KeyboardEvent>) => ({ key: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...init }) as unknown as Parameters<typeof openContextMenuFromKey>[0];
  expect(openContextMenuFromKey(key({ key: "F10", shiftKey: true }), el)).toBe(true);
  expect(openContextMenuFromKey(key({ key: "ContextMenu" }), el)).toBe(true);
  expect(seen.mock.calls).toEqual([[10, 40], [10, 40]]);
  expect(openContextMenuFromKey(key({ key: "F10" }), el)).toBe(false);
  expect(openContextMenuFromKey(key({ key: "F10", shiftKey: true, ctrlKey: true }), el)).toBe(false);
  expect(seen).toHaveBeenCalledTimes(2);
});

it("GH-356 the split section is last, disabled without a second session, and absent without the split flag or on the New session tab", () => {
  const last = (x: Parameters<typeof tabMenuSections>[0]) => tabMenuSections(x).at(-1)!;
  expect(last({ ...all, split: { can: true } }).map((x) => [x.label, x.testId, x.disabled])).toEqual([
    ["Split right", "tab-menu-splitRight", false],
    ["Split down", "tab-menu-splitDown", false],
  ]);
  expect(last({ ...all, split: { can: false } }).map((x) => x.disabled)).toEqual([true, true]);
  expect(last(all).map((x) => x.id)).toEqual(["copyCwd", "reveal"]);
  expect(tabMenuSections({ ...all, session: false, split: { can: true } })).toHaveLength(2);
});

it("a legacy pane tab menu has no move-to-panel or split items; it keeps close and Go to session", () => {
  const sections = tabMenuSections({ ...all, pane: { label: "Plan" }, split: { can: true } });
  expect(sections.map((x) => x.map((e) => e.label))).toEqual([
    ["Move left", "Move right"],
    ["Close tab", "Close others", "Close to the right", "Close all", "Reopen closed tab"],
    ["Go to session"],
  ]);
  const flat = sections.flat();
  for (const gone of ["moveSide", "moveBottom", "copyId", "reveal", "splitRight", "splitDown", "splitNote"]) expect(flat.map((e) => e.id)).not.toContain(gone);
  expect(flat.filter((e) => e.disabled)).toEqual([]);
  expect(flat.find((e) => e.id === "goToSession")!.testId).toBe("tab-menu-goToSession");
});

it("only Session tabs get Split right / down; pane, Git graph, file and standalone page menus never do", () => {
  for (const pane of [{ label: "Git graph" }, { label: "File", item: "file" as const }, { label: "File", item: "file" as const, standalone: true }]) {
    const ids = tabMenuSections({ ...all, pane, split: { can: true } }).flat().map((e) => e.id);
    for (const gone of ["splitRight", "splitDown", "splitNote", "moveSide", "moveBottom"]) expect(ids, pane.label).not.toContain(gone);
  }
  expect(tabMenuSections({ ...all, session: false, split: { can: true } }).flat().map((e) => e.id)).not.toContain("splitRight");
});

it("GH-399 a file tab keeps Copy path (and Go to session when owned), with no Move to Files, Reveal in Files, dock or split entries", () => {
  const owned = tabMenuSections({ ...all, pane: { label: "File", item: "file" }, split: { can: true } });
  expect(owned.map((s) => s.map((x) => x.id))).toEqual([
    ["moveLeft", "moveRight"],
    ["close", "closeOthers", "closeRight", "closeAll", "reopen"],
    ["copyPath"],
    ["goToSession"],
  ]);
  const standalone = tabMenuSections({ ...all, pane: { label: "File", item: "file", standalone: true }, split: { can: true } });
  expect(standalone.map((s) => s.map((x) => x.id))).toEqual([
    ["moveLeft", "moveRight"],
    ["close", "closeOthers", "closeRight", "closeAll", "reopen"],
    ["copyPath"],
  ]);
  const flat = owned.flat();
  expect(flat.find((e) => e.id === "copyPath")!.label).toBe("Copy path");
  for (const gone of ["moveToFiles", "moveToArtifacts", "copyRel", "revealInFiles", "moveSide", "moveBottom", "splitRight", "splitDown", "pin"]) expect(flat.map((e) => e.id)).not.toContain(gone);
});
