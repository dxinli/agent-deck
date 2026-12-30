// @module-tag user-visible
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_LAYOUT, PANE_IDS, SIDE_PANES, BOTTOM_PANES, activePane, areaOf, withPanes, loadPaneTabs, parsePaneTabs, rememberPane, clearLegacyLayoutKeys, savePaneTabs, withPane } from "./layout.ts";
import { paneCommand } from "./app-layout.ts";

afterEach(() => (vi.restoreAllMocks(), localStorage.clear()));

it("the layout is fixed: side panel owns the session panes, bottom panel owns Shell Terminal and Project Databases", () => {
  expect(DEFAULT_LAYOUT).toEqual({
    areas: {
      side: ["files", "changes", "graph", "work"],
      bottom: ["terminal", "databases"],
    },
  });
  expect(SIDE_PANES).toEqual(["files", "changes", "graph", "work"]);
  expect(BOTTOM_PANES).toEqual(["terminal", "databases"]);
  expect(PANE_IDS).toEqual(["files", "changes", "graph", "work", "terminal", "databases"]);
  for (const p of SIDE_PANES) expect(areaOf(p)).toBe("side");
  expect(areaOf("terminal")).toBe("bottom");
  expect(areaOf("databases")).toBe("bottom");
  expect(areaOf("addon:example:stats")).toBe("side");
});

it("pane commands exist for the side panes; no old spec/tickets/artifacts pane command remains", () => {
  expect(paneCommand("files")).toBe("pane.files");
  expect(paneCommand("changes")).toBe("pane.changes");
  expect(paneCommand("graph")).toBe("pane.graph");
  expect(paneCommand("work")).toBe("pane.work");
  expect(paneCommand("terminal")).toBeUndefined();
  expect(paneCommand("databases")).toBeUndefined();
  for (const gone of ["plan", "tickets", "artifacts"]) expect(paneCommand(gone as never)).toBeUndefined();
});

it("old spec/tickets/artifacts pane ids are ignored in stored pane tabs", () => {
  expect(parsePaneTabs('{"side":"plan"}')).toEqual({});
  expect(parsePaneTabs('{"side":"tickets"}')).toEqual({});
  expect(parsePaneTabs('{"side":"artifacts"}')).toEqual({});
  expect(parsePaneTabs('{"side":"work","narrow":"work"}')).toEqual({ side: "work", narrow: "work" });
});

it("withPanes appends enabled addon panes to the side panel only and never duplicates one", () => {
  const l = withPanes(DEFAULT_LAYOUT, ["addon:example:stats", "addon:example:chart"]);
  expect(l.areas.side.slice(-2)).toEqual(["addon:example:stats", "addon:example:chart"]);
  expect(l.areas.bottom).toEqual(["terminal", "databases"]);
  expect(withPanes(l, ["addon:example:stats"]).areas.side.filter((p) => p === "addon:example:stats")).toHaveLength(1);
  expect(withPanes(DEFAULT_LAYOUT, [])).toBe(DEFAULT_LAYOUT);
});

it("activePane: newest history entry in the area, else files, else first", () => {
  expect(activePane(["changes", "files"], ["terminal", "changes", "files"])).toBe("changes");
  expect(activePane(["changes", "files"], [])).toBe("files");
  expect(activePane(["changes", "graph"], ["terminal"])).toBe("changes");
  expect(activePane([], ["files"])).toBeUndefined();
  expect(activePane(["changes", "files"], [], "changes")).toBe("changes");
  expect(activePane(["changes", "files"], ["files"], "changes")).toBe("files");
  expect(activePane(["changes", "files"], [], "terminal")).toBe("files");
  expect(activePane(["changes", "graph"], [], undefined)).toBe("changes");
});

it("parsePaneTabs: bad input reads as empty; unknown panes drop; misplaced panes and narrow take session", () => {
  for (const raw of [null, "{x", "[]"]) expect(parsePaneTabs(raw)).toEqual({});
  expect(parsePaneTabs('{"side":"zzz","bottom":"files","narrow":"session"}')).toEqual({ narrow: "session" });
  expect(parsePaneTabs('{"side":"terminal","bottom":"files"}')).toEqual({});
  expect(parsePaneTabs('{"side":"databases"}')).toEqual({});
  expect(parsePaneTabs('{"side":"graph","bottom":"terminal","narrow":"files"}')).toEqual({ side: "graph", bottom: "terminal", narrow: "files" });
  expect(parsePaneTabs('{"bottom":"databases","narrow":"databases"}')).toEqual({ bottom: "databases", narrow: "databases" });
  expect(parsePaneTabs('{"narrow":"bogus"}')).toEqual({});
});

it("withPane remembers a pane under its fixed area and as narrow; session only as narrow", () => {
  expect(withPane({}, "changes")).toEqual({ narrow: "changes", side: "changes" });
  expect(withPane({}, "terminal")).toEqual({ narrow: "terminal", bottom: "terminal" });
  expect(withPane({}, "databases")).toEqual({ narrow: "databases", bottom: "databases" });
  expect(withPane({ narrow: "changes", side: "changes" }, "session")).toEqual({ narrow: "session", side: "changes" });
  expect(withPane({}, "addon:example:stats")).toEqual({ narrow: "addon:example:stats", side: "addon:example:stats" });
});

it("rememberPane persists the selection per browser and tolerates blocked storage", () => {
  const stored = () => JSON.parse(localStorage.getItem("agent-deck.paneTabs")!);
  rememberPane("changes");
  expect(stored()).toEqual({ narrow: "changes", side: "changes" });
  rememberPane("terminal");
  expect(stored()).toEqual({ narrow: "terminal", side: "changes", bottom: "terminal" });
  rememberPane("session");
  expect(stored()).toEqual({ narrow: "session", side: "changes", bottom: "terminal" });
  expect(loadPaneTabs()).toBe(loadPaneTabs());

  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  rememberPane("graph");
  expect(loadPaneTabs().side).toBe("graph");
});

it("saving and loading pane tabs survives a reload and ignores old misplaced entries", () => {
  savePaneTabs({ side: "files", bottom: "terminal", narrow: "files" });
  expect(loadPaneTabs()).toEqual({ side: "files", bottom: "terminal", narrow: "files" });
  localStorage.setItem("agent-deck.paneTabs", JSON.stringify({ side: "terminal", bottom: "files", narrow: "terminal" }));
  expect(loadPaneTabs()).toEqual({ narrow: "terminal" });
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
