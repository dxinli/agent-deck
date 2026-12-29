// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { Worktree } from "@agent-deck/protocol";
import { isMissingCwd, originalProjectRoot, resumeDirectoryDefault, resumeDirectoryOptions, resumeProjectCandidates } from "./resume-directory.ts";

const P = "/home/u/web";
const GONE = "/home/u/web/.claude/worktrees/gone";
const WT = "/home/u/web/.claude/worktrees/feat";
const worktrees: Record<string, Worktree[]> = {
  [P]: [
    { path: P, main: true, branch: "main" },
    { path: WT, main: false, branch: "feat/x" },
    { path: GONE, main: false, missing: true },
    { path: "/home/u/web/.claude/worktrees/far", main: false, branch: "far", outsideRoots: true },
  ],
};

describe("resume directory choices", () => {
  it("offers the opened Project and its existing worktrees, excluding Missing worktree and outside-root rows", () => {
    expect(resumeDirectoryOptions([P], worktrees)).toEqual([
      { path: P, label: "web", kind: "project", project: P },
      { path: WT, label: "feat/x", kind: "worktree", project: P },
    ]);
  });

  it.each([
    [GONE, P],
    ["/home/u/api/.claude/worktrees/gone", "/home/u/api"],
    ["/home/u/api/.claude/worktrees/gone/", "/home/u/api"],
    ["/home/u/api/.claude/worktrees/a/gone", undefined],
    ["/home/u/api/.claude/worktrees/..", undefined],
    ["C:\\work\\api\\.claude\\worktrees\\gone", "C:\\work\\api"],
    ["/home/u/elsewhere", undefined],
  ])("derives the original Project root from the Missing worktree row or the .claude/worktrees path (%s)", (cwd, expected) => {
    expect(originalProjectRoot(cwd, worktrees)).toBe(expected);
  });

  it("prefills the original Project root when it is a candidate", () => {
    expect(resumeDirectoryDefault(GONE, [P], worktrees)).toBe(P);
    expect(resumeDirectoryDefault(GONE, ["/home/u/other"], worktrees)).toBeUndefined();
  });

  it("recognizes a Missing-cwd Session under a Missing worktree row or marked on its row", () => {
    expect(isMissingCwd(GONE, worktrees)).toBe(true);
    expect(isMissingCwd(P, worktrees)).toBe(false);
    expect(isMissingCwd(WT, worktrees)).toBe(false);
    expect(isMissingCwd("/home/u/fallback", {}, true)).toBe(true);
  });

  it("excludes display-only fallback Projects of Missing-cwd Sessions from resume candidates", () => {
    expect(resumeProjectCandidates([P, "/home/u/fallback"], [{ cwd: "/home/u/fallback", missing: true }, { cwd: P }])).toEqual([P]);
  });
});
