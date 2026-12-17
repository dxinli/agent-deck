// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { imageLineFromCells, imageLinkAt, imageLinksOnLine } from "./terminal-image-links.ts";

describe("terminal image placeholders", () => {
  it("finds every [Image #N] on a line, with its cell columns", () => {
    expect(imageLinksOnLine("❯ 1. [Image #1] fix [Image #12]")).toEqual([
      { n: 1, start: 5, end: 15 },
      { n: 12, start: 20, end: 31 },
    ]);
    expect(imageLinksOnLine("[Image #1] too far apart")).toEqual([{ n: 1, start: 0, end: 10 }]);
    expect(imageLinksOnLine("[Image #1] [Image #2]")).toHaveLength(2);
  });

  it("ignores malformed and zero placeholders", () => {
    expect(imageLinksOnLine("[Image #0]")).toEqual([]);
    expect(imageLinksOnLine("[image #1] [Image 1] Image #1")).toEqual([]);
    expect(imageLinksOnLine("")).toEqual([]);
  });

  it("maps wide characters before the placeholder to their two cell columns", () => {
    const cells = [
      { chars: "功", width: 2 },
      { chars: "", width: 0 },
      { chars: "能", width: 2 },
      { chars: "", width: 0 },
      { chars: " ", width: 1 },
      ...[..."[Image #1]"].map((chars) => ({ chars, width: 1 })),
    ];
    expect(imageLinksOnLine(imageLineFromCells(cells))).toEqual([{ n: 1, start: 5, end: 15 }]);
    expect(imageLinkAt(imageLineFromCells(cells), 5)).toMatchObject({ n: 1 });
    expect(imageLinkAt(imageLineFromCells(cells), 4)).toBeUndefined();
  });

  it("reads a skipped empty cell inside the placeholder as the space between Image and #N", () => {
    // The CLI jumps over one cell between `[Image` and `#10]`: the cell holds no characters, and xterm paints it blank.
    const cells = [
      ...[..."x "].map((chars) => ({ chars, width: 1 })),
      ...[..."[Image"].map((chars) => ({ chars, width: 1 })),
      { chars: "", width: 1 },
      ...[..."#10]"].map((chars) => ({ chars, width: 1 })),
    ];
    expect(imageLinksOnLine(imageLineFromCells(cells))).toEqual([{ n: 10, start: 2, end: 13 }]);
    expect(imageLinkAt(imageLineFromCells(cells), 8)).toMatchObject({ n: 10 });
  });

  it("hits only the cells of the placeholder", () => {
    const line = "x [Image #4] y";
    expect(imageLinkAt(line, 0)).toBeUndefined();
    expect(imageLinkAt(line, 1)).toBeUndefined();
    expect(imageLinkAt(line, 2)).toMatchObject({ n: 4, start: 2, end: 12 });
    expect(imageLinkAt(line, 11)).toMatchObject({ n: 4 }); // the closing bracket is the last covered column
    expect(imageLinkAt(line, 12)).toBeUndefined();
    expect(imageLinkAt(line, 999)).toBeUndefined();
  });
});