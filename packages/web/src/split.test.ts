// @module-tag user-visible
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { NEW_TAB } from "./tabs.ts";
import { type Split, isSession, switchRuns, clampRatio, dropZone, followSplit, loadSplit, nextAfterClose, nextSplit, parseSplit, splitShowable, placeIn, dropRefusal, REFUSAL_TEXT, ratioFor, saveSplit, splitTo } from "./split.ts";

const U = "0f8e7d6c-1234-4abc-8def-0123456789ab";
const sp = (o: Partial<Split> = {}): Split => ({ dir: "row", ids: ["a", "b"], at: 1, ratio: 0.5, ...o });
afterEach(() => (saveSplit(undefined), vi.restoreAllMocks()));

it("isSession is false for the new-session tab, pane/file/artifact/standalone refs and junk", () => {
  for (const id of [
    NEW_TAB,
    `plan:${U}`,
    `files:${U}`,
    `graph:${U}`,
    `terminal:${U}`,
    `artifacts:${U}`,
    `addon:example:stats:${U}`,
    `file:${U}:/p/a.ts`,
    `artifact:${U}:p1`,
    "file:@local:/x/a.ts",
    "filesystem:@local",
    "home-terminal:@local",
    "databases",
    "",
    undefined,
    3,
  ]) expect(isSession(id), String(id)).toBe(false);
  expect(isSession("a")).toBe(true);
  expect(isSession(U)).toBe(true);
});

it("parseSplit reads invalid input as no split and clamps the rest", () => {
  for (const raw of [null, "nope", "{}", "[]", '{"ids":["a"]}', '{"ids":["a","a"]}', '{"ids":[1,2]}', '{"ids":["new","focus"]}']) expect(parseSplit(raw)).toBeUndefined();
  expect(parseSplit('{"ids":["a","b","c"],"dir":"zig","at":9,"ratio":5}')).toEqual({ dir: "row", ids: ["a", "b"], at: 1, ratio: 0.85 });
  expect(parseSplit('{"ids":["a","b"],"dir":"col","at":0,"ratio":0,"runs":{"a":"r1","z":"r2","b":3}}')).toEqual({ dir: "col", ids: ["a", "b"], at: 0, ratio: 0.15, runs: { a: "r1" } });
});

it("parseSplit keeps only two Sessions: pane, file, artifact and standalone refs read as no split", () => {
  for (const raw of [
    { ids: ["a", `plan:${U}`] },
    { ids: [`terminal:${U}`, "a"] },
    { ids: ["a", `files:${U}`] },
    { ids: [`plan:${U}`, `terminal:${U}`] },
    { ids: ["a", `graph:${U}`] },
    { ids: ["a", `file:${U}:/p/a.ts`] },
    { ids: ["a", `artifact:${U}:p1`] },
    { ids: ["a", "file:@local:/x/a.ts"] },
    { ids: ["a", "filesystem:@local"] },
  ]) expect(parseSplit(JSON.stringify(raw)), JSON.stringify(raw)).toBeUndefined();
  expect(parseSplit(JSON.stringify({ ids: ["a", "b"] }))?.ids).toEqual(["a", "b"]);
});

it("followSplit: the active tab is in the active split; the same object when unchanged", () => {
  const s = sp();
  expect(followSplit(s, "b", ["a", "b", "c"])).toBe(s);
  expect(followSplit(s, "a", ["a", "b", "c"])).toEqual({ ...s, at: 0 });
  expect(followSplit(s, "c", ["a", "b", "c"])).toEqual({ ...s, ids: ["a", "c"], at: 1 });
  expect(followSplit(sp({ at: 0 }), "c", ["a", "b", "c"])).toEqual({ ...sp({ at: 0 }), ids: ["c", "b"], at: 0 });
  expect(followSplit(undefined, "a", ["a"])).toBeUndefined();
});

it("followSplit: a closed tab ends the split; the New session tab and a non-session active tab suspend it", () => {
  expect(followSplit(sp(), "b", ["b", "c"])).toBeUndefined();
  expect(followSplit(sp(), "a", ["a"])).toBeUndefined();
  const s = sp();
  for (const id of [NEW_TAB, undefined, `plan:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local"]) {
    expect(followSplit(s, id, ["a", "b", id ?? NEW_TAB, `plan:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local"])).toBe(s);
  }
  expect(followSplit(s, "c", ["a", "c"])).toEqual({ ...s, ids: ["a", "c"] });
});

it("followSplit drops a legacy split holding a non-session tab and never lets one into a split", () => {
  const tabs = ["a", "b", `plan:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local"];
  for (const id of [`plan:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local"]) {
    expect(followSplit(sp({ ids: ["a", id] }), "a", tabs), id).toBeUndefined();
  }
  // A third legacy entry is dropped, leaving the two sessions.
  expect(followSplit(sp({ ids: ["a", "b", `graph:${U}`] }), "a", [...tabs, `graph:${U}`])).toEqual(sp({ at: 0 }));
});

it("followSplit drops runs of tabs that left", () => {
  const s = sp({ runs: { a: "r1", b: "r2" } });
  expect(followSplit(s, "c", ["a", "b", "c"])?.runs).toEqual({ a: "r1" });
});

it("splitTo: the split of the active tab takes the neighbour, any other tab takes the active tab's place beside it", () => {
  expect(splitTo(undefined, ["a", "b", "c"], "b", "b", "row")).toEqual({ split: { dir: "row", ids: ["c", "b"], at: 1, ratio: 0.5, runs: undefined }, active: "b" });
  expect(splitTo(undefined, ["a", "b", "c"], "a", "c", "col")?.split).toMatchObject({ dir: "col", ids: ["a", "c"], at: 1 });
  expect(splitTo(undefined, ["a", "b", "c"], "a", "c", "row", true)).toMatchObject({ split: { ids: ["c", "a"], at: 0 }, active: "c" });
  expect(splitTo(undefined, ["a", "b"], "b", "b", "row")?.split.ids).toEqual(["a", "b"]);
});

it("splitTo: no other session, or a tab that is not open, is undefined; New session is ignored; an existing split keeps ratio and the other tab", () => {
  expect(splitTo(undefined, ["a", NEW_TAB], "a", "a", "row")).toBeUndefined();
  expect(splitTo(undefined, ["a", "b"], "a", "z", "row")).toBeUndefined();
  expect(splitTo(undefined, ["a", "b"], NEW_TAB, "a", "row")?.split.ids).toEqual(["b", "a"]);
  expect(splitTo(sp({ ratio: 0.3 }), ["a", "b", "c"], "b", "b", "col")).toMatchObject({ split: { dir: "col", ids: ["a", "b"], ratio: 0.3 } });
});

it("splitTo: only Sessions split; pane, file, artifact and standalone tabs are refused and skipped as partners", () => {
  const others = [`plan:${U}`, `files:${U}`, `terminal:${U}`, `graph:${U}`, `addon:example:stats:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local", "home-terminal:@local", "databases"];
  for (const t of others) {
    expect(splitTo(undefined, ["a", t], "a", t, "row"), `target ${t}`).toBeUndefined();
    expect(splitTo(undefined, ["a", t], "a", "a", "row"), `partner ${t}`).toBeUndefined();
  }
  // A session's partner is the next session in the strip, skipping non-session tabs.
  expect(splitTo(undefined, ["a", `plan:${U}`, "b"], "a", "a", "row", true)?.split.ids).toEqual(["a", "b"]);
  expect(splitTo(undefined, ["a", "file:@local:/x/a.ts", "b"], "a", "a", "row", true)?.split.ids).toEqual(["a", "b"]);
  // A non-session active tab does not prevent a session tab from finding its session partner.
  expect(splitTo(undefined, ["a", `plan:${U}`, "b"], `plan:${U}`, "b", "row")?.split.ids).toEqual(["a", "b"]);
});

it("placeIn shows a tab in a split; a tab shown in the other split swaps", () => {
  expect(placeIn(sp(), "c", 0)).toMatchObject({ ids: ["c", "b"], at: 0 });
  expect(placeIn(sp(), "b", 0)).toMatchObject({ ids: ["b", "a"], at: 0 });
});

it("nextSplit wraps", () => {
  expect(nextSplit(sp({ at: 1 }), 1)).toBe("a");
  expect(nextSplit(sp({ at: 0 }), -1)).toBe("b");
});

it("nextAfterClose prefers a strip neighbour outside the split, else the other split's tab", () => {
  expect(nextAfterClose(["a", "x", "b", "y"], "b", sp())).toBe("y");
  expect(nextAfterClose(["a", "x", "b"], "b", sp())).toBe("x");
  expect(nextAfterClose(["a", "b"], "b", sp())).toBe("a");
});

it("clampRatio and ratioFor keep both splits usable", () => {
  expect(clampRatio(0.01)).toBe(0.15);
  expect(clampRatio(NaN)).toBe(0.5);
  expect(ratioFor(100, 1000, 320)).toBe(0.32);
  expect(ratioFor(900, 1000, 320)).toBeCloseTo(0.68);
  expect(ratioFor(100, 500, 320)).toBe(0.5);
});

it("dropZone: outer third picks the nearest edge, the middle is the centre", () => {
  const r = { left: 0, top: 0, width: 300, height: 300 };
  expect([dropZone(r, 10, 150), dropZone(r, 290, 150), dropZone(r, 150, 10), dropZone(r, 150, 290), dropZone(r, 150, 150)]).toEqual(["left", "right", "top", "bottom", "center"]);
});

it("saves and loads the split, and falls back to memory when storage is blocked", () => {
  saveSplit(sp());
  expect(loadSplit()).toEqual(sp());
  saveSplit(undefined);
  expect(loadSplit()).toBeUndefined();
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  saveSplit(sp({ at: 0 }));
  expect(loadSplit()).toEqual(sp({ at: 0 }));
});

it("switchRuns takes the target's view out and keeps the previous active tab's", () => {
  expect(switchRuns({ b: "r1" }, "a", "r0", "b")).toEqual({ runs: { a: "r0" }, run: "r1" });
  expect(switchRuns({ b: "r1" }, "a", undefined, "b")).toEqual({ runs: undefined, run: "r1" });
  expect(switchRuns(undefined, "a", undefined, "b")).toEqual({ runs: undefined, run: undefined });
});

it("dropRefusal allows only Sessions: a non-session target or one without a partner is refused; a plain centre drop outside a split is allowed", () => {
  const tabs = ["a", "b", `plan:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local"];
  expect(dropRefusal(undefined, false, tabs, "a", "b", "right", -1)).toBeUndefined();
  expect(dropRefusal(undefined, false, ["a"], "a", "a", "right", -1)).toBe("session");
  expect(dropRefusal(sp(), true, tabs, "a", "b", "center", 0)).toBeUndefined();
  for (const t of [`plan:${U}`, `file:${U}:/p/a.ts`, `artifact:${U}:p1`, "file:@local:/x/a.ts", "filesystem:@local"]) {
    expect(dropRefusal(undefined, false, tabs, "a", t, "right", -1), t).toBe("session");
    expect(dropRefusal(sp(), true, tabs, "a", t, "center", 0), t).toBe("session");
    expect(dropRefusal(undefined, false, tabs, "a", t, "center", -1), t).toBeUndefined();
  }
  expect(REFUSAL_TEXT.session).toBe("A split needs a session");
});

it("splitShowable is true only when both splits are listed, ready Sessions; a standalone page or unlisted session is refused", () => {
  const U = "0f8e0f8e-0f8e-4f8e-8f8e-0f8e0f8e0f8e";
  const V = "1f8e0f8e-0f8e-4f8e-8f8e-0f8e0f8e0f8e";
  const o = { listed: (id: string) => id === U || id === V, ready: () => true };
  expect(splitShowable([U, V], o)).toBe(true);
  expect(splitShowable([U], o)).toBe(false);
  expect(splitShowable([U, "file:@local:/x/a.ts"], o)).toBe(false);
  expect(splitShowable([U, `file:${U}:/x/a.ts`], o)).toBe(false);
  expect(splitShowable([U, "filesystem:@local"], o)).toBe(false);
  expect(splitShowable([U, "3f8e0f8e-0f8e-4f8e-8f8e-0f8e0f8e0f8e"], o)).toBe(false);
  expect(splitShowable([U, V], { listed: o.listed, ready: (id: string) => id === U })).toBe(false);
});
