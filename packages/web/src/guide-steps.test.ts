// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { adapt, chaptersOf, STEPS, stepById, stepsFor } from "./guide-steps.ts";

const ctx = { session: false, git: false, narrow: false };

describe("chapter Basics", () => {
  it("has six steps in order, welcome first and the end card last, at every width (a narrow screen swaps the sidebar anchor, it does not drop the step)", () => {
    expect(stepsFor("basics", ctx).map((s) => s.id)).toEqual(["welcome", "project", "new-session", "sidebar", "palette", "basics-end"]);
    expect(stepsFor("basics", { ...ctx, narrow: true })).toHaveLength(6);
  });
  it("shows the end card's Add project action", () => {
    expect(stepById("basics-end")!.action).toEqual({ label: "Add project", run: "openProject" });
  });
});

describe("adapt", () => {
  it("below md the project and sidebar steps point at the sessions menu and read as a tap", () => {
    const project = adapt(stepById("project")!, true);
    expect(project.anchors).toEqual(['[data-testid="open-drawer"]']);
    expect(project.body).toContain("Tap ☰, then **Add project**.");
    const sidebar = adapt(stepById("sidebar")!, true);
    expect(sidebar.anchors).toEqual(['[data-testid="open-drawer"]']);
    expect(sidebar.body).toBe("☰ opens projects and sessions.");
    expect(sidebar.keys).toEqual([]);
  });
  it("wide keeps the steps as written", () => {
    expect(adapt(stepById("sidebar")!, false)).toMatchObject({ anchors: ['[data-command="sidebar.toggle"]'], keys: ["sidebar.toggle"] });
  });
});

describe("step data", () => {
  it("names keys by command id, never in the body", () => {
    for (const s of STEPS) expect(s.body).not.toMatch(/\b(Ctrl|Cmd|Alt|Shift)\b/);
    expect(stepById("palette")!.keys).toEqual(["palette.open"]);
    expect(adapt(stepById("welcome")!, false).keys).toEqual([]);
  });
});

describe("chapter Your session", () => {
  const withSession = { session: true, git: true, narrow: false };
  it("has six steps in a git work tree and outside it (the single Git step needs no git check), ending on the shortcuts step", () => {
    expect(stepsFor("session", withSession).map((s) => s.id)).toEqual(["tabs", "files", "git", "terminal", "replay", "shortcuts"]);
    expect(stepsFor("session", { ...withSession, git: false }).map((s) => s.id)).toEqual(["tabs", "files", "git", "terminal", "replay", "shortcuts"]);
  });
  it("the shortcuts step shows the key of the Keyboard shortcuts dialog and offers a button that opens it", () => {
    expect(stepById("shortcuts")).toMatchObject({ chapter: "session", anchors: [], keys: ["shortcuts.open"], action: { label: "Show all shortcuts", run: "openShortcuts" } });
  });
  it("Basics with a session shown carries on into it without its end card: 11 steps", () => {
    const ids = stepsFor("basics", withSession).map((s) => s.id);
    expect(ids).toHaveLength(11);
    expect(ids).not.toContain("basics-end");
    expect(ids.slice(0, 5)).toEqual(["welcome", "project", "new-session", "sidebar", "palette"]);
    expect(stepsFor("basics", { ...withSession, git: false })).toHaveLength(11);
    expect(chaptersOf(ids)).toEqual(["basics", "session"]);
    expect(chaptersOf(stepsFor("basics", ctx).map((s) => s.id))).toEqual(["basics"]);
  });
  it("the tab strip step points at the tab switcher below md", () => {
    expect(adapt(stepById("tabs")!, true)).toMatchObject({ anchors: ['[data-testid="tab-switcher"]'], keys: [] });
  });
  it("the panel steps fall back to the side panel toggle with its own body", () => {
    for (const id of ["files", "git"]) expect(stepById(id)!.alt).toMatchObject({ anchors: ['[data-command="panel.toggle"]'], body: "Show the side panel to see files and git." });
  });
  it("the terminal step points at the Panes button below lg, and has no side panel alternative (centered)", () => {
    expect(stepById("terminal")!.anchors).toEqual(['[data-command="terminal.toggle"]', '[data-testid="pane-terminal"]', '[data-testid="panes-button"]']);
    expect(adapt(stepById("terminal")!, true).anchors).toEqual(['[data-testid="panes-button"]']);
    expect(stepById("terminal")!.alt).toBeUndefined();
  });
  it("keys: only commands the app has today", () => {
    expect(stepById("tabs")!.keys).toEqual(["tab.next", "tab.close"]);
    expect(stepById("files")!.keys).toEqual(["pane.files"]);
    expect(stepById("git")!.keys).toEqual(["pane.git"]);
    for (const gone of ["changes", "graph", "plan", "tickets", "artifacts"]) expect(stepById(gone), gone).toBeUndefined();
    // No step anchors an old pane command.
    for (const s of STEPS)
      for (const anchor of [...s.anchors, ...(s.alt?.anchors ?? []), ...(s.narrow?.anchors ?? [])])
        expect(anchor).not.toMatch(/\[data-command="pane\.(changes|graph|plan|tickets|artifacts)"\]/);
  });
});
