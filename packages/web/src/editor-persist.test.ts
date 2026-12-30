// @module-tag user-visible
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { clearSaved, loadSaved, parseSaved, toSaved, writeSaved } from "./editor-persist.ts";
import { opened, openedMedia, type Tab } from "./files.ts";
import { editorKey } from "./pane-ref.ts";

const clean = (p: string, extra: Partial<Tab> = {}): Tab => ({ ...opened(p, { content: "x", mtime: 1 }), ...extra });
const dirty = (p: string) => ({ ...clean(p), draft: "mine" });
const key = (p: string, side = LOCAL_SIDE) => editorKey(side, p);
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

it("toSaved keeps order, active, recent and the preview/outside flags; closed paths leave recent", () => {
  const tabs = { [key("/p/b")]: clean("/p/b", { preview: true }), [key("/p/a")]: clean("/p/a"), [key("/o/c")]: clean("/o/c", { outside: true }) };
  const s = toSaved({ tabs, activePath: key("/p/a"), recent: [key("/p/a"), key("/p/gone"), key("/p/b")] });
  expect(s.tabs).toEqual([{ path: "/p/b", side: LOCAL_SIDE, preview: true }, { path: "/p/a", side: LOCAL_SIDE }, { path: "/o/c", side: LOCAL_SIDE, outside: true }]);
  expect(s.active).toBe(key("/p/a"));
  expect(s.recent).toEqual([key("/p/a"), key("/p/b")]);
});

it("the HTML view of a tab is saved and read back (GH-1020); Source, the default, is not stored", () => {
  const tabs = { [key("/p/a.html")]: clean("/p/a.html", { htmlView: "preview" }), [key("/p/b.html")]: clean("/p/b.html") };
  const s = toSaved({ tabs, recent: [] });
  expect(s.tabs).toEqual([{ path: "/p/a.html", side: LOCAL_SIDE, htmlView: "preview" }, { path: "/p/b.html", side: LOCAL_SIDE }]);
  writeSaved(s);
  expect(loadSaved().tabs).toEqual(s.tabs);
});

it("toSaved stores drafts of dirty text tabs only, with the real base mtime and a conflict flag", () => {
  const media = { ...openedMedia("/p/i.png", { url: "u", mtime: 1 } as never), draft: "zzz" };
  const tabs = { [key("/p/c")]: clean("/p/c"), [key("/p/d")]: dirty("/p/d"), [key("/p/m")]: media, [key("/p/k")]: { ...dirty("/p/k"), conflict: { content: "n", mtime: 7 } } };
  expect(toSaved({ tabs, recent: [] }).drafts).toEqual({ [key("/p/d")]: { draft: "mine", mtime: 1 }, [key("/p/k")]: { draft: "mine", mtime: 1, conflict: true } });
});

it("parseSaved: junk, wrong version and non-arrays give nothing; bad entries are skipped", () => {
  const empty = { tabs: [], recent: [], drafts: {} };
  for (const raw of [null, "", "{", "[]", "1", '{"v":3,"tabs":[{"path":"/a"}]}', '{"v":1,"tabs":{}}']) expect(parseSaved(raw, null)).toEqual(empty);
  expect(parseSaved('{"v":1,"tabs":[{"path":"/a"},{"x":1},null,{"path":"/a"},{"path":"/b","preview":true}],"active":"/b","recent":["/b",3]}', '{"/a":{"draft":1,"mtime":1}}')).toEqual({
    tabs: [{ path: "/a", side: LOCAL_SIDE }, { path: "/b", side: LOCAL_SIDE, preview: true }],
    active: key("/b"),
    recent: [key("/b")],
    drafts: {},
  });
});

it("parseSaved ignores the removed item flag and keeps the tab as a regular Files tab", () => {
  const s = parseSaved('{"v":2,"tabs":[{"path":"/p/a.ts","side":"local","item":true}],"recent":[]}', null);
  expect(s.tabs).toEqual([{ path: "/p/a.ts", side: LOCAL_SIDE }]);
});

it("parseSaved appends a draft path that is missing from the list", () => {
  const s = parseSaved('{"v":1,"tabs":[{"path":"/a"}]}', '{"/z":{"draft":"d","mtime":2}}');
  expect(s.tabs.map((t) => t.path)).toEqual(["/a", "/z"]);
  expect(s.tabs[1]!.side).toBe(LOCAL_SIDE);
  expect(s.drafts[key("/z")]).toEqual({ draft: "d", mtime: 2 });
});

it("v2 round-trips Side, transport, editor keys and drafts; the same path on two Sides stays separate", () => {
  const local = dirty("/p/a");
  const machine = { ...opened("/p/a", { content: "other", mtime: 2 }, "wsl:Ubuntu", "machine"), draft: "machine edit" };
  const s = toSaved({ tabs: { [key("/p/a")]: local, [key("/p/a", "wsl:Ubuntu")]: machine }, activePath: key("/p/a", "wsl:Ubuntu"), recent: [key("/p/a", "wsl:Ubuntu"), key("/p/a")] });
  expect(s.tabs).toEqual([{ path: "/p/a", side: LOCAL_SIDE }, { path: "/p/a", side: "wsl:Ubuntu", transport: "machine" }]);
  expect(s.drafts).toEqual({ [key("/p/a")]: { draft: "mine", mtime: 1 }, [key("/p/a", "wsl:Ubuntu")]: { draft: "machine edit", mtime: 2 } });
  writeSaved(s);
  expect(loadSaved()).toEqual(s);
});

it("write then load round-trips; clearSaved removes both keys", () => {
  const s = toSaved({ tabs: { [key("/p/d")]: dirty("/p/d") }, activePath: key("/p/d"), recent: [key("/p/d")] });
  writeSaved(s);
  expect(localStorage.getItem("agent-deck.editorTabs")).toBeTruthy();
  expect(sessionStorage.getItem("agent-deck.editorDrafts")).toBeTruthy();
  expect(loadSaved()).toEqual(s);
  clearSaved();
  expect(loadSaved()).toEqual({ tabs: [], recent: [], drafts: {} });
});

it("parseSaved keeps the conflict flag of a draft", () => {
  expect(parseSaved(null, '{"/a":{"draft":"d","mtime":1,"conflict":true},"/b":{"draft":"d","mtime":1,"conflict":"x"}}').drafts).toEqual({ [key("/a")]: { draft: "d", mtime: 1, conflict: true }, [key("/b")]: { draft: "d", mtime: 1 } });
});

it("a failed drafts write removes the stale drafts key and reports false; a good write reports true", () => {
  sessionStorage.setItem("agent-deck.editorDrafts", '{"/p/d":{"draft":"old","mtime":1}}');
  const s = toSaved({ tabs: { [key("/p/d")]: dirty("/p/d") }, recent: [] });
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation((k) => {
    if (k === "agent-deck.editorDrafts") throw new DOMException("full", "QuotaExceededError");
  });
  expect(writeSaved(s)).toBe(false);
  expect(sessionStorage.getItem("agent-deck.editorDrafts")).toBeNull();
  set.mockRestore();
  expect(writeSaved(s)).toBe(true);
});

it("a full or blocked storage never throws: load is empty, write and clear are skipped", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(() => writeSaved(toSaved({ tabs: { [key("/p/d")]: dirty("/p/d") }, recent: [] }))).not.toThrow();
  expect(loadSaved()).toEqual({ tabs: [], recent: [], drafts: {} });
  expect(() => clearSaved()).not.toThrow();
});
