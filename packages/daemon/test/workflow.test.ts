// @module-tag user-visible
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionListItem, WorkflowRunMeta, WorkflowRunSummary } from "@agent-deck/protocol";
import { createWorkflowService, type WorkflowDeps, type WorkflowTui } from "../src/workflow.ts";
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

function fakeTui(o: { createFailure?: { code: string; message: string }; createGate?: Promise<void> } = {}) {
  let seq = 0;
  const rows = new Map<string, SessionListItem>();
  const workflows = new Map<string, WorkflowRunMeta>();
  const created: { cwd: string; name: string; cli?: string; prompt?: string }[] = [];
  const tui: WorkflowTui = {
    create: async (req) => {
      if (o.createGate) await o.createGate;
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
  return { tui, created, rows, workflows, setState, remove };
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

const setup = (o: { cwd?: string; gh?: GhRunner; origin?: (cwd: string) => Promise<string | undefined>; now?: () => number; pollMs?: number; tui?: ReturnType<typeof fakeTui>; timers?: ReturnType<typeof fakeTimers> } = {}) => {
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
    originRepo: o.origin ?? (async () => "acme/widgets"),
    now,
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
    // An active expected-artifact run starts the monitor timer (local checks run on the same cadence).
    expect([...s.ft.intervals.values()].map((i) => i.ms)).toEqual([15_000]);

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

  it("returns clear errors for bad cwd, unknown/unsupported actions, missing/closed/map/non-eligible targets and create failures", async () => {
    const s = setup();
    localDoc(s.cwd);
    scratchSpec(s.cwd, "login-flow");
    scratchSpec(s.cwd, "done-flow", "# Done\n\nStatus: closed\n");
    scratchTicket(s.cwd, "login-flow", "01-existing.md");
    const target = { kind: "spec" as const, key: "scratch:login-flow" };

    expect(await s.service.action({ cwd: "/etc/passwd", action: "to-tickets", target })).toMatchObject({ ok: false, code: "path_not_allowed" });
    expect(await s.service.action({ cwd: s.cwd, action: "review", target })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await s.service.action({ cwd: s.cwd, action: "implement-spec", target })).toMatchObject({ ok: false, code: "action_unavailable" });
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "ticket", id: "1" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "nope" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:missing" } })).toMatchObject({ ok: false, code: "not_found" });
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:done-flow" } })).toMatchObject({ ok: false, code: "target_closed" });
    // The open Spec already has a linked Ticket: to-tickets is not applicable.
    expect(await s.service.action({ cwd: s.cwd, action: "to-tickets", target })).toMatchObject({ ok: false, code: "action_unavailable" });

    // GitHub tracker failures.
    const failedGh = setup({ gh: async () => ({ ok: false, stdout: "", stderr: "not logged in", code: 1 }) });
    githubDoc(failedGh.cwd);
    expect(await failedGh.service.action({ cwd: failedGh.cwd, action: "to-tickets", target: { kind: "spec", key: "github:125" } })).toMatchObject({ ok: false, code: "gh_failed" });
    const noOrigin = setup({ gh: async () => ({ ok: true, stdout: "[]", stderr: "" }), origin: async () => undefined });
    githubDoc(noOrigin.cwd);
    expect(await noOrigin.service.action({ cwd: noOrigin.cwd, action: "to-tickets", target: { kind: "spec", key: "github:125" } })).toMatchObject({ ok: false, code: "tracker_unavailable" });

    // A wayfinder map pseudo-row is not a Spec target.
    const { issues, gh, issue } = ghIssues();
    issues.push(issue(20, { title: "Map", body: "Notes", labels: [{ name: "wayfinder:map" }] }));
    const mapSetup = setup({ gh });
    githubDoc(mapSetup.cwd);
    expect(await mapSetup.service.action({ cwd: mapSetup.cwd, action: "to-tickets", target: { kind: "spec", key: "github:20" } })).toMatchObject({ ok: false, code: "action_unavailable" });

    // The CLI/create failure code passes through (e.g. claude_missing or prompt delivery gap).
    const missing = setup({ tui: fakeTui({ createFailure: { code: "claude_missing", message: "Claude CLI is not installed" } }) });
    localDoc(missing.cwd);
    scratchSpec(missing.cwd, "login-flow");
    expect(await missing.service.action({ cwd: missing.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } })).toMatchObject({ ok: false, code: "claude_missing" });
    const noDelivery = setup({ tui: fakeTui({ createFailure: { code: "prompt_delivery_unsupported", message: "Codex has no startup readiness signal" } }) });
    localDoc(noDelivery.cwd);
    scratchSpec(noDelivery.cwd, "login-flow");
    expect(await noDelivery.service.action({ cwd: noDelivery.cwd, action: "to-tickets", target: { kind: "spec", key: "scratch:login-flow" } })).toMatchObject({ ok: false, code: "prompt_delivery_unsupported" });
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
    expect([...restarted2.ft.intervals.values()].map((i) => i.ms)).toEqual([15_000]);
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
});

describe("Workflow target lock and snapshot merge", () => {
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
});
