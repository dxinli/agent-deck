// @module-tag user-visible
// Project CLI default resolution for the new-session launch block: Project override, else global default, else Claude.
import { describe, expect, it } from "vitest";
import type { Worktree } from "@agent-deck/protocol";
import { defaultCliOf } from "./project-settings.ts";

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

  it("uses the global default without a cwd and a Side project's own override on that Side", () => {
    const overrides = { local: { "/p/app": { cli: "codex" } }, "ssh:x": { "/p/app": { cli: "claude" } } } as const;
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "codex" }, {}, undefined)).toBe("codex");
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "codex" }, { "/p/app": "ssh:x" }, "/p/app")).toBe("claude");
    // No override on the other Side: the global default stays.
    expect(defaultCliOf({ projectOverrides: overrides as never, defaultCli: "codex" }, { "/p/app": "docker:dev" }, "/p/app")).toBe("codex");
  });
});
