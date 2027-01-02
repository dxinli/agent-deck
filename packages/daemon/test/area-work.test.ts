// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkArea } from "../src/area-work.ts";
import type { Respond } from "../src/dispatch.ts";
import type { ArtifactListResult, SpecListResult, SpecReadResult, TicketDetailResult, TicketUpdateAction, TicketsListResult, TrackerState, WorkListResult } from "@agent-deck/protocol";
import { WorkCache } from "../src/work-cache.ts";
import type { WorkflowService } from "../src/workflow.ts";
import type { GhResult, GhRunner, OriginResolver } from "../src/work-tracker.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-area-work-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const setup = (
  ghRunner: GhRunner = async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 }),
  origin: OriginResolver = async () => "acme/widgets",
) => {
  const cwd = temp();
  const area = createWorkArea({
    allowed: (p) => (typeof p === "string" && p.startsWith(cwd) ? p : undefined),
    missingInRoots: () => false,
    ghRunner,
    originRepo: origin,
  });
  const call = async <T>(type: keyof typeof area.handlers, msg: object): Promise<{ ok: true; result: T } | { ok: false; code: string }> => {
    let out: { ok: true; result: T } | { ok: false; code: string } | undefined;
    const r: Respond = {
      reply: (result) => (out = { ok: true, result: result as T }),
      fail: (code) => (out = { ok: false, code }),
    };
    await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
    return out!;
  };
  return { cwd, call };
};

describe("area-work", () => {
  it("lists and reads Specs from .scratch", async () => {
    const { cwd, call } = setup();
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "spec.md"), "# Login flow\n\nDetails.\n");
    const list = await call<SpecListResult>("spec.list", { cwd });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const spec = list.result.specs[0]!;
    expect(spec).toMatchObject({ source: "scratch", slug: "login-flow", title: "Login flow" });
    if (spec.source !== "scratch") return;
    const read = await call<SpecReadResult>("spec.read", { cwd, path: spec.path });
    expect(read.ok && read.result).toMatchObject({ source: "scratch", markdown: expect.stringContaining("Details.") });
  });

  it("spec.close sets Status: resolved on a local Spec and runs gh issue close on a GitHub Spec", async () => {
    const calls: string[][] = [];
    const { cwd, call } = setup(async (args) => {
      calls.push([...args]);
      if (args[0] === "issue" && args[1] === "close") return { ok: true, stdout: "", stderr: "" };
      return { ok: true, stdout: "[]", stderr: "" };
    });
    mkdirSync(join(cwd, ".scratch", "login"), { recursive: true });
    const path = join(cwd, ".scratch", "login", "spec.md");
    writeFileSync(path, "# Login\n\nStatus: in progress\n\nDetails.\n");
    const local = await call<{ ok: boolean }>("spec.close", { cwd, path });
    expect(local.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("Status: resolved");
    const list = await call<WorkListResult>("work.list", { cwd, filter: "all" });
    expect(list.ok && list.result.specs[0]?.status).toBe("closed");

    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.\n");
    const remote = await call<{ ok: boolean }>("spec.close", { cwd, id: "217" });
    expect(remote.ok).toBe(true);
    expect(calls.some((a) => a[0] === "issue" && a[1] === "close" && a[2] === "217")).toBe(true);
  });

  const SPEC_BODY = "## Problem Statement\n\nProblem.\n\n## Solution\n\nFix.\n\n## User Stories\n\n- Story.\n";

  it("lists GitHub Spec issues before .scratch Specs, open before closed and newest issue first", async () => {
    const { cwd, call } = setup(async () => {
      return {
        ok: true,
        stdout: JSON.stringify([
          [
            { number: 3, title: "Closed spec", body: SPEC_BODY, state: "CLOSED" },
            { number: 12, title: "Open newest", body: SPEC_BODY, state: "OPEN" },
            { number: 5, title: "Open older", body: SPEC_BODY, state: "OPEN" },
            { number: 7, title: "Ticket", body: "## What to build\n\n## Acceptance criteria\n", state: "OPEN" },
            { number: 8, title: "Incomplete spec", body: "## Problem Statement\n## Solution\n", state: "OPEN" },
          ],
        ]),
        stderr: "",
      };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    mkdirSync(join(cwd, ".scratch", "beta"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "beta", "spec.md"), "# Beta\n\n");
    mkdirSync(join(cwd, ".scratch", "alpha"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "alpha", "spec.md"), "# Alpha\n\n");
    const res = await call<SpecListResult>("spec.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.specs.map((s) => (s.source === "github" ? `github:${s.id}:${s.status}` : `scratch:${s.slug}`))).toEqual([
      "github:12:open",
      "github:5:open",
      "github:3:closed",
      "scratch:alpha",
      "scratch:beta",
    ]);
    expect(res.result.specs[0]).toMatchObject({ source: "github", id: "12", title: "Open newest", status: "open" });
    expect(res.result.specs[2]).toMatchObject({ source: "github", id: "3", title: "Closed spec", status: "closed" });
    expect(res.result.specs[3]).toMatchObject({ source: "scratch", slug: "alpha", title: "Alpha" });
    expect(res.result.tracker).toEqual({ kind: "github", repo: "acme/widgets", available: true });
    expect(res.result.fallback).toBe(false);
  });

  const localCases: ["local" | "none", string | undefined, TrackerState][] = [
    ["local", "Issues live in `.scratch/`.", { kind: "local", available: true }],
    ["none", undefined, { kind: "none", available: false }],
  ];
  it.each(localCases)("lists only .scratch Specs for a %s tracker without calling GitHub", async (_kind, trackerDoc, expectedTracker) => {
    const { cwd, call } = setup(
      async () => {
        throw new Error("GitHub must not be called for a local tracker");
      },
      async () => {
        throw new Error("origin must not be resolved for a local tracker");
      },
    );
    if (trackerDoc) {
      mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
      writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), trackerDoc);
    }
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "spec.md"), "# Login flow\n");
    const res = await call<SpecListResult>("spec.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.specs).toMatchObject([{ source: "scratch", slug: "login-flow", title: "Login flow" }]);
    expect(res.result.tracker).toEqual(expectedTracker);
    expect(res.result.fallback).toBe(false);
  });

  const unavailableCases: [string, GhRunner, () => Promise<string | undefined>, TrackerState][] = [
    [
      "gh fails",
      async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }),
      async () => "acme/widgets",
      { kind: "github", repo: "acme/widgets", available: false, reason: "not logged in" },
    ],
    [
      "no origin",
      async () => ({ ok: true, stdout: "[]", stderr: "" }),
      async () => undefined,
      { kind: "github", available: false, reason: "this Project has no origin remote" },
    ],
    [
      "non-JSON",
      async () => ({ ok: true, stdout: "not json", stderr: "" }),
      async () => "acme/widgets",
      { kind: "github", repo: "acme/widgets", available: false, reason: "gh returned invalid JSON" },
    ],
  ];
  it.each(unavailableCases)("keeps listing .scratch Specs when GitHub is unavailable (%s)", async (_name, gh, origin, expectedTracker) => {
    const { cwd, call } = setup(gh, origin);
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "spec.md"), "# Login flow\n");
    const res = await call<SpecListResult>("spec.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.specs).toMatchObject([{ source: "scratch", slug: "login-flow", title: "Login flow" }]);
    expect(res.result.tracker).toEqual(expectedTracker);
    expect(res.result.fallback).toBe(true);
  });

  it("reads a GitHub Spec issue by numeric id and returns only its body markdown", async () => {
    const { cwd, call } = setup(async () => ({
      ok: true,
      stdout: JSON.stringify({ number: 42, title: "Login flow spec", body: SPEC_BODY, state: "OPEN", comments: [{ body: "ignored" }] }),
      stderr: "",
    }));
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    const res = await call<SpecReadResult>("spec.read", { cwd, id: "42" });
    expect(res).toMatchObject({
      ok: true,
      result: { source: "github", id: "42", title: "Login flow spec", status: "open", markdown: SPEC_BODY },
    });
  });

  const notFoundCases: [string, GhRunner][] = [
    [
      "a non-Spec issue",
      async () => ({ ok: true, stdout: JSON.stringify({ number: 9, title: "Ticket", body: "## What to build\n", state: "OPEN" }), stderr: "" }),
    ],
    [
      "a body that no longer matches the template",
      async () => ({
        ok: true,
        stdout: JSON.stringify({ number: 9, title: "Changed", body: "## Problem Statement\n\n## Solution\n", state: "OPEN" }),
        stderr: "",
      }),
    ],
    [
      "a missing issue",
      async () => ({
        ok: false,
        stdout: "",
        stderr: "GraphQL: Could not resolve to an Issue with the number of 9. (repository.issue)",
        code: 1,
      }),
    ],
    ["null JSON", async () => ({ ok: true, stdout: "null", stderr: "" })],
  ];
  it.each(notFoundCases)("returns not_found when reading a GitHub Spec sees %s", async (_name, gh) => {
    const { cwd, call } = setup(gh);
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("spec.read", { cwd, id: "9" })).toMatchObject({ ok: false, code: "not_found" });
  });

  const readFailureCases: [string, GhRunner][] = [
    ["gh fails", async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 })],
    ["gh returns invalid JSON", async () => ({ ok: true, stdout: "not json", stderr: "" })],
    [
      "gh reports a missing repository",
      async () => ({
        ok: false,
        stdout: "",
        stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/widgets'. (repository)",
        code: 1,
      }),
    ],
    ["gh reports an HTTP 404 Not Found", async () => ({ ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)", code: 1 })],
  ];
  it.each(readFailureCases)("fails to read a GitHub Spec when %s", async (_name, gh) => {
    const { cwd, call } = setup(gh);
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("spec.read", { cwd, id: "9" })).toMatchObject({ ok: false, code: "gh_failed" });
  });

  it("fails to read a GitHub Spec when the Project has no origin remote", async () => {
    const { cwd, call } = setup(
      async () => ({ ok: true, stdout: "{}", stderr: "" }),
      async () => undefined,
    );
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("spec.read", { cwd, id: "42" })).toMatchObject({ ok: false, code: "tracker_unavailable" });
  });

  it("refuses a non-numeric GitHub Spec id without calling GitHub", async () => {
    const { cwd, call } = setup(
      async () => {
        throw new Error("GitHub must not be called for a non-numeric id");
      },
      async () => {
        throw new Error("origin must not be resolved for a non-numeric id");
      },
    );
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("spec.read", { cwd, id: "/etc/passwd" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await call("spec.read", { cwd, id: "https://github.com/acme/widgets/issues/42" })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("refuses a GitHub Spec id under a local tracker without calling GitHub", async () => {
    const { cwd, call } = setup(
      async () => {
        throw new Error("GitHub must not be called under a local tracker");
      },
      async () => {
        throw new Error("origin must not be resolved under a local tracker");
      },
    );
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Issues live in `.scratch/`.");
    expect(await call("spec.read", { cwd, id: "42" })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("requires exactly one of path or id for spec.read", async () => {
    const { cwd, call } = setup();
    expect(await call("spec.read", { cwd })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await call("spec.read", { cwd, path: "a", id: "1" })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("refuses a path or Project outside the allowlisted roots", async () => {
    const { cwd, call } = setup();
    expect((await call("spec.list", { cwd: "/etc" })).ok).toBe(false);
    expect((await call("spec.read", { cwd, path: "/etc/passwd" })).ok).toBe(false);
  });

  it("excludes GitHub Spec issues from tickets.list and keeps ordinary GitHub Tickets", async () => {
    const { cwd, call } = setup(async () => {
      return {
        ok: true,
        stdout: JSON.stringify([
          {
            number: 1,
            title: "Spec issue",
            body: "## Problem Statement\n\n## Solution\n\n## User Stories\n",
            state: "OPEN",
            labels: [{ name: "ready-for-agent" }],
            assignees: [],
            blockedBy: { nodes: [], totalCount: 0 },
          },
          {
            number: 2,
            title: "Blocked ticket",
            body: "**Blocked by:** 3",
            state: "OPEN",
            labels: [{ name: "ready-for-agent" }],
            assignees: [],
            blockedBy: { nodes: [], totalCount: 0 },
          },
          {
            number: 3,
            title: "Claimed ticket",
            body: "",
            state: "OPEN",
            labels: [{ name: "needs-triage" }],
            assignees: [{ login: "alice" }],
            blockedBy: { nodes: [], totalCount: 0 },
          },
        ]),
        stderr: "",
      };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    const res = await call<TicketsListResult>("tickets.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result).toMatchObject({
      source: "github",
      fallback: false,
      tracker: { kind: "github", available: true, repo: "acme/widgets" },
    });
    expect(res.result.tickets.map((t) => t.id)).toEqual(["2", "3"]);
    expect(res.result.tickets[0]).toMatchObject({
      id: "2",
      title: "Blocked ticket",
      source: "github",
      status: "ready-for-agent",
      labels: ["ready-for-agent"],
      blockers: ["3"],
      blocked: true,
      claimed: false,
      completed: false,
      frontier: false,
    });
    expect(res.result.tickets[1]).toMatchObject({
      id: "3",
      title: "Claimed ticket",
      status: "claimed",
      labels: ["needs-triage"],
      blockers: [],
      blocked: false,
      claimed: true,
      completed: false,
      frontier: false,
    });
  });

  it("returns not_found for a GitHub Spec issue on tickets.read while ordinary GitHub and .scratch Tickets still read", async () => {
    const { cwd, call } = setup(async (args) => {
      const id = args[2];
      if (id === "42") {
        return {
          ok: true,
          stdout: JSON.stringify({ number: 42, title: "Spec issue", body: SPEC_BODY, state: "OPEN", labels: [], assignees: [] }),
          stderr: "",
        };
      }
      if (id === "7") {
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 7,
            title: "Ticket issue",
            body: "- [ ] A\n- [x] B",
            state: "OPEN",
            labels: [{ name: "ready-for-agent" }],
            assignees: [],
            blockedBy: { nodes: [], totalCount: 0 },
          }),
          stderr: "",
        };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-form.md"), "# 01: Form\n\n**Status:** ready-for-agent\n\n- [ ] Field\n");

    expect(await call("tickets.read", { cwd, id: "42" })).toMatchObject({ ok: false, code: "not_found" });
    expect(await call("tickets.read", { cwd, id: "7" })).toMatchObject({
      ok: true,
      result: {
        ticket: {
          id: "7",
          title: "Ticket issue",
          source: "github",
          status: "ready-for-agent",
          acceptance: [
            { index: 0, text: "A", checked: false },
            { index: 1, text: "B", checked: true },
          ],
        },
      },
    });
    expect(await call("tickets.read", { cwd, id: "login-flow/01" })).toMatchObject({
      ok: true,
      result: { ticket: { id: "login-flow/01", source: "scratch" } },
    });
  });

  const specUpdateActions: [string, TicketUpdateAction][] = [
    ["claim", { kind: "claim" }],
    ["close", { kind: "close" }],
    ["status", { kind: "status", status: "ready-for-agent" }],
    ["check", { kind: "check", index: 0, checked: true }],
    ["edit", { kind: "edit", title: "New title", body: "New body" }],
  ];
  it.each(specUpdateActions)("returns not_found for %s on a GitHub Spec issue without any GitHub write", async (_kind, action) => {
    const writes: string[][] = [];
    const { cwd, call } = setup(async (args) => {
      if (args[0] === "issue" && args[1] !== "view") writes.push(args);
      if (args[0] === "issue" && args[1] === "view" && args[2] === "42") {
        return {
          ok: true,
          stdout: JSON.stringify({ number: 42, title: "Spec issue", body: SPEC_BODY, state: "OPEN", labels: [], assignees: [] }),
          stderr: "",
        };
      }
      return { ok: true, stdout: "", stderr: "" };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("tickets.update", { cwd, id: "42", action })).toMatchObject({ ok: false, code: "not_found" });
    expect(writes).toEqual([]);
  });

  const writeActions: [string, TicketUpdateAction][] = [
    ["claim", { kind: "claim" }],
    ["close", { kind: "close" }],
    ["status", { kind: "status", status: "ready-for-agent" }],
    ["edit", { kind: "edit", title: "New title", body: "New body" }],
  ];
  it.each(writeActions)("fails closed with gh_failed when %s cannot confirm the GitHub Ticket and emits no writes", async (_kind, action) => {
    const writes: string[][] = [];
    const { cwd, call } = setup(async (args) => {
      if (args[0] === "issue" && args[1] !== "view") {
        writes.push(args);
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "not logged in", code: 1 };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("tickets.update", { cwd, id: "7", action })).toMatchObject({ ok: false, code: "gh_failed" });
    expect(writes).toEqual([]);
  });

  const preflightFailureCases: [string, GhResult][] = [
    ["invalid JSON", { ok: true, stdout: "not json", stderr: "" }],
    [
      "a missing repository",
      { ok: false, stdout: "", stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/widgets'. (repository)", code: 1 },
    ],
    ["an HTTP 404 Not Found", { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)", code: 1 }],
  ];
  it.each(preflightFailureCases)(
    "aborts tickets.update with gh_failed when the preflight read fails with %s and emits no writes",
    async (_name, readResult) => {
      const writes: string[][] = [];
      const { cwd, call } = setup(async (args) => {
        if (args[0] === "issue" && args[1] !== "view") {
          writes.push(args);
          return { ok: true, stdout: "", stderr: "" };
        }
        return readResult;
      });
      mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
      writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
      expect(await call("tickets.update", { cwd, id: "7", action: { kind: "claim" } })).toMatchObject({ ok: false, code: "gh_failed" });
      expect(writes).toEqual([]);
    },
  );

  it("returns not_found for a missing GitHub issue on tickets.update without any GitHub write", async () => {
    const writes: string[][] = [];
    const { cwd, call } = setup(async (args) => {
      if (args[0] === "issue" && args[1] !== "view") {
        writes.push(args);
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "GraphQL: Could not resolve to an Issue with the number of 9. (repository.issue)", code: 1 };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(await call("tickets.update", { cwd, id: "9", action: { kind: "claim" } })).toMatchObject({ ok: false, code: "not_found" });
    expect(writes).toEqual([]);
  });

  it("updates ordinary GitHub Tickets for claim, status and close while check stays unsupported", async () => {
    const issue = {
      number: 7,
      title: "Ticket issue",
      body: "- [ ] A\n",
      state: "OPEN",
      labels: [{ name: "ready-for-agent" }],
      assignees: [] as { login: string }[],
      blockedBy: { nodes: [], totalCount: 0 },
    };
    const { cwd, call } = setup(async (args) => {
      if (args[0] === "issue" && args[1] === "view" && args[2] === "7") {
        return { ok: true, stdout: JSON.stringify(issue), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "edit" && args[2] === "7") {
        if (args.includes("--add-assignee")) issue.assignees = [{ login: "alice" }];
        if (args.includes("--add-label")) issue.labels = [{ name: args[args.indexOf("--add-label") + 1]! }];
        return { ok: true, stdout: "", stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "close" && args[2] === "7") {
        issue.state = "CLOSED";
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");

    expect(await call<TicketDetailResult>("tickets.update", { cwd, id: "7", action: { kind: "claim" } })).toMatchObject({
      ok: true,
      result: { ticket: { id: "7", status: "claimed", claimed: true, frontier: false } },
    });
    expect(
      await call<TicketDetailResult>("tickets.update", { cwd, id: "7", action: { kind: "status", status: "ready-for-human" } }),
    ).toMatchObject({ ok: true, result: { ticket: { id: "7", labels: ["ready-for-human"] } } });
    expect(await call<TicketDetailResult>("tickets.update", { cwd, id: "7", action: { kind: "close" } })).toMatchObject({
      ok: true,
      result: { ticket: { id: "7", status: "closed", completed: true, frontier: false } },
    });
    expect(await call("tickets.update", { cwd, id: "7", action: { kind: "check", index: 0, checked: true } })).toMatchObject({
      ok: false,
      code: "unsupported_action",
    });
  });

  it("edits a GitHub Ticket title and body with one gh issue edit call, keeping labels, assignees and state", async () => {
    const issue = {
      number: 7,
      title: "Old title",
      body: "- [ ] A\n",
      state: "OPEN",
      labels: [{ name: "ready-for-agent" }],
      assignees: [{ login: "alice" }],
      blockedBy: { nodes: [], totalCount: 0 },
    };
    const writes: { args: string[]; stdin?: string }[] = [];
    let views = 0;
    const { cwd, call } = setup(async (args, opts) => {
      if (args[0] === "issue" && args[1] === "view" && args[2] === "7") {
        views += 1;
        return { ok: true, stdout: JSON.stringify(issue), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "edit" && args[2] === "7") {
        writes.push({ args, stdin: opts.stdin });
        if (args.includes("--title")) issue.title = args[args.indexOf("--title") + 1]!;
        if (args.includes("--body-file")) issue.body = opts.stdin ?? "";
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");

    const body = "## What to build\n\nNew body\n- [ ] A\n";
    const res = await call<TicketDetailResult>("tickets.update", {
      cwd,
      id: "7",
      action: { kind: "edit", title: "New title", body },
    });
    expect(res).toMatchObject({
      ok: true,
      result: {
        ticket: {
          id: "7",
          title: "New title",
          body,
          labels: ["ready-for-agent"],
          claimed: true,
          status: "claimed",
          completed: false,
          acceptance: [{ index: 0, text: "A", checked: false }],
        },
      },
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({
      args: ["issue", "edit", "7", "--title", "New title", "--body-file", "-", "--repo", "acme/widgets"],
      stdin: body,
    });
    expect(issue).toMatchObject({ title: "New title", body, state: "OPEN", labels: [{ name: "ready-for-agent" }], assignees: [{ login: "alice" }] });
    expect(views).toBe(2);
  });

  const editRejectSetup = () => {
    const writes: string[][] = [];
    const s = setup(async (args) => {
      if (args[0] === "issue" && args[1] !== "view") writes.push(args);
      if (args[0] === "issue" && args[1] === "view" && args[2] === "7") {
        return { ok: true, stdout: JSON.stringify({ number: 7, title: "Ticket", body: "", state: "OPEN", labels: [], assignees: [] }), stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    });
    mkdirSync(join(s.cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(s.cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    return { ...s, writes };
  };

  it.each(["", "   ", "\t\n"])("rejects an empty or whitespace-only GitHub Ticket title %j with bad_request and emits no writes", async (title) => {
    const { cwd, call, writes } = editRejectSetup();
    expect(await call("tickets.update", { cwd, id: "7", action: { kind: "edit", title, body: "Body" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    expect(writes).toEqual([]);
  });

  it.each([
    ["257 characters", "a".repeat(257)],
    ["surrounding whitespace pushing raw length past 256", ` ${"a".repeat(256)} `],
  ])("rejects a GitHub Ticket title that is too long (%s) with bad_request and emits no writes", { tags: ["regression"] }, async (_name, title) => {
    const { cwd, call, writes } = editRejectSetup();
    expect(await call("tickets.update", { cwd, id: "7", action: { kind: "edit", title, body: "Body" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    expect(writes).toEqual([]);
  });

  it("rejects a GitHub Ticket edit without a body with bad_request and emits no writes", async () => {
    const { cwd, call, writes } = editRejectSetup();
    expect(await call("tickets.update", { cwd, id: "7", action: { kind: "edit", title: "Title" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    expect(writes).toEqual([]);
  });

  it("maps a failed GitHub Ticket edit to gh_failed", async () => {
    const { cwd, call } = setup(async (args) => {
      if (args[0] === "issue" && args[1] === "view" && args[2] === "7") {
        return { ok: true, stdout: JSON.stringify({ number: 7, title: "Ticket", body: "", state: "OPEN", labels: [], assignees: [] }), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "edit" && args[2] === "7") {
        return { ok: false, stdout: "", stderr: "HTTP 403: Resource not accessible", code: 1 };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    });
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(
      await call("tickets.update", { cwd, id: "7", action: { kind: "edit", title: "New title", body: "New body" } }),
    ).toMatchObject({ ok: false, code: "gh_failed" });
  });

  it("returns unsupported_action when a .scratch Ticket is asked to edit through tickets.update", async () => {
    const { cwd, call } = setup(async () => {
      throw new Error("GitHub must not be called for a .scratch ticket edit");
    });
    const file = join(cwd, ".scratch", "login-flow", "issues", "01-form.md");
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(file, "# 01: Form\n\n**Status:** ready-for-agent\n\n- [ ] Field\n");
    expect(
      await call("tickets.update", { cwd, id: "login-flow/01", action: { kind: "edit", title: "New title", body: "New body" } }),
    ).toMatchObject({ ok: false, code: "unsupported_action" });
    expect(readFileSync(file, "utf8")).toContain("# 01: Form");
  });

  it("returns tracker_unavailable for a GitHub Ticket edit without a recognized tracker", async () => {
    const noTracker = setup(async () => {
      throw new Error("GitHub must not be called without a tracker");
    });
    expect(
      await noTracker.call("tickets.update", { cwd: noTracker.cwd, id: "7", action: { kind: "edit", title: "New title", body: "New body" } }),
    ).toMatchObject({ ok: false, code: "tracker_unavailable" });
  });

  it("returns tracker_unavailable for a GitHub Ticket edit without an origin remote", async () => {
    const noOrigin = setup(
      async () => ({ ok: true, stdout: "{}", stderr: "" }),
      async () => undefined,
    );
    mkdirSync(join(noOrigin.cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(noOrigin.cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    expect(
      await noOrigin.call("tickets.update", { cwd: noOrigin.cwd, id: "7", action: { kind: "edit", title: "New title", body: "New body" } }),
    ).toMatchObject({ ok: false, code: "tracker_unavailable" });
  });

  it("falls back to .scratch Tickets when the GitHub tracker is unavailable", async () => {
    const { cwd, call } = setup(async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }));
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-form.md"), "# 01: Form\n\n**Status:** ready-for-agent\n\n- [ ] Field\n");
    const res = await call<TicketsListResult>("tickets.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.source).toBe("scratch");
    expect(res.result.fallback).toBe(true);
    expect(res.result.tracker).toMatchObject({ kind: "github", available: false, reason: "not logged in" });
    expect(res.result.tickets[0]).toMatchObject({ id: "login-flow/01", frontier: true });
  });

  it("claims and checks a .scratch Ticket", async () => {
    const { cwd, call } = setup();
    const file = join(cwd, ".scratch", "login-flow", "issues", "01-form.md");
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(file, "# 01: Form\n\n**Status:** ready-for-agent\n\n- [ ] Field\n");
    const claim = await call<TicketDetailResult>("tickets.update", { cwd, id: "login-flow/01", action: { kind: "claim" } });
    expect(claim.ok && claim.result.ticket).toMatchObject({ status: "claimed", claimed: true, frontier: false });
    expect(readFileSync(file, "utf8")).toContain("**Status:** claimed");
    const check = await call<TicketDetailResult>("tickets.update", { cwd, id: "login-flow/01", action: { kind: "check", index: 0, checked: true } });
    expect(check.ok && check.result.ticket.acceptance[0]).toEqual({ index: 0, text: "Field", checked: true });
  });

  it("lists local Artifacts and never calls the tracker for them", async () => {
    const { cwd, call } = setup();
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "mockup.html"), "<title>Mockup</title>");
    const res = await call<ArtifactListResult>("artifact.list", { cwd });
    expect(res.ok && res.result.artifacts.map((a) => a.title)).toEqual(["Mockup"]);
  });
});

describe("work.list aggregate list", () => {
  const SPEC = "## Problem Statement\n\nProblem.\n\n## Solution\n\nFix.\n\n## User Stories\n\n- Story.\n";
  const githubDoc = (cwd: string) => {
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
  };
  const localDoc = (cwd: string) => {
    mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
    writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Issues live in `.scratch/`.");
  };

  const workSetup = (o: { gh?: GhRunner; origin?: OriginResolver; now?: () => number; cache?: WorkCache } = {}) => {
    const counts = { gh: 0, list: 0, origin: 0 };
    const base = setup(
      async (args, opts) => {
        counts.gh += 1;
        if (args[0] === "issue" && args[1] === "list") counts.list += 1;
        return (o.gh ?? (async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 })))(args, opts);
      },
      async (cwd) => {
        counts.origin += 1;
        return (o.origin ?? (async () => "acme/widgets"))(cwd);
      },
    );
    // Re-create the area with the same temp cwd so the cache and clock seams are wired in.
    const area = createWorkArea({
      allowed: (p) => (typeof p === "string" && p.startsWith(base.cwd) ? p : undefined),
      missingInRoots: () => false,
      ghRunner: async (args, opts) => {
        counts.gh += 1;
        if (args[0] === "issue" && args[1] === "list") counts.list += 1;
        return (o.gh ?? (async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 })))(args, opts);
      },
      originRepo: async (cwd) => {
        counts.origin += 1;
        return (o.origin ?? (async () => "acme/widgets"))(cwd);
      },
      ...(o.now && { now: o.now }),
      ...(o.cache && { cache: o.cache }),
    });
    const call2 = async <T>(type: keyof typeof area.handlers, msg: object): Promise<{ ok: true; result: T } | { ok: false; code: string }> => {
      let out: { ok: true; result: T } | { ok: false; code: string } | undefined;
      const r: Respond = {
        reply: (result) => (out = { ok: true, result: result as T }),
        fail: (code) => (out = { ok: false, code }),
      };
      await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
      return out!;
    };
    return { cwd: base.cwd, call: call2, counts };
  };

  const issue = (number: number, extra: Record<string, unknown> = {}) => ({
    number,
    title: `Issue ${number}`,
    body: "",
    state: "OPEN",
    labels: [] as { name: string }[],
    assignees: [] as { login: string }[],
    blockedBy: { nodes: [], totalCount: 0 },
    ...extra,
  });

  it("aggregates .scratch Specs, Tickets, feature-slug parents, blockers and Artifacts with server-side status filtering", async () => {
    const { cwd, call } = workSetup();
    localDoc(cwd);
    const scratch = (feature: string, name: string, text: string) => {
      mkdirSync(join(cwd, ".scratch", feature, ...(name === "spec.md" ? [] : ["issues"])), { recursive: true });
      writeFileSync(join(cwd, ".scratch", feature, ...(name === "spec.md" ? [name] : ["issues", name])), text);
    };
    scratch("login-flow", "spec.md", "# Login flow\n");
    scratch("login-flow", "01-form.md", "# 01: Form\n\n**Status:** ready-for-agent\n\n**Blocked by:** 02\n");
    scratch("login-flow", "02-api.md", "# 02: API\n\n**Status:** resolved\n");
    scratch("done-flow", "spec.md", "# Done flow\n\n**Status:** closed\n");
    scratch("done-flow", "01-old.md", "# 01: Old\n\n**Status:** done\n");
    scratch("loose", "01-adhoc.md", "# 01: Adhoc\n\n**Status:** open\n");
    mkdirSync(join(cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "mockup.html"), "<title>Mockup</title>");

    const open = await call<WorkListResult>("work.list", { cwd });
    expect(open.ok).toBe(true);
    if (!open.ok) return;
    expect(open.result.specs.map((s) => (s.source === "scratch" ? `${s.slug}:${s.status}` : `github:${s.id}`))).toEqual(["login-flow:open"]);
    // Progress counts every child, including the closed one hidden by the Open filter.
    expect(open.result.specs[0]).toMatchObject({ progress: { done: 1, total: 2 } });
    expect(open.result.tickets.map((t) => `${t.id}:${t.parentKey ?? "unlinked"}`)).toEqual(["login-flow/01:scratch:login-flow", "loose/01:unlinked"]);
    expect(open.result.tickets[0]).toMatchObject({ id: "login-flow/01", source: "scratch", status: "ready-for-agent", blockers: ["02"], parentKey: "scratch:login-flow" });
    expect(open.result.artifacts.map((a) => a.title)).toEqual(["Mockup"]);
    expect(open.result).toMatchObject({ tracker: { kind: "local", available: true }, source: "scratch", fallback: false });
    expect(JSON.stringify(open.result)).not.toContain("Status: resolved");

    const closed = await call<WorkListResult>("work.list", { cwd, filter: "closed", fresh: true });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.result.specs.map((s) => (s.source === "scratch" ? `${s.slug}:${s.status}` : `github:${s.id}`))).toEqual(["done-flow:closed"]);
    expect(closed.result.specs[0]).toMatchObject({ progress: { done: 1, total: 1 } });
    expect(closed.result.tickets.map((t) => `${t.id}:${t.parentKey ?? "unlinked"}:${t.completed}`)).toEqual([
      "done-flow/01:scratch:done-flow:true",
      "login-flow/02:unlinked:true",
    ]);

    const all = await call<WorkListResult>("work.list", { cwd, filter: "all", fresh: true });
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.result.specs.map((s) => (s.source === "scratch" ? `${s.slug}:${s.status}` : `github:${s.id}`))).toEqual(["done-flow:closed", "login-flow:open"]);
    expect(all.result.specs.map((s) => s.source === "scratch" && s.progress)).toEqual([{ done: 1, total: 1 }, { done: 1, total: 2 }]);
    expect(all.result.tickets.map((t) => `${t.id}:${t.parentKey ?? "unlinked"}`)).toEqual([
      "done-flow/01:scratch:done-flow",
      "login-flow/01:scratch:login-flow",
      "login-flow/02:scratch:login-flow",
      "loose/01:unlinked",
    ]);
  });

  it("rejects an unknown filter", async () => {
    const { cwd, call } = workSetup();
    localDoc(cwd);
    expect(await call("work.list", { cwd, filter: "bogus" })).toMatchObject({ ok: false, code: "bad_request" });
  });

  // ADR-0035 requires issue bodies to recognize Spec issues and explicit `Part of #N` links, so gh returns them;
  // the aggregate `work.list` protocol summaries must stay body-free.
  it("aggregates GitHub Specs and Tickets with one gh call, explicit parents, blockers, open-state filtering and body-free summaries", async () => {
    const issues = [
      issue(10, { title: "Spec ten", body: SPEC, parent: null }),
      issue(11, { title: "Sub-issue ticket", body: "", parent: { number: 10 }, labels: [{ name: "ready-for-agent" }], blockedBy: { nodes: [{ number: 12, state: "OPEN" }, { number: 13, state: "CLOSED" }], totalCount: 2 } }),
      issue(12, { title: "Part-of ticket", body: "Part of #10\n\n- [ ] A", parent: null, assignees: [{ login: "alice" }] }),
      issue(13, { title: "Unknown parent", body: "Part of #99", parent: null }),
      issue(14, { title: "Standalone", body: "No parent here", parent: null, labels: [{ name: "ready-for-agent" }] }),
      issue(15, { title: "Closed issue should be filtered", body: "", parent: null, state: "CLOSED" }),
    ];
    const calls: string[][] = [];
    const { cwd, call, counts } = workSetup({
      gh: async (args) => {
        calls.push(args);
        return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
      },
    });
    githubDoc(cwd);
    const res = await call<WorkListResult>("work.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(counts.list).toBe(1);
    expect(counts.origin).toBe(1);
    expect(calls[0]).toContain("--state");
    expect(calls[0][calls[0]!.indexOf("--state") + 1]).toBe("open");
    expect(calls[0]).toContain("--limit");
    expect(calls[0].some((a) => a.includes("body"))).toBe(true);
    expect(res.result.specs).toEqual([{ source: "github", id: "10", title: "Spec ten", status: "open", progress: { done: 0, total: 2 } }]);
    expect(res.result.tickets.map((t) => [t.id, t.parentKey, t.blocked, t.claimed, t.frontier, t.status])).toEqual([
      ["11", "github:10", true, false, false, "ready-for-agent"],
      ["12", "github:10", false, true, false, "claimed"],
      ["13", undefined, false, false, true, "open"],
      ["14", undefined, false, false, true, "ready-for-agent"],
    ]);
    expect(res.result.tickets[0]).toMatchObject({ id: "11", title: "Sub-issue ticket", blockers: ["12"], labels: ["ready-for-agent"] });
    expect(res.result).toMatchObject({ tracker: { kind: "github", repo: "acme/widgets", available: true }, source: "github", fallback: false });
    expect(JSON.stringify(res.result)).not.toContain("Problem Statement");
    expect(JSON.stringify(res.result)).not.toContain("Part of #10");
    expect(JSON.stringify(res.result)).not.toContain("acceptance");
    expect(res.result.tickets.every((t) => !("body" in t))).toBe(true);
  });

  it("requests open issues only for the open filter, and closed/all with state all so open body blockers stay known", async () => {
    const openIssues = [
      issue(10, { body: SPEC }),
      issue(11, { parent: { number: 10 } }),
    ];
    const closedIssues = [
      issue(9, { title: "Closed spec", body: SPEC, state: "CLOSED" }),
      issue(8, { title: "Closed ticket", body: "Part of #9", state: "CLOSED" }),
      issue(7, { title: "Closed ticket blocked by open", body: "Blocked by: #10", state: "CLOSED" }),
    ];
    const states: string[] = [];
    const { cwd, call } = workSetup({
      gh: async (args) => {
        const state = args[args.indexOf("--state") + 1] ?? "open";
        states.push(state!);
        if (state === "all") return { ok: true, stdout: JSON.stringify([...closedIssues, ...openIssues]), stderr: "" };
        return { ok: true, stdout: JSON.stringify(openIssues), stderr: "" };
      },
    });
    githubDoc(cwd);
    const open = await call<WorkListResult>("work.list", { cwd, filter: "open" });
    expect(open.ok && open.result.tickets.map((t) => [t.id, t.completed])).toEqual([["11", false]]);
    const closed = await call<WorkListResult>("work.list", { cwd, filter: "closed" });
    expect(closed.ok && closed.result.specs.map((s) => (s.source === "github" ? `${s.id}:${s.status}` : ""))).toEqual(["9:closed"]);
    expect(closed.ok && closed.result.tickets.map((t) => [t.id, t.parentKey, t.completed, t.blocked])).toEqual([
      ["7", undefined, true, true],
      ["8", "github:9", true, false],
    ]);
    const all = await call<WorkListResult>("work.list", { cwd, filter: "all" });
    expect(all.ok && all.result.specs.map((s) => (s.source === "github" ? `${s.id}:${s.status}` : ""))).toEqual(["10:open", "9:closed"]);
    expect(all.ok && all.result.tickets.map((t) => [t.id, t.parentKey, t.completed, t.blocked])).toEqual([
      ["7", undefined, true, true],
      ["8", "github:9", true, false],
      ["11", "github:10", false, false],
    ]);
    expect(states).toEqual(["open", "all", "all"]);
  });

  it("recognizes wayfinder maps as parent groups with sub-issue progress, excludes them from tickets, and follows the status filter", async () => {
    const map = (number: number, state: string, extra: Record<string, unknown> = {}) => issue(number, { title: `Map ${number}`, body: "Notes", state, labels: [{ name: "wayfinder:map" }], ...extra });
    const allIssues = [
      map(20, "OPEN", { subIssuesSummary: { total: 2, completed: 1 } }),
      issue(21, { title: "Open map child", parent: { number: 20 } }),
      issue(22, { title: "Closed map child", parent: { number: 20 }, state: "CLOSED" }),
      map(30, "OPEN"),
      issue(31, { title: "Part of map child", body: "Part of #30" }),
      map(50, "CLOSED"),
      issue(51, { title: "Closed map child", parent: { number: 50 }, state: "CLOSED" }),
    ];
    const states: string[] = [];
    const { cwd, call } = workSetup({
      gh: async (args) => {
        const state = args[args.indexOf("--state") + 1] ?? "open";
        states.push(state!);
        const rows = state === "open" ? allIssues.filter((i) => i.state !== "CLOSED") : allIssues;
        return { ok: true, stdout: JSON.stringify(rows), stderr: "" };
      },
    });
    githubDoc(cwd);

    const open = await call<WorkListResult>("work.list", { cwd });
    expect(open.ok).toBe(true);
    if (!open.ok) return;
    expect(states).toEqual(["open"]);
    expect(open.result.specs).toEqual([
      { source: "github", id: "30", title: "Map 30", status: "open", map: true, progress: { done: 0, total: 1 } },
      { source: "github", id: "20", title: "Map 20", status: "open", map: true, progress: { done: 1, total: 2 } },
    ]);
    expect(open.result.tickets.map((t) => [t.id, t.parentKey])).toEqual([
      ["21", "github:20"],
      ["31", "github:30"],
    ]);

    const closed = await call<WorkListResult>("work.list", { cwd, filter: "closed" });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.result.specs).toEqual([{ source: "github", id: "50", title: "Map 50", status: "closed", map: true, progress: { done: 1, total: 1 } }]);
    // A closed child of the open map is unlinked in the Closed filter, like a closed ticket of an open Spec.
    expect(closed.result.tickets.map((t) => [t.id, t.parentKey])).toEqual([
      ["22", undefined],
      ["51", "github:50"],
    ]);

    // ADR-0035: a wayfinder map is not a GitHub Spec for spec.list / spec.read.
    const specs = await call<SpecListResult>("spec.list", { cwd });
    expect(specs.ok && specs.result.specs).toEqual([]);
    const read = await call("spec.read", { cwd, id: "20" });
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.code).toBe("not_found");
  });

  it("falls back to .scratch Specs and Tickets when GitHub is unavailable", async () => {
    const { cwd, call, counts } = workSetup({ gh: async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }) });
    githubDoc(cwd);
    mkdirSync(join(cwd, ".scratch", "login-flow", "issues"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "login-flow", "spec.md"), "# Login flow\n");
    writeFileSync(join(cwd, ".scratch", "login-flow", "issues", "01-form.md"), "# 01: Form\n");
    const res = await call<WorkListResult>("work.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(counts.list).toBe(1);
    expect(res.result.specs).toMatchObject([{ source: "scratch", slug: "login-flow", status: "open" }]);
    expect(res.result.tickets).toMatchObject([{ id: "login-flow/01", source: "scratch", parentKey: "scratch:login-flow" }]);
    expect(res.result).toMatchObject({
      tracker: { kind: "github", available: false, reason: "not logged in" },
      source: "scratch",
      fallback: true,
    });
  });

  it("caches by project and filter, honors TTL and fresh, and invalidates on .scratch changes and ticket writes", async () => {
    let now = 1_000_000;
    const cache = new WorkCache();
    let sequence = 0;
    const gh: GhRunner = async (args) => {
      if (args[0] === "issue" && args[1] === "list") {
        sequence += 1;
        return {
          ok: true,
          stdout: JSON.stringify([
            issue(10, { body: SPEC, blockedBy: { nodes: [], totalCount: 0 } }),
            issue(11, { title: `Ticket ${sequence}`, body: "Part of #10", assignees: sequence > 1 ? [{ login: "alice" }] : [], blockedBy: { nodes: [], totalCount: 0 } }),
          ]),
          stderr: "",
        };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    };
    const { cwd, call, counts } = workSetup({ gh, now: () => now, cache });
    githubDoc(cwd);

    const first = await call<WorkListResult>("work.list", { cwd });
    expect(first.ok && first.result.tickets[0]!.title).toBe("Ticket 1");
    expect(counts.list).toBe(1);
    expect(counts.origin).toBe(1);

    // Cache hit for the same project and filter: no gh call and no origin re-resolution.
    const second = await call<WorkListResult>("work.list", { cwd });
    expect(second.ok && second.result.tickets[0]!.title).toBe("Ticket 1");
    expect(counts.list).toBe(1);
    expect(counts.origin).toBe(1);

    // Another filter is a separate cache entry.
    const closed = await call<WorkListResult>("work.list", { cwd, filter: "closed" });
    expect(closed.ok).toBe(true);
    expect(counts.list).toBe(2);
    // The resolved tracker/repo is reused across filters within the TTL.
    expect(counts.origin).toBe(1);
    const openAgain = await call<WorkListResult>("work.list", { cwd });
    expect(openAgain.ok && openAgain.result.tickets[0]!.title).toBe("Ticket 1");
    expect(counts.list).toBe(2);

    // fresh bypasses the entry and replaces it.
    const fresh = await call<WorkListResult>("work.list", { cwd, fresh: true });
    expect(fresh.ok && fresh.result.tickets[0]!.title).toBe("Ticket 3");
    expect(counts.list).toBe(3);
    const cachedFresh = await call<WorkListResult>("work.list", { cwd });
    expect(cachedFresh.ok && cachedFresh.result.tickets[0]!.title).toBe("Ticket 3");
    expect(counts.list).toBe(3);

    // TTL expires the entry.
    now += 31_000;
    const expired = await call<WorkListResult>("work.list", { cwd });
    expect(expired.ok && expired.result.tickets[0]!.title).toBe("Ticket 4");
    expect(counts.list).toBe(4);

    // A .scratch change invalidates the cached entry.
    mkdirSync(join(cwd, ".scratch", "local-flow"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "local-flow", "spec.md"), "# Local flow\n");
    const afterScratch = await call<WorkListResult>("work.list", { cwd });
    expect(afterScratch.ok && afterScratch.result.specs.some((s) => s.source === "scratch" && s.slug === "local-flow")).toBe(true);
    expect(counts.list).toBe(5);

    // A .scratch ticket write invalidates the cached entry too.
    mkdirSync(join(cwd, ".scratch", "local-flow", "issues"), { recursive: true });
    writeFileSync(join(cwd, ".scratch", "local-flow", "issues", "01-one.md"), "# 01: One\n");
    await call<WorkListResult>("work.list", { cwd });
    expect(counts.list).toBe(6);
    await call<TicketDetailResult>("tickets.update", { cwd, id: "local-flow/01", action: { kind: "claim" } });
    const afterUpdate = await call<WorkListResult>("work.list", { cwd });
    expect(afterUpdate.ok).toBe(true);
    expect(counts.list).toBe(7);
  });

  it("invalidates the GitHub cache after a GitHub ticket write", async () => {
    const cache = new WorkCache();
    const issues = [issue(10, { body: SPEC }), issue(11, { body: "Part of #10", blockedBy: { nodes: [], totalCount: 0 } })];
    let listCalls = 0;
    const gh: GhRunner = async (args) => {
      if (args[0] === "issue" && args[1] === "list") {
        listCalls += 1;
        return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "view" && args[2] === "11") {
        return { ok: true, stdout: JSON.stringify(issues[1]), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "edit" && args[2] === "11") {
        if (args.includes("--add-assignee")) (issues[1] as { assignees: { login: string }[] }).assignees = [{ login: "alice" }];
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    };
    const { cwd, call } = workSetup({ gh, cache });
    githubDoc(cwd);
    await call<WorkListResult>("work.list", { cwd });
    expect(listCalls).toBe(1);
    await call<TicketDetailResult>("tickets.update", { cwd, id: "11", action: { kind: "claim" } });
    const again = await call<WorkListResult>("work.list", { cwd });
    expect(again.ok && again.result.tickets.find((t) => t.id === "11")?.claimed).toBe(true);
    expect(listCalls).toBe(2);
  });

  it("invalidates the GitHub cache after a GitHub ticket edit", async () => {
    const cache = new WorkCache();
    const issues = [issue(10, { body: SPEC }), issue(11, { title: "Old title", body: "Old body", blockedBy: { nodes: [], totalCount: 0 } })];
    let listCalls = 0;
    const gh: GhRunner = async (args, opts) => {
      if (args[0] === "issue" && args[1] === "list") {
        listCalls += 1;
        return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "view" && args[2] === "11") {
        return { ok: true, stdout: JSON.stringify(issues[1]), stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "edit" && args[2] === "11") {
        const title = args[args.indexOf("--title") + 1];
        if (title) issues[1]!.title = title;
        if (opts.stdin !== undefined) issues[1]!.body = opts.stdin;
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
    };
    const { cwd, call } = workSetup({ gh, cache });
    githubDoc(cwd);
    const before = await call<WorkListResult>("work.list", { cwd });
    expect(before.ok && before.result.tickets.find((t) => t.id === "11")?.title).toBe("Old title");
    expect(listCalls).toBe(1);
    const edited = await call<TicketDetailResult>("tickets.update", { cwd, id: "11", action: { kind: "edit", title: "New title", body: "New body" } });
    expect(edited.ok).toBe(true);
    const again = await call<WorkListResult>("work.list", { cwd });
    expect(again.ok && again.result.tickets.find((t) => t.id === "11")?.title).toBe("New title");
    expect(listCalls).toBe(2);
  });

  it("falls back across gh dependency fields for old gh versions and stops on non-field failures", async () => {
    const issues = [
      issue(1, { body: "", blockedBy: undefined, issue_dependencies_summary: { blocked_by: 0 } }),
      issue(2, { body: "", blockedBy: undefined, issue_dependencies_summary: { blocked_by: 1 } }),
    ];
    const calls: string[][] = [];
    const { cwd, call } = workSetup({
      gh: async (args) => {
        calls.push(args);
        if (args.some((a) => a.includes("blockedBy"))) return { ok: false, stdout: "", stderr: "unknown JSON field: blockedBy", code: 1 };
        if (args.some((a) => a.includes("parent"))) return { ok: false, stdout: "", stderr: "unknown JSON field: parent", code: 1 };
        return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
      },
    });
    githubDoc(cwd);
    const res = await call<WorkListResult>("work.list", { cwd });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.tickets.find((t) => t.id === "2")).toMatchObject({ blockers: ["?"], blocked: true, frontier: false });
    expect(calls.every((a) => a[0] === "issue" && a[1] === "list")).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(6);

    let failedCalls = 0;
    const failed = workSetup({
      gh: async () => {
        failedCalls += 1;
        return { ok: false, stdout: "", stderr: "not logged in", code: 1 };
      },
    });
    githubDoc(failed.cwd);
    await failed.call<WorkListResult>("work.list", { cwd: failed.cwd });
    expect(failedCalls).toBe(1);
  });
});


describe("workflow.action and Work list runs", () => {
  it("forwards workflow.action to the Workflow service and returns its runs in work.list (fresh and cached)", async () => {
    const cwd = temp();
    const calls: unknown[] = [];
    const run = {
      sessionId: "s-1",
      cwd,
      action: "to-tickets" as const,
      target: { kind: "spec" as const, key: "scratch:login-flow" },
      targetKey: "scratch:login-flow",
      status: "waiting" as const,
      expected: "new-ticket" as const,
      actions: [],
      title: "to-tickets login-flow",
      sessionState: "idle" as const,
    };
    const workflow: WorkflowService = {
      action: async (input) => {
        calls.push(input);
        if (input.action !== "to-tickets") return { ok: false, code: "action_unavailable", message: "not available" };
        return {
          ok: true,
          result: {
            session: { id: "s-1", cwd, state: "idle", cli: "claude", capabilities: {} as never },
            run,
            reused: false,
          },
        };
      },
      runs: async () => [run],
      check: async () => [run],
      onSessionEvent: () => {},
      onFileChanged: () => {},
      start: async () => {},
      stop: () => {},
    };
    const area = createWorkArea({
      allowed: (p) => (typeof p === "string" && p.startsWith(cwd) ? p : undefined),
      missingInRoots: () => false,
      ghRunner: async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 }),
      originRepo: async () => "acme/widgets",
      workflow,
    });
    const call = async <T>(type: keyof typeof area.handlers, msg: object): Promise<{ ok: true; result: T } | { ok: false; code: string; message: string }> => {
      let out: { ok: true; result: T } | { ok: false; code: string; message: string } | undefined;
      const r: Respond = {
        reply: (result) => (out = { ok: true, result: result as T }),
        fail: (code, message) => (out = { ok: false, code, message }),
      };
      await (area.handlers[type] as (m: never, r: Respond) => unknown)({ type, reqId: "1", ...msg } as never, r);
      return out!;
    };
    const target = { kind: "spec", key: "scratch:login-flow" };
    const res = await call<{ session: { id: string }; run: typeof run; reused: boolean }>("workflow.action", { cwd, action: "to-tickets", target });
    expect(res).toMatchObject({ ok: true, result: { session: { id: "s-1" }, run: { status: "waiting" }, reused: false } });
    expect(calls).toEqual([{ cwd, action: "to-tickets", target }]);
    expect(await call("workflow.action", { cwd, action: "implement-spec", target })).toMatchObject({ ok: false, code: "action_unavailable" });
    // Grilling topics and same-session targets are forwarded to the Workflow service unchanged.
    expect(await call("workflow.action", { cwd, action: "grill-with-docs", topic: "Login Flow" })).toMatchObject({ ok: false, code: "action_unavailable" });
    expect(await call("workflow.action", { cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "s-1" } })).toMatchObject({ ok: false, code: "action_unavailable" });
    expect(calls.slice(-2)).toEqual([
      { cwd, action: "grill-with-docs", topic: "Login Flow" },
      { cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "s-1" } },
    ]);

    const fresh = await call<WorkListResult>("work.list", { cwd });
    expect(fresh.ok && fresh.result.runs).toEqual([run]);
    // The cached Work list still carries fresh run summaries from the Workflow service.
    const cached = await call<WorkListResult>("work.list", { cwd });
    expect(cached.ok && cached.result.runs).toEqual([run]);
  });

  it("answers unknown_type for workflow.action when no Workflow service is wired", async () => {
    const { cwd, call } = setup();
    expect(await call("workflow.action", { cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login" } })).toMatchObject({ ok: false, code: "unknown_type" });
  });
});
