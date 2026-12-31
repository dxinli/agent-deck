// @module-tag user-visible
// Project CLI default resolution for the new-session launch block: Project override, else global default, else Claude.
import { describe, expect, it } from "vitest";
import type { Worktree } from "@agent-deck/protocol";
import { defaultCliOf, workflowActionCliOf } from "./project-settings.ts";

const worktrees: Record<string, Worktree[]> = {
  "/p/app": [
    { path: "/p/app", main: true, branch: "main" },
    { path: "/p/app-wt", main: false, branch: "feature" },
  ] as Worktree[],
};

describe("defaultCliOf", () => {
  it("uses the global default when no Project override is set", () => {
    expect(defaultCliOf({ defaultCli: "codex" }, {}, "/p/app", worktrees)).toBe("codex");
    expect(defaultCliOf({}, {}, "/p/app", worktrees)).toBe("claude");
  });

  it("a Project cli override wins over the global default", () => {
    const overrides = { local: { "/p/app": { cli: "codex" } } } as const;
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "claude" }, {}, "/p/app")).toBe("codex");
  });

  it("a Worktree uses its Project's override", () => {
    const overrides = { local: { "/p/app": { cli: "codex" } } } as const;
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "claude" }, {}, "/p/app-wt", worktrees)).toBe("codex");
  });

  it("uses the global default for no cwd or a Side project (a Side override never applies)", () => {
    const overrides = { local: { "/p/app": { cli: "codex" } } } as const;
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "codex" }, {}, undefined)).toBe("codex");
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "codex" }, { "/p/app": "ssh:x" }, "/p/app")).toBe("codex");
  });
});

describe("workflowActionCliOf", () => {
  const workflow = { toTickets: "claude", implementSpec: "pi", implement: "pi" } as const;
  const overrides = { local: { "/p/app": { workflow: { implementSpec: "claude" } } } } as const;

  it("uses each action's default and global workflow override", () => {
    expect(workflowActionCliOf({ workflow }, "to-tickets", {}, "/p/app")).toBe("claude");
    expect(workflowActionCliOf({ workflow }, "implement-spec", {}, "/p/app")).toBe("pi");
    expect(workflowActionCliOf({ workflow }, "implement", {}, "/p/app")).toBe("pi");
    expect(workflowActionCliOf({ workflow: { ...workflow, toTickets: "codex", implement: "claude" } }, "to-tickets", {}, "/p/app")).toBe("codex");
    expect(workflowActionCliOf({ workflow: { ...workflow, implement: "claude" } }, "implement", {}, "/p/app")).toBe("claude");
  });

  it("a Project workflow override wins over the global value, including through a Worktree and only on the local Side", () => {
    const v = { projectOverrides: overrides as never, workflow };
    expect(workflowActionCliOf(v, "implement-spec", {}, "/p/app", worktrees)).toBe("claude");
    expect(workflowActionCliOf(v, "implement-spec", {}, "/p/app-wt", worktrees)).toBe("claude");
    expect(workflowActionCliOf(v, "implement-spec", { "/p/app": "ssh:x" }, "/p/app", worktrees)).toBe("pi");
    expect(workflowActionCliOf(v, "implement-spec", {}, "/other", worktrees)).toBe("pi");
  });

  it("falls back to the action defaults and keeps fixed / follow-session actions unconfigurable", () => {
    expect(workflowActionCliOf({}, "implement-spec", {}, "/p/app")).toBe("pi");
    expect(workflowActionCliOf({}, "to-tickets", {}, "/p/app")).toBe("claude");
    expect(workflowActionCliOf({}, "implement", {}, undefined)).toBe("pi");
    const v = { projectOverrides: overrides as never, workflow: { ...workflow, toTickets: "codex" as const } };
    expect(workflowActionCliOf(v, "grill-with-docs", {}, "/p/app", worktrees)).toBe("claude");
    expect(workflowActionCliOf(v, "to-spec", {}, "/p/app", worktrees)).toBe("session");
  });
});
