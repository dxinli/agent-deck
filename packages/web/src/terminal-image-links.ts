// `[Image #N]` placeholders in a TUI Session's xterm buffer: the Claude CLI draws pasted images as this text; the web
// view turns it into a hover thumbnail and a click lightbox (the image bytes come from tui.image, not the transcript).

/** One placeholder on a terminal line: the paste number N and the cell columns [start, end) it covers (ASCII, so string indexes equal columns). */
export type TerminalImageLink = { n: number; start: number; end: number };

/** One xterm buffer cell: the characters it shows and its column width (2 for a wide character, 0 for its trailing half). */
export type TerminalCell = { chars: string; width: number };

/**
 * A line's cells as text one character per cell column: single-column printable ASCII stays, an empty cell is a blank
 * (xterm paints it as one; the CLI writes `[Image`, skips a cell and writes `#N]`, so that gap is empty, not a space),
 * and wide or other characters become a filler. Scanning this line with `imageLinksOnLine` gives cell columns even after
 * CJK/emoji text.
 */
export function imageLineFromCells(cells: readonly TerminalCell[]): string {
  const out = Array<string>(cells.length).fill("\0");
  cells.forEach((cell, x) => {
    if (cell.width !== 1) return;
    if (cell.chars === "") out[x] = " ";
    else if (cell.chars.length === 1 && cell.chars.charCodeAt(0) < 0x80) out[x] = cell.chars;
  });
  return out.join("");
}

const PLACEHOLDER = /\[Image #(\d+)\]/g;

/** Every `[Image #N]` placeholder on one terminal line, left to right. N is a positive integer. */
export function imageLinksOnLine(line: string): TerminalImageLink[] {
  const out: TerminalImageLink[] = [];
  for (const m of line.matchAll(PLACEHOLDER)) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > 0) out.push({ n, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** The placeholder covering column `col` of one terminal line, if any. */
export function imageLinkAt(line: string, col: number): TerminalImageLink | undefined {
  return imageLinksOnLine(line).find((l) => col >= l.start && col < l.end);
}
/** Fast row prefilter: a marker's cells are printable ASCII, so a row whose translated text has no `[Image #` cannot hold one. */
export const IMAGE_MARKER = "[Image #";
export function lineMayHaveImage(text: string): boolean {
  return text.includes(IMAGE_MARKER);
}

/** One terminal row's cells read by column; undefined is treated as an empty single-column cell. */
export function imageLineFromCellReader(cols: number, cellAt: (x: number) => TerminalCell | undefined): string | undefined {
  const cells: TerminalCell[] = [];
  let hasChars = false;
  for (let x = 0; x < cols; x++) {
    const cell = cellAt(x);
    const chars = cell?.chars ?? "";
    if (chars) hasChars = true;
    cells.push({ chars, width: cell?.width ?? 1 });
  }
  return hasChars ? imageLineFromCells(cells) : undefined;
}

/** One placeholder found on a buffer row. */
export type ImageRowLink = { y: number; link: TerminalImageLink };

/**
 * Every placeholder in the given buffer rows, in row then column order. `lineAt` returns the cell-column line of a
 * row that may hold a marker (the caller applies its fast text prefilter) and undefined for a skipped row.
 */
export function imageLinksInRows(rows: Iterable<number>, lineAt: (y: number) => string | undefined): ImageRowLink[] {
  const out: ImageRowLink[] = [];
  for (const y of rows) {
    const line = lineAt(y);
    if (line === undefined) continue;
    for (const link of imageLinksOnLine(line)) out.push({ y, link });
  }
  return out;
}

/**
 * 0-based occurrence of `link` on row `y` among `[Image #N]` markers of the same number in rows 0..y, in line order:
 * Codex resets marker numbers per prompt, so turn order disambiguates reused numbers. `lineAt` returns undefined for
 * rows without a marker.
 */
export function markerOccurrence(y: number, link: TerminalImageLink, lineAt: (row: number) => string | undefined): number {
  let occurrence = 0;
  for (let row = 0; row <= y; row++) {
    const line = lineAt(row);
    if (line === undefined) continue;
    for (const other of imageLinksOnLine(line)) {
      if (other.n !== link.n) continue;
      if (row === y && other.start === link.start && other.end === link.end) return occurrence;
      occurrence++;
    }
  }
  return occurrence;
}
