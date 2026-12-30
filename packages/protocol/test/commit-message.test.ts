// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { commitMessageFormatRule, isCommitMessageFormat, validateCommitMessage } from "../src/commit-message.ts";

describe("commit message format", () => {
  it("off accepts any non-empty message", () => {
    expect(validateCommitMessage("off", "anything goes")).toEqual({ ok: true });
    expect(isCommitMessageFormat("off")).toBe(true);
    expect(isCommitMessageFormat("conventional")).toBe(true);
    expect(isCommitMessageFormat("other")).toBe(false);
    expect(commitMessageFormatRule("off")).toBe("");
  });

  it("conventional accepts scopes, breaking marks, Chinese and English summaries, long subjects and git merge messages", () => {
    for (const message of [
      "feat: add commit footer",
      "fix(ui): 修复登录",
      "chore(arch)!: drop old layout\n\nbody line",
      "docs(layout_spec): trim docs",
      `feat: ${"a".repeat(90)}`,
      "Merge branch 'main' into feature",
      "Merge pull request #12 from alice/feat",
    ]) expect(validateCommitMessage("conventional", message), message).toEqual({ ok: true });
    expect(commitMessageFormatRule("conventional")).toContain("Conventional Commits");
    expect(commitMessageFormatRule("conventional")).toContain("Chinese or English");
  });

  it("conventional rejects unsupported types and malformed headers", () => {
    for (const message of ["fix bug", "doc(layout): x", "chore(arch) missing colon", "feat(scope): ", "feat(): x", "merge: old style", "feat/bad"]) {
      const check = validateCommitMessage("conventional", message);
      expect(check.ok, message).toBe(false);
      if (!check.ok) expect(check.reason).toContain("Conventional Commits");
    }
  });
});
