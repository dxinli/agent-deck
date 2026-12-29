// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { type Drag, type DropCtx, dockDrop, mainDrop } from "./pane-drop.ts";
import { NEW_TAB } from "./tabs.ts";

const U = "11111111-1111-1111-1111-111111111111";
const ctx = (over: Partial<DropCtx> = {}): DropCtx => ({ docked: {}, ...over });
const strip = (tab: string): Drag => ({ tab });
const docked = (id: string): Drag => ({ docked: id });

describe("mainDrop", () => {
  it("strip tabs keep their own drop rules (undefined)", () => {
    for (const t of [U, `file:${U}:/a`, `artifact:${U}:p1`, NEW_TAB]) expect(mainDrop(strip(t), "center", ctx())).toBeUndefined();
  });
  it("docked session: strip and centre undock, centre over a split shows it there, edge splits", () => {
    const d = docked("s1");
    expect(mainDrop(d, "strip", ctx())).toEqual({ do: "undock", id: "s1" });
    expect(mainDrop(d, "center", ctx())).toEqual({ do: "undock", id: "s1" });
    expect(mainDrop(d, "center", ctx(), 0)).toEqual({ do: "undock", id: "s1", over: 0 });
    expect(mainDrop(d, "top", ctx())).toEqual({ do: "undockSplit", id: "s1", dir: "col", before: true });
  });
});

describe("dockDrop", () => {
  it("file tab: only the fixed side panel", () => {
    const f = strip(`file:${U}:/a/b.ts`);
    expect(dockDrop(f, "side", ctx())).toEqual({ do: "toFiles", ref: `file:${U}:/a/b.ts` });
    expect(dockDrop(f, "bottom", ctx())).toBeUndefined();
  });
  it("artifact tab: only the fixed side panel", () => {
    const a = strip(`artifact:${U}:p1`);
    expect(dockDrop(a, "side", ctx())).toEqual({ do: "toArtifacts", ref: `artifact:${U}:p1` });
    expect(dockDrop(a, "bottom", ctx())).toBeUndefined();
  });
  it("session tab docks; New session and legacy pane tabs are refused", () => {
    expect(dockDrop(strip(U), "bottom", ctx())).toEqual({ do: "dock", id: U });
    expect(dockDrop(strip(NEW_TAB), "bottom", ctx())).toBeUndefined();
    for (const id of [`plan:${U}`, `files:${U}`, `graph:${U}`, `terminal:${U}`, `addon:example:stats:${U}`]) {
      for (const area of ["side", "bottom"] as const) expect(dockDrop(strip(id), area, ctx())).toBeUndefined();
    }
  });
  it("docked session: the other area docks, its own area is a no-op", () => {
    const c = ctx({ docked: { s1: "side" } });
    expect(dockDrop(docked("s1"), "bottom", c)).toEqual({ do: "dock", id: "s1" });
    expect(dockDrop(docked("s1"), "side", c)).toBeUndefined();
  });
});
