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
describe("image cell/row scanning", () => {
  it("builds a cell line from a cell reader and returns undefined when no cell has characters", async () => {
    const { imageLineFromCellReader } = await import("./terminal-image-links.ts");
    const cells = [
      { chars: "功", width: 2 },
      { chars: "", width: 0 },
      { chars: "能", width: 2 },
      { chars: "", width: 0 },
      { chars: " ", width: 1 },
      ...[..."[Image #2]"].map((chars) => ({ chars, width: 1 })),
    ];
    expect(imageLineFromCellReader(cells.length, (x) => cells[x])).toBe("\0\0\0\0 [Image #2]"); // wide chars become fillers: one column per cell
    expect(imageLineFromCellReader(4, () => ({ chars: "", width: 1 }))).toBeUndefined();
    expect(imageLineFromCellReader(3, () => undefined)).toBeUndefined();
    // A single-column empty cell is a blank cell, not absent text, once any cell has characters.
    expect(imageLineFromCellReader(3, (x) => (x === 0 ? { chars: "a", width: 1 } : undefined))).toBe("a  ");
  });

  it.each([
    ["❯ [Image #1] fix", true],
    ["[Image #12]", true],
    ["functional [image #1]", false],
    ["", false],
  ])("prefilters a row's translated text: %j -> %s", async (text, expected) => {
    const { lineMayHaveImage } = await import("./terminal-image-links.ts");
    expect(lineMayHaveImage(text)).toBe(expected);
  });

  it("finds every placeholder across rows in row then column order and skips rows without a marker", async () => {
    const { imageLinksInRows } = await import("./terminal-image-links.ts");
    const lines: Record<number, string> = {
      1: "a [Image #1] b [Image #2]",
      3: "x [Image #1]",
      4: "plain",
    };
    const rows = [0, 1, 2, 3, 4];
    expect(imageLinksInRows(rows, (y) => (y === 0 || y === 2 ? undefined : lines[y]))).toEqual([
      { y: 1, link: { n: 1, start: 2, end: 12 } },
      { y: 1, link: { n: 2, start: 15, end: 25 } },
      { y: 3, link: { n: 1, start: 2, end: 12 } },
    ]);
    expect(imageLinksInRows([0, 2], () => undefined)).toEqual([]);
  });

  it.each([
    { name: "one marker", rows: { 0: "x [Image #1]" }, target: { n: 1, start: 2, end: 12 }, y: 0, expected: 0 },
    { name: "repeated same-number markers on one row", rows: { 0: "[Image #1] [Image #1]" }, target: { n: 1, start: 11, end: 21 }, y: 0, expected: 1 },
    { name: "different numbers do not count", rows: { 0: "[Image #2] [Image #2] [Image #1]" }, target: { n: 1, start: 22, end: 32 }, y: 0, expected: 0 },
    { name: "earlier rows count in line order", rows: { 0: "[Image #1] [Image #2]", 1: "y [Image #1] [Image #1]" }, target: { n: 1, start: 13, end: 23 }, y: 1, expected: 2 },
    { name: "malformed markers are ignored", rows: { 0: "[Image #0] [Image 1] [Image #1]" }, target: { n: 1, start: 21, end: 31 }, y: 0, expected: 0 },
  ])("marker occurrence across multiple matching lines: $name", async ({ rows, target, y, expected }) => {
    const { markerOccurrence } = await import("./terminal-image-links.ts");
    expect(markerOccurrence(y, target, (row) => rows[row as keyof typeof rows])).toBe(expected);
  });

  it("counts marker occurrences within a row and across earlier rows by paste number", async () => {
    const { markerOccurrence } = await import("./terminal-image-links.ts");
    const lines: Record<number, string> = {
      0: "[Image #1] [Image #1] [Image #2]",
      1: "x [Image #1] [Image #2]",
      2: "[Image #12] [Image #1]",
    };
    const at = (y: number) => lines[y];
    const links = (y: number) => {
      const out: { n: number; start: number; end: number }[] = [];
      for (const m of (lines[y] ?? "").matchAll(/\[Image #(\d+)\]/g)) out.push({ n: Number(m[1]), start: m.index, end: m.index + m[0].length });
      return out;
    };
    const [first1, second1, first2] = links(0);
    expect(markerOccurrence(0, first1!, at)).toBe(0);
    expect(markerOccurrence(0, second1!, at)).toBe(1);
    expect(markerOccurrence(0, first2!, at)).toBe(0);
    const [row1Img1, row1Img2] = links(1);
    expect(markerOccurrence(1, row1Img1!, at)).toBe(2); // after two #1 markers on row 0
    expect(markerOccurrence(1, row1Img2!, at)).toBe(1); // after one #2 marker on row 0
    const [row2Img12, row2Img1] = links(2);
    expect(markerOccurrence(2, row2Img12!, at)).toBe(0); // #12 is its own number
    expect(markerOccurrence(2, row2Img1!, at)).toBe(3); // two on row 0, one on row 1
    expect(markerOccurrence(1, { n: 1, start: 0, end: 10 }, at)).toBe(3); // not found: all same-number markers seen
  });
});
