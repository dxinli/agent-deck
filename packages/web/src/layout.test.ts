// @module-tag user-visible
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_LAYOUT, PANE_IDS, SIDE_PANES, BOTTOM_PANES, activePane, areaOf, withPanes, loadPaneTabs, parsePaneTabs, rememberPane, clearLegacyLayoutKeys, savePaneTabs, withPane, parseBottomTabs, loadBottomTabs, saveBottomTabs } from "./layout.ts";
import { paneCommand } from "./app-layout.ts";

afterEach(() => (vi.restoreAllMocks(), localStorage.clear()));

it("the layout is fixed: side panel owns the session panes (Files, Git, Work panes), bottom panel owns Shell Terminal and Project Databases", () => {
  expect(DEFAULT_LAYOUT).toEqual({
    areas: {
      side: ["files", "git", "work"],
      bottom: ["terminal", "databases"],
    },
  });
  expect(SIDE_PANES).toEqual(["files", "git", "work"]);
  expect(BOTTOM_PANES).toEqual(["terminal", "databases"]);
  expect(PANE_IDS).toEqual(["files", "git", "work", "terminal", "databases"]);
  for (const p of SIDE_PANES) expect(areaOf(p)).toBe("side");
  expect(areaOf("terminal")).toBe("bottom");
  expect(areaOf("databases")).toBe("bottom");
  expect(areaOf("addon:example:stats")).toBe("side");
  // The old Changes / Git graph / Spec / Tickets / Artifacts panes are gone, replaced by Git and Work.
  for (const gone of ["changes", "graph", "plan", "tickets", "artifacts"]) expect(SIDE_PANES).not.toContain(gone);
});

it("pane commands exist for the side panes; old pane commands are gone", () => {
  expect(paneCommand("files")).toBe("pane.files");
  expect(paneCommand("git")).toBe("pane.git");
  expect(paneCommand("work")).toBe("pane.work");
  expect(paneCommand("terminal")).toBeUndefined();
  expect(paneCommand("databases")).toBeUndefined();
  for (const gone of ["changes", "graph", "plan", "tickets", "artifacts"]) expect(paneCommand(gone as never)).toBeUndefined();
});

it("old pane ids are ignored in stored pane tabs", () => {
  for (const gone of ["changes", "graph", "plan", "tickets", "artifacts"]) expect(parsePaneTabs(JSON.stringify({ side: gone }))).toEqual({});
  expect(parsePaneTabs('{"side":"work","narrow":"work"}')).toEqual({ side: "work", narrow: "work" });
});

it("withPanes appends enabled addon panes to the side panel only and never duplicates one", () => {
  const l = withPanes(DEFAULT_LAYOUT, ["addon:example:stats", "addon:example:chart"]);
  expect(l.areas.side.slice(-2)).toEqual(["addon:example:stats", "addon:example:chart"]);
  expect(l.areas.bottom).toEqual(["terminal", "databases"]);
  expect(withPanes(l, ["addon:example:stats"]).areas.side.filter((p) => p === "addon:example:stats")).toHaveLength(1);
  expect(withPanes(DEFAULT_LAYOUT, [])).toBe(DEFAULT_LAYOUT);
});

it("activePane: newest history entry in the area, else files, else first; old pane ids never match", () => {
  expect(activePane(["git", "files"], ["terminal", "git", "files"])).toBe("git");
  expect(activePane(["git", "files"], [])).toBe("files");
  expect(activePane(["files", "git"], ["terminal"])).toBe("files");
  expect(activePane([], ["files"])).toBeUndefined();
  expect(activePane(["git", "files"], [], "git")).toBe("git");
  expect(activePane(["git", "files"], ["files"], "git")).toBe("files");
  expect(activePane(["git", "files"], [], "terminal")).toBe("files");
  expect(activePane(["git", "files"], ["changes"], "graph" as never)).toBe("files");
});

it("parsePaneTabs: bad input reads as empty; unknown panes drop; misplaced panes and narrow take session", () => {
  for (const raw of [null, "{x", "[]"]) expect(parsePaneTabs(raw)).toEqual({});
  expect(parsePaneTabs('{"side":"zzz","bottom":"files","narrow":"session"}')).toEqual({ narrow: "session" });
  expect(parsePaneTabs('{"side":"terminal","bottom":"files"}')).toEqual({});
  expect(parsePaneTabs('{"side":"databases"}')).toEqual({});
  expect(parsePaneTabs('{"side":"git","bottom":"terminal","narrow":"files"}')).toEqual({ side: "git", bottom: "terminal", narrow: "files" });
  expect(parsePaneTabs('{"bottom":"databases","narrow":"databases"}')).toEqual({ bottom: "databases", narrow: "databases" });
  expect(parsePaneTabs('{"narrow":"bogus"}')).toEqual({});
});

it("old cached paneTabs values are ignored without migration and fall back to files", () => {
  for (const old of ["changes", "graph", "plan", "tickets", "artifacts"]) {
    expect(parsePaneTabs(JSON.stringify({ side: old, narrow: old })), old).toEqual({});
  }
  expect(parsePaneTabs('{"side":"changes","bottom":"terminal","narrow":"graph"}')).toEqual({ bottom: "terminal" });
  const old = parsePaneTabs('{"side":"changes","narrow":"graph"}');
  expect(old.side).toBeUndefined();
  expect(activePane([...SIDE_PANES], [], old.side)).toBe("files");
});

it("withPane remembers a pane under its fixed area and as narrow; session only as narrow", () => {
  expect(withPane({}, "git")).toEqual({ narrow: "git", side: "git" });
  expect(withPane({}, "terminal")).toEqual({ narrow: "terminal", bottom: "terminal" });
  expect(withPane({}, "databases")).toEqual({ narrow: "databases", bottom: "databases" });
  expect(withPane({ narrow: "git", side: "git" }, "session")).toEqual({ narrow: "session", side: "git" });
  expect(withPane({}, "addon:example:stats")).toEqual({ narrow: "addon:example:stats", side: "addon:example:stats" });
});

it("rememberPane persists the selection per browser and tolerates blocked storage", () => {
  const stored = () => JSON.parse(localStorage.getItem("agent-deck.paneTabs")!);
  rememberPane("git");
  expect(stored()).toEqual({ narrow: "git", side: "git" });
  rememberPane("terminal");
  expect(stored()).toEqual({ narrow: "terminal", side: "git", bottom: "terminal" });
  rememberPane("session");
  expect(stored()).toEqual({ narrow: "session", side: "git", bottom: "terminal" });
  expect(loadPaneTabs()).toBe(loadPaneTabs());

  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  rememberPane("work");
  expect(loadPaneTabs().side).toBe("work");
});

it("saving and loading pane tabs survives a reload and ignores old misplaced entries", () => {
  savePaneTabs({ side: "files", bottom: "terminal", narrow: "files" });
  expect(loadPaneTabs()).toEqual({ side: "files", bottom: "terminal", narrow: "files" });
  localStorage.setItem("agent-deck.paneTabs", JSON.stringify({ side: "terminal", bottom: "files", narrow: "terminal" }));
  expect(loadPaneTabs()).toEqual({ narrow: "terminal" });
});

it("bottom tabs parse, save and load in fixed order; absent storage means no stored choice", () => {
  expect(parseBottomTabs(null)).toEqual([]);
  for (const raw of ["{x", "{}", '"terminal"']) expect(parseBottomTabs(raw)).toEqual([]);
  expect(parseBottomTabs('["databases","terminal","files","addon:example:stats"]')).toEqual(["terminal", "databases"]);
  expect(loadBottomTabs()).toBeUndefined();
  saveBottomTabs(["databases", "terminal"]);
  expect(JSON.parse(localStorage.getItem("agent-deck.bottomTabs")!)).toEqual(["terminal", "databases"]);
  expect(loadBottomTabs()).toEqual(["terminal", "databases"]);
  saveBottomTabs([]);
  expect(loadBottomTabs()).toEqual([]);
});

it("old layout keys are removed safely and blocked storage does not throw", () => {
  localStorage.setItem("agent-deck.layout", JSON.stringify({ side: "left", areas: { side: ["files"], bottom: [], main: ["terminal", "plan"] } }));
  localStorage.setItem("agent-deck.terminalDock", "side");
  localStorage.setItem("agent-deck.dockedSessions", JSON.stringify({ s1: "side" }));
  clearLegacyLayoutKeys();
  expect(localStorage.getItem("agent-deck.layout")).toBeNull();
  expect(localStorage.getItem("agent-deck.terminalDock")).toBeNull();
  expect(localStorage.getItem("agent-deck.dockedSessions")).toBeNull();

  const removeItem = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(() => clearLegacyLayoutKeys()).not.toThrow();
  removeItem.mockRestore();
});
