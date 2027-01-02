// @module-tag user-visible
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_CAPABILITY_KEYS, type CliCapabilities, type CliName, type SessionListItem, type Settings, type WorkListResult, type WorkSpecSummary, type WorkflowRunMeta, type WorkflowRunSummary } from "@agent-deck/protocol";
import { parseSettings } from "../src/settings.ts";
import { createWorkflowService, type WorkflowActionInput, type WorkflowDeps, type WorkflowTui } from "../src/workflow.ts";
import type { GhResult, GhRunner } from "../src/work-tracker.ts";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-workflow-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SPEC_BODY = "## Problem Statement\n\nProblem.\n\n## Solution\n\nFix.\n\n## User Stories\n\n- Story.\n";

const localDoc = (cwd: string) => {
  mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
  writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Issues live in `.scratch/`.");
};
const githubDoc = (cwd: string) => {
  mkdirSync(join(cwd, "docs", "agents"), { recursive: true });
  writeFileSync(join(cwd, "docs", "agents", "issue-tracker.md"), "Use `gh issue list`.");
};
const scratchSpec = (cwd: string, slug: string, text = `# ${slug}\n`) => {
  mkdirSync(join(cwd, ".scratch", slug), { recursive: true });
  writeFileSync(join(cwd, ".scratch", slug, "spec.md"), text);
};
const scratchTicket = (cwd: string, feature: string, file: string, text = "# 01: Ticket\n") => {
  mkdirSync(join(cwd, ".scratch", feature, "issues"), { recursive: true });
  writeFileSync(join(cwd, ".scratch", feature, "issues", file), text);
};

function fakeTui(
  o: {
    createFailure?: { code: string; message: string };
    createGate?: Promise<void>;
    promptFailure?: { code: string; message: string };
    rejectCli?: Record<string, { code: string; message: string }>;
  } = {},
) {
  let seq = 0;
  const rows = new Map<string, SessionListItem>();
  const workflows = new Map<string, WorkflowRunMeta>();
  const created: { cwd: string; name: string; cli?: string; prompt?: string }[] = [];
  const prompts: { sessionId: string; prompt: string }[] = [];
  const tui: WorkflowTui = {
    create: async (req) => {
      if (o.createGate) await o.createGate;
      const rejected = o.rejectCli?.[req.cli ?? "claude"];
      if (rejected) return rejected;
      if (o.createFailure) return o.createFailure;
      created.push(req);
      const id = `session-${++seq}`;
      const row: SessionListItem = {
        id,
        cwd: req.cwd,
        state: "idle",
        cli: (req.cli ?? "claude") as SessionListItem["cli"],
        capabilities: {} as never,
        terminalId: `tui:${id}`,
        title: req.name,
        lastActivity: 0,
        transcript: false,
      };
      rows.set(id, row);
      return { session: row };
    },
    sendPrompt: (sessionId, prompt) => {
      if (o.promptFailure) return o.promptFailure;
      if (!rows.has(sessionId)) return { code: "session_not_found", message: "no such session" };
      prompts.push({ sessionId, prompt });
      return undefined;
    },
    list: () =>
      [...rows.values()].map((r) => {
        const wf = workflows.get(r.id);
        return { ...r, ...(wf && { workflow: { action: wf.action, ...(wf.target && { target: wf.target }), ...(wf.targetKey && { targetKey: wf.targetKey }), ...(wf.expected && { expected: wf.expected }) } }) };
      }),
    workflowRuns: () => [...rows.keys()].flatMap((sessionId) => (workflows.has(sessionId) ? [{ sessionId, cwd: rows.get(sessionId)!.cwd, workflow: workflows.get(sessionId)! }] : [])),
    setWorkflow: (sessionId, workflow) => {
      if (!rows.has(sessionId)) return false;
      if (workflow) workflows.set(sessionId, workflow);
      else workflows.delete(sessionId);
      return true;
    },
  };
  const setState = (id: string, state: SessionListItem["state"]) => {
    const row = rows.get(id)!;
    rows.set(id, { ...row, state });
  };
  const remove = (id: string) => {
    rows.delete(id);
    workflows.delete(id);
  };
  return { tui, created, prompts, rows, workflows, setState, remove };
}

function fakeTimers() {
  let seq = 0;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  return {
    intervals,
    timers: {
      setInterval: (fn: () => void, ms: number) => {
        const id = ++seq;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval: (handle: unknown) => void intervals.delete(handle as number),
    },
    tick: () => {
      for (const { fn } of [...intervals.values()]) fn();
    },
  };
}

const ghIssues = () => {
  const issues: Record<string, unknown>[] = [];
  const gh: GhRunner = async (args): Promise<GhResult> => {
    if (args[0] === "issue" && args[1] === "list") return { ok: true, stdout: JSON.stringify(issues), stderr: "" };
    return { ok: false, stdout: "", stderr: "unexpected gh call", code: 1 };
  };
  const issue = (number: number, extra: Record<string, unknown> = {}) => ({
    number,
    title: `Issue ${number}`,
    body: "",
    state: "OPEN",
    labels: [] as { name: string }[],
    assignees: [] as { login: string }[],
    blockedBy: { nodes: [], totalCount: 0 },
    subIssuesSummary: null,
    parent: null,
    ...extra,
  });
  return { issues, gh, issue };
};

const cliCaps = (prefix: string): CliCapabilities => ({
  ...(Object.fromEntries(CLI_CAPABILITY_KEYS.map((k) => [k, { supported: true }])) as CliCapabilities),
  skillInvocation: { supported: true, skillInvocationPrefix: prefix },
});
const CLI_CAPS: Record<CliName, CliCapabilities> = { claude: cliCaps("/"), pi: cliCaps("/skill:"), codex: cliCaps("$") };

const setup = (o: { cwd?: string; gh?: GhRunner; origin?: (cwd: string) => Promise<string | undefined>; now?: () => number; pollMs?: number; tui?: ReturnType<typeof fakeTui>; timers?: ReturnType<typeof fakeTimers>; settings?: () => Settings } = {}) => {
  const cwd = o.cwd ?? temp();
  const tui = o.tui ?? fakeTui();
  const ft = o.timers ?? fakeTimers();
  const runsChanged: { cwd: string; runs: WorkflowRunSummary[] }[] = [];
  const workChanged: string[] = [];
  let clock = 1_000_000;
  const now = o.now ?? (() => clock);
  const gh: GhRunner = o.gh ?? (async () => ({ ok: false, stdout: "", stderr: "gh unavailable", code: 1 }));
  const service = createWorkflowService({
    allowed: (p) => (typeof p === "string" && (p === cwd || p.startsWith(cwd)) ? p : undefined),
    missingInRoots: () => false,
    tui: tui.tui,
    ghRunner: gh,
    cliCapabilities: (cli) => CLI_CAPS[cli],
    originRepo: o.origin ?? (async () => "acme/widgets"),
    now,
    ...(o.settings && { settings: o.settings }),
    ...(o.pollMs !== undefined && { pollMs: o.pollMs }),
    timers: ft.timers,
    onRunsChanged: (c, runs) => runsChanged.push({ cwd: c, runs }),
    onWorkChanged: (c) => workChanged.push(c),
  });
  return { cwd, tui, service, runsChanged, workChanged, ft, advance: (ms: number) => ((clock += ms), clock), get now() { return clock; } };
};

describe("Workflow action execution (to-tickets)", () => {
  it("creates a Claude Session in the Project cwd with the local ref prompt, persists the baseline, and reuses the active run", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };

    const first = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(s.tui.created).toEqual([{ cwd: s.cwd, name: "to-tickets login-flow", cli: "claude", prompt: "/to-tickets .scratch/login-flow/spec.md" }]);
    expect(first.result.reused).toBe(false);
    expect(first.result.session.id).toBe("session-1");
    expect(first.result.run).toMatchObject({ sessionId: "session-1", action: "to-tickets", target, targetKey: "scratch:login-flow", status: "waiting", sessionState: "idle", expected: "new-ticket", title: "to-tickets login-flow" });
    const meta = s.tui.workflows.get("session-1")!;
    expect(meta).toMatchObject({ action: "to-tickets", stage: "to-tickets", target, targetKey: "scratch:login-flow", expected: "new-ticket", baseline: { ticketIds: [], specKeys: ["scratch:login-flow"] }, startedAt: s.now });
    // The new run was broadcast and the Work cache invalidated.
    expect(s.runsChanged.at(-1)?.runs.map((r) => r.sessionId)).toEqual(["session-1"]);
    expect(s.workChanged).toContain(s.cwd);

    // A second click on the same target while the run is active reuses the Session and creates nothing new.
    const second = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(second).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" } } });
    expect(s.tui.created).toHaveLength(1);

    // A different Spec is independent (not blocked by the first target's lock).
    scratchSpec(s.cwd, "other-flow");
    const other = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:other-flow" } });
    expect(other.ok && other.result.reused).toBe(false);
    expect(s.tui.created).toHaveLength(2);
    expect(s.tui.created[1]).toMatchObject({ name: "to-tickets other-flow", prompt: "/to-tickets .scratch/other-flow/spec.md" });
  });

  it("completes when a new Ticket appears under the target Spec, does not close the Session, and stops the run lock", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    const first = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(first.ok && first.result.run.status).toBe("waiting");
    // Local `.scratch` runs never start the GitHub poll timer; local completion is driven by fs.changed.
    expect(s.ft.intervals.size).toBe(0);

    // Baseline includes only the tickets that existed at launch: a new ticket 02 completes the run.
    scratchTicket(s.cwd, "login-flow", "02-new.md", "# 02: New\n");
    s.workChanged.length = 0;
    s.runsChanged.length = 0;
    const status = await s.service.check(s.cwd, { refresh: "full" });
    expect(status[0]).toMatchObject({ status: "complete", sessionState: "idle" });
    expect(s.tui.rows.get("session-1")!.state).toBe("idle");
    expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("complete");
    expect(s.workChanged).toContain(s.cwd);
    // Complete is not active: the timer stops and clicking to-tickets now fails applicability (the Spec has Tickets).
    expect(s.ft.intervals.size).toBe(0);
    const again = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(again).toMatchObject({ ok: false, code: "action_unavailable" });
  });

  it("derives running, waiting, exited and complete from Session state + ticket appearance without reading transcripts", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    s.runsChanged.length = 0;

    s.tui.setState("session-1", "running");
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("running");
    s.tui.setState("session-1", "needs_input");
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("waiting");
    s.tui.setState("session-1", "exited");
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("exited");
    // An exited run is not active: its lock is released and the timer stops.
    expect(s.ft.intervals.size).toBe(0);
    const next = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(next.ok && next.result.reused).toBe(false);
    expect(next.ok && next.result.session.id).toBe("session-2");
    // Producing the artifact makes the run complete even though its Session later exits.
    scratchTicket(s.cwd, "login-flow", "01-done.md");
    const runs = await s.service.check(s.cwd, { refresh: "full" });
    expect(runs.find((r) => r.sessionId === "session-1")).toMatchObject({ status: "complete", sessionState: "exited" });
  });

  it("starts a GitHub Spec run with the #issue ref and completes after a sub-issue or Part of #N Ticket appears", async () => {
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(125, { title: "Login spec", body: SPEC_BODY }));
    const s = setup({ gh });
    githubDoc(s.cwd);
    const target = { kind: "spec" as const, key: "github:125" };
    const first = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(s.tui.created[0]).toEqual({ cwd: s.cwd, name: "to-tickets #125", cli: "claude", prompt: "/to-tickets #125" });
    expect(first.result.run).toMatchObject({ status: "waiting", target });
    expect(s.tui.workflows.get("session-1")?.baseline).toEqual({ specKeys: ["github:125"], ticketIds: [] });
    expect([...s.ft.intervals.values()].map((i) => i.ms)).toEqual([15_000]);

    issues.push(issue(126, { title: "Child ticket", parent: { number: 125 } }));
    s.runsChanged.length = 0;
    const runs = await s.service.check(s.cwd, { refresh: "full" });
    expect(runs[0]).toMatchObject({ status: "complete" });
    expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("complete");
    expect(s.ft.intervals.size).toBe(0);
  });

  it("completes a GitHub Spec run when a Part of #N Ticket appears and polls GitHub only while an expected run is active", async () => {
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(125, { title: "Login spec", body: SPEC_BODY }));
    const s = setup({ gh });
    githubDoc(s.cwd);
    await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "github:125" } });
    s.runsChanged.length = 0;
    // Timer tick triggers a full GitHub refresh.
    issues.push(issue(127, { title: "Part-of ticket", body: "Part of #125" }));
    s.ft.tick();
    await vi.waitFor(() => expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("complete"));
    expect(s.ft.intervals.size).toBe(0);
  });

  it("serializes concurrent actions on one target: one Session is created and the other request reuses it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tui = fakeTui({ createGate: gate });
    const s = setup({ tui });
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    const a = s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    const b = s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok && rb.ok).toBe(true);
    if (!ra.ok || !rb.ok) return;
    expect(s.tui.created).toHaveLength(1);
    expect([ra.result.reused, rb.result.reused].sort()).toEqual([false, true]);
    expect(ra.result.session.id).toBe("session-1");
    expect(rb.result.session.id).toBe("session-1");
  });

  const localTarget = { kind: "spec" as const, key: "scratch:login-flow" };
  const requestErrorCases: { name: string; cwd?: string; request: Omit<WorkflowActionInput, "cwd">; code: string }[] = [
    { name: "a cwd outside the roots", cwd: "/etc/passwd", request: { action: "to-tickets", target: localTarget }, code: "path_not_allowed" },
    { name: "an unknown action", request: { action: "review", target: localTarget }, code: "bad_request" },
    { name: "a Grill request with a target", request: { action: "grill-with-docs", target: localTarget }, code: "bad_request" },
    { name: "to-spec with a Spec target", request: { action: "to-spec", target: localTarget }, code: "action_unavailable" },
    { name: "to-tickets without a target", request: { action: "to-tickets" }, code: "bad_request" },
    { name: "to-tickets with a Ticket target", request: { action: "to-tickets", target: { kind: "ticket", id: "1" } }, code: "bad_request" },
    { name: "to-tickets with a malformed Spec key", request: { action: "to-tickets", target: { kind: "spec", key: "nope" } }, code: "bad_request" },
    { name: "to-tickets on a missing Spec", request: { action: "to-tickets", target: { kind: "spec", key: "scratch:missing" } }, code: "not_found" },
    { name: "to-tickets on a closed Spec", request: { action: "to-tickets", target: { kind: "spec", key: "scratch:done-flow" } }, code: "target_closed" },
    { name: "to-tickets on a Spec with linked Tickets", request: { action: "to-tickets", target: localTarget }, code: "action_unavailable" },
  ];
  it.each(requestErrorCases)("rejects $name with $code", async ({ cwd, request, code }) => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchSpec(s.cwd, "done-flow", "# Done\n\nStatus: closed\n");
    scratchTicket(s.cwd, "login-flow", "01-existing.md");
    expect(await s.service.action({ cwd: cwd ?? s.cwd, ...request })).toMatchObject({ ok: false, code });
  });

  it.each([
    { name: "a failed gh call", gh: async (): Promise<GhResult> => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }), origin: undefined, code: "gh_failed" },
    { name: "a Project without an origin remote", gh: async (): Promise<GhResult> => ({ ok: true, stdout: "[]", stderr: "" }), origin: async () => undefined, code: "tracker_unavailable" },
  ])("reports $name as $code for a GitHub Spec target", async ({ gh, origin, code }) => {
    const s = setup({ gh, ...(origin && { origin }) });
    githubDoc(s.cwd);
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "github:125" } })).toMatchObject({ ok: false, code });
  });

  it("rejects a wayfinder map pseudo-row as a Spec target", async () => {
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(20, { title: "Map", body: "Notes", labels: [{ name: "wayfinder:map" }] }));
    const mapSetup = setup({ gh });
    githubDoc(mapSetup.cwd);
    expect(await mapSetup.service.action({ cwd: mapSetup.cwd, action: "to-tickets", target: { kind: "spec", key: "github:20" } })).toMatchObject({ ok: false, code: "action_unavailable" });
  });

  it.each([
    { name: "a missing CLI", failure: { code: "claude_missing", message: "Claude CLI is not installed" } },
    { name: "a CLI without prompt delivery", failure: { code: "prompt_delivery_unsupported", message: "Codex has no startup readiness signal" } },
  ])("passes through $name create failure without creating a Session", async ({ failure }) => {
    const s = setup({ tui: fakeTui({ createFailure: failure }) });
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target: localTarget })).toMatchObject({ ok: false, code: failure.code });
    expect(s.tui.rows.size).toBe(0);
    expect(s.tui.workflows.size).toBe(0);
  });

  it("rechecks local .scratch changes on fs.changed and rebuilds monitoring from Session records after restart", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    s.runsChanged.length = 0;
    const ticketPath = join(s.cwd, ".scratch", "login-flow", "issues", "01-new.md");
    scratchTicket(s.cwd, "login-flow", "01-new.md");
    s.service.onFileChanged(ticketPath);
    await vi.waitFor(() => expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("complete"));

    // Restart: a fresh service rebuilds runs and timers from the persisted Session workflow metadata.
    const restarted = setup({ cwd: s.cwd, tui: s.tui });
    const runs = await restarted.service.runs(s.cwd);
    expect(runs[0]).toMatchObject({ sessionId: "session-1", status: "complete" });
    await restarted.service.start();
    expect(restarted.ft.intervals.size).toBe(0);

    // An active restored run gets its monitor timer; deleting its Session removes the run and broadcasts [].
    const tui2 = fakeTui();
    const active = setup({ tui: tui2 });
    localDoc(active.cwd);
    scratchSpec(active.cwd, "login-flow");
    await active.service.action({ cwd: active.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    const restarted2 = setup({ cwd: active.cwd, tui: tui2 });
    await restarted2.service.start();
    expect(restarted2.ft.intervals.size).toBe(0);
    restarted2.runsChanged.length = 0;
    tui2.remove("session-1");
    restarted2.service.onSessionEvent({ sessionId: "session-1", cwd: restarted2.cwd, kind: "deleted" });
    await vi.waitFor(() => expect(restarted2.runsChanged.at(-1)?.runs).toEqual([]));
    expect(restarted2.ft.intervals.size).toBe(0);
  });

  it("does not poll GitHub for runs without an expected artifact nor when no run is active", async () => {
    const { gh } = ghIssues();
    let ghCalls = 0;
    const counted: GhRunner = async (args, opts) => ((ghCalls += 1), gh(args, opts));
    const s = setup({ gh: counted });
    githubDoc(s.cwd);
    await s.service.check(s.cwd, { refresh: "full" });
    expect(ghCalls).toBe(0);
    expect(s.ft.intervals.size).toBe(0);

    // An implement run (expected artifact none) follows the Session state only and never starts GitHub polling.
    const tui = fakeTui();
    const tui2 = setup({ cwd: s.cwd, gh: counted, tui });
    await tui.tui.create({ cwd: s.cwd, name: "implement #125", cli: "pi" });
    tui.tui.setWorkflow("session-1", { action: "implement-spec", target: { kind: "spec", key: "github:125" }, targetKey: "github:125", expected: "none" });
    tui.setState("session-1", "running");
    const runs = await tui2.service.check(s.cwd, { refresh: "full" });
    expect(runs[0]).toMatchObject({ status: "running", expected: "none" });
    expect(ghCalls).toBe(0);
    expect(tui2.ft.intervals.size).toBe(0);
  });

  it("does not poll GitHub for Grilling artifact runs on a GitHub project and completes them from fs.changed", async () => {
    let ghCalls = 0;
    const { gh } = ghIssues();
    const counted: GhRunner = async (args, opts) => ((ghCalls += 1), gh(args, opts));
    const s = setup({ gh: counted });
    githubDoc(s.cwd);
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    const published = await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } });
    expect(published.ok).toBe(true);
    expect(s.ft.intervals.size).toBe(0);
    expect(ghCalls).toBe(0);
    mkdirSync(join(s.cwd, ".scratch", "login-flow"), { recursive: true });
    const file = join(s.cwd, ".scratch", "login-flow", "grilling.html");
    writeFileSync(file, "<title>Notes</title>");
    s.runsChanged.length = 0;
    // The Work pane watches the existing Project root on a fresh project and reports it as fs.changed.
    s.service.onFileChanged(s.cwd);
    await vi.waitFor(() => expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("complete"));
    expect(ghCalls).toBe(0);
    expect(s.ft.intervals.size).toBe(0);
  });
});

describe("implement-spec / implement actions", () => {
  it("starts implement-spec on an open Spec with linked Tickets using Pi, stores no expected artifact and follows the Session state only", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchTicket(s.cwd, "login-flow", "01-existing.md");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    const first = await s.service.action({ cwd: s.cwd, action: "implement-spec", target });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(s.tui.created).toEqual([{ cwd: s.cwd, name: "implement-spec login-flow", cli: "pi", prompt: "/skill:implement-spec .scratch/login-flow/spec.md" }]);
    expect(first.result.run).toMatchObject({ sessionId: "session-1", action: "implement-spec", stage: "implement-spec", target, targetKey: "scratch:login-flow", status: "waiting", expected: "none", sessionState: "idle" });
    expect(s.tui.workflows.get("session-1")).toEqual({ action: "implement-spec", stage: "implement-spec", target, targetKey: "scratch:login-flow", expected: "none", startedAt: s.now });
    // No expected artifact -> no monitor timer and never complete.
    expect(s.ft.intervals.size).toBe(0);
    const checkState = async (state: SessionListItem["state"]) => {
      s.tui.setState("session-1", state);
      const runs = await s.service.check(s.cwd, { refresh: "cached" });
      return runs.find((r) => r.sessionId === "session-1");
    };
    expect(await checkState("running")).toMatchObject({ status: "running", expected: "none" });
    expect(await checkState("needs_input")).toMatchObject({ status: "waiting", expected: "none" });
    expect(await checkState("idle")).toMatchObject({ status: "waiting", expected: "none" });
    s.runsChanged.length = 0;
    expect(await checkState("exited")).toMatchObject({ status: "exited", expected: "none" });
    expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("exited");
    // The exited run row persists while the Session exists.
    expect(s.tui.rows.has("session-1")).toBe(true);
    expect((await s.service.runs(s.cwd)).map((r) => r.sessionId)).toEqual(["session-1"]);
  });

  it("starts implement-spec on a GitHub Spec using the issue ref, and does not poll GitHub for the implement run", async () => {
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(125, { title: "Login spec", body: SPEC_BODY }));
    issues.push(issue(126, { title: "Child ticket", parent: { number: 125 } }));
    let ghCalls = 0;
    const counted: GhRunner = async (args, opts) => ((ghCalls += 1), gh(args, opts));
    const s = setup({ gh: counted });
    githubDoc(s.cwd);
    const res = await s.service.action({ cwd: s.cwd, action: "implement-spec", target: { kind: "spec", key: "github:125" } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(s.tui.created).toEqual([{ cwd: s.cwd, name: "implement-spec #125", cli: "pi", prompt: "/skill:implement-spec #125" }]);
    expect(res.result.run).toMatchObject({ action: "implement-spec", target: { kind: "spec", key: "github:125" }, status: "waiting", expected: "none" });
    expect(s.ft.intervals.size).toBe(0);
    const before = ghCalls;
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(ghCalls).toBe(before);
  });

  it("starts implement on a local Ticket with the relative .scratch path, reuses an active run and runs different Tickets in parallel", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchTicket(s.cwd, "login-flow", "01-add-form.md");
    scratchTicket(s.cwd, "login-flow", "02-other.md");
    const target = { kind: "ticket" as const, id: "login-flow/01" };
    const first = await s.service.action({ cwd: s.cwd, action: "implement", target });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(s.tui.created).toEqual([{ cwd: s.cwd, name: "implement login-flow/01", cli: "pi", prompt: "/skill:implement .scratch/login-flow/issues/01-add-form.md" }]);
    expect(s.tui.workflows.get("session-1")).toEqual({ action: "implement", stage: "implement", target, targetKey: "login-flow/01", expected: "none", startedAt: s.now });
    expect(first.result.run).toMatchObject({ sessionId: "session-1", action: "implement", target, targetKey: "login-flow/01", status: "waiting", expected: "none" });

    // The same Ticket reuses the active Session; another Ticket starts its own run.
    const again = await s.service.action({ cwd: s.cwd, action: "implement", target });
    expect(again).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" } } });
    const other = await s.service.action({ cwd: s.cwd, action: "implement", target: { kind: "ticket", id: "login-flow/02" } });
    expect(other).toMatchObject({ ok: true, result: { reused: false, session: { id: "session-2" } } });
    expect(s.tui.created).toHaveLength(2);

    // Once the Session exits, the action still opens that existing Session instead of creating a new one or sending a prompt.
    s.tui.setState("session-1", "exited");
    const afterExit = await s.service.action({ cwd: s.cwd, action: "implement", target });
    expect(afterExit).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" }, run: { status: "exited" } } });
    expect(s.tui.created).toHaveLength(2);
    expect(s.tui.prompts).toEqual([]);
  });

  it("implement-spec only opens the existing Session (alive or exited) and never creates one or sends a prompt again", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchTicket(s.cwd, "login-flow", "01-add-form.md");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    const first = await s.service.action({ cwd: s.cwd, action: "implement-spec", target });
    expect(first.ok && first.result.reused).toBe(false);

    s.tui.setState("session-1", "running");
    const whileRunning = await s.service.action({ cwd: s.cwd, action: "implement-spec", target });
    expect(whileRunning).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" } } });

    s.tui.setState("session-1", "idle");
    const whileIdle = await s.service.action({ cwd: s.cwd, action: "implement-spec", target });
    expect(whileIdle).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" } } });

    s.tui.setState("session-1", "exited");
    const afterExit = await s.service.action({ cwd: s.cwd, action: "implement-spec", target });
    expect(afterExit).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" }, run: { sessionId: "session-1", status: "exited" } } });
    expect(s.tui.created).toHaveLength(1);
    expect(s.tui.prompts).toEqual([]);
  });

  it("starts implement on a GitHub Ticket with the #issue ref", async () => {
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(125, { title: "Login spec", body: SPEC_BODY }));
    issues.push(issue(126, { title: "Add form", body: "Ticket body" }));
    const s = setup({ gh });
    githubDoc(s.cwd);
    const target = { kind: "ticket" as const, id: "126" };
    const res = await s.service.action({ cwd: s.cwd, action: "implement", target });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(s.tui.created).toEqual([{ cwd: s.cwd, name: "implement #126", cli: "pi", prompt: "/skill:implement #126" }]);
    expect(res.result.run).toMatchObject({ action: "implement", target, targetKey: "126", status: "waiting", expected: "none" });
    expect(s.ft.intervals.size).toBe(0);
  });

  it("resolves global per-action CLI settings and Project overrides when the action starts, affecting only later actions", async () => {
    let settings = parseSettings({ workflow: { toTickets: "pi", implementSpec: "claude", implement: "claude" } });
    const s = setup({ settings: () => settings });
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchTicket(s.cwd, "login-flow", "01-add-form.md");
    scratchTicket(s.cwd, "login-flow", "02-other.md");
    // Implement uses the global Claude override (skill invocation syntax for Claude).
    const impl = await s.service.action({ cwd: s.cwd, action: "implement", target: { kind: "ticket", id: "login-flow/01" } });
    expect(impl.ok).toBe(true);
    expect(s.tui.created[0]).toEqual({ cwd: s.cwd, name: "implement login-flow/01", cli: "claude", prompt: "/implement .scratch/login-flow/issues/01-add-form.md" });
    // implement-spec uses the global Claude override too.
    const spec = await s.service.action({ cwd: s.cwd, action: "implement-spec", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(spec.ok).toBe(true);
    expect(s.tui.created[1]).toEqual({ cwd: s.cwd, name: "implement-spec login-flow", cli: "claude", prompt: "/implement-spec .scratch/login-flow/spec.md" });

    // A Project override wins over the global value, and changing settings only affects the next action.
    settings = parseSettings({
      workflow: { toTickets: "pi", implementSpec: "claude", implement: "claude" },
      projects: { overrides: { local: { [s.cwd]: { workflow: { implement: "pi" } } } } },
    });
    const next = await s.service.action({ cwd: s.cwd, action: "implement", target: { kind: "ticket", id: "login-flow/02" } });
    expect(next.ok).toBe(true);
    expect(s.tui.created[2]).toEqual({ cwd: s.cwd, name: "implement login-flow/02", cli: "pi", prompt: "/skill:implement .scratch/login-flow/issues/02-other.md" });
    // The first run keeps its original CLI and prompt; only future actions see the new setting.
    expect(s.tui.created[0]).toMatchObject({ cli: "claude", prompt: "/implement .scratch/login-flow/issues/01-add-form.md" });

    // to-tickets follows its own override.
    scratchSpec(s.cwd, "other-flow");
    const tickets = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:other-flow" } });
    expect(tickets.ok).toBe(true);
    expect(s.tui.created[3]).toEqual({ cwd: s.cwd, name: "to-tickets other-flow", cli: "pi", prompt: "/skill:to-tickets .scratch/other-flow/spec.md" });
  });

  it("returns prompt_delivery_unsupported when a per-action setting selects Codex (no startup readiness) without creating a Session", async () => {
    const settings = parseSettings({ workflow: { implementSpec: "codex" } });
    const tui = fakeTui({ rejectCli: { codex: { code: "prompt_delivery_unsupported", message: "Codex reports SessionStart only on the first prompt" } } });
    const s = setup({ tui, settings: () => settings });
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchTicket(s.cwd, "login-flow", "01-add-form.md");
    const res = await s.service.action({ cwd: s.cwd, action: "implement-spec", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(res).toMatchObject({ ok: false, code: "prompt_delivery_unsupported", message: expect.stringContaining("SessionStart") });
    expect(s.tui.created).toEqual([]);
    expect(s.tui.rows.size).toBe(0);
    expect(s.tui.workflows.size).toBe(0);
  });

  const implementErrorCases: { name: string; request: Omit<WorkflowActionInput, "cwd">; code: string }[] = [
    { name: "implement with a Spec target", request: { action: "implement", target: { kind: "spec", key: "scratch:login-flow" } }, code: "bad_request" },
    { name: "implement-spec with a Ticket target", request: { action: "implement-spec", target: { kind: "ticket", id: "login-flow/01" } }, code: "bad_request" },
    { name: "implement with an empty Ticket id", request: { action: "implement", target: { kind: "ticket", id: "" } }, code: "bad_request" },
    { name: "implement-spec on a Spec without linked Tickets", request: { action: "implement-spec", target: { kind: "spec", key: "scratch:no-tickets" } }, code: "action_unavailable" },
    { name: "implement-spec on a closed Spec", request: { action: "implement-spec", target: { kind: "spec", key: "scratch:closed-flow" } }, code: "target_closed" },
    { name: "implement on a missing Ticket", request: { action: "implement", target: { kind: "ticket", id: "login-flow/99" } }, code: "not_found" },
    { name: "implement on a closed Ticket", request: { action: "implement", target: { kind: "ticket", id: "login-flow/02" } }, code: "target_closed" },
  ];
  it.each(implementErrorCases)("rejects $name with $code", async ({ request, code }) => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchSpec(s.cwd, "no-tickets", "# No tickets\n");
    scratchSpec(s.cwd, "closed-flow", "# Closed\n\nStatus: closed\n");
    scratchTicket(s.cwd, "login-flow", "01-add-form.md");
    scratchTicket(s.cwd, "login-flow", "02-done.md", "# 02: Done\n\nStatus: resolved\n");
    expect(await s.service.action({ cwd: s.cwd, ...request })).toMatchObject({ ok: false, code });
  });

  it("passes through the missing CLI failure for implement actions", async () => {
    const missing = setup({ tui: fakeTui({ createFailure: { code: "pi_missing", message: "the Pi CLI is not installed" } }) });
    localDoc(missing.cwd);
    scratchSpec(missing.cwd, "login-flow");
    scratchTicket(missing.cwd, "login-flow", "01-add-form.md");
    expect(await missing.service.action({ cwd: missing.cwd, action: "implement", target: { kind: "ticket", id: "login-flow/01" } })).toMatchObject({ ok: false, code: "pi_missing" });
  });

  it("reports GitHub ticket tracker failures explicitly", async () => {
    const failedGh = setup({ gh: async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }) });
    githubDoc(failedGh.cwd);
    expect(await failedGh.service.action({ cwd: failedGh.cwd, action: "implement", target: { kind: "ticket", id: "126" } })).toMatchObject({ ok: false, code: "gh_failed" });
  });
});

describe("Workflow target lock and snapshot merge", () => {
  it("reuses an active to-tickets run when another action targets the same Spec before checking availability", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    const first = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(first.ok && first.result.reused).toBe(false);
    const other = await s.service.action({ cwd: s.cwd, action: "implement-spec", target });
    expect(other).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" } } });
    expect(s.tui.created).toHaveLength(1);
    expect(other.ok && other.result.run).toMatchObject({ action: "to-tickets", expected: "new-ticket" });
  });

  it("reuses an active run on the same target started by another action", async () => {
    const tui = fakeTui();
    const s = setup({ tui });
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const tag = { cwd: s.cwd, name: "implement-spec login-flow", cli: "pi" as const };
    await tui.tui.create(tag);
    tui.setState("session-1", "running");
    tui.tui.setWorkflow("session-1", {
      action: "implement-spec",
      target: { kind: "spec", key: "scratch:login-flow" },
      targetKey: "scratch:login-flow",
      expected: "none",
    });
    const res = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(res).toMatchObject({ ok: true, result: { reused: true, session: { id: "session-1" } } });
    expect(tui.created).toHaveLength(1);
    expect(res.ok && res.result.run).toMatchObject({ action: "implement-spec", status: "running", expected: "none" });
  });

  it("keeps a completed run complete when a work.list result reveals the new Ticket before the monitor tick", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    const work = {
      specs: [{ source: "scratch" as const, slug: "login-flow", title: "login-flow", path: join(s.cwd, ".scratch", "login-flow", "spec.md"), status: "open" as const }],
      tickets: [
        {
          id: "login-flow/01",
          title: "Ticket",
          source: "scratch" as const,
          status: "open",
          labels: [],
          blockers: [],
          blocked: false,
          claimed: false,
          completed: false,
          frontier: true,
          feature: "login-flow",
          parentKey: "scratch:login-flow",
        },
      ],
      artifacts: [],
      tracker: { kind: "local" as const, available: true as const },
      source: "scratch" as const,
      fallback: false,
    };
    const fromList = await s.service.runs(s.cwd, work);
    expect(fromList[0]).toMatchObject({ status: "complete" });
    // The next state change check uses the merged snapshot and does not flip the completed run back to waiting.
    const after = await s.service.check(s.cwd, { refresh: "cached" });
    expect(after[0]).toMatchObject({ status: "complete" });
  });

  it("broadcasts run changes reconciled during workflow.runs() (work.list) and does not lose the next check broadcast", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };
    await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    s.runsChanged.length = 0;
    s.workChanged.length = 0;
    const work: WorkListResult = {
      specs: [{ source: "scratch", slug: "login-flow", title: "login-flow", path: join(s.cwd, ".scratch", "login-flow", "spec.md"), status: "open" }],
      tickets: [
        { id: "login-flow/01", title: "Ticket", source: "scratch", status: "open", labels: [], blockers: [], blocked: false, claimed: false, completed: false, frontier: true, feature: "login-flow", parentKey: "scratch:login-flow" },
      ],
      artifacts: [],
      tracker: { kind: "local", available: true },
      source: "scratch",
      fallback: false,
    };
    const fromList = await s.service.runs(s.cwd, work);
    expect(fromList[0]).toMatchObject({ status: "complete" });
    expect(s.runsChanged).toHaveLength(1);
    expect(s.runsChanged[0]).toMatchObject({ cwd: s.cwd, runs: [expect.objectContaining({ sessionId: "session-1", status: "complete" })] });
    expect(s.workChanged).toEqual([s.cwd]);
    // The change was already broadcast, so the next check does not duplicate it.
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged).toHaveLength(1);
  });

  it("broadcasts a Spec linked during workflow.runs() and does not skip later notifications", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: "session-1" } });
    s.runsChanged.length = 0;
    s.workChanged.length = 0;
    const spec = (slug: string): WorkSpecSummary => ({ source: "scratch", slug, title: slug, path: join(s.cwd, ".scratch", slug, "spec.md"), status: "open", mtime: slug === "login-flow" ? 2_000 : 1_000 });
    const work: WorkListResult = { specs: [spec("legacy"), spec("login-flow")], tickets: [], artifacts: [], tracker: { kind: "local", available: true }, source: "scratch", fallback: false };
    const list = await s.service.runs(s.cwd, work);
    expect(list[0]).toMatchObject({ sessionId: "session-1", linkedSpecKey: "scratch:login-flow", stage: "to-tickets", actions: ["to-tickets"] });
    expect(s.runsChanged).toHaveLength(1);
    expect(s.runsChanged[0]?.runs[0]).toMatchObject({ linkedSpecKey: "scratch:login-flow", stage: "to-tickets" });
    expect(s.workChanged).toEqual([s.cwd]);
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged).toHaveLength(1);
  });
});

describe("Grilling actions and publish notes (ADR-0046)", () => {
  it("creates a targetless Claude Session named after the topic with the slug conventions, allowing parallel Grilling runs", async () => {
    const s = setup();
    const first = await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(s.tui.created).toEqual([
      {
        cwd: s.cwd,
        name: "Login Flow",
        cli: "claude",
        prompt: expect.stringContaining("/grill-with-docs Login Flow"),
      },
    ]);
    const prompt = s.tui.created[0]!.prompt!;
    expect(prompt).toContain("feature slug: login-flow");
    expect(prompt).toContain(".scratch/login-flow/grilling.html");
    expect(first.result.reused).toBe(false);
    expect(first.result.run).toMatchObject({
      sessionId: "session-1",
      action: "grill-with-docs",
      status: "waiting",
      expected: "none",
      actions: ["to-spec", "publish-notes"],
      topic: "Login Flow",
      slug: "login-flow",
      title: "Login Flow",
      sessionState: "idle",
    });
    expect(first.result.run.target).toBeUndefined();
    expect(s.tui.workflows.get("session-1")).toMatchObject({ action: "grill-with-docs", stage: "grill-with-docs", expected: "none", topic: "Login Flow", slug: "login-flow", startedAt: s.now });
    expect(s.tui.workflows.get("session-1")).not.toHaveProperty("target");

    // Multiple Grilling runs are allowed in parallel: no target lock and no reuse.
    const second = await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Billing flow" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.result.reused).toBe(false);
    expect(second.result.session.id).toBe("session-2");
    expect(s.tui.created).toHaveLength(2);
    expect(s.tui.created[1]).toMatchObject({ name: "Billing flow", prompt: expect.stringContaining(".scratch/billing-flow/grilling.html") });
    const runs = await s.service.runs(s.cwd);
    expect(runs).toHaveLength(2);
    expect(runs.map((r) => r.sessionId).sort()).toEqual(["session-1", "session-2"]);
    expect(runs.every((r) => r.action === "grill-with-docs" && r.slug)).toBe(true);

    // A non-ASCII topic falls back to grill-YYYYMMDD for both the slug and the artifact path.
    const chinese = await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "登录流程" });
    expect(chinese.ok).toBe(true);
    if (!chinese.ok) return;
    const slug = s.tui.workflows.get(chinese.result.session.id)!.slug!;
    expect(slug).toMatch(/^grill-\d{8}$/);
    expect(chinese.result.run).toMatchObject({ topic: "登录流程", slug });
    expect(s.tui.created[2]!.prompt).toContain(`.scratch/${slug}/grilling.html`);
  });

  const grillErrorCases: { name: string; request: Omit<WorkflowActionInput, "cwd">; cwd?: string; code: string }[] = [
    { name: "a blank topic", request: { action: "grill-with-docs", topic: "   " }, code: "bad_request" },
    { name: "a missing topic", request: { action: "grill-with-docs" }, code: "bad_request" },
    { name: "a Grill request with a target", request: { action: "grill-with-docs", topic: "X", target: { kind: "spec", key: "scratch:x" } }, code: "bad_request" },
    { name: "a cwd outside the roots", request: { action: "grill-with-docs", topic: "X" }, cwd: "/etc/passwd", code: "path_not_allowed" },
    { name: "an unknown action", request: { action: "review", topic: "X" }, code: "bad_request" },
  ];
  it.each(grillErrorCases)("rejects Grill with $name as $code", async ({ request, cwd, code }) => {
    const s = setup();
    expect(await s.service.action({ cwd: cwd ?? s.cwd, ...request })).toMatchObject({ ok: false, code });
  });

  it("passes through a CLI create failure for Grill", async () => {
    const missing = setup({ tui: fakeTui({ createFailure: { code: "claude_missing", message: "Claude CLI is not installed" } }) });
    expect(await missing.service.action({ cwd: missing.cwd, action: "grill-with-docs", topic: "Login Flow" })).toMatchObject({ ok: false, code: "claude_missing" });
  });

  it("publishes notes only at an idle Session, baselines the artifact, marks the run published without closing the Session and stops monitoring", async () => {
    const s = setup();
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    const res = await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(s.tui.prompts).toHaveLength(1);
    expect(s.tui.prompts[0]!.sessionId).toBe("session-1");
    expect(s.tui.prompts[0]!.prompt).toContain(".scratch/login-flow/grilling.html");
    expect(s.tui.prompts[0]!.prompt).toContain("Updated");
    expect(s.tui.prompts[0]!.prompt).toContain("ADR");
    expect(s.tui.prompts[0]!.prompt).toContain("CONTEXT");
    expect(s.tui.prompts[0]!.prompt.toLowerCase()).toContain("diff");
    expect(s.tui.workflows.get("session-1")).toMatchObject({
      action: "grill-with-docs",
      expected: "grilling-artifact",
      topic: "Login Flow",
      slug: "login-flow",
      baseline: { artifactPath: ".scratch/login-flow/grilling.html", artifactMtime: 0 },
    });
    expect(res.result.reused).toBe(false);
    expect(res.result.run).toMatchObject({ status: "waiting", expected: "grilling-artifact", sessionState: "idle", actions: ["to-spec", "publish-notes"] });
    // Local Grilling artifacts never start the GitHub poll timer.
    expect(s.ft.intervals.size).toBe(0);

    // The agent writes the HTML artifact: the file appearing marks the run published and the Session stays idle/open.
    mkdirSync(join(s.cwd, ".scratch", "login-flow"), { recursive: true });
    const file = join(s.cwd, ".scratch", "login-flow", "grilling.html");
    writeFileSync(file, "<title>Login Flow grilling</title>");
    s.runsChanged.length = 0;
    s.workChanged.length = 0;
    s.service.onFileChanged(file);
    await vi.waitFor(() => expect(s.runsChanged.at(-1)?.runs[0]?.status).toBe("complete"));
    expect(s.runsChanged.at(-1)?.runs[0]).toMatchObject({ status: "complete", expected: "grilling-artifact", sessionState: "idle" });
    expect(s.workChanged).toContain(s.cwd);
    expect(s.tui.rows.get("session-1")!.state).toBe("idle");
    expect(s.ft.intervals.size).toBe(0);
  });

  it("marks republished notes complete only after the file mtime changes past the publish baseline", async () => {
    const s = setup();
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    mkdirSync(join(s.cwd, ".scratch", "login-flow"), { recursive: true });
    const file = join(s.cwd, ".scratch", "login-flow", "grilling.html");
    writeFileSync(file, "old notes");
    const firstMtime = statSync(file).mtimeMs;

    // A pre-existing file is not published merely because it exists; the mtime is the baseline.
    const first = await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } });
    expect(first.ok && first.result.run.status).toBe("waiting");
    expect(s.tui.workflows.get("session-1")!.baseline!.artifactMtime).toBe(firstMtime);

    const updatedAt = firstMtime + 5_000;
    utimesSync(file, new Date(updatedAt), new Date(updatedAt));
    const secondMtime = statSync(file).mtimeMs;
    const afterUpdate = await s.service.check(s.cwd, { refresh: "local" });
    expect(afterUpdate[0]).toMatchObject({ status: "complete", sessionState: "idle" });

    // Re-publishing rebaselines to the current file mtime and waits for a further update.
    const republish = await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } });
    expect(republish.ok && republish.result.run.status).toBe("waiting");
    expect(s.tui.workflows.get("session-1")!.baseline!.artifactMtime).toBe(secondMtime);
    expect(s.tui.prompts).toHaveLength(2);
    const nextAt = secondMtime + 5_000;
    utimesSync(file, new Date(nextAt), new Date(nextAt));
    const afterRepublish = await s.service.check(s.cwd, { refresh: "local" });
    expect(afterRepublish[0]).toMatchObject({ status: "complete" });
  });

  it.each([
    { state: "running" as const, code: "session_not_idle" },
    { state: "needs_input" as const, code: "session_not_idle" },
    { state: "exited" as const, code: "not_running" },
  ])("rejects publish-notes while the Grilling Session is $state with $code", async ({ state, code }) => {
    const s = setup();
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    s.tui.setState("session-1", state);
    expect(await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } })).toMatchObject({ ok: false, code });
    expect(s.tui.prompts).toEqual([]);
    expect(s.tui.workflows.get("session-1")!.expected).toBe("none");
  });

  it.each([
    { name: "a missing target", request: { cwd: "", action: "publish-notes" }, code: "bad_request" },
    { name: "a missing Grilling Session", request: { cwd: "", action: "publish-notes", target: { kind: "grilling", sessionId: "missing" } }, code: "not_found" },
  ])("rejects publish-notes with $name as $code", async ({ request, code }) => {
    const s = setup();
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    expect(await s.service.action({ ...request, cwd: s.cwd } as WorkflowActionInput)).toMatchObject({ ok: false, code });
  });

  it("passes a manager sendPrompt failure through without changing run metadata", async () => {
    const busy = setup({ tui: fakeTui({ promptFailure: { code: "input_backlog", message: "the CLI has not read the earlier input yet" } }) });
    await busy.service.action({ cwd: busy.cwd, action: "grill-with-docs", topic: "Login Flow" });
    expect(await busy.service.action({ cwd: busy.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } })).toMatchObject({ ok: false, code: "input_backlog" });
    expect(busy.tui.prompts).toEqual([]);
    expect(busy.tui.workflows.get("session-1")!.expected).toBe("none");
  });

  it("rejects publish-notes on a non-Grilling run", async () => {
    const spec = setup();
    localDoc(spec.cwd);
    scratchSpec(spec.cwd, "login-flow");
    await spec.service.action({ cwd: spec.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(await spec.service.action({ cwd: spec.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } })).toMatchObject({ ok: false, code: "action_unavailable" });
  });

  it("detects published notes from a Project-root fs.changed event even when .scratch did not exist when monitoring began", async () => {
    const s = setup();
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } });
    s.runsChanged.length = 0;
    mkdirSync(join(s.cwd, ".scratch", "login-flow"), { recursive: true });
    writeFileSync(join(s.cwd, ".scratch", "login-flow", "grilling.html"), "<title>Notes</title>");
    s.service.onFileChanged(s.cwd);
    await vi.waitFor(() => expect(s.runsChanged.at(-1)?.runs[0]).toMatchObject({ status: "complete", expected: "grilling-artifact" }));
  });

  it("rebuilds Grilling monitoring from Session records after restart and detects the artifact appearing", async () => {
    const s = setup();
    await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic: "Login Flow" });
    await s.service.action({ cwd: s.cwd, action: "publish-notes", target: { kind: "grilling", sessionId: "session-1" } });
    const restarted = setup({ cwd: s.cwd, tui: s.tui });
    await restarted.service.start();
    expect(restarted.ft.intervals.size).toBe(0);
    expect(restarted.runsChanged).toEqual([]);
    mkdirSync(join(s.cwd, ".scratch", "login-flow"), { recursive: true });
    const file = join(s.cwd, ".scratch", "login-flow", "grilling.html");
    writeFileSync(file, "<title>Notes</title>");
    restarted.service.onFileChanged(file);
    await vi.waitFor(() => expect(restarted.runsChanged.at(-1)?.runs[0]).toMatchObject({ action: "grill-with-docs", status: "complete", topic: "Login Flow", slug: "login-flow" }));
    expect(restarted.ft.intervals.size).toBe(0);
  });
});

describe("Grilling same-session chain: to-spec -> to-tickets", () => {
  const setMtime = (file: string, ms: number) => utimesSync(file, new Date(ms), new Date(ms));
  const grillRunId = async (s: ReturnType<typeof setup>, topic = "Login Flow") => {
    const res = await s.service.action({ cwd: s.cwd, action: "grill-with-docs", topic });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("grill failed");
    return res.result.session.id;
  };

  it("sends /to-spec to the same idle Session, baselines current Specs, links the newest new Spec and offers same-session to-tickets", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    const created = await s.service.runs(s.cwd);
    expect(created[0]).toMatchObject({ sessionId: id, actions: ["to-spec", "publish-notes"], stage: "grill-with-docs" });

    s.runsChanged.length = 0;
    const toSpec = await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } });
    expect(toSpec.ok).toBe(true);
    if (!toSpec.ok) return;
    expect(s.tui.created).toHaveLength(1);
    expect(s.tui.prompts).toEqual([{ sessionId: id, prompt: "/to-spec" }]);
    expect(toSpec.result).toMatchObject({
      reused: false,
      session: { id },
      run: { action: "grill-with-docs", stage: "to-spec", expected: "new-spec", status: "waiting", actions: [], sessionState: "idle" },
    });
    expect(s.tui.workflows.get(id)).toMatchObject({ action: "grill-with-docs", stage: "to-spec", expected: "new-spec", baseline: { specKeys: ["scratch:legacy"] } });
    expect(s.runsChanged.at(-1)?.runs[0]).toMatchObject({ stage: "to-spec", expected: "new-spec", actions: [] });

    // Before the Spec is linked the Grilling run does not occupy any Spec lock: an existing Spec can still start its own run.
    const legacy = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:legacy" } });
    expect(legacy).toMatchObject({ ok: true, result: { reused: false, session: { id: "session-2" } } });
    expect(s.tui.created).toHaveLength(2);

    // Multiple new Specs appear: the newest (local latest mtime) is associated and the chain advances.
    scratchSpec(s.cwd, "older-new");
    setMtime(join(s.cwd, ".scratch", "older-new", "spec.md"), 2_000);
    scratchSpec(s.cwd, "login-flow");
    setMtime(join(s.cwd, ".scratch", "login-flow", "spec.md"), 3_000);
    s.runsChanged.length = 0;
    const runs = await s.service.check(s.cwd, { refresh: "local" });
    expect(runs.find((r) => r.sessionId === id)).toMatchObject({
      linkedSpecKey: "scratch:login-flow",
      stage: "to-tickets",
      expected: "none",
      status: "waiting",
      actions: ["to-tickets"],
    });
    expect(s.tui.workflows.get(id)).toMatchObject({ linkedSpecKey: "scratch:login-flow", stage: "to-tickets", expected: "none" });
    expect(s.runsChanged.at(-1)?.runs.find((r) => r.sessionId === id)).toMatchObject({ linkedSpecKey: "scratch:login-flow", stage: "to-tickets" });
    expect(s.tui.workflows.get(id)?.baseline).toEqual({ specKeys: ["scratch:legacy"] });

    // While the linked chain is active, other actions reuse the existing Session without sending a prompt.
    const crossAction = await s.service.action({ cwd: s.cwd, action: "implement-spec", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(crossAction).toMatchObject({ ok: true, result: { reused: true, session: { id } } });
    expect(s.tui.created).toHaveLength(2);
    expect(s.tui.prompts.map((p) => p.prompt)).toEqual(["/to-spec"]);

    // Another Spec is independent and parallel.
    scratchSpec(s.cwd, "parallel-flow");
    const parallel = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:parallel-flow" } });
    expect(parallel).toMatchObject({ ok: true, result: { reused: false, session: { id: "session-3" } } });

    // Same-session to-tickets sends the local Spec ref to the same Session and baselines its Tickets.
    s.runsChanged.length = 0;
    const toTickets = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "grilling", sessionId: id } });
    expect(toTickets.ok).toBe(true);
    if (!toTickets.ok) return;
    expect(s.tui.created).toHaveLength(3);
    expect(s.tui.prompts.at(-1)).toEqual({ sessionId: id, prompt: "/to-tickets .scratch/login-flow/spec.md" });
    expect(toTickets.result.run).toMatchObject({ sessionId: id, stage: "to-tickets", expected: "new-ticket", status: "waiting", sessionState: "idle", actions: [] });
    expect(s.tui.workflows.get(id)).toMatchObject({ action: "grill-with-docs", stage: "to-tickets", expected: "new-ticket", linkedSpecKey: "scratch:login-flow", baseline: { ticketIds: [] } });
    expect(s.runsChanged.at(-1)?.runs.find((r) => r.sessionId === id)).toMatchObject({ status: "waiting", expected: "new-ticket" });

    // Clicking the Spec row again while to-tickets is pending still reuses the Session without another prompt.
    const reusePending = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(reusePending).toMatchObject({ ok: true, result: { reused: true, session: { id } } });
    expect(s.tui.prompts).toHaveLength(2);

    // Session needs_input / running still show waiting / running and withhold idle-only actions.
    s.tui.setState(id, "needs_input");
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged.at(-1)?.runs.find((r) => r.sessionId === id)).toMatchObject({ status: "waiting", actions: [], sessionState: "needs_input" });
    s.tui.setState(id, "running");
    await s.service.check(s.cwd, { refresh: "cached" });
    expect(s.runsChanged.at(-1)?.runs.find((r) => r.sessionId === id)).toMatchObject({ status: "running", actions: [], sessionState: "running" });
    s.tui.setState(id, "idle");

    // A new Ticket under the linked Spec completes the run; the Session stays open and monitoring stops.
    scratchTicket(s.cwd, "login-flow", "01-new.md", "# 01: New\n");
    s.runsChanged.length = 0;
    const afterTicket = await s.service.check(s.cwd, { refresh: "local" });
    expect(afterTicket.find((r) => r.sessionId === id)).toMatchObject({ status: "complete", sessionState: "idle" });
    expect(s.tui.rows.get(id)!.state).toBe("idle");
    expect(s.runsChanged.at(-1)?.runs.find((r) => r.sessionId === id)?.status).toBe("complete");
  });

  it("continues a linked Grilling chain from the Spec row's to-tickets action in the same Session when idle", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } });
    scratchSpec(s.cwd, "login-flow");
    await s.service.check(s.cwd, { refresh: "local" });

    // While the chain Session is busy, the Spec row action only reuses/opens it and does not send a prompt.
    s.tui.setState(id, "needs_input");
    const busy = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(busy).toMatchObject({ ok: true, result: { reused: true, session: { id } } });
    expect(s.tui.prompts).toEqual([{ sessionId: id, prompt: "/to-spec" }]);
    s.tui.setState(id, "idle");

    // Once idle, the Spec row action continues /to-tickets in the same /to-spec Session and baselines its Tickets.
    s.runsChanged.length = 0;
    const specRow = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(specRow.ok).toBe(true);
    if (!specRow.ok) return;
    expect(specRow.result).toMatchObject({
      reused: true,
      session: { id },
      run: { sessionId: id, action: "grill-with-docs", stage: "to-tickets", expected: "new-ticket", status: "waiting", actions: [], sessionState: "idle" },
    });
    expect(s.tui.created).toHaveLength(1);
    expect(s.tui.prompts).toEqual([
      { sessionId: id, prompt: "/to-spec" },
      { sessionId: id, prompt: "/to-tickets .scratch/login-flow/spec.md" },
    ]);
    expect(s.tui.workflows.get(id)).toMatchObject({ stage: "to-tickets", expected: "new-ticket", linkedSpecKey: "scratch:login-flow", baseline: { ticketIds: [] } });
    expect(s.runsChanged.at(-1)?.runs.find((r) => r.sessionId === id)).toMatchObject({ expected: "new-ticket", status: "waiting", actions: [] });

    // Clicking again while to-tickets is already running opens the same Session without another prompt.
    const again = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(again).toMatchObject({ ok: true, result: { reused: true, session: { id } } });
    expect(s.tui.prompts).toHaveLength(2);
  });

  it("runs the GitHub chain end-to-end: baselines GitHub Specs, links the highest new issue id and completes on a new sub-issue", async () => {
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(125, { title: "Login spec", body: SPEC_BODY }));
    const s = setup({ gh });
    githubDoc(s.cwd);
    const id = await grillRunId(s);
    const toSpec = await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } });
    expect(toSpec.ok).toBe(true);
    if (!toSpec.ok) return;
    expect(s.tui.workflows.get(id)?.baseline).toEqual({ specKeys: ["github:125"] });
    expect([...s.ft.intervals.values()].map((i) => i.ms)).toEqual([15_000]);

    issues.push(issue(126, { title: "New spec A", body: SPEC_BODY }));
    issues.push(issue(127, { title: "New spec B", body: SPEC_BODY }));
    const runs = await s.service.check(s.cwd, { refresh: "full" });
    expect(runs.find((r) => r.sessionId === id)).toMatchObject({ linkedSpecKey: "github:127", stage: "to-tickets", expected: "none", actions: ["to-tickets"] });

    const toTickets = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "grilling", sessionId: id } });
    expect(toTickets.ok).toBe(true);
    if (!toTickets.ok) return;
    expect(s.tui.prompts.at(-1)).toEqual({ sessionId: id, prompt: "/to-tickets #127" });
    expect(s.tui.workflows.get(id)?.baseline).toMatchObject({ ticketIds: [] });

    issues.push(issue(128, { title: "Child ticket", parent: { number: 127 } }));
    const done = await s.service.check(s.cwd, { refresh: "full" });
    expect(done.find((r) => r.sessionId === id)).toMatchObject({ status: "complete", sessionState: "idle" });
    expect(s.tui.rows.get(id)!.state).toBe("idle");
    expect(s.ft.intervals.size).toBe(0);
  });

  it("never falsely completes when the tracker is unavailable or recovers from a partial baseline", async () => {
    let ghOk = false;
    const { issues, gh, issue } = ghIssues();
    const flaky: GhRunner = async (args, opts) => (ghOk ? gh(args, opts) : { ok: false, stdout: "", stderr: "not logged in", code: 1 });
    const s = setup({ gh: flaky });
    githubDoc(s.cwd);
    scratchSpec(s.cwd, "local-note");
    const id = await grillRunId(s);
    const toSpec = await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } });
    expect(toSpec.ok).toBe(true);
    // Fallback baseline is recorded as partial with the locally visible Specs only.
    expect(s.tui.workflows.get(id)?.baseline).toEqual({ specKeys: ["scratch:local-note"], partial: true });

    // The tracker recovers listing a Spec that existed all along: it must not be linked as a new Spec.
    ghOk = true;
    issues.push(issue(125, { title: "Existing spec", body: SPEC_BODY }));
    const recovered = await s.service.check(s.cwd, { refresh: "full" });
    expect(recovered.find((r) => r.sessionId === id)).toMatchObject({ status: "waiting", expected: "new-spec", stage: "to-spec" });
    expect(recovered.find((r) => r.sessionId === id)?.linkedSpecKey).toBeUndefined();
    expect(s.tui.workflows.get(id)?.baseline).toEqual({ specKeys: ["github:125", "scratch:local-note"] });

    // A genuinely new Spec appearing after recovery still links.
    issues.push(issue(126, { title: "Fresh spec", body: SPEC_BODY }));
    const linked = await s.service.check(s.cwd, { refresh: "full" });
    expect(linked.find((r) => r.sessionId === id)).toMatchObject({ linkedSpecKey: "github:126", stage: "to-tickets" });

    // A GitHub linked Spec cannot start to-tickets while the tracker falls back again.
    ghOk = false;
    s.tui.prompts.length = 0;
    const failed = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "grilling", sessionId: id } });
    expect(failed).toMatchObject({ ok: false, code: "gh_failed" });
    expect(s.tui.prompts).toEqual([]);
  });

  const chainRequestCases: { name: string; request: Omit<WorkflowActionInput, "cwd">; code: string }[] = [
    { name: "to-spec without a target", request: { action: "to-spec" }, code: "bad_request" },
    { name: "to-spec with a Spec target", request: { action: "to-spec", target: { kind: "spec", key: "scratch:legacy" } }, code: "action_unavailable" },
    { name: "to-spec with a missing Session", request: { action: "to-spec", target: { kind: "grilling", sessionId: "missing" } }, code: "not_found" },
    { name: "same-session to-tickets before a Spec is linked", request: { action: "to-tickets", target: { kind: "grilling", sessionId: "session-1" } }, code: "action_unavailable" },
  ];
  it.each(chainRequestCases)("rejects $name with $code without sending a prompt", async ({ request, code }) => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    await grillRunId(s);
    expect(await s.service.action({ cwd: s.cwd, ...request })).toMatchObject({ ok: false, code });
    expect(s.tui.prompts).toEqual([]);
  });

  it.each([
    { state: "running" as const, code: "session_not_idle" },
    { state: "needs_input" as const, code: "session_not_idle" },
    { state: "exited" as const, code: "not_running" },
  ])("rejects same-session to-spec while the Session is $state with $code", async ({ state, code }) => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    s.tui.setState(id, state);
    expect(await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } })).toMatchObject({ ok: false, code });
    expect(s.tui.prompts).toEqual([]);
  });

  it.each(["to-spec", "to-tickets"])("rejects same-session %s on a non-Grilling run", async (action) => {
    const specRun = setup();
    localDoc(specRun.cwd);
    scratchSpec(specRun.cwd, "legacy");
    await specRun.service.action({ cwd: specRun.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:legacy" } });
    expect(await specRun.service.action({ cwd: specRun.cwd, action, target: { kind: "grilling", sessionId: "session-1" } })).toMatchObject({ ok: false, code: "action_unavailable" });
  });

  it("hides and rejects publish-notes while to-spec is waiting, and a new Spec still links to the run", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    const target = { kind: "grilling" as const, sessionId: id };
    const toSpec = await s.service.action({ cwd: s.cwd, action: "to-spec", target });
    expect(toSpec.ok && toSpec.result.run.actions).toEqual([]);
    expect(await s.service.action({ cwd: s.cwd, action: "publish-notes", target })).toMatchObject({ ok: false, code: "action_unavailable" });
    expect(s.tui.prompts).toEqual([{ sessionId: id, prompt: "/to-spec" }]);
    expect(s.tui.workflows.get(id)).toMatchObject({ stage: "to-spec", expected: "new-spec", baseline: { specKeys: ["scratch:legacy"] } });
    scratchSpec(s.cwd, "login-flow");
    const runs = await s.service.check(s.cwd, { refresh: "local" });
    expect(runs.find((r) => r.sessionId === id)).toMatchObject({ linkedSpecKey: "scratch:login-flow", stage: "to-tickets", actions: ["to-tickets"] });
  });

  it("hides and rejects publish-notes while to-tickets is waiting, and a new Ticket still completes the run", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    const target = { kind: "grilling" as const, sessionId: id };
    await s.service.action({ cwd: s.cwd, action: "to-spec", target });
    scratchSpec(s.cwd, "login-flow");
    await s.service.check(s.cwd, { refresh: "local" });
    const toTickets = await s.service.action({ cwd: s.cwd, action: "to-tickets", target });
    expect(toTickets.ok && toTickets.result.run.actions).toEqual([]);
    expect(await s.service.action({ cwd: s.cwd, action: "publish-notes", target })).toMatchObject({ ok: false, code: "action_unavailable" });
    expect(s.tui.prompts).toHaveLength(2);
    expect(s.tui.workflows.get(id)).toMatchObject({ stage: "to-tickets", expected: "new-ticket", baseline: { ticketIds: [] } });
    scratchTicket(s.cwd, "login-flow", "01-new.md", "# 01: New\n");
    const done = await s.service.check(s.cwd, { refresh: "local" });
    expect(done.find((r) => r.sessionId === id)).toMatchObject({ status: "complete", sessionState: "idle" });
  });

  it("allows publishing notes before to-spec and then starting to-spec with a clean Spec baseline", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    const target = { kind: "grilling" as const, sessionId: id };
    const publish = await s.service.action({ cwd: s.cwd, action: "publish-notes", target });
    expect(publish.ok && publish.result.run.actions).toEqual(["to-spec", "publish-notes"]);
    const toSpec = await s.service.action({ cwd: s.cwd, action: "to-spec", target });
    expect(toSpec.ok).toBe(true);
    if (!toSpec.ok) return;
    expect(toSpec.result.run).toMatchObject({ stage: "to-spec", expected: "new-spec", actions: [] });
    expect(s.tui.workflows.get(id)).toMatchObject({ stage: "to-spec", expected: "new-spec", baseline: { specKeys: ["scratch:legacy"] } });
    expect(s.tui.workflows.get(id)?.baseline).not.toHaveProperty("artifactPath");
    expect(s.tui.prompts).toHaveLength(2);
    scratchSpec(s.cwd, "login-flow");
    const linked = await s.service.check(s.cwd, { refresh: "local" });
    expect(linked.find((r) => r.sessionId === id)).toMatchObject({ linkedSpecKey: "scratch:login-flow", stage: "to-tickets" });
  });

  it("starts a new Session from the Spec row once the chain has exited before Tickets appear", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } });
    scratchSpec(s.cwd, "login-flow");
    await s.service.check(s.cwd, { refresh: "local" });
    s.tui.setState(id, "exited");
    const runs = await s.service.check(s.cwd, { refresh: "local" });
    expect(runs.find((r) => r.sessionId === id)).toMatchObject({ status: "exited", linkedSpecKey: "scratch:login-flow" });
    const fresh = await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } });
    expect(fresh).toMatchObject({ ok: true, result: { reused: false, session: { id: "session-2" } } });
    expect(s.tui.created).toHaveLength(2);
    expect(s.tui.created[1]).toMatchObject({ name: "to-tickets login-flow", prompt: "/to-tickets .scratch/login-flow/spec.md" });
  });

  it("restores the linked Spec and chain stage after a restart, resumes monitoring and removes the run on Session deletion", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "legacy");
    const id = await grillRunId(s);
    await s.service.action({ cwd: s.cwd, action: "to-spec", target: { kind: "grilling", sessionId: id } });
    scratchSpec(s.cwd, "login-flow");
    await s.service.check(s.cwd, { refresh: "local" });

    // Restart after linking: stage/linked Spec restored; idle run still offers same-session to-tickets.
    const restarted = setup({ cwd: s.cwd, tui: s.tui });
    await restarted.service.start();
    expect(restarted.runsChanged).toEqual([]);
    const restored = await restarted.service.runs(s.cwd);
    expect(restored[0]).toMatchObject({ sessionId: id, linkedSpecKey: "scratch:login-flow", stage: "to-tickets", expected: "none", actions: ["to-tickets"] });
    const toTickets = await restarted.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "grilling", sessionId: id } });
    expect(toTickets.ok).toBe(true);

    // Restart while to-tickets is waiting for a Ticket: active expected run gets its monitor timer.
    const restarted2 = setup({ cwd: s.cwd, tui: s.tui });
    await restarted2.service.start();
    expect(restarted2.ft.intervals.size).toBe(0);
    scratchTicket(s.cwd, "login-flow", "01-new.md", "# 01: New\n");
    const done = await restarted2.service.check(s.cwd, { refresh: "local" });
    expect(done[0]).toMatchObject({ sessionId: id, status: "complete", linkedSpecKey: "scratch:login-flow" });

    // Deleting the Session removes the run and clears monitoring.
    restarted2.runsChanged.length = 0;
    s.tui.remove(id);
    restarted2.service.onSessionEvent({ sessionId: id, cwd: restarted2.cwd, kind: "deleted" });
    await vi.waitFor(() => expect(restarted2.runsChanged.at(-1)?.runs).toEqual([]));
    expect(restarted2.ft.intervals.size).toBe(0);
  });
});
