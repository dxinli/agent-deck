// @module-tag contract
import { describe, expect, it } from "vitest";
import { HANDOFF_COMPACT_PROMPT, handoffSourcePrompt, handoffTargetPrompt } from "../src/handoff.ts";

describe("handoff prompts", () => {
  it("builds a skill-prefixed source prompt with optional focus and the exact path, and a plain target prompt", () => {
    const file = "/home/alice/proj/.scratch/handoff/handoff-20270102-120000-abcd-efgh.md";
    expect(handoffSourcePrompt({ skillPrefix: "/skill:", filePath: file, focus: "run prototype" })).toBe(
      `/skill:handoff run prototype — Save the handoff document to exactly this absolute path: ${file} (create parent folders if needed; do not use $TMPDIR or any other directory; overwrite that file if it exists).`,
    );
    expect(handoffSourcePrompt({ skillPrefix: "/", filePath: file }).startsWith(`/handoff Save the handoff document`)).toBe(true);
    expect(handoffTargetPrompt(file, "QA")).toBe(`Read the handoff document at ${file} and continue the work described in it. Focus: QA`);
    expect(handoffTargetPrompt(file)).toBe(`Read the handoff document at ${file} and continue the work described in it.`);
    expect(HANDOFF_COMPACT_PROMPT.startsWith("/compact ")).toBe(true);
  });
});
