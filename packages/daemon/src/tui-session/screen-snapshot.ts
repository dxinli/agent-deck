// The TUI Session's attach snapshot: a full-screen TUI (Claude Code) paints with absolute cursor positioning and
// incremental diffs, so replaying raw Live Output from the ring at the browser's size does not reproduce its screen
// (it was written for other sizes and previous states). The daemon asks tmux for the current pane screen
// (`capture-pane -p -e`) and renders it as one self-contained xterm write: private modes the app had enabled (alt
// screen, mouse tracking, bracketed paste, ...), every captured line at its absolute row, the cursor and its
// visibility. Live frames then continue on top of the matching screen state.
import { Buffer } from "node:buffer";

/** Tracks DEC private modes (`CSI ? Pm h` / `CSI ? Pm l`) across chunks of raw pane output, split sequences included. */
export class DecModeTracker {
  private modes = new Set<number>();
  private pending = "";

  feed(chunk: string | Uint8Array): void {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
    const s = this.pending + text;
    this.pending = "";
    let i = 0;
    for (;;) {
      const esc = s.indexOf("\x1b", i);
      if (esc < 0) return;
      if (esc + 1 >= s.length) return void (this.pending = s.slice(esc));
      if (s[esc + 1] !== "[") {
        i = esc + 1;
        continue;
      }
      let j = esc + 2;
      while (j < s.length) {
        const c = s.charCodeAt(j);
        if ((c >= 0x30 && c <= 0x3f) || (c >= 0x20 && c <= 0x2f)) j++;
        else break;
      }
      if (j >= s.length) return void (this.pending = s.slice(esc));
      const final = s[j];
      const body = s.slice(esc + 2, j);
      if ((final === "h" || final === "l") && body.startsWith("?")) {
        for (const part of body.slice(1).split(";")) {
          const mode = Number(part);
          if (!Number.isInteger(mode) || mode < 0) continue;
          if (final === "h") this.modes.add(mode);
          else this.modes.delete(mode);
        }
      }
      i = j + 1;
    }
  }

  enabled(): number[] {
    return [...this.modes].sort((a, b) => a - b);
  }
}

const ALT_MODES = [47, 1047, 1049];

/** The captured screen's lines: tmux separates rows with `\n` and ends the output with one; keep interior blank rows. */
export function captureLines(screen: string): string[] {
  if (!screen) return [];
  const lines = screen.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((l) => l.replace(/\r$/, ""));
}

export type ScreenSnapshot = {
  /** The pane rows from `capture-pane -p -e` (ANSI colours kept, one string per row). */
  screen: string;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  /** The DEC private modes currently enabled by the pane's app; alt-screen aliases are normalised. */
  modes: Iterable<number>;
};

/** A self-contained xterm write reproducing the pane's screen at its current size. */
export function renderScreenSnapshot(o: ScreenSnapshot): string {
  const modes = new Set(o.modes);
  const lines = captureLines(o.screen);
  const alt = modes.has(1049) || modes.has(1047) || modes.has(47);
  let out = "";
  if (alt) out += "\x1b[?1049h";
  // Hidden cursor and no autowrap while painting rows at absolute positions (a row as wide as the pane would wrap).
  out += "\x1b[?25l\x1b[?7l\x1b[2J\x1b[H";
  for (const mode of [...modes].sort((a, b) => a - b)) {
    if (mode === 7 || mode === 25 || ALT_MODES.includes(mode)) continue;
    out += `\x1b[?${mode}h`;
  }
  lines.forEach((line, i) => (out += `\x1b[${i + 1};1H${line}`));
  out += "\x1b[0m\x1b[?7h";
  out += `\x1b[${Math.max(0, o.cursorY) + 1};${Math.max(0, o.cursorX) + 1}H`;
  out += o.cursorVisible ? "\x1b[?25h" : "\x1b[?25l";
  return out;
}