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

/** Hard cap on an unfinished escape sequence (ADR-0052 §4): longer fragments are abnormal and dropped. */
export const DEC_MODE_PENDING_MAX_BYTES = 64 * 1024;

/** Tracks DEC private modes (`CSI ? Pm h` / `CSI ? Pm l`) across chunks of raw pane output, split sequences included. */
export class DecModeTracker {
  private modes = new Set<number>();
  /** Incremental parser phase: no raw pending bytes are copied or merged across chunks. */
  private state: "ground" | "esc" | "csi" = "ground";
  /** Bytes consumed by the unfinished escape sequence, capped at `DEC_MODE_PENDING_MAX_BYTES`. */
  private pendingLength = 0;
  private csiFirst = false;
  private csiPrivate = false;
  private params: number[] = [];
  private paramValue = 0;
  private paramHasDigit = false;
  private paramInvalid = false;

  /** Bounded view of the unfinished fragment for diagnostics and tests (the parser stores no raw tail copy). */
  private get pending(): Buffer {
    return Buffer.alloc(this.pendingLength);
  }

  private resetParam(): void {
    this.paramValue = 0;
    this.paramHasDigit = false;
    this.paramInvalid = false;
  }

  private resetCsi(): void {
    this.state = "ground";
    this.pendingLength = 0;
    this.csiFirst = false;
    this.csiPrivate = false;
    this.params = [];
    this.resetParam();
  }

  private finishParam(): void {
    if (this.csiPrivate && !this.paramInvalid && this.paramHasDigit) this.params.push(this.paramValue);
    this.resetParam();
  }

  private endCsi(final: number): void {
    if (this.csiPrivate) this.finishParam();
    if (this.csiPrivate && (final === 0x68 /* h */ || final === 0x6c /* l */)) {
      const add = final === 0x68;
      for (const mode of this.params) {
        if (add) this.modes.add(mode);
        else this.modes.delete(mode);
      }
    }
    this.resetCsi();
  }

  feed(chunk: string | Uint8Array): void {
    // Work on the raw bytes: every output chunk used to be decoded to a whole latin1 string just to scan for ESC.
    const data: Uint8Array = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let i = 0;
    while (i < data.length) {
      if (this.state === "ground") {
        // Native search over the typed array: skips printable output without per-byte JS work.
        const esc = data.indexOf(ESC, i);
        if (esc < 0) return;
        this.state = "esc";
        this.pendingLength = 1;
        i = esc + 1;
        continue;
      }
      const b = data[i]!;
      if (this.state === "esc") {
        if (b === CSI) {
          this.state = "csi";
          this.pendingLength = 2;
          this.csiFirst = true;
          this.csiPrivate = false;
          this.params = [];
          this.resetParam();
          i++;
          continue;
        }
        // Not a CSI: the escape ends here; the byte after ESC may itself begin a new escape.
        if (b === ESC) this.pendingLength = 1;
        else {
          this.state = "ground";
          this.pendingLength = 0;
        }
        i++;
        continue;
      }
      // CSI sequence: parameter/intermediate bytes until a final byte.
      if (isParamOrIntermediate(b)) {
        this.pendingLength++;
        if (this.pendingLength > DEC_MODE_PENDING_MAX_BYTES) {
          // An unfinished fragment past the cap is an abnormal stream: drop it and reset the parser to ground.
          this.resetCsi();
          i++;
          continue;
        }
        if (this.csiFirst) {
          this.csiFirst = false;
          this.csiPrivate = b === 0x3f /* ? */;
          i++;
          continue;
        }
        if (this.csiPrivate) {
          if (b >= 0x30 && b <= 0x39) {
            if (!this.paramInvalid) {
              this.paramValue = this.paramValue * 10 + (b - 0x30);
              this.paramHasDigit = true;
            }
          } else if (b === 0x3b /* ; */) {
            this.finishParam();
          } else this.paramInvalid = true;
        }
        i++;
        continue;
      }
      this.endCsi(b);
      i++;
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