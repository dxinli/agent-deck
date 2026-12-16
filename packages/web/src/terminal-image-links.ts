// `[Image #N]` placeholders in a TUI Session's xterm buffer: the Claude CLI draws pasted images as this text; the web
// view turns it into a hover thumbnail and a click lightbox (the image bytes come from tui.image, not the transcript).

/** One placeholder on a terminal line: the paste number N and the cell columns [start, end) it covers (ASCII, so string indexes equal columns). */
export type TerminalImageLink = { n: number; start: number; end: number };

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