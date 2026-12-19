// @module-tag contract
// CLI capability flags read by the web UI (GH-54): the daemon derives them from each adapter's support table; the UI
// reads the flags and never branches on the CLI name.
import { describe, expect, it } from "vitest";
import { gapReason, gapsOf } from "./cli-capabilities.ts";
import { TEST_CAPABILITIES, TEST_GAP_CAPABILITIES, TEST_GAP_KEYS } from "./test-fixtures.ts";

describe("cli capabilities", () => {
  it("an unknown or missing table reads as everything supported", () => {
    expect(gapReason(undefined, "commitMessage")).toBeUndefined();
    expect(gapsOf(undefined)).toEqual([]);
    expect(gapsOf(TEST_CAPABILITIES)).toEqual([]);
  });

  it("a gapped table reports each unsupported capability with its reason", () => {
    expect(gapReason(TEST_GAP_CAPABILITIES, "imagePaste")).toBe("imagePaste is not supported by this CLI");
    expect(gapReason(TEST_GAP_CAPABILITIES, "create")).toBeUndefined();
    expect(gapsOf(TEST_GAP_CAPABILITIES).map((g) => g.key)).toEqual([...TEST_GAP_KEYS]);
    for (const g of gapsOf(TEST_GAP_CAPABILITIES)) expect(g.reason).toContain(g.key);
  });
});
