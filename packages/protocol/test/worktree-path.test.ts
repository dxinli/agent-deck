// @module-tag contract
import { describe, expect, it } from "vitest";
import { parseWorktreePath } from "../src/worktree-path.ts";

// The shared `.claude/worktrees/<name>` convention (ADR-0040): daemon Missing worktree attribution and web
// resume-directory defaults parse the same path rule.
describe("parseWorktreePath", () => {
  it.each([
    ["/home/u/web/.claude/worktrees/gone", { project: "/home/u/web", name: "gone" }],
    ["/home/u/web/.claude/worktrees/gone/", { project: "/home/u/web", name: "gone" }],
    ["/home/u/web/.claude/worktrees/a/b/.claude/worktrees/nested", { project: "/home/u/web/.claude/worktrees/a/b", name: "nested" }],
    ["C:\\work\\web\\.claude\\worktrees\\gone", { project: "C:\\work\\web", name: "gone" }],
    ["C:/work/web/.claude/worktrees/gone", { project: "C:/work/web", name: "gone" }],
  ])("parses %s", (path, expected) => {
    expect(parseWorktreePath(path)).toEqual(expected);
  });

  it.each([
    "/home/u/web/.claude/worktrees",
    "/home/u/web/.claude/worktrees/",
    "/home/u/web/.claude/worktrees/a/b",
    "/home/u/web/.claude/worktrees/.",
    "/home/u/web/.claude/worktrees/..",
    "/home/u/web/my-worktrees/gone",
    "/home/u/web/gone",
  ])("rejects %s", (path) => {
    expect(parseWorktreePath(path)).toBeUndefined();
  });
});
