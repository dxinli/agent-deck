// The TUI Session's attach snapshot: a full-screen TUI (Claude Code) paints with absolute cursor positioning and
// incremental diffs, so replaying raw Live Output from the ring at the browser's size does not reproduce its screen
// (it was written for other sizes and previous states). The daemon asks tmux for the current pane screen
// (`capture-pane -p -e`) and renders it as one self-contained xterm write: private modes the app had enabled (alt
// screen, mouse tracking, bracketed paste, ...), every captured line at its absolute row, the cursor and its
// visibility. Live frames then continue on top of the matching screen state.
import { Buffer } from "node:buffer";

const ESC = 0x1b;
const CSI = 0x5b;
const isParamOrIntermediate = (b: number) => (b >= 0x30 && b <= 0x3f) || (b >= 0x20 && b <= 0x2f);

/** ASCII bytes `from..to` (exclusive) of a CSI sequence as a string; sequence bytes are ASCII by grammar. */
function ascii(data: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let i = from; i < to; i++) s += String.fromCharCode(data[i]!);
  return s;
}

/** Tracks DEC private modes (`CSI ? Pm h` / `CSI ? Pm l`) across chunks of raw pane output, split sequences included. */
export class DecModeTracker {
  private modes = new Set<number>();
  /** An unfinished escape sequence's bytes (from its ESC): at most one short CSI crosses a chunk boundary. */
  private pending = Buffer.alloc(0);

  feed(chunk: string | Uint8Array): void {
    // Work on the raw bytes: every output chunk used to be decoded to a whole latin1 string just to scan for ESC.
    let data: Uint8Array = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (this.pending.length) {
      const merged = new Uint8Array(this.pending.length + data.length);
      merged.set(this.pending, 0);
      merged.set(data, this.pending.length);
      this.pending = Buffer.alloc(0);
      data = merged;
    }
    let i = 0;
    while (i < data.length) {
      // Native search over the typed array: skips printable output without per-byte JS work.
      const esc = data.indexOf(ESC, i);
      if (esc < 0) return;
      if (esc + 1 >= data.length) {
        this.pending = Buffer.from(data.subarray(esc));
        return;
      }
      if (data[esc + 1] !== CSI) {
        i = esc + 1;
        continue;
      }
      let j = esc + 2;
      while (j < data.length && isParamOrIntermediate(data[j]!)) j++;
      if (j >= data.length) {
        this.pending = Buffer.from(data.subarray(esc));
        return;
      }
      const final = data[j]!;
      if (final === 0x68 /* h */ || final === 0x6c /* l */) {
        // Parse the parameter body directly from the bytes: no intermediate string for every CSI in the stream.
        if (data[esc + 2] === 0x3f /* ? */) {
          let at = esc + 3;
          while (at < j) {
            let mode = 0;
            let any = false;
            while (at < j && data[at] !== 0x3b /* ; */) {
              const b = data[at]!;
              if (b < 0x30 || b > 0x39) {
                mode = -1;
                any = false;
                while (at < j && data[at] !== 0x3b) at++;
                break;
              }
              mode = mode * 10 + (b - 0x30);
              any = true;
              at++;
            }
            if (any && mode >= 0) {
              if (final === 0x68) this.modes.add(mode);
              else this.modes.delete(mode);
            }
            at++; // the separator
          }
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