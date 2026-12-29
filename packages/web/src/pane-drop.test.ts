// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { type Drag, dockDrop } from "./pane-drop.ts";
import { NEW_TAB } from "./tabs.ts";

const U = "11111111-1111-1111-1111-111111111111";
const strip = (tab: string): Drag => ({ tab });

describe("dockDrop", () => {
  it("file tab: only the fixed side panel", () => {
    const f = strip(`file:${U}:/a/b.ts`);
    expect(dockDrop(f, "side")).toEqual({ do: "toFiles", ref: `file:${U}:/a/b.ts` });
    expect(dockDrop(f, "bottom")).toBeUndefined();
  });
  it("artifact tab: only the fixed side panel", () => {
    const a = strip(`artifact:${U}:p1`);
    expect(dockDrop(a, "side")).toEqual({ do: "toArtifacts", ref: `artifact:${U}:p1` });
    expect(dockDrop(a, "bottom")).toBeUndefined();
  });
  it("Session tabs and New session cannot enter a dock; legacy pane tabs are refused too", () => {
    for (const area of ["side", "bottom"] as const) {
      expect(dockDrop(strip(U), area)).toBeUndefined();
      expect(dockDrop(strip(NEW_TAB), area)).toBeUndefined();
      for (const id of [`plan:${U}`, `files:${U}`, `graph:${U}`, `terminal:${U}`, `addon:example:stats:${U}`]) expect(dockDrop(strip(id), area)).toBeUndefined();
    }
  });
});
