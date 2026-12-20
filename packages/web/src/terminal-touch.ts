// Touch scrolling for an xterm view on phones: a vertical one-finger drag over the terminal becomes wheel events,
// the same path a desktop mouse wheel takes (a TUI with mouse tracking scrolls itself; otherwise xterm scrolls its
// scrollback). Horizontal drags and multi-finger gestures are not scrolls (the terminal's touch-action: none keeps
// the browser from panning); a tap still clicks. A vertical move cancels the browser's pan / pull-to-refresh from its
// first pixel (before the scroll threshold) so the browser's touch slop cannot claim the gesture and reload the page.

/** The fields of a Touch this gesture reads. */
export type TouchPoint = { identifier: number; clientX: number; clientY: number };

/** Pixels of finger travel before the gesture is classified as a vertical scroll or a horizontal move. */
export const TOUCH_DRAG_THRESHOLD = 8;

/** Finger travel (CSS px) that is one terminal row: one line-delta wheel event per row keeps a TUI's scroll under the
 *  finger (xterm's pixel mode scales short deltas and accumulates fractions, which made touch scrolling sluggish). */
export const TOUCH_ROW_PX = 18;

/** Finger pixel deltas -> signed line steps (finger up -> +1, toward newer content), carrying the remainder and
 *  dropping it when the direction reverses so a small back-and-forth never snaps. */
export function createRowStepper(rowPx = TOUCH_ROW_PX) {
  let pending = 0;
  return {
    push(dy: number): number[] {
      if (!dy) return [];
      if (pending !== 0 && Math.sign(dy) !== Math.sign(pending)) pending = 0;
      pending += dy;
      const steps: number[] = [];
      while (Math.abs(pending) >= rowPx) {
        const step = Math.sign(pending);
        pending -= step * rowPx;
        steps.push(step);
      }
      return steps;
    },
    reset(): void {
      pending = 0;
    },
  };
}

/** One finger drag mapped to wheel deltas. */
export function createTouchScroll() {
  type Gesture = { id: number; startX: number; startY: number; lastY: number; mode: "pending" | "scroll" | "ignore" };
  let gesture: Gesture | undefined;
  return {
    /** A touch started: one finger starts a possible drag; a second finger cancels it (not a scroll). */
    start(points: readonly TouchPoint[]): void {
      const p = points.length === 1 ? points[0] : undefined;
      gesture = p ? { id: p.identifier, startX: p.clientX, startY: p.clientY, lastY: p.clientY, mode: "pending" } : undefined;
    },
    /** One move: `dy` is the wheel delta (finger up -> positive, scrolling toward newer content) and `prevent` says the
     *  move belongs to the terminal (cancel the browser's pan / pull-to-refresh). */
    move(points: readonly TouchPoint[]): { dy: number; prevent: boolean } {
      if (!gesture) return { dy: 0, prevent: false };
      const p = points.length === 1 ? points[0] : undefined;
      if (!p || p.identifier !== gesture.id) {
        // A second finger (pinch): the gesture is no longer ours.
        gesture = undefined;
        return { dy: 0, prevent: false };
      }
      if (gesture.mode === "pending") {
        const dx = p.clientX - gesture.startX;
        const dy = p.clientY - gesture.startY;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < TOUCH_DRAG_THRESHOLD) {
          // Still a tap (no wheel delta, the finger may lift and click), but a vertical move already cancels the
          // browser's pan / pull-to-refresh: waiting for the threshold lets the browser's touch slop claim the drag.
          return { dy: 0, prevent: Math.abs(dy) >= Math.abs(dx) && dy !== 0 };
        }
        if (Math.abs(dy) < Math.abs(dx)) {
          gesture.mode = "ignore";
          return { dy: 0, prevent: false };
        }
        gesture.mode = "scroll";
        gesture.lastY = p.clientY;
        return { dy: 0, prevent: true };
      }
      if (gesture.mode === "ignore") return { dy: 0, prevent: false };
      const fingerDy = p.clientY - gesture.lastY;
      gesture.lastY = p.clientY;
      return { dy: -fingerDy, prevent: true };
    },
    /** The tracked finger lifted: true when this was a scroll drag (suppress the click/tap that would focus the terminal). */
    end(): boolean {
      const scrolling = gesture?.mode === "scroll";
      gesture = undefined;
      return scrolling;
    },
    cancel(): void {
      gesture = undefined;
    },
  };
}
