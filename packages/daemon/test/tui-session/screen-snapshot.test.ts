// @module-tag regression
import { describe, expect, it } from "vitest";
import { captureLines, DecModeTracker, renderScreenSnapshot } from "../../src/tui-session/screen-snapshot.ts";

describe("DecModeTracker", () => {
  it("tracks DEC private modes across chunk boundaries and ignores non-private or unknown final bytes", () => {
    const t = new DecModeTracker();
    t.feed("\x1b[?1049h\x1b[?1000;1006h\x1b[>4;2m\x1b[?2004h");
    expect(t.enabled()).toEqual([1000, 1006, 1049, 2004]);
    // A sequence split between chunks still counts; l disables it.
    t.feed("\x1b[?10");
    t.feed("00l\x1b[?25h");
    expect(t.enabled()).toEqual([25, 1006, 1049, 2004]);
    // Non-CSI escapes and OSC payloads do not invent modes.
    t.feed("\x1b]0;title\x07\x1b(B\x1b[31m");
    expect(t.enabled()).toEqual([25, 1006, 1049, 2004]);
  });

  it("feeds raw bytes without mangling the surrounding UTF-8 text", () => {
    const t = new DecModeTracker();
    t.feed(Buffer.from("\x1b[?1004h你好\x1b[?1004l"));
    expect(t.enabled()).toEqual([]);
  });

  it("caps an unfinished escape sequence at 64 KiB, discards it, and keeps parsing normal CSI", () => {
    const t = new DecModeTracker();
    t.feed("\x1b[?1049h");
    expect(t.enabled()).toEqual([1049]);
    t.feed("\x1b[?" + "1".repeat(70 * 1024));
    expect((t as unknown as { pending: { length: number } }).pending.length).toBeLessThanOrEqual(64 * 1024);
    t.feed("1".repeat(1000));
    expect((t as unknown as { pending: { length: number } }).pending.length).toBeLessThanOrEqual(64 * 1024);
    // The discarded fragment does not swallow the next normal sequence.
    t.feed("\x1b[?2004h\x1b[?1049l");
    expect(t.enabled()).toEqual([2004]);
    // A split CSI within the cap still parses.
    t.feed("\x1b[?100");
    t.feed("0h");
    expect(t.enabled()).toEqual([1000, 2004]);
    // A huge unterminated fragment followed by a normal sequence in the same chunk recovers.
    t.feed("\x1b[?" + "0".repeat(70 * 1024) + "\x1b[?1006h");
    expect(t.enabled()).toEqual([1000, 1006, 2004]);
  });
});

describe("renderScreenSnapshot", () => {
  const lines = captureLines("\x1b[31mhello\x1b[0m\n\n❯ hi\n");

  it("keeps interior blank rows and drops only the trailing newline", () => {
    expect(lines).toEqual(["\x1b[31mhello\x1b[0m", "", "❯ hi"]);
    expect(captureLines("")).toEqual([]);
  });

  it("paints the captured screen at absolute rows with the app's modes, cursor and visibility", () => {
    const out = renderScreenSnapshot({
      screen: "\x1b[31mhello\x1b[0m\n\n❯ hi\n",
      cursorX: 4,
      cursorY: 2,
      cursorVisible: true,
      modes: [1049, 1000, 1002, 1003, 1006, 2004, 25, 7],
    });
    // Alternate screen first, then the other private modes (mouse tracking / bracketed paste), no aliases or 7/25.
    expect(out.startsWith("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J\x1b[H\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?2004h")).toBe(true);
    // Each captured row at its own row; a row as wide as the pane cannot wrap onto the next one.
    expect(out).toContain("\x1b[1;1H\x1b[31mhello\x1b[0m\x1b[2;1H\x1b[3;1H❯ hi");
    expect(out).toContain("\x1b[0m\x1b[?7h\x1b[3;5H\x1b[?25h");
    expect(out.match(/\x1b\[\?1049h/g)).toHaveLength(1);
  });

  it("hides the cursor when the pane's cursor flag is off and enters no alternate screen when the app had none", () => {
    const out = renderScreenSnapshot({ screen: "plain\n", cursorX: 0, cursorY: 0, cursorVisible: false, modes: [] });
    expect(out.includes("?1049h")).toBe(false);
    expect(out.endsWith("\x1b[1;1H\x1b[?25l")).toBe(true);
  });
});