// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { type Drag, dockDrop } from "./pane-drop.ts";
import { NEW_TAB } from "./tabs.ts";

const U = "11111111-1111-1111-1111-111111111111";
const strip = (tab: string): Drag => ({ tab });

describe("dockDrop", () => {
  it("fixed panels take no tab drops: file, artifact, session, New session and legacy pane tabs are refused", () => {
    for (const id of ["file:@local:/a/b.ts", `file:${U}:/a/b.ts`, `artifact:${U}:p1`, U, NEW_TAB, `plan:${U}`, `files:${U}`, `graph:${U}`, `terminal:${U}`, `addon:example:stats:${U}`]) {
      for (const area of ["side", "bottom"] as const) expect(dockDrop(strip(id), area), `${id} ${area}`).toBeUndefined();
    }
  });
});
