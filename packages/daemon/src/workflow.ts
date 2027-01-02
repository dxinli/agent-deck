// Workflow action execution and Workflow run monitoring (ADR-0046). The daemon owns target locking, CLI choice,
// prompt construction, Session creation and run metadata; run status is derived from Session state + Work data only
// (never by parsing transcripts/plans/hooks, ADR-0016). No separate store: metadata rides on the Session record.
import { statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  CliCapabilities,
  CliName,
  SessionListItem,
  Settings,
  WorkListResult,
  WorkSpecSummary,
  WorkTicketSummary,
  WorkflowActionResult,
  WorkflowBaseline,
  WorkflowExpectedArtifact,
  WorkflowInvokeActionId,
  WorkflowRunMeta,
  WorkflowRunSummary,
  WorkflowSpecItem,
  WorkflowTarget,
} from "@agent-deck/protocol";
import {
  WORKFLOW_ACTIONS,
  WORKFLOW_ACTIONS_SUPPORTED,
  availableWorkflowActions,
  availableWorkflowRunActions,
  deriveWorkflowRunStatus,
  grillSlug,
  grillingArtifactPath,
  isWorkflowInvokeActionId,
  isWorkflowRunActive,
  newWorkflowSpecs,
  newWorkflowTickets,
  pickNewestWorkflowSpec,
  skillInvocationPrefix,
  workflowActionPrompt,
  workflowSessionName,
  type WorkflowRef,
} from "@agent-deck/protocol";
import type { GhRunner, OriginResolver } from "./work-tracker.ts";
import { createWorkReader, type WorkResolution } from "./work-list.ts";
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
  /** CLI adapter capability tables (skill invocation syntax is read from them, never branched on CLI names). */
  cliCapabilities?: (cli: CliName) => CliCapabilities | undefined;
  timers?: WorkflowTimers;
  /** Run summaries changed for a Project: broadcast `workflow.runs`. */
  onRunsChanged?: (cwd: string, runs: WorkflowRunSummary[]) => void;
  /** The Work data affecting this Project changed: drop the short-lived Work list cache. */
  onWorkChanged?: (cwd: string) => void;
};

export type WorkflowActionInput = { cwd: string; action: string; target?: WorkflowTarget; topic?: string };
type Failure = { ok: false; code: string; message: string };
export type WorkflowActionOutcome = { ok: true; result: WorkflowActionResult } | Failure;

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
const isFailure = (v: unknown): v is Failure => !!v && typeof v === "object" && "ok" in v && (v as { ok?: unknown }).ok === false;
const specKeyOf = (s: WorkSpecSummary): string => (s.source === "github" ? `github:${s.id}` : `scratch:${s.slug}`);
const isMap = (s: WorkSpecSummary): boolean => s.source === "github" && s.map === true;
const specItemOf = (s: WorkSpecSummary): WorkflowSpecItem =>
  s.source === "github"
    ? { key: specKeyOf(s), source: "github", id: s.id, ...(s.map && { map: true }) }
    : { key: specKeyOf(s), source: "scratch", slug: s.slug, ...(s.mtime !== undefined && { mtime: s.mtime }) };
const allSpecKeys = (data: WorkListResult): string[] => data.specs.filter((s) => !isMap(s)).map(specKeyOf);
const ticketIdsUnder = (data: WorkListResult, key: string): string[] => data.tickets.filter((t) => t.parentKey === key).map((t) => t.id);
const expectedOf = (meta: WorkflowRunMeta): WorkflowExpectedArtifact => meta.expected ?? WORKFLOW_ACTIONS[meta.action]?.expectedArtifact ?? "none";
const targetKeyOf = (meta: WorkflowRunMeta): string | undefined =>
  meta.targetKey ?? (meta.target?.kind === "spec" ? meta.target.key : meta.target?.kind === "ticket" ? meta.target.id : undefined);
/** A linked Grilling chain counts as the active run for its Spec (before linking it occupies no Spec lock). */
const matchesTarget = (meta: WorkflowRunMeta, targetKey: string): boolean =>
  targetKeyOf(meta) === targetKey || (meta.action === "grill-with-docs" && meta.linkedSpecKey !== undefined && meta.linkedSpecKey === targetKey);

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
    const key = meta.linkedSpecKey ?? targetKeyOf(meta);
    if (!key || !data) return false;
    return newWorkflowTickets(meta.baseline, data.tickets, key).length > 0;
  }
  if (expected === "new-spec") {
    if (!data) return false;
    return newWorkflowSpecs(meta.baseline, data.specs.map(specItemOf)).length > 0;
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

/** Shared pure availability for a run's same-session follow-ups (protocol helper, also used by the Work pane). */
function followupActionsOf(meta: WorkflowRunMeta, sessionState: SessionListItem["state"]): WorkflowInvokeActionId[] {
  return availableWorkflowRunActions({
    action: meta.action,
    ...(meta.stage !== undefined && { stage: meta.stage }),
    expected: expectedOf(meta),
    ...(meta.linkedSpecKey !== undefined && { linkedSpecKey: meta.linkedSpecKey }),
    ...(meta.slug !== undefined && { slug: meta.slug }),
    sessionState,
  });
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
  /** Whether `snapshot` came from an unfiltered local+GitHub read (baseline recovery needs the full view). */
  snapshotComplete?: boolean;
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
  /** Only runs expecting Spec/Ticket items need Work data; Grilling artifacts are checked from the file system and Work artifacts. */
  const requiresData = (metas: { workflow: WorkflowRunMeta }[]) =>
    metas.some((m) => {
      const expected = expectedOf(m.workflow);
      return expected === "new-spec" || expected === "new-ticket";
    });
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

  /** Polls GitHub only for active expected Spec/Ticket runs whose Project uses the GitHub tracker; local runs stay on fs.changed. */
  const syncTimer = (cwd: string, runs: WorkflowRunSummary[]) => {
    const st = stateOf(cwd);
    const github = st.snapshot?.tracker.kind === "github";
    const activeExpected =
      github &&
      runs.some((r) => (r.expected === "new-spec" || r.expected === "new-ticket") && r.status !== "complete" && r.status !== "exited");
    if (stopped || !activeExpected) return clearTimer(st);
    if (st.timer !== undefined) return;
    st.timer = timers.setInterval(() => void check(cwd, { refresh: "full" }), pollMs);
  };

  const loadData = async (cwd: string, mode: RefreshMode): Promise<WorkListResult | undefined> => {
    const st = stateOf(cwd);
    if (mode === "full") {
      const data = await reader.read(cwd, "all");
      st.snapshot = data;
      st.snapshotComplete = true;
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
    st.snapshotComplete = true;
    return data;
  };

  const specBaselineOf = (data: WorkListResult): WorkflowBaseline => ({ specKeys: allSpecKeys(data), ...(data.fallback ? { partial: true } : {}) });
  const launchBaselineOf = (data: WorkListResult, targetKey: string): WorkflowBaseline => ({
    specKeys: allSpecKeys(data),
    ticketIds: ticketIdsUnder(data, targetKey),
    ...(data.fallback ? { partial: true } : {}),
  });

  /**
   * Chain reconciliation driven only by Work data (never transcripts): associates a new Spec to a to-spec run and
   * recovers a partial baseline once the full tracker view is readable again (so recovering GitHub items are not "new").
   */
  const reconcile = (cwd: string, data: WorkListResult | undefined, complete: boolean): void => {
    if (!data) return;
    for (const entry of metasOf(cwd)) {
      const meta = entry.workflow;
      const expected = expectedOf(meta);
      let next: WorkflowRunMeta | undefined;
      if (meta.baseline?.partial && complete && !data.fallback) {
        const { partial: _partial, ...rest } = meta.baseline;
        const baseline: WorkflowBaseline = { ...rest };
        if (expected === "new-spec") baseline.specKeys = allSpecKeys(data);
        else if (expected === "new-ticket") {
          const key = meta.linkedSpecKey ?? targetKeyOf(meta);
          baseline.specKeys = allSpecKeys(data);
          baseline.ticketIds = key ? ticketIdsUnder(data, key) : [];
        }
        next = Object.keys(baseline).length
          ? { ...meta, baseline }
          : (() => {
              const { baseline: _b, ...without } = meta;
              return without;
            })();
      } else if (meta.action === "grill-with-docs" && !meta.linkedSpecKey && expected === "new-spec") {
        const newest = pickNewestWorkflowSpec(newWorkflowSpecs(meta.baseline, data.specs.map(specItemOf)));
        if (newest) {
          const { partial: _partial, ...baseline } = meta.baseline ?? {};
          next = { ...meta, linkedSpecKey: newest.key, stage: "to-tickets", expected: "none" };
          if (Object.keys(baseline).length) next.baseline = baseline;
          else delete next.baseline;
        }
      }
      if (next) deps.tui.setWorkflow(entry.sessionId, next);
    }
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
      publishIfChanged(cwd, [], st, true);
      return [];
    }
    const needs = requiresData(metas);
    let data: WorkListResult | undefined;
    if (needs) {
      if (work) {
        st.snapshot = st.snapshot ? mergeWorkData(st.snapshot, work) : work;
        data = st.snapshot;
      } else data = st.snapshot ?? (await loadData(cwd, "full"));
      reconcile(cwd, data, st.snapshotComplete === true);
    } else data = work ?? st.snapshot;
    const list = buildRuns(cwd, rowsById(), data);
    syncTimer(cwd, list);
    // Any run change seen through work.list (e.g. a linked Spec or completed run) must reach clients too.
    publishIfChanged(cwd, list, st, true);
    return list;
  };

  const check = async (cwd: string, o: { refresh?: RefreshMode } = {}): Promise<WorkflowRunSummary[]> => {
    const metas = metasOf(cwd);
    const st = stateOf(cwd);
    if (!metas.length) {
      clearTimer(st);
      publishIfChanged(cwd, [], st, true);
      return [];
    }
    const needs = requiresData(metas);
    let data = st.snapshot;
    if (needs) {
      data = await loadData(cwd, o.refresh ?? "cached");
      reconcile(cwd, data, st.snapshotComplete === true);
    }
    const list = buildRuns(cwd, rowsById(), data);
    syncTimer(cwd, list);
    publishIfChanged(cwd, list, st, true);
    return list;
  };

  /** Serializes actions that target the same Spec/Ticket/chain so two concurrent clicks cannot start two runs. */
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

  const fail = (code: string, message: string): Failure => ({ ok: false, code, message });

  const publishRuns = (cwd: string, rows: ReadonlyMap<string, SessionListItem>, data: WorkListResult | undefined): WorkflowRunSummary[] => {
    const st = stateOf(cwd);
    const list = buildRuns(cwd, rows, data);
    syncTimer(cwd, list);
    publishIfChanged(cwd, list, st, true);
    return list;
  };

  /** Publishes the updated run for a Session whose record just changed, returning the fresh list and run summary. */
  const publishOne = (cwd: string, sessionId: string, meta: WorkflowRunMeta, row: SessionListItem, data: WorkListResult | undefined) => {
    const st = stateOf(cwd);
    const rows = rowsById();
    if (!rows.has(sessionId)) rows.set(sessionId, row);
    const list = publishRuns(cwd, rows, data);
    const run = list.find((r) => r.sessionId === sessionId) ?? summaryOf({ sessionId, cwd, workflow: meta }, row, data);
    return { list, run, snapshot: st.snapshot };
  };

  const cliCapabilitiesOf = (cli: CliName): CliCapabilities | undefined => deps.cliCapabilities?.(cli);
  const sessionCliOf = (row: SessionListItem): CliName => row.cli ?? settingsOf().sessions.defaultCli;

  /** Expands a catalog prompt template using the chosen CLI adapter's skill invocation prefix (data-driven). */
  const promptFor = (action: WorkflowInvokeActionId, cli: CliName, vars: { ref?: WorkflowRef; topic?: string; slug?: string } = {}): string | Failure => {
    const skillPrefix = skillInvocationPrefix(cliCapabilitiesOf(cli));
    if (skillPrefix === undefined) return fail("action_unavailable", `CLI ${cli} does not declare a skill invocation syntax for ${action}`);
    return workflowActionPrompt(action, { skillPrefix, ...vars });
  };

  const githubFailureOf = (resolved: WorkResolution, data: WorkListResult): Failure | undefined => {
    if (resolved.tracker !== "github" || !data.fallback) return undefined;
    const reason = data.tracker.kind === "github" ? data.tracker.reason : undefined;
    return reason === "this Project has no origin remote" ? fail("tracker_unavailable", reason) : fail("gh_failed", reason ?? "the GitHub tracker failed");
  };

  /** Resolves and validates a Spec target key against the fresh Work data and tracker availability. */
  const resolveSpecTarget = (data: WorkListResult, key: string, resolved: WorkResolution): { spec: WorkSpecSummary; ref: WorkflowRef } | Failure => {
    if (key.startsWith("github:")) {
      if (resolved.tracker !== "github") return fail("not_found", `no such GitHub spec: ${key.slice("github:".length)}`);
      if (data.fallback && data.specs.filter((s) => s.source === "github").length === 0) return githubFailureOf(resolved, data) ?? fail("gh_failed", "the GitHub tracker failed");
    }
    const spec = data.specs.find((s) => specKeyOf(s) === key);
    if (!spec) return fail("not_found", `no such spec: ${key}`);
    if (isMap(spec)) return fail("action_unavailable", "wayfinder map rows are not Spec targets");
    if (spec.status === "closed") return fail("target_closed", `the target Spec is closed: ${key}`);
    return { spec, ref: spec.source === "github" ? { source: "github", id: spec.id } : { source: "local", path: `.scratch/${spec.slug}/spec.md` } };
  };

  /** Resolves and validates a Ticket target id against the fresh Work data and tracker availability. */
  const resolveTicketTarget = (cwd: string, data: WorkListResult, id: string, resolved: WorkResolution): { ticket: WorkTicketSummary; ref: WorkflowRef } | Failure => {
    const ticket = data.tickets.find((t) => t.id === id);
    if (!ticket) {
      const failure = githubFailureOf(resolved, data);
      if (failure) return failure;
      if (data.specs.some((s) => isMap(s) && s.source === "github" && s.id === id)) return fail("action_unavailable", "wayfinder map rows are not Ticket targets");
      return fail("not_found", `no such ticket: ${id}`);
    }
    if (ticket.completed) return fail("target_closed", `the target Ticket is closed: ${id}`);
    return { ticket, ref: ticket.source === "github" ? { source: "github", id: ticket.id } : { source: "local", path: localTicketPath(cwd, ticket) } };
  };

  /** Finds the Grilling run and Session row addressed by a same-session follow-up action. */
  const findChainRun = (cwd: string, sessionId: string, action: WorkflowInvokeActionId): { meta: WorkflowRunMeta; row: SessionListItem } | Failure => {
    const entry = metasOf(cwd).find((m) => m.sessionId === sessionId);
    if (!entry) return fail("not_found", `no Grilling run for session: ${sessionId}`);
    if (entry.workflow.action !== "grill-with-docs") return fail("action_unavailable", `${action} is not available for run ${entry.workflow.action}`);
    const row = rowsById().get(sessionId);
    if (!row) return fail("not_found", `no such Session: ${sessionId}`);
    return { meta: entry.workflow, row };
  };

  const idleFailureOf = (row: SessionListItem, sessionId: string, verb: string): Failure | undefined => {
    if (row.state === "exited") return fail("not_running", `the Session has exited: ${sessionId}`);
    if (row.state !== "idle") return fail("session_not_idle", `the Session is ${row.state}; wait until it is idle ${verb}`);
    return undefined;
  };

  const runAvailabilityFailure = (meta: WorkflowRunMeta, row: SessionListItem, action: WorkflowInvokeActionId, message: string): Failure | undefined => {
    const actions = availableWorkflowRunActions({
      action: meta.action,
      ...(meta.stage !== undefined && { stage: meta.stage }),
      expected: expectedOf(meta),
      ...(meta.linkedSpecKey !== undefined && { linkedSpecKey: meta.linkedSpecKey }),
      ...(meta.slug !== undefined && { slug: meta.slug }),
      sessionState: row.state,
    });
    return actions.includes(action) ? undefined : fail("action_unavailable", message);
  };

  /** Grilling is a targetless Workflow run; multiple can run in parallel and it never occupies a Spec target lock. */
  const runGrill = async (cwd: string, input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    if (input.target !== undefined) return fail("bad_request", "Grill does not take a target");
    const topic = typeof input.topic === "string" ? input.topic.trim() : "";
    if (!topic || topic.length > 1000 || topic.includes("\0")) return fail("bad_request", "a topic is required (1 to 1000 characters)");
    const cli = WORKFLOW_ACTIONS["grill-with-docs"].cli;
    if (cli === "session") return fail("internal_error", "grill-with-docs must declare a fixed CLI");
    const startedAt = now();
    const slug = grillSlug(topic, new Date(startedAt));
    const prompt = promptFor("grill-with-docs", cli, { topic, slug });
    if (isFailure(prompt)) return prompt;
    const created = await deps.tui.create({ cwd, name: topic, cli, prompt });
    if (!("session" in created)) return fail(created.code, created.message);
    const meta: WorkflowRunMeta = { action: "grill-with-docs", stage: "grill-with-docs", expected: "none", topic, slug, startedAt };
    if (!deps.tui.setWorkflow(created.session.id, meta)) return fail("internal_error", "the new Session vanished before its run metadata was saved");
    const st = stateOf(cwd);
    const { run } = publishOne(cwd, created.session.id, meta, created.session, st.snapshot);
    return { ok: true, result: { session: created.session, run, reused: false } };
  };

  /** Publish notes: sends the fixed HTML summary prompt to the same idle Grilling Session and baselines the Artifact mtime. */
  const runPublishNotes = async (cwd: string, input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    if (input.target !== undefined && input.target.kind !== "grilling") return fail("bad_request", "publish-notes targets a Grilling run");
    const targetSession = input.target?.kind === "grilling" ? input.target.sessionId : undefined;
    if (!targetSession) return fail("bad_request", "publish-notes requires a Grilling Session target");
    return withTargetLock(`${cwd}\0grilling:${targetSession}`, async (): Promise<WorkflowActionOutcome> => {
      const found = findChainRun(cwd, targetSession, "publish-notes");
      if (isFailure(found)) return found;
      const { meta: previous, row } = found;
      const slug = previous.slug;
      if (!slug) return fail("action_unavailable", "the Grilling run has no slug");
      const idleFailure = idleFailureOf(row, targetSession, "before publishing notes");
      if (idleFailure) return idleFailure;
      // publish-notes is only offered before the chain starts; it must never overwrite to-spec/to-tickets expected/baseline.
      const unavailable = runAvailabilityFailure(previous, row, "publish-notes", "publish-notes is only available before the chain starts");
      if (unavailable) return unavailable;
      const cli = sessionCliOf(row);
      const prompt = promptFor("publish-notes", cli, { slug });
      if (isFailure(prompt)) return prompt;
      const rel = grillingArtifactPath(slug);
      let existingMtime = 0;
      try {
        const stat = statSync(resolve(cwd, rel));
        if (stat.isFile()) existingMtime = stat.mtimeMs;
      } catch {}
      const sent = deps.tui.sendPrompt(targetSession, prompt);
      if (sent) return fail(sent.code, sent.message);
      const meta: WorkflowRunMeta = {
        ...previous,
        expected: "grilling-artifact",
        baseline: { ...(previous.baseline ?? {}), artifactPath: rel, artifactMtime: existingMtime },
        startedAt: now(),
      };
      if (!deps.tui.setWorkflow(targetSession, meta)) return fail("internal_error", "the Session vanished before its run metadata was saved");
      const st = stateOf(cwd);
      const { run } = publishOne(cwd, targetSession, meta, row, st.snapshot);
      return { ok: true, result: { session: row, run, reused: false } };
    });
  };

  /**
   * Same-session chain step 1: sends `/to-spec` to the idle Grilling Session and baselines every current Spec
   * (local + GitHub, unfiltered) so a Spec appearing afterwards can be associated to the run.
   */
  const runToSpec = async (cwd: string, input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    const target = input.target;
    if (target !== undefined && target.kind !== "grilling") return fail("action_unavailable", "to-spec targets a Grilling run");
    const targetSession = target?.kind === "grilling" ? target.sessionId : undefined;
    if (!targetSession) return fail("bad_request", "to-spec requires a Grilling Session target");
    return withTargetLock(`${cwd}\0grilling:${targetSession}`, async (): Promise<WorkflowActionOutcome> => {
      const checkRun = (): { meta: WorkflowRunMeta; row: SessionListItem } | Failure => {
        const found = findChainRun(cwd, targetSession, "to-spec");
        if (isFailure(found)) return found;
        if (found.meta.linkedSpecKey) return fail("action_unavailable", "the Grilling run is already linked to a Spec");
        if (found.meta.stage !== undefined && found.meta.stage !== "grill-with-docs") return fail("action_unavailable", "to-spec was already started for this run");
        const idleFailure = idleFailureOf(found.row, targetSession, "before running to-spec");
        if (idleFailure) return idleFailure;
        const unavailable = runAvailabilityFailure(found.meta, found.row, "to-spec", "to-spec is not available for this run");
        if (unavailable) return unavailable;
        return found;
      };
      const before = checkRun();
      if (isFailure(before)) return before;
      const data = await reader.read(cwd, "all");
      const st = stateOf(cwd);
      st.snapshot = data;
      st.snapshotComplete = true;
      st.lastGithubAt = now();
      reconcile(cwd, data, true);
      const current = checkRun();
      if (isFailure(current)) return current;
      const { meta: previous, row } = current;
      const prompt = promptFor("to-spec", sessionCliOf(row));
      if (isFailure(prompt)) return prompt;
      const sent = deps.tui.sendPrompt(targetSession, prompt);
      if (sent) return fail(sent.code, sent.message);
      const meta: WorkflowRunMeta = { ...previous, stage: "to-spec", expected: "new-spec", baseline: specBaselineOf(data), startedAt: now() };
      if (!deps.tui.setWorkflow(targetSession, meta)) return fail("internal_error", "the Session vanished before its run metadata was saved");
      const { run } = publishOne(cwd, targetSession, meta, row, data);
      return { ok: true, result: { session: row, run, reused: false } };
    });
  };

  /**
   * Same-session chain step 2: after the new Spec is linked, sends `/to-tickets <ref>` to the same idle Session and
   * baselines the linked Spec's Tickets; a new Ticket beyond the baseline completes the run (Session stays open).
   * Triggered by the Grilling run's `to-tickets` action or by the linked Spec row's `to-tickets` action.
   */
  const runChainTickets = async (cwd: string, input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    const target = input.target;
    const targetSession = target?.kind === "grilling" ? target.sessionId : undefined;
    if (!targetSession) return fail("bad_request", "to-tickets requires a Grilling Session target");
    return withTargetLock(`${cwd}\0grilling:${targetSession}`, async (): Promise<WorkflowActionOutcome> => {
      const checkRun = (): { meta: WorkflowRunMeta; row: SessionListItem } | Failure => {
        const found = findChainRun(cwd, targetSession, "to-tickets");
        if (isFailure(found)) return found;
        if (!found.meta.linkedSpecKey) return fail("action_unavailable", "to-tickets requires a linked Spec (run to-spec first)");
        if (found.meta.stage !== undefined && found.meta.stage !== "to-tickets") return fail("action_unavailable", "to-tickets is not available at this stage");
        if (expectedOf(found.meta) === "new-ticket") return fail("action_unavailable", "to-tickets was already started for this run");
        const idleFailure = idleFailureOf(found.row, targetSession, "before running to-tickets");
        if (idleFailure) return idleFailure;
        const unavailable = runAvailabilityFailure(found.meta, found.row, "to-tickets", "to-tickets is not available for this run");
        if (unavailable) return unavailable;
        return found;
      };
      const before = checkRun();
      if (isFailure(before)) return before;
      const data = await reader.read(cwd, "all");
      const st = stateOf(cwd);
      st.snapshot = data;
      st.snapshotComplete = true;
      st.lastGithubAt = now();
      reconcile(cwd, data, true);
      const current = checkRun();
      if (isFailure(current)) return current;
      const { meta: previous, row } = current;
      const linked = previous.linkedSpecKey!;
      const resolved = await reader.resolve(cwd);
      const specResolved = resolveSpecTarget(data, linked, resolved);
      if (isFailure(specResolved)) return specResolved;
      const prompt = promptFor("to-tickets", sessionCliOf(row), { ref: specResolved.ref });
      if (isFailure(prompt)) return prompt;
      const sent = deps.tui.sendPrompt(targetSession, prompt);
      if (sent) return fail(sent.code, sent.message);
      const meta: WorkflowRunMeta = { ...previous, stage: "to-tickets", expected: "new-ticket", baseline: launchBaselineOf(data, linked), startedAt: now() };
      if (!deps.tui.setWorkflow(targetSession, meta)) return fail("internal_error", "the Session vanished before its run metadata was saved");
      const { run } = publishOne(cwd, targetSession, meta, row, data);
      return { ok: true, result: { session: row, run, reused: false } };
    });
  };

  /**
   * Spec-row `to-tickets` on an active linked Grilling chain: when the Session is idle and ready for `to-tickets`,
   * sends `/to-tickets <ref>` to that same `/to-spec` Session; otherwise reuses/opens it without a duplicate prompt.
   * Returns undefined only when the chain is no longer active/linked, so the caller can fall back to a new Session.
   * The caller holds the Spec target lock and has already loaded fresh Work data.
   */
  const continueChainTicketsFromSpec = async (cwd: string, targetKey: string, sessionId: string, data: WorkListResult): Promise<WorkflowActionOutcome | undefined> => {
    return withTargetLock(`${cwd}\0grilling:${sessionId}`, async (): Promise<WorkflowActionOutcome | undefined> => {
      const entry = metasOf(cwd).find((m) => m.sessionId === sessionId);
      const row = rowsById().get(sessionId);
      if (!entry || !row) return undefined;
      const meta = entry.workflow;
      if (meta.action !== "grill-with-docs" || meta.linkedSpecKey !== targetKey) return undefined;
      const expected = expectedOf(meta);
      const found = workflowArtifactFound(meta, data, cwd);
      if (!isWorkflowRunActive({ expected, artifactFound: found, sessionState: row.state })) return undefined;
      if (!followupActionsOf(meta, row.state).includes("to-tickets")) {
        const rows = rowsById();
        const list = publishRuns(cwd, rows, data);
        const run = list.find((r) => r.sessionId === sessionId) ?? summaryOf(entry, row, data);
        return { ok: true, result: { session: row, run, reused: true } };
      }
      const resolved = await reader.resolve(cwd);
      const specResolved = resolveSpecTarget(data, targetKey, resolved);
      if (isFailure(specResolved)) return specResolved;
      const prompt = promptFor("to-tickets", sessionCliOf(row), { ref: specResolved.ref });
      if (isFailure(prompt)) return prompt;
      const sent = deps.tui.sendPrompt(sessionId, prompt);
      if (sent) return fail(sent.code, sent.message);
      const nextMeta: WorkflowRunMeta = { ...meta, stage: "to-tickets", expected: "new-ticket", baseline: launchBaselineOf(data, targetKey), startedAt: now() };
      if (!deps.tui.setWorkflow(sessionId, nextMeta)) return fail("internal_error", "the Session vanished before its run metadata was saved");
      const { run } = publishOne(cwd, sessionId, nextMeta, row, data);
      return { ok: true, result: { session: row, run, reused: true } };
    });
  };

  const runAction = async (input: WorkflowActionInput): Promise<WorkflowActionOutcome> => {
    const rawCwd = input.cwd;
    const cwd = typeof rawCwd === "string" && rawCwd ? deps.allowed(rawCwd) : undefined;
    if (!cwd) return fail(deps.missingInRoots(rawCwd) ? "not_found" : "path_not_allowed", `not a directory inside the allowlisted roots: ${String(rawCwd)}`);
    if (!isWorkflowInvokeActionId(input.action)) return fail("bad_request", `unknown workflow action: ${String(input.action)}`);
    const action = input.action;
    if (action === "publish-notes") return runPublishNotes(cwd, input);
    if (action === "to-spec") return runToSpec(cwd, input);
    if (action === "to-tickets" && input.target?.kind === "grilling") return runChainTickets(cwd, input);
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
      st.snapshot = data;
      st.snapshotComplete = true;
      st.lastGithubAt = now();
      // Advance any chain whose new Spec appeared before checking the target lock.
      reconcile(cwd, data, true);
      const rows = rowsById();
      const existing = metasOf(cwd).filter((m) => matchesTarget(m.workflow, targetKey));
      for (const entry of existing) {
        const row = rows.get(entry.sessionId);
        if (!row) continue;
        const meta = entry.workflow;
        const expected = expectedOf(meta);
        const found = workflowArtifactFound(meta, data, cwd);
        if (!isWorkflowRunActive({ expected, artifactFound: found, sessionState: row.state })) continue;
        // The linked Spec row's to-tickets continues the active Grilling chain in its own /to-spec Session.
        if (action === "to-tickets" && specTarget && meta.action === "grill-with-docs" && meta.linkedSpecKey === targetKey) {
          const continued = await continueChainTicketsFromSpec(cwd, targetKey, entry.sessionId, data);
          if (continued) return continued;
          continue;
        }
        // Target lock: any action on a target with an active run opens that Session instead of creating a second run.
        const list = publishRuns(cwd, rows, data);
        const run = list.find((r) => r.sessionId === entry.sessionId) ?? summaryOf(entry, row, data);
        return { ok: true, result: { session: row, run, reused: true } };
      }

      // `implement-spec` / `implement` never create a second Session once one exists for the target: even when the
      // Session has exited, clicking the action only opens that existing Session (no `tui.create`, no prompt). Resuming
      // an exited Session stays an explicit user choice via the run row's Restart entry (`tui.restart`).
      if (action === "implement-spec" || action === "implement") {
        const fallback = existing
          .filter((entry) => rows.has(entry.sessionId))
          .sort((a, b) => (b.workflow.startedAt ?? 0) - (a.workflow.startedAt ?? 0))[0];
        if (fallback) {
          const row = rows.get(fallback.sessionId)!;
          const list = publishRuns(cwd, rows, data);
          const run = list.find((r) => r.sessionId === fallback.sessionId) ?? summaryOf(fallback, row, data);
          return { ok: true, result: { session: row, run, reused: true } };
        }
      }

      const resolved = await reader.resolve(cwd);
      let ref: WorkflowRef;
      if (specTarget) {
        const specResolved = resolveSpecTarget(data, specTarget.key, resolved);
        if (isFailure(specResolved)) return specResolved;
        const hasTickets = data.tickets.some((t) => t.parentKey === specTarget.key);
        const available = availableWorkflowActions({ kind: "spec", open: true, hasTickets }).some((a) => a.id === action);
        if (!available) return fail("action_unavailable", `workflow action ${action} is not available for this Spec`);
        ref = specResolved.ref;
      } else {
        const ticketResolved = resolveTicketTarget(cwd, data, ticketTarget!.id, resolved);
        if (isFailure(ticketResolved)) return ticketResolved;
        const available = availableWorkflowActions({ kind: "ticket", open: true }).some((a) => a.id === action);
        if (!available) return fail("action_unavailable", `workflow action ${action} is not available for this Ticket`);
        ref = ticketResolved.ref;
      }

      const cliChoice = workflowActionCliFor(settingsOf(), cwd, action);
      if (cliChoice === "session") return fail("action_unavailable", `workflow action ${action} needs a Session context`);
      const cli: CliName = cliChoice;
      const prompt = promptFor(def.id, cli, { ref });
      if (isFailure(prompt)) return prompt;
      const name = workflowSessionName(action, ref);
      const meta: WorkflowRunMeta = {
        action,
        stage: action,
        target: specTarget ?? ticketTarget!,
        targetKey,
        expected: def.expectedArtifact,
        ...(def.expectedArtifact !== "none" && { baseline: launchBaselineOf(data, targetKey) }),
        startedAt: now(),
      };
      const created = await deps.tui.create({ cwd, name, cli, prompt });
      if (!("session" in created)) return fail(created.code, created.message);
      // The snapshot is already set, so a synchronous workflow event from setWorkflow sees current data.
      if (!deps.tui.setWorkflow(created.session.id, meta)) return fail("internal_error", "the new Session vanished before its run metadata was saved");
      const { run } = publishOne(cwd, created.session.id, meta, created.session, data);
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
      if (needs) reconcile(cwd, data, st.snapshotComplete === true);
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
