// Workflow action execution and Workflow run monitoring (ADR-0046). The daemon owns target locking, CLI choice,
// prompt construction, Session creation and run metadata; run status is derived from Session state + Work data only
// (never by parsing transcripts/plans/hooks, ADR-0016). No separate store: metadata rides on the Session record.
import { statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  CliName,
  SessionListItem,
  Settings,
  WorkListResult,
  WorkSpecSummary,
  WorkTicketSummary,
  WorkflowActionResult,
  WorkflowExpectedArtifact,
  WorkflowInvokeActionId,
  WorkflowRunMeta,
  WorkflowRunSummary,
  WorkflowTarget,
} from "@agent-deck/protocol";
import {
  WORKFLOW_ACTIONS,
  WORKFLOW_ACTIONS_SUPPORTED,
  availableWorkflowActions,
  deriveWorkflowRunStatus,
  grillSlug,
  grillingArtifactPath,
  grillingPrompt,
  grillingPublishPrompt,
  isWorkflowInvokeActionId,
  isWorkflowRunActive,
  newWorkflowItems,
  workflowActionPrompt,
  workflowSessionName,
  type WorkflowRef,
} from "@agent-deck/protocol";
import type { GhRunner, OriginResolver } from "./work-tracker.ts";
import { createWorkReader } from "./work-list.ts";
import { workflowActionCliFor } from "./project-overrides.ts";
import { parseSettings } from "./settings.ts";

/** The manager subset the Workflow service uses (a fake in area tests). */
export type WorkflowTui = {
  create(o: { cwd: string; name: string; cli?: CliName; prompt?: string }): Promise<{ session: SessionListItem } | { code: string; message: string }>;
  /** Types a follow-up prompt into an existing running Session only at a ready idle prompt. */
  sendPrompt(sessionId: string, prompt: string): { code: string; message: string } | undefined;
  list(): SessionListItem[];
  workflowRuns(): { sessionId: string; cwd: string; workflow: WorkflowRunMeta }[];
  setWorkflow(sessionId: string, workflow: WorkflowRunMeta | undefined): boolean;
};

export type WorkflowTimers = {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type WorkflowDeps = {
  allowed: (path: unknown) => string | undefined;
  missingInRoots: (path: unknown) => boolean;
  tui: WorkflowTui;
  ghRunner: GhRunner;
  originRepo?: OriginResolver;
  now?: () => number;
  /** GitHub Work list refresh while an expected-artifact run is active (default 15 s). */
  pollMs?: number;
  /** Current daemon settings (read per action so changes apply only to future actions). */
  settings?: () => Settings;
  timers?: WorkflowTimers;
  /** Run summaries changed for a Project: broadcast `workflow.runs`. */
  onRunsChanged?: (cwd: string, runs: WorkflowRunSummary[]) => void;
  /** The Work data affecting this Project changed: drop the short-lived Work list cache. */
  onWorkChanged?: (cwd: string) => void;
};

export type WorkflowActionInput = { cwd: string; action: string; target?: WorkflowTarget; topic?: string; sessionId?: string };
export type WorkflowActionOutcome = { ok: true; result: WorkflowActionResult } | { ok: false; code: string; message: string };

export type WorkflowService = {
  action(input: WorkflowActionInput): Promise<WorkflowActionOutcome>;
  /** Run summaries of a Project, optionally using the Work list just computed by `work.list`. */
  runs(cwd: string, work?: WorkListResult): Promise<WorkflowRunSummary[]>;
  /** Recomputes run statuses/artifacts; used by tests and the monitor. */
  check(cwd: string, o?: { refresh?: RefreshMode }): Promise<WorkflowRunSummary[]>;
  onSessionEvent(e: { sessionId: string; cwd: string; kind: "state" | "exited" | "deleted" | "workflow" }): void;
  onFileChanged(path: string): void;
  /** Rebuilds monitoring from persisted Session records after a daemon restart. */
  start(): Promise<void>;
  stop(): void;
};

export type RefreshMode = "full" | "local" | "cached";

const DEFAULT_POLL_MS = 15_000;
const specKeyOf = (s: WorkSpecSummary): string => (s.source === "github" ? `github:${s.id}` : `scratch:${s.slug}`);
const isMap = (s: WorkSpecSummary): boolean => s.source === "github" && s.map === true;
const expectedOf = (meta: WorkflowRunMeta): WorkflowExpectedArtifact => meta.expected ?? WORKFLOW_ACTIONS[meta.action]?.expectedArtifact ?? "none";
const targetKeyOf = (meta: WorkflowRunMeta): string | undefined =>
  meta.targetKey ?? (meta.target?.kind === "spec" ? meta.target.key : meta.target?.kind === "ticket" ? meta.target.id : undefined);

/** The cwd-relative `.scratch` path of a local Ticket, used as its prompt reference. */
function localTicketPath(cwd: string, ticket: WorkTicketSummary): string {
  if (ticket.path) {
    const rel = relative(cwd, ticket.path).replace(/\\/g, "/").replace(/^\.\//, "");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
    const name = basename(ticket.path);
    if (ticket.feature) return `.scratch/${ticket.feature}/issues/${name}`;
  }
  const number = ticket.id.split("/")[1] ?? ticket.id;
  return `.scratch/${ticket.feature ?? ""}/issues/${number}.md`;
}

/** Union of two Work snapshots by identity: keeps newly seen Specs/Tickets when a filtered work.list result meets the snapshot. */
function mergeWorkData(prev: WorkListResult, next: WorkListResult): WorkListResult {
  const specs = new Map<string, WorkSpecSummary>();
  for (const s of prev.specs) specs.set(`${specKeyOf(s)}|${isMap(s) ? "map" : "spec"}`, s);
  for (const s of next.specs) specs.set(`${specKeyOf(s)}|${isMap(s) ? "map" : "spec"}`, s);
  const tickets = new Map<string, WorkTicketSummary>();
  for (const t of prev.tickets) tickets.set(`${t.source}:${t.id}`, t);
  for (const t of next.tickets) tickets.set(`${t.source}:${t.id}`, t);
  return { ...next, specs: [...specs.values()], tickets: [...tickets.values()], artifacts: next.artifacts };
}

/** The expected artifact of a run was produced, judged only from the current Work list and local Artifact file (never transcripts/hooks). */
export function workflowArtifactFound(meta: WorkflowRunMeta, data: WorkListResult | undefined, cwd?: string): boolean {
  const expected = expectedOf(meta);
  if (expected === "none") return false;
  if (expected === "new-ticket") {
    const key = targetKeyOf(meta);
    if (!key || !data) return false;
    const current = data.tickets.filter((t) => t.parentKey === key).map((t) => t.id);
    return newWorkflowItems(meta.baseline?.ticketIds, current).length > 0;
  }
  if (expected === "new-spec") {
    if (!data) return false;
    const current = data.specs.filter((s) => !isMap(s)).map(specKeyOf);
    return newWorkflowItems(meta.baseline?.specKeys, current).length > 0;
  }
  // `grilling-artifact`: `.scratch/<slug>/grilling.html` appeared or its mtime updated after publish-notes started.
  const rel = meta.baseline?.artifactPath ?? (meta.slug ? grillingArtifactPath(meta.slug) : undefined);
  if (!rel || rel.includes("..") || rel.includes("\0")) return false;
  const baseMtime = meta.baseline?.artifactMtime ?? 0;
  const updated = (mtime: number | undefined) => typeof mtime === "number" && Number.isFinite(mtime) && mtime > baseMtime;
  const norm = (p: string) => p.replace(/\\/g, "/");
  const relNorm = norm(rel);
  let full: string | undefined;
  if (cwd) {
    const root = resolve(cwd);
    const candidate = resolve(root, rel);
    if (candidate === root || candidate.startsWith(root + sep)) full = candidate;
  }
  const hit = data?.artifacts.find((a) => {
    const p = norm(a.path).replace(/^\.\//, "");
    return (full && p === norm(full)) || p === relNorm || p.endsWith(`/${relNorm}`);
  });
  if (hit && updated(hit.mtime)) return true;
  if (full) {
    try {
      const st = statSync(full);
      if (st.isFile() && updated(st.mtimeMs)) return true;
    } catch {}
  }
  return false;
}

function followupActionsOf(meta: WorkflowRunMeta, sessionState: SessionListItem["state"]): WorkflowInvokeActionId[] {
  if (meta.action === "grill-with-docs" && sessionState === "idle") return ["publish-notes"];
  return [];
}

/** Builds the run summary from metadata, the Session row and the current Work data. */
function summaryOf(entry: { sessionId: string; cwd: string; workflow: WorkflowRunMeta }, row: SessionListItem, data: WorkListResult | undefined): WorkflowRunSummary {
  const meta = entry.workflow;
  const expected = expectedOf(meta);
  const artifactFound = workflowArtifactFound(meta, data, entry.cwd);
  const status = deriveWorkflowRunStatus({ expected, artifactFound, sessionState: row.state });
  return {
    sessionId: entry.sessionId,
    cwd: entry.cwd,
    action: meta.action,
    ...(meta.stage !== undefined && { stage: meta.stage }),
    ...(meta.target !== undefined && { target: meta.target }),
    ...(meta.targetKey !== undefined && { targetKey: meta.targetKey }),
    status,
    expected,
    actions: followupActionsOf(meta, row.state),
    title: row.title,
    sessionState: row.state,
    ...(meta.topic !== undefined && { topic: meta.topic }),
    ...(meta.slug !== undefined && { slug: meta.slug }),
    ...(meta.linkedSpecKey !== undefined && { linkedSpecKey: meta.linkedSpecKey }),
  };
}

type CwdState = {
  snapshot?: WorkListResult;
  lastGithubAt?: number;
  timer?: unknown;
  /** JSON of the last runs the client already knows (from work.list or a broadcast). */
  published?: string;
};

export function createWorkflowService(deps: WorkflowDeps): WorkflowService {
  const reader = createWorkReader({ ghRunner: deps.ghRunner, ...(deps.originRepo && { originRepo: deps.originRepo }), ...(deps.now && { now: deps.now }) });
  const now = deps.now ?? Date.now;
  const defaultSettings = parseSettings({});
  const settingsOf = deps.settings ?? (() => defaultSettings);
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const timers: WorkflowTimers = deps.timers ?? {
    setInterval: (fn, ms) => {
      const h = setInterval(fn, ms);
      h.unref?.();
      return h;
    },
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
  const states = new Map<string, CwdState>();
  const targetLocks = new Map<string, Promise<void>>();
  let stopped = false;

  const stateOf = (cwd: string): CwdState => {
    let st = states.get(cwd);
    if (!st) states.set(cwd, (st = {}));
    return st;
  };
  const metasOf = (cwd: string) => deps.tui.workflowRuns().filter((r) => r.cwd === cwd);
  const requiresData = (metas: { workflow: WorkflowRunMeta }[]) => metas.some((m) => expectedOf(m.workflow) !== "none");
  const rowsById = () => new Map(deps.tui.list().map((r) => [r.id, r]));

  const buildRuns = (cwd: string, rows: ReadonlyMap<string, SessionListItem>, data: WorkListResult | undefined): WorkflowRunSummary[] => {
    const entries = metasOf(cwd)
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => (b.entry.workflow.startedAt ?? 0) - (a.entry.workflow.startedAt ?? 0) || a.index - b.index);
    const out: WorkflowRunSummary[] = [];
    for (const { entry } of entries) {
      const row = rows.get(entry.sessionId);
      if (row) out.push(summaryOf(entry, row, data));
    }
    return out;
  };

  const clearTimer = (st: CwdState) => {
    if (st.timer === undefined) return;
    timers.clearInterval(st.timer);
    st.timer = undefined;
  };

  const syncTimer = (cwd: string, runs: WorkflowRunSummary[]) => {
    const st = stateOf(cwd);
    const activeExpected = runs.some((r) => r.expected !== undefined && r.expected !== "none" && r.status !== "complete" && r.status !== "exited");
    if (stopped || !activeExpected) return clearTimer(st);
    if (st.timer !== undefined) return;
    st.timer = timers.setInterval(() => void check(cwd, { refresh: "full" }), pollMs);
  };

  const loadData = async (cwd: string, mode: RefreshMode): Promise<WorkListResult | undefined> => {
    const st = stateOf(cwd);
    if (mode === "full") {
      const data = await reader.read(cwd, "all");
      st.snapshot = data;
      st.lastGithubAt = now();
      return data;
    }
    if (!st.snapshot) return loadData(cwd, "full");
    if (mode === "cached") return st.snapshot;
    // Local refresh: re-read .scratch without another gh call while keeping cached GitHub rows.
    if (st.snapshot.tracker.kind === "github") {
      const local = reader.readLocal(cwd, "all");
      const data: WorkListResult = {
        ...st.snapshot,
        specs: [...st.snapshot.specs.filter((s) => s.source === "github"), ...local.specs],
        tickets: [...st.snapshot.tickets.filter((t) => t.source === "github"), ...local.tickets],
        artifacts: local.artifacts,
      };
      st.snapshot = data;
      return data;
    }
    const data = await reader.read(cwd, "all");
    st.snapshot = data;
    return data;
  };

  const publishIfChanged = (cwd: string, runs: WorkflowRunSummary[], st: CwdState, notify: boolean) => {
    const key = JSON.stringify(runs);
    const changed = st.published !== key;
    st.published = key;
    if (notify && changed) {
      deps.onWorkChanged?.(cwd);
      deps.onRunsChanged?.(cwd, runs);
    }
    return changed;
  };

  const runs = async (cwd: string, work?: WorkListResult): Promise<WorkflowRunSummary[]> => {
    const metas = metasOf(cwd);
    const st = stateOf(cwd);
    if (!metas.length) {
      clearTimer(st);
      const key = JSON.stringify([]);
      if (st.published !== undefined && st.published !== key) st.published = key;
      return [];
    }
    const needs = requiresData(metas);
    let data: WorkListResult | undefined;
    if (needs) {
      if (work) {
        st.snapshot = st.snapshot ? mergeWorkData(st.snapshot, work) : work;
        data = st.snapshot;
      } else data = st.snapshot ?? (await loadData(cwd, "full"));
    } else data = work ?? st.snapshot;
    const list = buildRuns(cwd, rowsById(), data);
    syncTimer(cwd, list);
    st.published = JSON.stringify(list);
    return list;
  };

  const check = async (cwd: string, o: { refresh?: RefreshMode } = {}): Promise<WorkflowRunSummary[]> => {
    const metas = metasOf(cwd);
    const st = stateOf(cwd);
    if (!metas.length) {
      clearTimer(st);
      const key = JSON.stringify([]);
      const changed = st.published !== undefined && st.published !== key;
      st.published = key;
      if (changed) {
        deps.onWorkChanged?.(cwd);
        deps.onRunsChanged?.(cwd, []);
      }
      return [];
    }
    const needs = requiresData(metas);
    let data = st.snapshot;
    if (needs) data = await loadData(cwd, o.refresh ?? "cached");
    const list = buildRuns(cwd, rowsById(), data);
    syncTimer(cwd, list);
    publishIfChanged(cwd, list, st, true);
    return list;
  };

  /** Serializes actions that target the same Spec/Ticket so two concurrent clicks cannot start two runs. */
  const withTargetLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = targetLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const queued = prev.then(() => gate);
    targetLocks.set(key, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (targetLocks.get(key) === queued) targetLocks.delete(key);
    }
  };

  const fail = (code: string, message: string): WorkflowActionOutcome => ({ ok: false, code, message });

  const publishRuns = (cwd: string, rows: ReadonlyMap<string, SessionListItem>, data: WorkListResult | undefined): WorkflowRunSummary[] => {
    const st = stateOf(cwd);
    const list = buildRuns(cwd, rows, data);
    syncTimer(cwd, list);
    publishIfChanged(cwd, list, st, true);
    return list;
  };

  /** Grilling is a targetless Workflow run; multiple can run in parallel and it never occupies a Spec target lock. */
  const runGrill = async (cwd: string, input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    if (input.target !== undefined) return fail("bad_request", "Grill does not take a target");
    const topic = typeof input.topic === "string" ? input.topic.trim() : "";
    if (!topic || topic.length > 1000 || topic.includes("\0")) return fail("bad_request", "a topic is required (1 to 1000 characters)");
    const startedAt = now();
    const slug = grillSlug(topic, new Date(startedAt));
    const prompt = grillingPrompt(topic, slug);
    const created = await deps.tui.create({ cwd, name: topic, cli: "claude", prompt });
    if (!("session" in created)) return fail(created.code, created.message);
    const meta: WorkflowRunMeta = { action: "grill-with-docs", stage: "grill-with-docs", expected: "none", topic, slug, startedAt };
    if (!deps.tui.setWorkflow(created.session.id, meta)) return fail("internal_error", "the new Session vanished before its run metadata was saved");
    const st = stateOf(cwd);
    const rows = rowsById();
    if (!rows.has(created.session.id)) rows.set(created.session.id, created.session);
    const list = publishRuns(cwd, rows, st.snapshot);
    const run = list.find((r) => r.sessionId === created.session.id) ?? summaryOf({ sessionId: created.session.id, cwd, workflow: meta }, created.session, st.snapshot);
    return { ok: true, result: { session: created.session, run, reused: false } };
  };

  /** Publish notes: sends the fixed HTML summary prompt to the same idle Grilling Session and baselines the Artifact mtime. */
  const runPublishNotes = async (cwd: string, input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    const targetSession = input.target?.kind === "grilling" ? input.target.sessionId : input.sessionId;
    if (input.target !== undefined && input.target?.kind !== "grilling") return fail("bad_request", "publish-notes targets a Grilling run");
    if (typeof targetSession !== "string" || !targetSession) return fail("bad_request", "publish-notes requires a Grilling Session target");
    const entry = metasOf(cwd).find((m) => m.sessionId === targetSession);
    if (!entry) return fail("not_found", `no Grilling run for session: ${targetSession}`);
    if (entry.workflow.action !== "grill-with-docs") return fail("action_unavailable", `publish-notes is not available for run ${entry.workflow.action}`);
    const rows = rowsById();
    const row = rows.get(targetSession);
    if (!row) return fail("not_found", `no such Session: ${targetSession}`);
    const slug = entry.workflow.slug;
    if (!slug) return fail("action_unavailable", "the Grilling run has no slug");
    if (row.state === "exited") return fail("not_running", `the Session has exited: ${targetSession}`);
    if (row.state !== "idle") return fail("session_not_idle", `the Session is ${row.state}; wait until it is idle before publishing notes`);
    const rel = grillingArtifactPath(slug);
    let existingMtime = 0;
    try {
      const stat = statSync(resolve(cwd, rel));
      if (stat.isFile()) existingMtime = stat.mtimeMs;
    } catch {}
    const sent = deps.tui.sendPrompt(targetSession, grillingPublishPrompt(slug));
    if (sent) return fail(sent.code, sent.message);
    const meta: WorkflowRunMeta = {
      ...entry.workflow,
      expected: "grilling-artifact",
      baseline: { ...(entry.workflow.baseline ?? {}), artifactPath: rel, artifactMtime: existingMtime },
      startedAt: now(),
    };
    if (!deps.tui.setWorkflow(targetSession, meta)) return fail("internal_error", "the Session vanished before its run metadata was saved");
    const st = stateOf(cwd);
    const afterRows = rowsById();
    if (!afterRows.has(targetSession)) afterRows.set(targetSession, row);
    const list = publishRuns(cwd, afterRows, st.snapshot);
    const run = list.find((r) => r.sessionId === targetSession) ?? summaryOf({ sessionId: targetSession, cwd, workflow: meta }, row, st.snapshot);
    return { ok: true, result: { session: row, run, reused: false } };
  };

  const runAction = async (input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    const rawCwd = input.cwd;
    const cwd = typeof rawCwd === "string" && rawCwd ? deps.allowed(rawCwd) : undefined;
    if (!cwd) return fail(deps.missingInRoots(rawCwd) ? "not_found" : "path_not_allowed", `not a directory inside the allowlisted roots: ${String(rawCwd)}`);
    if (!isWorkflowInvokeActionId(input.action)) return fail("bad_request", `unknown workflow action: ${String(input.action)}`);
    const action = input.action;
    if (action === "publish-notes") return runPublishNotes(cwd, input);
    if (!WORKFLOW_ACTIONS_SUPPORTED.includes(action)) return fail("action_unavailable", `workflow action ${action} is not available`);
    const def = WORKFLOW_ACTIONS[action];
    if (action === "grill-with-docs") return runGrill(cwd, input);
    const target = input.target;
    let specTarget: Extract<WorkflowTarget, { kind: "spec" }> | undefined;
    let ticketTarget: Extract<WorkflowTarget, { kind: "ticket" }> | undefined;
    let targetKey: string;
    if (def.target === "spec") {
      if (!target || target.kind !== "spec" || typeof target.key !== "string") return fail("bad_request", "a Spec target is required");
      if (!/^(?:github:\d+|scratch:[^/\\\0]+)$/.test(target.key)) return fail("bad_request", "target must be a Spec key (github:<id> or scratch:<slug>)");
      specTarget = target;
      targetKey = target.key;
    } else if (def.target === "ticket") {
      if (!target || target.kind !== "ticket" || typeof target.id !== "string") return fail("bad_request", "a Ticket target is required");
      if (!target.id || target.id.length > 512 || target.id.includes("\0")) return fail("bad_request", "target must be a Ticket id");
      ticketTarget = target;
      targetKey = target.id;
    } else {
      return fail("action_unavailable", `workflow action ${action} needs a Session context`);
    }

    return withTargetLock(`${cwd}\0${targetKey}`, async (): Promise<WorkflowActionOutcome> => {
      // Fresh unfiltered Work data: validates the target and becomes the launch baseline.
      const data = await reader.read(cwd, "all");
      const st = stateOf(cwd);
      const rows = rowsById();
      const existing = metasOf(cwd).filter((m) => targetKeyOf(m.workflow) === targetKey);
      for (const entry of existing) {
        const row = rows.get(entry.sessionId);
        if (!row) continue;
        const meta = entry.workflow;
        const expected = expectedOf(meta);
        const found = workflowArtifactFound(meta, data, cwd);
        if (!isWorkflowRunActive({ expected, artifactFound: found, sessionState: row.state })) continue;
        // Target lock: any action on a target with an active run opens that Session instead of creating a second run.
        st.snapshot = data;
        st.lastGithubAt = now();
        const list = buildRuns(cwd, rows, data);
        syncTimer(cwd, list);
        st.published = JSON.stringify(list);
        return { ok: true, result: { session: row, run: summaryOf(entry, row, data), reused: true } };
      }
      st.snapshot = data;
      st.lastGithubAt = now();

      const resolved = await reader.resolve(cwd);
      const githubFailure = (): WorkflowActionOutcome | undefined => {
        if (resolved.tracker !== "github" || !data.fallback) return undefined;
        const reason = data.tracker.kind === "github" ? data.tracker.reason : undefined;
        return reason === "this Project has no origin remote" ? fail("tracker_unavailable", reason) : fail("gh_failed", reason ?? "the GitHub tracker failed");
      };

      let ref: WorkflowRef;
      if (specTarget) {
        const key = specTarget.key;
        if (key.startsWith("github:")) {
          if (resolved.tracker !== "github") return fail("not_found", `no such GitHub spec: ${key.slice("github:".length)}`);
          const githubSpecs = data.specs.filter((s) => s.source === "github");
          if (data.fallback && githubSpecs.length === 0) return githubFailure() ?? fail("gh_failed", "the GitHub tracker failed");
        }
        const spec = data.specs.find((s) => specKeyOf(s) === key);
        if (!spec) return fail("not_found", `no such spec: ${key}`);
        if (isMap(spec)) return fail("action_unavailable", "wayfinder map rows are not Spec targets");
        if (spec.status === "closed") return fail("target_closed", `the target Spec is closed: ${key}`);
        const hasTickets = data.tickets.some((t) => t.parentKey === key);
        const available = availableWorkflowActions({ kind: "spec", open: true, hasTickets }).some((a) => a.id === action);
        if (!available) return fail("action_unavailable", `workflow action ${action} is not available for this Spec`);
        ref = spec.source === "github" ? { source: "github", id: spec.id } : { source: "local", path: `.scratch/${spec.slug}/spec.md` };
      } else {
        const id = ticketTarget!.id;
        const ticket = data.tickets.find((t) => t.id === id);
        if (!ticket) {
          const failure = githubFailure();
          if (failure) return failure;
          if (data.specs.some((s) => isMap(s) && s.source === "github" && s.id === id)) return fail("action_unavailable", "wayfinder map rows are not Ticket targets");
          return fail("not_found", `no such ticket: ${id}`);
        }
        if (ticket.completed) return fail("target_closed", `the target Ticket is closed: ${id}`);
        const available = availableWorkflowActions({ kind: "ticket", open: true }).some((a) => a.id === action);
        if (!available) return fail("action_unavailable", `workflow action ${action} is not available for this Ticket`);
        ref = ticket.source === "github" ? { source: "github", id: ticket.id } : { source: "local", path: localTicketPath(cwd, ticket) };
      }

      const cliChoice = workflowActionCliFor(settingsOf(), cwd, action);
      if (cliChoice === "session") return fail("action_unavailable", `workflow action ${action} needs a Session context`);
      const cli: CliName = cliChoice;
      const prompt = workflowActionPrompt(def, cli, ref);
      const name = workflowSessionName(action, ref);
      const meta: WorkflowRunMeta = {
        action,
        stage: action,
        target: specTarget ?? ticketTarget!,
        targetKey,
        expected: def.expectedArtifact,
        ...(def.expectedArtifact !== "none" && {
          baseline: {
            specKeys: data.specs.filter((s) => !isMap(s)).map(specKeyOf),
            ticketIds: data.tickets.filter((t) => t.parentKey === targetKey).map((t) => t.id),
          },
        }),
        startedAt: now(),
      };
      const created = await deps.tui.create({ cwd, name, cli, prompt });
      if (!("session" in created)) return fail(created.code, created.message);
      // The snapshot is already set, so a synchronous workflow event from setWorkflow sees current data.
      if (!deps.tui.setWorkflow(created.session.id, meta)) return fail("internal_error", "the new Session vanished before its run metadata was saved");
      const afterRows = rowsById();
      if (!afterRows.has(created.session.id)) afterRows.set(created.session.id, created.session);
      const list = buildRuns(cwd, afterRows, data);
      syncTimer(cwd, list);
      publishIfChanged(cwd, list, st, true);
      const run = list.find((r) => r.sessionId === created.session.id) ?? summaryOf({ sessionId: created.session.id, cwd, workflow: meta }, created.session, data);
      return { ok: true, result: { session: created.session, run, reused: false } };
    });
  };

  const action = async (input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    try {
      return await runAction(input);
    } catch (e) {
      return fail("internal_error", String((e as { message?: string })?.message ?? e));
    }
  };

  const onSessionEvent: WorkflowService["onSessionEvent"] = (e) => {
    void check(e.cwd, { refresh: "cached" });
  };

  const onFileChanged: WorkflowService["onFileChanged"] = (path) => {
    const cwds = new Set<string>();
    for (const [cwd, st] of states) if (st.snapshot || st.timer !== undefined) cwds.add(cwd);
    for (const m of deps.tui.workflowRuns()) cwds.add(m.cwd);
    for (const cwd of cwds) {
      if (path === cwd || path.startsWith(cwd + sep)) void check(cwd, { refresh: "local" });
    }
  };

  const start = async (): Promise<void> => {
    stopped = false;
    const cwds = new Set(deps.tui.workflowRuns().map((m) => m.cwd));
    for (const cwd of cwds) {
      const st = stateOf(cwd);
      const needs = requiresData(metasOf(cwd));
      const data = needs ? await loadData(cwd, "full") : st.snapshot;
      const list = buildRuns(cwd, rowsById(), data);
      syncTimer(cwd, list);
      // Initial read after a restart seeds the published baseline without a broadcast (clients fetch work.list).
      st.published = JSON.stringify(list);
    }
  };

  const stop = () => {
    stopped = true;
    for (const st of states.values()) clearTimer(st);
  };

  return { action, runs, check, onSessionEvent, onFileChanged, start, stop };
}
