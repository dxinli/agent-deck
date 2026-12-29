// @module-tag user-visible
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorkArea } from "../src/area-work.ts";
import type { Respond } from "../src/dispatch.ts";
import type { ArtifactListResult, SpecListResult, SpecReadResult, TicketDetailResult, TicketUpdateAction, TicketsListResult, TrackerState } from "@agent-deck/protocol";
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
