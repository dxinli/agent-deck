// Keyboard extended selection and delete-selection arithmetic inside an xterm buffer (GH-710): Shift+arrow extends a
// selection from the cursor or an existing selection, across wide (CJK/emoji) characters and buffer lines; Backspace /
// Delete over a selection removes every selected character as input edits rather than one cell next to the cursor.

/** A cell coordinate in the terminal buffer. */
export type CellPosition = { x: number; y: number };

/** A selection in cell coordinates: `start` is the first selected cell boundary and `end` the exclusive end. */
export type SelectionCells = { start: CellPosition; end: CellPosition };

/** A linear cell boundary: `y * cols + x` (x 0..cols-1), the positions keyboard selection moves between. */
export type LinearSelection = { anchor: number; focus: number };

/** A linear selection span [start, end). */
export type SelectionSpan = { start: number; end: number };

/** The buffer geometry and cell widths needed to move a keyboard selection. */
export type SelectionGrid = {
  cols: number;
  /** Buffer line count (at least 1 when non-empty). */
  lines: number;
  /** Width of the cell at (x, y): 2 for a wide character, 0 for its trailing cell, 1 otherwise. */
  cellWidthAt(x: number, y: number): number;
};

/** One selection cell: the characters it shows and its column width. */
export type SelectionCell = { chars: string; width: number };

/** One buffer line as the selection character counter sees it. */
export type SelectionLine = {
  /** Whether this line continues a wrapped previous line (no line break is counted between them). */
  isWrapped?: boolean;
  cellAt(x: number): SelectionCell | undefined;
};

/** The buffer lines needed to count selected characters and map them to delete keys. */
export type SelectionCharGrid = {
  cols: number;
  getLine(y: number): SelectionLine | undefined;
};

export type ExtendKeyboardSelectionInput = {
  key: string;
  grid: SelectionGrid;
  /** Current terminal selection span (linear), from xterm or a mouse selection. */
  current?: SelectionSpan;
  /** The terminal cursor as a linear boundary. */
  cursor: number;
  /** The keyboard selection from the previous Shift+arrow, if any. */
  keySel?: LinearSelection;
};

export type ExtendKeyboardSelectionResult = {
  keySel: LinearSelection;
  /** The resulting selection span; equal start and end means no selection. */
  span: SelectionSpan;
};

export type DeleteSelectionResult = {
  /** Linear selection interval deleted [start, end). */
  start: number;
  end: number;
  /** Number of characters (not cells) deleted. */
  count: number;
  /** Delete key sequence to send to the PTY: Backspace at the selection end, forward Delete at its start. */
  input: string;
};

/** Maps a linear cell boundary to its cell column and row. */
export function positionAt(pos: number, cols: number): CellPosition {
  return { x: pos % cols, y: Math.floor(pos / cols) };
}

/** The ordered span [start, end) of an anchor/focus pair. */
export function selectionSpanOf(sel: LinearSelection): SelectionSpan {
  return { start: Math.min(sel.anchor, sel.focus), end: Math.max(sel.anchor, sel.focus) };
}

/** Converts a cell-coordinate selection to its linear cell boundary span. */
export function linearSelectionOf(range: SelectionCells, cols: number): SelectionSpan {
  return { start: range.start.y * cols + range.start.x, end: range.end.y * cols + range.end.x };
}

/**
 * Moves the moving end of a keyboard selection one key step. Horizontal movement lands on character boundaries,
 * stepping over the trailing half of a wide character; vertical movement keeps the column and lands on the leading
 * half when the target cell is a wide character's trailing half.
 */
export function moveSelectionFocus(focus: number, key: string, grid: SelectionGrid): number {
  const { cols, lines } = grid;
  if (!cols) return focus;
  const max = Math.max(1, lines) * cols;
  const clamp = (n: number) => Math.max(0, Math.min(max, n));
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const dir = key === "ArrowLeft" ? -1 : 1;
    let p = clamp(focus + dir);
    if (p !== focus && p % cols !== 0) {
      const { x, y } = positionAt(p, cols);
      if (grid.cellWidthAt(x, y) === 0) p = clamp(p + dir);
    }
    return p;
  }
  if (key !== "ArrowUp" && key !== "ArrowDown") return focus;
  const line = positionAt(focus, cols);
  const nextY = Math.max(0, Math.min(Math.max(1, lines) - 1, line.y + (key === "ArrowUp" ? -1 : 1)));
  let x = line.x;
  if (x > 0 && x < cols && grid.cellWidthAt(x, nextY) === 0) x -= 1;
  return nextY * cols + x;
}

/**
 * Resolves one Shift+arrow step: keeps the existing keyboard anchor while the terminal selection still equals it
 * (so extending and then shrinking reverses the same range), otherwise anchors at the current selection (extending
 * from its end) or at the cursor when there is no selection.
 */
export function extendKeyboardSelection(input: ExtendKeyboardSelectionInput): ExtendKeyboardSelectionResult {
  const { grid, current } = input;
  let sel = input.keySel;
  const keyRange = sel ? selectionSpanOf(sel) : undefined;
  const matches = !!sel && (current ? keyRange!.start === current.start && keyRange!.end === current.end : sel.anchor === sel.focus);
  if (!sel || !matches) {
    if (current) sel = { anchor: current.start, focus: current.end };
    else sel = { anchor: input.cursor, focus: input.cursor };
  }
  const next: LinearSelection = { anchor: sel.anchor, focus: moveSelectionFocus(sel.focus, input.key, grid) };
  return { keySel: next, span: selectionSpanOf(next) };
}

/**
 * Number of selected characters: each written cell of width > 0 (a wide character has one; its trailing cell and
 * blank unwritten cells do not), plus a line break between selected lines that are not wrapped.
 */
export function selectionCharCount(range: SelectionCells, grid: SelectionCharGrid): number {
  const { cols } = grid;
  let n = 0;
  for (let y = range.start.y; y <= range.end.y; y++) {
    const line = grid.getLine(y);
    if (!line) continue;
    const from = y === range.start.y ? range.start.x : 0;
    const to = y === range.end.y ? range.end.x : cols;
    for (let x = from; x < to; x++) {
      const cell = line.cellAt(x);
      if (cell && cell.width > 0 && cell.chars) n++;
    }
    if (y < range.end.y && !grid.getLine(y + 1)?.isWrapped) n++;
  }
  return n;
}

/**
 * The delete input for a selection when the terminal cursor sits at one of its ends: Backspace repeated once per
 * selected character when the cursor is at the end (right-to-left selection), forward Delete when at its start.
 * Returns undefined when the selection is away from the cursor or has no characters (both sides of a wide character's
 * trailing cell alone), so the key stays the terminal's normal edit key.
 */
export function selectionDelete(input: { range: SelectionCells; cursor: number; grid: SelectionCharGrid }): DeleteSelectionResult | undefined {
  const { range, cursor, grid } = input;
  const { cols } = grid;
  if (!cols) return undefined;
  const { start, end } = linearSelectionOf(range, cols);
  if (cursor !== start && cursor !== end) return undefined;
  const count = selectionCharCount(range, grid);
  if (!count) return undefined;
  return { start, end, count, input: (cursor === end ? "\x7f" : "\x1b[3~").repeat(count) };
}
