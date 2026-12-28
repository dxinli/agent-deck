// The TUI Session's Live Output ring (C7, ADR-0007): raw pane bytes, not UTF-16 strings, because raw PTY bytes are not
// reliably UTF-8 and a string round-trip would mangle them (the terminal.output wire convention carries base64 for `tui:` ids).
// Trimming cuts where no escape sequence or code point can be split: after a newline, at an ESC start, at a UTF-8 start.
import { Buffer } from "node:buffer";
import { MAX_TUI_FRAME_BYTES, TUI_RING_BUFFER_BYTES } from "@agent-deck/protocol";

// The wire's own caps (the protocol package is the single source): the ring is 1 MiB (ADR-0007), one merged output frame is
// at most 256 KiB before base64 (DESIGN section 8). Re-exported for the daemon's modules and tests.
export { MAX_TUI_FRAME_BYTES, TUI_RING_BUFFER_BYTES };
/** floor(MAX_TUI_FRAME_BYTES * 3 / 4): 3 UTF-8 bytes per base64 char, so a raw frame of this size stays within the wire limit. */
export const MAX_RAW_FRAME_BYTES = Math.floor((MAX_TUI_FRAME_BYTES * 3) / 4);

/** True for a UTF-8 continuation byte (0x80-0xBF): never the first byte of a kept frame. */
const isContinuation = (b: number) => (b & 0xc0) === 0x80;
/** True for a final byte of an escape sequence (0x40-0x7e): a sequence without one is still open. */
const isFinal = (b: number) => b >= 0x40 && b <= 0x7e;

/**
 * The newest `cap` bytes of `buf`, cut at a safe boundary: after the first newline at or after the target, else at the first
 * ESC at or after the target, else at the target; a target inside an escape sequence cuts at that sequence's ESC; a cut that
 * would start with a continuation byte advances to the next code point. Never splits an escape sequence or a code point.
 */
export function safeTrimStart(buf: Buffer, cap: number): Buffer {
  if (buf.length <= cap) return buf;
  const target = buf.length - cap;
  let cut = target;
  const nl = buf.indexOf(0x0a, target);
  if (nl >= 0) cut = nl + 1;
  else {
    const esc = buf.indexOf(0x1b, target);
    if (esc >= 0) cut = esc;
  }
  // The target fell inside an escape sequence (the sequence opened before it has no final byte yet): never start
  // mid-sequence ("[" of a CSI is its parameter introducer, not a final). Starting at the sequence's ESC would keep
  // more than `cap`, which the ring must never do, so the cut moves to the first safe byte after the sequence.
  const lastEsc = buf.lastIndexOf(0x1b, target - 1);
  if (lastEsc >= 0 && !sequenceClosed(buf, lastEsc, target)) cut = Math.max(cut, sequenceEnd(buf, lastEsc));
  // A continuation byte cannot start the kept bytes (a split code point). Cut forward to the next whole code point:
  // moving back to the lead would keep more than `cap` bytes, which the ring must never do.
  if (cut < buf.length && isContinuation(buf[cut]!)) while (cut < buf.length && isContinuation(buf[cut]!)) cut++;
  return buf.subarray(cut);
}

/** True when the escape sequence opened at `esc` has its final byte before `upto`. CSI (ESC [) completes on a final
 * byte after its parameters; other sequences on any final byte after the introducer. */
function sequenceClosed(buf: Buffer, esc: number, upto: number): boolean {
  const intro = buf[esc + 1];
  const from = intro === 0x5b /* [ */ ? esc + 2 : esc + 1;
  for (let i = from; i < upto; i++) if (isFinal(buf[i]!)) return true;
  return false;
}

/** The index just after the escape sequence opened at `esc`'s final byte (the end of the buffer when it never closes). */
function sequenceEnd(buf: Buffer, esc: number): number {
  const intro = buf[esc + 1];
  const from = intro === 0x5b /* [ */ ? esc + 2 : esc + 1;
  for (let i = from; i < buf.length; i++) if (isFinal(buf[i]!)) return i + 1;
  return buf.length;
}

/**
 * `buf` in frames of at most `maxRaw` bytes, each cut at the last safe boundary at or before the limit: after a newline, after
 * the final byte of a closed escape sequence, after an ASCII byte outside a sequence, or at the start of an escape sequence or
 * a multi-byte code point. An input with no boundary below the limit is carried in one frame (never split), so the caller can
 * merge frames up to the limit.
 */
export function splitFrames(buf: Buffer, maxRaw: number): Buffer[] {
  const frames: Buffer[] = [];
  let start = 0;
  while (start < buf.length) {
    const limit = Math.min(buf.length, start + maxRaw);
    let inSeq = false;
    let cut = start; // no boundary in the whole range: the frame carries the rest whole
    for (let i = start; i < limit; i++) {
      const b = buf[i]!;
      if (inSeq) {
        if (isFinal(b)) (inSeq = false), (cut = i + 1);
        continue;
      }
      if (b === 0x1b) (inSeq = true), (cut = i);
      else if (isContinuation(b)) continue; // mid-code-point: the cut is not here
      else if (b >= 0xc0) cut = i; // a multi-byte code point starts whole in the next frame
      else cut = i + 1; // ASCII (a newline among them): the frame may end after it
    }
    frames.push(buf.subarray(start, cut > start ? cut : buf.length));
    start = cut > start ? cut : buf.length;
  }
  return frames;
}

const EMPTY = Buffer.alloc(0);

/**
 * The Live Output ring (DESIGN section 8): bounded at `cap` bytes (default 1 MiB), replayed on every attach.
 * One preallocated circular buffer: appending copies the chunk in place (wrapping at the end) with no per-chunk
 * allocation; the safe-boundary trim happens once, in `snapshot()` on attach.
 */
export class TuiRingBuffer {
  private buf: Buffer | undefined;
  private start = 0;
  private length = 0;
  constructor(readonly cap = 1024 * 1024) {}
  /** Appends `chunk`, keeping the newest `cap` bytes. The bytes are copied: the FIFO reader reuses its buffer. */
  append(chunk: Buffer) {
    const n = chunk.length;
    if (!n) return;
    const cap = this.cap;
    if (!this.buf) this.buf = Buffer.allocUnsafe(cap);
    const buf = this.buf;
    if (n >= cap) {
      chunk.copy(buf, 0, n - cap);
      this.start = 0;
      this.length = cap;
      return;
    }
    const pos = (this.start + this.length) % cap;
    if (this.length + n <= cap) {
      this.length += n;
    } else {
      // The oldest `overflow` bytes are overwritten: advance the head past them.
      this.start = (this.start + this.length + n - cap) % cap;
      this.length = cap;
    }
    const first = Math.min(n, cap - pos);
    chunk.copy(buf, pos, 0, first);
    if (first < n) chunk.copy(buf, 0, first);
  }
  /** The newest `cap` bytes, cut at a safe boundary (never splits an escape sequence or a code point); empty when nothing was captured. */
  snapshot(): Buffer {
    if (!this.buf || this.length === 0) return EMPTY;
    let out: Buffer;
    if (this.start + this.length <= this.cap) out = this.buf.subarray(this.start, this.start + this.length);
    else {
      const tail = this.cap - this.start;
      out = Buffer.allocUnsafe(this.length);
      this.buf.copy(out, 0, this.start);
      this.buf.copy(out, tail, 0, this.length - tail);
    }
    // Copy: the returned snapshot must not be rewritten by later appends to the ring.
    return Buffer.from(safeTrimStart(out, this.cap));
  }
}
