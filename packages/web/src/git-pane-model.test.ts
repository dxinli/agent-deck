// @module-tag user-visible
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { clampHistoryHeight, defaultHistoryHeight, historyHeightAt, HISTORY_HEIGHT_KEY, HISTORY_PAGE, HISTORY_ROWS, loadHistoryHeight, saveHistoryHeight } from "./git-pane-model.ts";

afterEach(() => (vi.restoreAllMocks(), localStorage.clear()));

it("the history column defaults to Current changes plus the latest 6 commits and loads 20 commits per batch", () => {
  expect(HISTORY_ROWS).toBe(6);
  expect(HISTORY_PAGE).toBe(20);
  expect(defaultHistoryHeight(28)).toBe(7 * 28);
  expect(defaultHistoryHeight(44)).toBe(7 * 44);
});

it("clamps history height between two rows and 60% of the viewport, and maps a pointer y to a height", () => {
  expect(clampHistoryHeight(10, 28, 800)).toBe(56);
  expect(clampHistoryHeight(5000, 28, 800)).toBe(480);
  expect(clampHistoryHeight(200, 28, 800)).toBe(200);
  expect(historyHeightAt(280, { top: 100, rowHeight: 28, viewport: 800 })).toBe(180);
  expect(historyHeightAt(20, { top: 100, rowHeight: 28, viewport: 800 })).toBe(56);
});

it("remembers the dragged height per browser and tolerates blocked storage", () => {
  expect(loadHistoryHeight()).toBeUndefined();
  saveHistoryHeight(222);
  expect(localStorage.getItem(HISTORY_HEIGHT_KEY)).toBe("222");
  expect(loadHistoryHeight()).toBe(222);
  saveHistoryHeight(undefined);
  expect(loadHistoryHeight()).toBeUndefined();
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(loadHistoryHeight()).toBeUndefined();
  expect(() => saveHistoryHeight(200)).not.toThrow();
});
