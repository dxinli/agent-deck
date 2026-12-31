// @module-tag contract
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_ACTIONS,
  WORKFLOW_ACTION_IDS,
  WORKFLOW_DEFAULT_CLIS,
  availableWorkflowActions,
  deriveWorkflowRunStatus,
  formatWorkflowRef,
  grillSlug,
  grillingArtifactPath,
  grillingPrompt,
  grillingPublishPrompt,
  isWorkflowRunActive,
  newWorkflowItems,
  newWorkflowSpecs,
  newWorkflowTickets,
  normaliseWorkflowMeta,
  pickNewestWorkflowSpec,
  skillInvocation,
  workflowActionPrompt,
  workflowCliFieldOf,
  workflowSessionName,
  type WorkflowRunMeta,
} from "../src/workflow.ts";

describe("workflow action catalog and prompts", () => {
  it("declares the built-in mattpocock actions with their target, default CLI and expected artifact", () => {
    expect([...WORKFLOW_ACTION_IDS]).toEqual(["grill-with-docs", "to-spec", "to-tickets", "implement-spec", "implement"]);
    expect(WORKFLOW_ACTIONS["grill-with-docs"]).toMatchObject({ target: "none", cli: "claude", expectedArtifact: "none" });
    expect(WORKFLOW_ACTIONS["to-spec"]).toMatchObject({ target: "grilling", cli: "session", expectedArtifact: "new-spec" });
    expect(WORKFLOW_ACTIONS["to-tickets"]).toMatchObject({ target: "spec", cli: "claude", expectedArtifact: "new-ticket" });
    expect(WORKFLOW_ACTIONS["implement-spec"]).toMatchObject({ target: "spec", cli: "pi", expectedArtifact: "none" });
    expect(WORKFLOW_ACTIONS.implement).toMatchObject({ target: "ticket", cli: "pi", expectedArtifact: "none" });
  });

  it("maps only the configurable actions to workflow CLI settings fields and keeps per-action defaults", () => {
    expect(workflowCliFieldOf("to-tickets")).toBe("toTickets");
    expect(workflowCliFieldOf("implement-spec")).toBe("implementSpec");
    expect(workflowCliFieldOf("implement")).toBe("implement");
    expect(workflowCliFieldOf("grill-with-docs")).toBeUndefined();
    expect(workflowCliFieldOf("to-spec")).toBeUndefined();
    expect(WORKFLOW_DEFAULT_CLIS).toEqual({ toTickets: "claude", implementSpec: "pi", implement: "pi" });
  });

  it("uses each CLI's own skill invocation syntax", () => {
    expect(skillInvocation("claude", "to-tickets", "#125")).toBe("/to-tickets #125");
    expect(skillInvocation("pi", "implement", "#126")).toBe("/skill:implement #126");
    expect(skillInvocation("codex", "to-tickets", "#125")).toBe("$to-tickets #125");
    expect(skillInvocation("claude", "to-spec")).toBe("/to-spec");
  });

  it("formats GitHub and local target references and builds to-tickets prompts", () => {
    expect(formatWorkflowRef({ source: "github", id: "125" })).toBe("#125");
    expect(formatWorkflowRef({ source: "local", path: ".scratch\\login\\spec.md" })).toBe(".scratch/login/spec.md");
    expect(workflowActionPrompt("to-tickets", "claude", { source: "github", id: "125" })).toBe("/to-tickets #125");
    expect(workflowActionPrompt("to-tickets", "claude", { source: "local", path: ".scratch/login-flow/spec.md" })).toBe("/to-tickets .scratch/login-flow/spec.md");
    expect(workflowActionPrompt("to-tickets", "pi", { source: "github", id: "125" })).toBe("/skill:to-tickets #125");
    expect(workflowActionPrompt("to-spec", "claude")).toBe("/to-spec");
    expect(workflowActionPrompt("implement", "pi", { source: "github", id: "126" })).toBe("/skill:implement #126");
  });

  it("names created Sessions after the action and target", () => {
    expect(workflowSessionName("to-tickets", { source: "github", id: "125" })).toBe("to-tickets #125");
    expect(workflowSessionName("to-tickets", { source: "local", path: ".scratch/login-flow/spec.md" })).toBe("to-tickets login-flow");
    expect(workflowSessionName("implement-spec", { source: "github", id: "125" })).toBe("implement-spec #125");
    expect(workflowSessionName("implement", { source: "github", id: "126" })).toBe("implement #126");
    expect(workflowSessionName("implement", { source: "local", path: ".scratch/login-flow/issues/02-add-form.md" })).toBe("implement login-flow/02");
  });

  it("generates kebab-case Grilling slugs and falls back to grill-YYYYMMDD for empty or non-ASCII topics", () => {
    expect(grillSlug("Login Flow")).toBe("login-flow");
    expect(grillSlug("  Multi   word!! topic ")).toBe("multi-word-topic");
    expect(grillSlug("API/v2 & UI")).toBe("api-v2-ui");
    expect(grillSlug("Login__Flow")).toBe("login-flow");
    expect(grillSlug("登录流程", new Date(2026, 11, 31))).toBe("grill-20261231");
    expect(grillSlug("Café", new Date(2026, 0, 2))).toBe("grill-20260102");
    expect(grillSlug("", new Date(2026, 0, 2))).toBe("grill-20260102");
    expect(grillSlug("!!!", new Date(2026, 0, 2))).toBe("grill-20260102");
  });

  it("builds the Grilling initial prompt and the fixed publish-notes prompt", () => {
    expect(grillingArtifactPath("login-flow")).toBe(".scratch/login-flow/grilling.html");
    const initial = grillingPrompt("Login Flow", "login-flow");
    expect(initial.startsWith("/grill-with-docs Login Flow")).toBe(true);
    expect(initial).toContain("feature slug: login-flow");
    expect(initial).toContain(".scratch/login-flow/grilling.html");
    expect(initial).not.toContain("\n");
    const publish = grillingPublishPrompt("login-flow");
    expect(publish).toContain(".scratch/login-flow/grilling.html");
    expect(publish).toContain("Updated");
    expect(publish).toContain("ADR");
    expect(publish).toContain("CONTEXT");
    expect(publish.toLowerCase()).toContain("diff");
    expect(publish.toLowerCase()).toContain("overwrite");
    expect(publish.toLowerCase()).toContain("self-contained");
    expect(publish).not.toContain("\n");
  });
});

describe("workflow availability matrix", () => {
  const all = [...WORKFLOW_ACTION_IDS];
  const ids = (target: Parameters<typeof availableWorkflowActions>[0], supported?: readonly (typeof all)[number][]) =>
    availableWorkflowActions(target, supported ?? all).map((a) => a.id);

  it("offers to-tickets on an open Spec without linked Tickets and implement-spec when Tickets exist", () => {
    expect(ids({ kind: "spec", open: true })).toEqual(["to-tickets"]);
    expect(ids({ kind: "spec", open: true, hasTickets: false })).toEqual(["to-tickets"]);
    expect(ids({ kind: "spec", open: true, hasTickets: true })).toEqual(["implement-spec"]);
  });

  it("offers nothing on closed items, wayfinder maps and grilling/other targets", () => {
    expect(ids({ kind: "spec", open: false })).toEqual([]);
    expect(ids({ kind: "spec", open: true, map: true })).toEqual([]);
    expect(ids({ kind: "spec", open: true, hasTickets: false, map: true })).toEqual([]);
    expect(ids({ kind: "ticket", open: false })).toEqual([]);
    expect(ids({ kind: "grilling" })).toEqual([]);
    expect(ids({ kind: "none" })).toEqual([]);
  });

  it("offers implement on open Tickets; the default supported list exposes to-tickets, implement-spec and implement", () => {
    expect(ids({ kind: "ticket", open: true })).toEqual(["implement"]);
    expect(availableWorkflowActions({ kind: "spec", open: true }).map((a) => a.id)).toEqual(["to-tickets"]);
    expect(availableWorkflowActions({ kind: "spec", open: true, hasTickets: true }).map((a) => a.id)).toEqual(["implement-spec"]);
    expect(availableWorkflowActions({ kind: "ticket", open: true }).map((a) => a.id)).toEqual(["implement"]);
    // Grilling actions belong to a later slice and stay unavailable here.
    expect(availableWorkflowActions({ kind: "none" }).map((a) => a.id)).toEqual([]);
  });
});

describe("workflow run status and baselines", () => {
  it("derives complete, exited, waiting and running from the Session state and artifact presence", () => {
    expect(deriveWorkflowRunStatus({ expected: "new-ticket", artifactFound: true, sessionState: "idle" })).toBe("complete");
    expect(deriveWorkflowRunStatus({ expected: "new-ticket", artifactFound: true, sessionState: "exited" })).toBe("complete");
    expect(deriveWorkflowRunStatus({ expected: "new-ticket", artifactFound: false, sessionState: "exited" })).toBe("exited");
    expect(deriveWorkflowRunStatus({ expected: "new-ticket", artifactFound: false, sessionState: "needs_input" })).toBe("waiting");
    expect(deriveWorkflowRunStatus({ expected: "new-ticket", artifactFound: false, sessionState: "idle" })).toBe("waiting");
    expect(deriveWorkflowRunStatus({ expected: "new-ticket", artifactFound: false, sessionState: "running" })).toBe("running");
    // Actions without an expected artifact follow the Session state only.
    expect(deriveWorkflowRunStatus({ expected: "none", artifactFound: true, sessionState: "running" })).toBe("running");
    expect(deriveWorkflowRunStatus({ expected: "none", artifactFound: false, sessionState: "idle" })).toBe("waiting");
    expect(deriveWorkflowRunStatus({ expected: "none", artifactFound: false, sessionState: "exited" })).toBe("exited");
  });

  it("considers a run active until its Session exits or its expected artifact appears", () => {
    expect(isWorkflowRunActive({ expected: "new-ticket", artifactFound: false, sessionState: "running" })).toBe(true);
    expect(isWorkflowRunActive({ expected: "new-ticket", artifactFound: false, sessionState: "waiting" as never })).toBe(true);
    expect(isWorkflowRunActive({ expected: "new-ticket", artifactFound: false, sessionState: "exited" })).toBe(false);
    expect(isWorkflowRunActive({ expected: "new-ticket", artifactFound: true, sessionState: "running" })).toBe(false);
    expect(isWorkflowRunActive({ expected: "none", artifactFound: false, sessionState: "running" })).toBe(true);
    expect(isWorkflowRunActive({ expected: "none", artifactFound: false, sessionState: "exited" })).toBe(false);
  });

  it("finds new items relative to the launch baseline", () => {
    expect(newWorkflowItems(["login-flow/01"], ["login-flow/01", "login-flow/02"])).toEqual(["login-flow/02"]);
    expect(newWorkflowItems(undefined, ["a"])).toEqual(["a"]);
    expect(newWorkflowItems(["a"], ["a"])).toEqual([]);
  });

  it("finds new Specs beyond the baseline, excluding wayfinder maps and GitHub items when the baseline was partial", () => {
    const specs = [
      { key: "scratch:login", source: "scratch" as const, slug: "login", mtime: 10 },
      { key: "scratch:newer", source: "scratch" as const, slug: "newer", mtime: 20 },
      { key: "github:20", source: "github" as const, id: "20", map: true },
      { key: "github:125", source: "github" as const, id: "125" },
    ];
    expect(newWorkflowSpecs({ specKeys: ["scratch:login"] }, specs).map((s) => s.key)).toEqual(["scratch:newer", "github:125"]);
    // A baseline captured while GitHub was unavailable must not count newly visible GitHub specs as new.
    expect(newWorkflowSpecs({ specKeys: ["scratch:login"], partial: true }, specs).map((s) => s.key)).toEqual(["scratch:newer"]);
    // Local specs stay visible through fallback and can be picked up.
    expect(newWorkflowSpecs({ specKeys: [], partial: true }, [specs[1]!, specs[3]!]).map((s) => s.key)).toEqual(["scratch:newer"]);
  });

  it("picks the newest new Spec deterministically: local latest mtime, GitHub highest issue id", () => {
    const local = [
      { key: "scratch:alpha", source: "scratch" as const, slug: "alpha", mtime: 100 },
      { key: "scratch:zeta", source: "scratch" as const, slug: "zeta", mtime: 200 },
      { key: "scratch:beta", source: "scratch" as const, slug: "beta", mtime: 200 },
    ];
    expect(pickNewestWorkflowSpec(local)?.key).toBe("scratch:zeta");
    const github = [
      { key: "github:5", source: "github" as const, id: "5" },
      { key: "github:12", source: "github" as const, id: "12" },
      { key: "github:12", source: "github" as const, id: "12" },
    ];
    expect(pickNewestWorkflowSpec(github)?.key).toBe("github:12");
    expect(pickNewestWorkflowSpec([])).toBeUndefined();
  });

  it("finds new Tickets under the linked Spec beyond the baseline, skipping GitHub items for a partial baseline", () => {
    const tickets = [
      { id: "login/01", source: "scratch" as const, parentKey: "scratch:login" },
      { id: "login/02", source: "scratch" as const, parentKey: "scratch:login" },
      { id: "login/03", source: "scratch" as const, parentKey: "scratch:other" },
      { id: "126", source: "github" as const, parentKey: "scratch:login" },
    ];
    expect(newWorkflowTickets({ ticketIds: ["login/01"] }, tickets, "scratch:login")).toEqual(["login/02", "126"]);
    expect(newWorkflowTickets({ ticketIds: ["login/01"], partial: true }, tickets, "scratch:login")).toEqual(["login/02"]);
    expect(newWorkflowTickets({ ticketIds: ["login/01", "login/02"] }, tickets, "scratch:login")).toEqual(["126"]);
  });
});

describe("persisted workflow metadata", () => {
  const valid: WorkflowRunMeta = {
    action: "to-tickets",
    stage: "to-tickets",
    target: { kind: "spec", key: "scratch:login-flow" },
    targetKey: "scratch:login-flow",
    expected: "new-ticket",
    baseline: { specKeys: ["scratch:login-flow"], ticketIds: ["login-flow/01"] },
    startedAt: 1_000,
  };

  it("round-trips valid metadata and drops invalid optional fields", () => {
    expect(normaliseWorkflowMeta(valid)).toEqual(valid);
    expect(normaliseWorkflowMeta({ ...valid, stage: "bogus", targetKey: 42, expected: "x", baseline: { ticketIds: "bad", artifactPath: ".scratch/a.html" } })).toEqual({
      ...valid,
      stage: undefined,
      targetKey: undefined,
      expected: undefined,
      baseline: { artifactPath: ".scratch/a.html" },
    });
  });

  it("drops metadata without a known action (the Session row is kept)", () => {
    expect(normaliseWorkflowMeta(undefined)).toBeUndefined();
    expect(normaliseWorkflowMeta({ ...valid, action: "review" })).toBeUndefined();
    expect(normaliseWorkflowMeta({ ...valid, action: 7 })).toBeUndefined();
  });

  it("round-trips targetless Grilling metadata with topic, slug and the publish-notes artifact baseline", () => {
    const grill: WorkflowRunMeta = {
      action: "grill-with-docs",
      stage: "grill-with-docs",
      expected: "grilling-artifact",
      topic: "Login Flow",
      slug: "login-flow",
      baseline: { artifactPath: ".scratch/login-flow/grilling.html", artifactMtime: 1234 },
      startedAt: 2_000,
    };
    expect(normaliseWorkflowMeta(grill)).toEqual(grill);
  });

  it("round-trips chain metadata with linked Spec, stage and a partial baseline", () => {
    const chain: WorkflowRunMeta = {
      action: "grill-with-docs",
      stage: "to-spec",
      expected: "new-spec",
      topic: "Login Flow",
      slug: "login-flow",
      baseline: { specKeys: ["scratch:login-flow"], partial: true },
      linkedSpecKey: "scratch:login-flow",
      startedAt: 3_000,
    };
    expect(normaliseWorkflowMeta(chain)).toEqual(chain);
    expect(normaliseWorkflowMeta({ ...chain, baseline: { ...chain.baseline, partial: "yes" } })).toEqual({ ...chain, baseline: { specKeys: ["scratch:login-flow"] } });
  });
});
