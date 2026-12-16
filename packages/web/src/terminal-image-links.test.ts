// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { imageLinkAt, imageLinksOnLine } from "./terminal-image-links.ts";

describe("terminal image placeholders", () => {
  it("finds every [Image #N] on a line, with its cell columns", () => {
    expect(imageLinksOnLine("❯ 1. [Image #1] fix [Image #12]")).toEqual([
      { n: 1, start: 5, end: 15 },
      { n: 12, start: 20, end: 31 },
    ]);
    expect(imageLinksOnLine("[Image #1] too far apart")).toEqual([{ n: 1, start: 0, end: 10 }]);
    expect(imageLinksOnLine("[Image #1] [Image #2]")).toHaveLength(2);
  });

  it("ignores malformed and zero placeholders", () => {
    expect(imageLinksOnLine("[Image #0]")).toEqual([]);
    expect(imageLinksOnLine("[image #1] [Image 1] Image #1")).toEqual([]);
    expect(imageLinksOnLine("")).toEqual([]);
  });

  it("hits only the cells of the placeholder", () => {
    const line = "x [Image #4] y";
    expect(imageLinkAt(line, 0)).toBeUndefined();
    expect(imageLinkAt(line, 1)).toBeUndefined();
    expect(imageLinkAt(line, 2)).toMatchObject({ n: 4, start: 2, end: 12 });
    expect(imageLinkAt(line, 11)).toMatchObject({ n: 4 }); // the closing bracket is the last covered column
    expect(imageLinkAt(line, 12)).toBeUndefined();
    expect(imageLinkAt(line, 999)).toBeUndefined();
  });
});