// @module-tag user-visible
import { beforeEach, describe, expect, it } from "vitest";
import { NEW_TAB, keysFinal, avatarColor, avatarColors, closeMany, closeTab, closeTargets, stepNoWrap, loadStandaloneActive, saveStandaloneActive, loadTabs, moveTab, openTab, staleTabs, openFromHash, replaceTab, insertPaneTab, saveTabs, tabFromHash, tabHash } from "./tabs.ts";

describe("tabs", () => {
  it("restored tabs the daemon does not list are stale; the new-session tab always stays", () => {
    expect(staleTabs(["a", "gone", NEW_TAB, "b"], new Set(["a", "b"]))).toEqual(["gone"]);
    expect(staleTabs(["a", NEW_TAB], new Set(["a"]))).toEqual([]);
    // GH-1112: a standalone file tab has no session, so it is never stale and never blocks tabs settling.
    expect(staleTabs(["file:@local:/x/a.ts", "gone"], new Set())).toEqual(["gone"]);
    expect(keysFinal(["file:@local:/x/a.ts"], true, () => false)).toBe(true);
    // Removed Databases standalone tab is stale and settled.
    expect(staleTabs(["databases", "gone"], new Set())).toEqual(["databases", "gone"]);
    expect(keysFinal(["databases"], true, () => false)).toBe(true);
  });

  it("opening a session adds its tab at the end once; opening it again only focuses it", () => {
    expect(openTab([], "a")).toEqual(["a"]);
    expect(openTab(["a", "b"], "c")).toEqual(["a", "b", "c"]);
    const tabs = ["a", "b"];
    expect(openTab(tabs, "a")).toBe(tabs);
  });

  it("closing the active tab focuses its right neighbour, else its left one, else nothing", () => {
    expect(closeTab(["a", "b", "c"], "b", "b")).toEqual({ tabs: ["a", "c"], active: "c" });
    expect(closeTab(["a", "b", "c"], "c", "c")).toEqual({ tabs: ["a", "b"], active: "b" });
    expect(closeTab(["a"], "a", "a")).toEqual({ tabs: [], active: undefined });
  });

  it("closing another tab keeps the active one", () => {
    expect(closeTab(["a", "b", "c"], "a", "c")).toEqual({ tabs: ["b", "c"], active: "c" });
    expect(closeTab(["a", NEW_TAB], NEW_TAB, "a")).toEqual({ tabs: ["a"], active: "a" });
  });

  it("drag reorder moves a tab to the drop target's slot", () => {
    expect(moveTab(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    expect(moveTab(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
    expect(moveTab(["a", "b", "c"], "b", "b")).toEqual(["a", "b", "c"]);
    expect(moveTab(["a", "b"], "x", "a")).toEqual(["a", "b"]);
  });

  it("the new-session tab becomes the created session's tab in place", () => {
    expect(replaceTab(["a", NEW_TAB, "b"], NEW_TAB, "s")).toEqual(["a", "s", "b"]);
    // Already open elsewhere (cannot happen for a fresh id, but no duplicate either way).
    expect(replaceTab(["s", NEW_TAB], NEW_TAB, "s")).toEqual(["s"]);
    expect(replaceTab(["a"], NEW_TAB, "s")).toEqual(["a", "s"]);
  });

  it("known projects get distinct avatar colors, stable for the same set", () => {
    const root = "/home/u/tester-root/";
    const cwds = ["webapp", "api-server", "docs-site"].map((n) => root + n);
    const colors = avatarColors([...cwds, cwds[0]!]);
    expect(new Set(cwds.map((c) => avatarColor(c, colors))).size).toBe(3);
    expect(avatarColors([...cwds].reverse())).toEqual(colors);
    const nine = Array.from({ length: 9 }, (_, i) => `/p/${i}`);
    expect(new Set(nine.map((c) => avatarColor(c, avatarColors(nine)))).size).toBe(9);
  });

  it("agent-deck open <path> links (GH-1112): #open-file= and #open-folder= parse, a Windows path survives, other hashes and a standalone tab hash are not these", () => {
    const win = String.raw`C:\a b\x.ts`;
    expect(openFromHash("#open-file=" + encodeURIComponent("/x/a b.ts"))).toEqual({ kind: "file", path: "/x/a b.ts" });
    expect(openFromHash("#open-folder=" + encodeURIComponent("/x/dir"))).toEqual({ kind: "folder", path: "/x/dir" });
    expect(openFromHash("#open-file=" + encodeURIComponent(win))).toEqual({ kind: "file", path: win });
    for (const h of ["", "#open-file=", "#open-file=%E0%A4%A", "#token=abc", "#new"]) expect(openFromHash(h)).toBeUndefined();
    expect(tabFromHash("#open-file=%2Fx%2Fa.ts")).toBeUndefined();
    const ref = "file:@local:/x/a.ts";
    expect(tabFromHash(tabHash(ref))).toBeUndefined();
  });

  it("the URL hash keeps the active tab, also the new-session tab", () => {
    const id = "0b5e6f1c-1111-4222-8333-444455556666";
    expect(tabFromHash(tabHash(id))).toBe(id);
    // An OpenCode session id is no UUID: its link must still open it (GH-863).
    expect(tabFromHash(tabHash("ses_e05b93227ffeNKwoybf1RL1QK4"))).toBe("ses_e05b93227ffeNKwoybf1RL1QK4");
    expect(tabFromHash(tabHash(NEW_TAB))).toBe(NEW_TAB);
    expect(tabFromHash("")).toBeUndefined();
    expect(tabFromHash("#token=abc")).toBeUndefined();
  });
});

describe("tabs storage", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    globalThis.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    } as Storage;
  });

  it("standalone refs never round-trip through the hash; standalone-active is stored locally", () => {
    for (const id of ["file:@local:/x/a.ts", "filesystem:@wsl%3AUbuntu", "home-terminal:@local"]) {
      expect(tabFromHash(tabHash(id))).toBeUndefined();
      saveStandaloneActive(id);
      expect(loadStandaloneActive()).toBe(id);
    }
    saveStandaloneActive(undefined);
    expect(loadStandaloneActive()).toBeUndefined();
    localStorage.setItem("agent-deck.standalone-active", "0f8e7d6c-1234-4abc-8def-0123456789ab");
    expect(loadStandaloneActive()).toBeUndefined();
  });

  it("the removed Databases standalone tab, hash and standalone-active do not round-trip and are cleaned", () => {
    expect(tabFromHash(tabHash("databases"))).toBeUndefined();
    expect(tabFromHash("#databases")).toBeUndefined();
    expect(tabFromHash("#%64atabases")).toBeUndefined();
    saveStandaloneActive("databases");
    expect(loadStandaloneActive()).toBeUndefined();
    expect(store.has("agent-deck.standalone-active")).toBe(false);
    store.set("agent-deck.standalone-active", "databases");
    expect(loadStandaloneActive()).toBeUndefined();
    expect(store.has("agent-deck.standalone-active")).toBe(false);
  });

  it("old pin, grouping, compact and collapsed keys do not affect the stored tab order", () => {
    store.set("agent-deck.pinned-tabs", JSON.stringify(["a"]));
    store.set("agent-deck.tabGrouping", "worktree");
    store.set("agent-deck.tabCompact", "1");
    store.set("agent-deck.tab-groups-collapsed", JSON.stringify(["/a"]));
    store.set("agent-deck.tab-groups-collapsed.worktree", JSON.stringify(["/a/wt"]));
    saveTabs(["b", NEW_TAB, "a"]);
    expect(loadTabs()).toEqual(["b", NEW_TAB, "a"]);
  });

  it("keeps the stored order across projects and new tabs append at the end", () => {
    saveTabs(["a1", "b1", "a2"]);
    expect(loadTabs()).toEqual(["a1", "b1", "a2"]);
    expect(openTab(loadTabs(), "a3")).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("open tabs and their order survive a reload", () => {
    saveTabs(["b", NEW_TAB, "a"]);
    expect(loadTabs()).toEqual(["b", NEW_TAB, "a"]);
  });

  it("garbage in storage gives no tabs", () => {
    expect(loadTabs()).toEqual([]);
    store.set("agent-deck.tabs", "{");
    expect(loadTabs()).toEqual([]);
    store.set("agent-deck.tabs", JSON.stringify({ a: 1 }));
    expect(loadTabs()).toEqual([]);
    store.set("agent-deck.tabs", JSON.stringify(["a", 3, "a"]));
    expect(loadTabs()).toEqual(["a"]);
  });

  it("drops old main-area Pane tabs, removed session file / artifact tabs and the removed Databases tab but keeps other standalone pages", () => {
    const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";
    store.set(
      "agent-deck.tabs",
      JSON.stringify([U, `plan:${U}`, `files:${U}`, `graph:${U}`, `terminal:${U}`, `addon:example:stats:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "databases", "file:@local:/p/a.ts", "filesystem:@local"]),
    );
    expect(loadTabs()).toEqual([U, "file:@local:/p/a.ts", "filesystem:@local"]);
  });
});

describe("tab readiness", () => {
  it("keysFinal: needs the session list and every tab resolved; the new-session tab is always final", () => {
    const known = new Set(["a", "b"]);
    const has = (id: string) => known.has(id);
    expect(keysFinal(["a", "b"], true, has)).toBe(true);
    expect(keysFinal(["a", NEW_TAB, "b"], true, has)).toBe(true);
    expect(keysFinal([], true, has)).toBe(true);
    expect(keysFinal(["a", "b"], false, has)).toBe(false); // list not loaded yet
    expect(keysFinal(["a", "c"], true, has)).toBe(false); // c not resolved yet
    const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";
    // A legacy session file tab still waits for its owner session while it is in the list.
    const file = `file:${U}:/p/a.ts`;
    expect(keysFinal([file], true, () => false)).toBe(false);
    expect(keysFinal([file], true, (id) => id === U)).toBe(true);
    expect(keysFinal([file], true, () => false, new Set([U]))).toBe(true);
  });

  it("keysFinal: a tab whose subscribe failed counts as resolved, so tabs settle forever (GH-201)", () => {
    const has = (id: string) => id === "a";
    expect(keysFinal(["a", "c"], true, has, new Set(["c"]))).toBe(true);
    expect(keysFinal(["a", "c", "d"], true, has, new Set(["c"]))).toBe(false);
    expect(keysFinal(["a", "c"], false, has, new Set(["c"]))).toBe(false);
  });

  it("closeMany: an active tab among them activates the first tab after it, else the last before it, else none", () => {
    const tabs = ["a1", "a2", "b1", "b2"];
    expect(closeMany(tabs, ["a1", "a2"], "a2")).toEqual({ tabs: ["b1", "b2"], active: "b1" });
    expect(closeMany(tabs, ["b1", "b2"], "b1")).toEqual({ tabs: ["a1", "a2"], active: "a2" });
    expect(closeMany(tabs, tabs, "a1")).toEqual({ tabs: [], active: undefined });
    expect(closeMany(tabs, ["a1", "a2"], "b2")).toEqual({ tabs: ["b1", "b2"], active: "b2" });
    expect(closeMany(tabs, ["zz"], "a1")).toEqual({ tabs, active: "a1" });
    expect(closeMany(tabs, ["a1"], undefined)).toEqual({ tabs: ["a2", "b1", "b2"], active: undefined });
  });

  it("stepNoWrap: the neighbour in order, none past either end or for an unknown tab", () => {
    const order = ["focus", "a", "b"];
    expect(stepNoWrap(order, "focus", 1)).toBe("a");
    expect(stepNoWrap(order, "a", -1)).toBe("focus");
    expect(stepNoWrap(order, "b", 1)).toBeUndefined();
    expect(stepNoWrap(order, "focus", -1)).toBeUndefined();
    expect(stepNoWrap(order, "zz", 1)).toBeUndefined();
    expect(stepNoWrap(order, undefined, 1)).toBeUndefined();
  });
});

describe("GH-359 bulk close targets", () => {
  const tabs = ["a", "b", "c", "d"];
  it("others / right / all keep strip order and close every target", () => {
    expect(closeTargets(tabs, "b", "others")).toEqual(["a", "c", "d"]);
    expect(closeTargets(tabs, "b", "right")).toEqual(["c", "d"]);
    expect(closeTargets(tabs, "b", "all")).toEqual(tabs);
    expect(closeTargets(tabs, "d", "right")).toEqual([]);
  });
});

describe("GH-395 pane tabs", () => {
  const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";
  const V = "1a2b3c4d-1234-4abc-8def-0123456789ab";
  const ref = `plan:${U}`;
  it("staleTabs drops removed session file refs while standalone file tabs stay", () => {
    const file = `file:${U}:/p/a.ts`;
    const artifact = `artifact:${U}:p1`;
    expect(staleTabs([U, file, artifact], new Set([U]))).toEqual([file, artifact]);
    expect(staleTabs([file, NEW_TAB], new Set([V]))).toEqual([file]);
    expect(staleTabs(["file:@local:/x/a.ts"], new Set())).toEqual([]);
  });
  it("tabFromHash degrades legacy fixed pane and removed session file / artifact hashes to their owner Session", () => {
    expect(tabHash(ref)).toBe(`#plan%3A${U}`);
    for (const k of ["plan", "files", "graph", "terminal", "artifacts"]) {
      expect(tabFromHash(`#${k}%3A${U}`)).toBe(U);
      expect(tabFromHash(tabHash(`${k}:${U}`))).toBe(U);
    }
    expect(tabFromHash(`#addon:example:stats:${U}`)).toBe(U);
    expect(tabFromHash(`#plan:${U}`)).toBe(U);
    for (const legacy of [`file:${U}:/p/a.ts`, `file:${U}:C:\\p\\a.ts`, `artifact:${U}:p1`, `artifact:${U}:a:b:c`]) {
      expect(tabFromHash(tabHash(legacy)), legacy).toBe(U);
      expect(tabFromHash(`#${legacy}`), legacy).toBe(U);
    }
    expect(tabFromHash(tabHash("file:@local:/p/a.ts"))).toBeUndefined();
    expect(tabFromHash("#plan%3Anope")).toBeUndefined();
    expect(tabFromHash("#%E0%A4%A")).toBeUndefined();
    expect(tabFromHash(`#${U}`)).toBe(U);
  });
  it("insertPaneTab appends a standalone file tab; fixed panel panes and removed item refs never open as tabs", () => {
    const standalone = "file:@local:/x/a.ts";
    expect(insertPaneTab(["x", U, "y"], standalone)).toEqual(["x", U, "y", standalone]);
    expect(insertPaneTab(["x", "y", V], standalone)).toEqual(["x", "y", V, standalone]);
    const open = ["x", U, standalone];
    expect(insertPaneTab(open, standalone)).toBe(open);
    for (const gone of [`file:${U}:/p/a.ts`, `artifact:${U}:p1`, "databases", `plan:${U}`, `files:${U}`, `terminal:${U}`, `addon:example:stats:${U}`]) {
      const tabs = ["x", U];
      expect(insertPaneTab(tabs, gone), gone).toBe(tabs);
    }
  });
});

describe("GH-396 files and graph tabs", () => {
  it("GH-399 removed session file refs degrade to their owner Session; standalone file refs stay off the hash", () => {
    const o = "0b5e6f1c-1111-4222-8333-444455556666";
    for (const id of [`file:${o}:/p/a b#c.ts`, `file:${o}:C:\\p\\a.ts`]) expect(tabFromHash(tabHash(id))).toBe(o);
    expect(tabFromHash(tabHash(`artifact:${o}:p1`))).toBe(o);
    for (const id of ["file:@local:/p/a.ts", "filesystem:@local", "home-terminal:@local"]) expect(tabFromHash(tabHash(id))).toBeUndefined();
  });
});
