// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { TOUCH_DRAG_THRESHOLD, TOUCH_ROW_PX, createRowStepper, createTouchScroll, type TouchPoint } from "./terminal-touch.ts";

const at = (x: number, y: number, identifier = 1): TouchPoint => ({ identifier, clientX: x, clientY: y });

describe("terminal touch scroll", () => {
  it("turns a vertical drag into wheel deltas in the natural scroll direction", () => {
    const scroll = createTouchScroll();
    scroll.start([at(100, 100)]);
    // A vertical move under the threshold is still a tap (no wheel delta), but it already cancels the browser's pan /
    // pull-to-refresh so the browser's touch slop cannot claim the gesture and reload the page.
    expect(scroll.move([at(100, 100 - TOUCH_DRAG_THRESHOLD + 1)])).toEqual({ dy: 0, prevent: true });
    expect(scroll.end()).toBe(false);
    scroll.start([at(100, 100)]);
    scroll.move([at(100, 100 - TOUCH_DRAG_THRESHOLD + 1)]);
    // Crossing the threshold claims the gesture without jumping the screen.
    expect(scroll.move([at(100, 100 - TOUCH_DRAG_THRESHOLD)])).toEqual({ dy: 0, prevent: true });
    // Finger up (negative finger delta) scrolls toward newer content: positive wheel delta.
    expect(scroll.move([at(100, 60)])).toEqual({ dy: 32, prevent: true });
    // Finger down scrolls back: negative wheel delta.
    expect(scroll.move([at(100, 80)])).toEqual({ dy: -20, prevent: true });
    expect(scroll.end()).toBe(true);
  });

  it("leaves taps, horizontal moves and pinch gestures to the browser", () => {
    const scroll = createTouchScroll();
    scroll.start([at(100, 100)]);
    expect(scroll.end()).toBe(false);
    scroll.start([at(100, 100)]);
    expect(scroll.move([at(100 + TOUCH_DRAG_THRESHOLD, 100)])).toEqual({ dy: 0, prevent: false });
    // The gesture stays ignored even when it later turns vertical.
    expect(scroll.move([at(100 + TOUCH_DRAG_THRESHOLD, 40)])).toEqual({ dy: 0, prevent: false });
    expect(scroll.end()).toBe(false);
    // A second finger cancels the drag (pinch zoom).
    scroll.start([at(100, 100)]);
    expect(scroll.move([at(100, 80)])).toEqual({ dy: 0, prevent: true });
    expect(scroll.move([at(100, 60, 2)])).toEqual({ dy: 0, prevent: false });
    expect(scroll.move([at(100, 40)])).toEqual({ dy: 0, prevent: false });
    expect(scroll.end()).toBe(false);
  });

  it("steps finger travel into one line per terminal row, keeping the remainder and dropping it on reversal", () => {
    const step = createRowStepper();
    expect(step.push(TOUCH_ROW_PX - 1)).toEqual([]);
    expect(step.push(1)).toEqual([1]);
    expect(step.push(TOUCH_ROW_PX * 2 + 3)).toEqual([1, 1]);
    // Reversal drops the 3px remainder, then accumulates toward the other direction.
    expect(step.push(-4)).toEqual([]);
    expect(step.push(-(TOUCH_ROW_PX - 4))).toEqual([-1]);
    step.reset();
    expect(step.push(TOUCH_ROW_PX)).toEqual([1]);
  });

  it("ignores moves for a finger it did not start with, and stops after cancel", () => {
    const scroll = createTouchScroll();
    scroll.start([at(100, 100, 1)]);
    expect(scroll.move([at(100, 80, 2)])).toEqual({ dy: 0, prevent: false });
    expect(scroll.move([at(100, 60, 1)])).toEqual({ dy: 0, prevent: false });
    scroll.start([at(100, 100)]);
    scroll.move([at(100, 80)]);
    scroll.cancel();
    expect(scroll.move([at(100, 60)])).toEqual({ dy: 0, prevent: false });
    expect(scroll.end()).toBe(false);
  });
});
