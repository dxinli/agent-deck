// @module-tag user-visible
import { describe, expect, it } from "vitest";
import {
  extendKeyboardSelection,
  moveSelectionFocus,
  positionAt,
  selectionCharCount,
  selectionDelete,
  type SelectionCell,
  type SelectionCharGrid,
  type SelectionGrid,
} from "./terminal-keyboard-selection.ts";

/** A plain grid where every cell is 1 column wide unless `wide` lists the leading columns of wide characters. */
function grid(cols: number, lines: number, wideRows: Record<number, number[]> = {}): SelectionGrid {
  return {
    cols,
    lines,
    cellWidthAt(x, y) {
      const list = wideRows[y] ?? [];
      if (list.includes(x)) return 2;
      if (list.includes(x - 1)) return 0;
      return 1;
    },
  };
}

describe("moveSelectionFocus", () => {
  it("clamps horizontal movement at the buffer bounds", () => {
    const g = grid(10, 3);
    expect(moveSelectionFocus(0, "ArrowLeft", g)).toBe(0);
    expect(moveSelectionFocus(0, "ArrowRight", g)).toBe(1);
    expect(moveSelectionFocus(9, "ArrowRight", g)).toBe(10);
    expect(moveSelectionFocus(30, "ArrowRight", g)).toBe(30);
  });

  it("skips the trailing half of a wide character in both directions", () => {
    // Row 0: "功" occupies cells 0 (width 2) and 1 (width 0), "能" cells 2-3, then ASCII from cell 4.
    const g = grid(10, 3, { 0: [0, 2] });
    expect(moveSelectionFocus(0, "ArrowRight", g)).toBe(2);
    expect(moveSelectionFocus(2, "ArrowRight", g)).toBe(4);
    expect(moveSelectionFocus(4, "ArrowLeft", g)).toBe(2);
    expect(moveSelectionFocus(2, "ArrowLeft", g)).toBe(0);
  });

  it("keeps the column on vertical movement and lands on the leading half of a wide character", () => {
    const g = grid(10, 4, { 1: [0, 2] });
    expect(moveSelectionFocus(3, "ArrowDown", g)).toBe(12); // x=3 is a wide trailing cell at row 1, shifts left to x=2
    expect(moveSelectionFocus(12, "ArrowUp", g)).toBe(2);
    expect(moveSelectionFocus(25, "ArrowDown", g)).toBe(35);
    expect(moveSelectionFocus(35, "ArrowDown", g)).toBe(35);
  });

  it("leaves focus unchanged for other keys and when cols is 0", () => {
    expect(moveSelectionFocus(5, "Enter", grid(10, 2))).toBe(5);
    expect(moveSelectionFocus(5, "ArrowLeft", grid(0, 2))).toBe(5);
  });
});

describe("wide-character and line-step table", () => {
  // cols 10; row 0 has wide chars at columns 0-1 and 2-3; row 1 has one at 0-1.
  const g = grid(10, 4, { 0: [0, 2], 1: [0] });
  it.each([
    { name: "right over a wide character lands after its trailing half", from: 0, key: "ArrowRight", expected: 2 },
    { name: "right from the trailing half lands after the next wide character", from: 2, key: "ArrowRight", expected: 4 },
    { name: "left from after a wide character lands before its leading half", from: 4, key: "ArrowLeft", expected: 2 },
    { name: "left from the leading half lands before the wide character", from: 2, key: "ArrowLeft", expected: 0 },
    { name: "down onto a trailing half shifts left to the leading half", from: 1, key: "ArrowDown", expected: 10 },
    { name: "up onto a trailing half shifts left to the leading half", from: 13, key: "ArrowUp", expected: 2 },
    { name: "up at the first row stays put", from: 4, key: "ArrowUp", expected: 4 },
    { name: "left at the buffer start stays put", from: 0, key: "ArrowLeft", expected: 0 },
  ])("$name ($from -> $expected)", ({ from, key, expected }) => {
    expect(moveSelectionFocus(from, key, g)).toBe(expected);
  });
});

describe("extendKeyboardSelection", () => {
  const g = grid(10, 3);

  it("anchors at the cursor on the first Shift+arrow and extends/shrinks from the anchor", () => {
    let result = extendKeyboardSelection({ key: "ArrowRight", grid: g, cursor: 5 });
    expect(result.keySel).toEqual({ anchor: 5, focus: 6 });
    expect(result.span).toEqual({ start: 5, end: 6 });
    result = extendKeyboardSelection({ key: "ArrowRight", grid: g, cursor: 5, keySel: result.keySel, current: result.span });
    expect(result.span).toEqual({ start: 5, end: 7 });
    result = extendKeyboardSelection({ key: "ArrowLeft", grid: g, cursor: 5, keySel: result.keySel, current: result.span });
    expect(result.span).toEqual({ start: 5, end: 6 });
    result = extendKeyboardSelection({ key: "ArrowLeft", grid: g, cursor: 5, keySel: result.keySel, current: result.span });
    expect(result.span).toEqual({ start: 5, end: 5 });
  });

  it("extends an existing mouse selection from its end and updates anchor when the selection changes", () => {
    const result = extendKeyboardSelection({
      key: "ArrowLeft",
      grid: g,
      cursor: 22,
      current: { start: 0, end: 25 },
    });
    expect(result.keySel).toEqual({ anchor: 0, focus: 24 });
    expect(result.span).toEqual({ start: 0, end: 24 });

    // A mouse selection different from the previous keyboard range re-anchors from the current selection.
    const moved = extendKeyboardSelection({
      key: "ArrowRight",
      grid: g,
      cursor: 22,
      keySel: { anchor: 0, focus: 24 },
      current: { start: 2, end: 5 },
    });
    expect(moved.keySel).toEqual({ anchor: 2, focus: 6 });
    expect(moved.span).toEqual({ start: 2, end: 6 });
  });

  it("selects across buffer lines and skips wide characters horizontally", () => {
    const wide = grid(10, 3, { 0: [0] });
    let result = extendKeyboardSelection({ key: "ArrowDown", grid: wide, cursor: 2 });
    expect(result.span).toEqual({ start: 2, end: 12 });
    result = extendKeyboardSelection({ key: "ArrowUp", grid: wide, cursor: 2, keySel: result.keySel, current: result.span });
    expect(result.span).toEqual({ start: 2, end: 2 });
    result = extendKeyboardSelection({ key: "ArrowLeft", grid: wide, cursor: 2 });
    expect(result.span).toEqual({ start: 0, end: 2 });
  });
});

/** Builds a selection grid from rows of per-cell characters/widths; `wrapped` rows continue the previous row. */
function charGrid(rows: { cells: (string | [string, number])[]; wrapped?: boolean }[], cols: number): SelectionCharGrid {
  const lines = rows.map((row) => {
    const cells: SelectionCell[] = row.cells.map((c) => (typeof c === "string" ? { chars: c, width: 1 } : { chars: c[0], width: c[1] }));
    return {
      isWrapped: row.wrapped ?? false,
      cellAt: (x: number): SelectionCell | undefined => cells[x] ?? { chars: "", width: 1 },
    };
  });
  return { cols, getLine: (y) => lines[y] };
}

describe("selectionCharCount", () => {
  it("counts written cells with width > 0 and adds a break only between non-wrapped lines", () => {
    const g = charGrid(
      [
        { cells: ["a", "b", "c", "", ""] },
        { cells: ["d", "e", "f", "", ""], wrapped: true },
        { cells: ["g", "h", "", "", ""] },
      ],
      5,
    );
    expect(selectionCharCount({ start: { x: 0, y: 0 }, end: { x: 3, y: 0 } }, g)).toBe(3);
    // Wrapped line 1 has no separator before it; line break between row 1 and 2 counts.
    expect(selectionCharCount({ start: { x: 1, y: 0 }, end: { x: 2, y: 2 } }, g)).toBe(2 + 3 + 2 + 1);
    expect(selectionCharCount({ start: { x: 0, y: 1 }, end: { x: 2, y: 2 } }, g)).toBe(3 + 1 + 2);
  });

  it("counts a wide character once (its trailing width-0 cell and blank cells do not count)", () => {
    const g = charGrid([{ cells: [["功", 2], ["", 0], ["能", 2], ["", 0], "!", "", ["", 0]] }], 7);
    expect(selectionCharCount({ start: { x: 0, y: 0 }, end: { x: 5, y: 0 } }, g)).toBe(3);
    // Selecting only a trailing half selects no character.
    expect(selectionCharCount({ start: { x: 1, y: 0 }, end: { x: 2, y: 0 } }, g)).toBe(0);
  });

  it("handles missing lines without counting their cells", () => {
    const g = charGrid([{ cells: ["a"] }], 2);
    expect(selectionCharCount({ start: { x: 0, y: 0 }, end: { x: 1, y: 3 } }, g)).toBe(2); // the existing row counts its cell and the break before the missing next row
  });
});

describe("selectionDelete", () => {
  const cjk = charGrid([{ cells: [["我", 2], ["", 0], ["是", 2], ["", 0], ["你", 2], ["", 0], ["的", 2], ["", 0]] }], 8);

  it("backspaces once per selected character when the cursor sits at the selection end", () => {
    // Cells 4..8 cover the two wide characters 你 and 的.
    expect(selectionDelete({ range: { start: { x: 4, y: 0 }, end: { x: 8, y: 0 } }, cursor: 8, grid: cjk })).toEqual({
      start: 4,
      end: 8,
      count: 2,
      input: "\x7f\x7f",
    });
  });

  it("forward-deletes once per selected character when the cursor sits at the selection start", () => {
    expect(selectionDelete({ range: { start: { x: 4, y: 0 }, end: { x: 8, y: 0 } }, cursor: 4, grid: cjk })).toEqual({
      start: 4,
      end: 8,
      count: 2,
      input: "\x1b[3~\x1b[3~",
    });
  });

  it("leaves selections away from the cursor, empty selections and trailing-half-only selections alone", () => {
    expect(selectionDelete({ range: { start: { x: 4, y: 0 }, end: { x: 8, y: 0 } }, cursor: 20, grid: cjk })).toBeUndefined();
    expect(selectionDelete({ range: { start: { x: 2, y: 0 }, end: { x: 2, y: 0 } }, cursor: 2, grid: cjk })).toBeUndefined();
    expect(selectionDelete({ range: { start: { x: 1, y: 0 }, end: { x: 2, y: 0 } }, cursor: 1, grid: cjk })).toBeUndefined();
  });

  it("deletes across lines with the same character count the selection displays", () => {
    const g = charGrid(
      [
        { cells: ["a", "b", "c"] },
        { cells: ["d", "e", "f"] },
      ],
      3,
    );
    expect(selectionDelete({ range: { start: { x: 1, y: 0 }, end: { x: 2, y: 1 } }, cursor: 5, grid: g })).toEqual({
      start: 1,
      end: 5,
      count: 5, // b, c, line break, d, e
      input: "\x7f\x7f\x7f\x7f\x7f",
    });
  });
});

describe("selection delete table", () => {
  // Row 0: "a", wide 我 (0-1), wide 是 (2-3), "b", "c"; row 1: "d", "e".
  const g = charGrid(
    [
      { cells: ["a", ["我", 2], ["", 0], ["是", 2], ["", 0], "b", "c"] },
      { cells: ["d", "e", "", "", "", "", ""] },
    ],
    7,
  );
  it.each([
    { name: "cursor at end backspaces each selected character once", range: { start: { x: 1, y: 0 }, end: { x: 5, y: 0 } }, cursor: 5, input: "\x7f\x7f", count: 2 },
    { name: "cursor at start forward-deletes each selected character once", range: { start: { x: 1, y: 0 }, end: { x: 5, y: 0 } }, cursor: 1, input: "\x1b[3~\x1b[3~", count: 2 },
    { name: "cross-line selection includes the unwrapped line break", range: { start: { x: 5, y: 0 }, end: { x: 2, y: 1 } }, cursor: 9, input: "\x7f\x7f\x7f\x7f\x7f", count: 5 },
    { name: "selection away from the cursor is left alone", range: { start: { x: 1, y: 0 }, end: { x: 5, y: 0 } }, cursor: 0, input: undefined, count: undefined },
    { name: "trailing-half-only selection deletes nothing", range: { start: { x: 2, y: 0 }, end: { x: 3, y: 0 } }, cursor: 2, input: undefined, count: undefined },
  ])("$name", ({ range, cursor, input, count }) => {
    const result = selectionDelete({ range, cursor, grid: g });
    if (input === undefined) expect(result).toBeUndefined();
    else expect(result).toEqual({ start: range.start.y * 7 + range.start.x, end: range.end.y * 7 + range.end.x, count, input });
  });
});

describe("positionAt", () => {
  it("maps a linear boundary to a cell column and row", () => {
    expect(positionAt(0, 10)).toEqual({ x: 0, y: 0 });
    expect(positionAt(23, 10)).toEqual({ x: 3, y: 2 });
  });
});
