// Workflow action / Workflow run model shared by the daemon, protocol and web (ADR-0046):
// a data-driven catalog of mattpocock skill actions (including Grilling follow-ups), pure availability/ref/prompt/status
// helpers, and the persisted run metadata kept on an existing TUI Session record (no separate store).
import { isCliName, type CliCapabilities, type CliName } from "./cli.ts";
import type { SessionState } from "./parts.ts";

export const WORKFLOW_ACTION_IDS = ["grill-with-docs", "to-spec", "to-tickets", "implement-spec", "implement"] as const;
export type WorkflowActionId = (typeof WORKFLOW_ACTION_IDS)[number];

export const isWorkflowActionId = (v: unknown): v is WorkflowActionId => typeof v === "string" && (WORKFLOW_ACTION_IDS as readonly string[]).includes(v);

/** Follow-up actions a Workflow run can send to its existing Session (not part of the mattpocock action catalog); `to-spec` and same-session `to-tickets` reuse their catalog action ids. */
export const WORKFLOW_RUN_ACTION_IDS = ["publish-notes"] as const;
export type WorkflowRunActionId = (typeof WORKFLOW_RUN_ACTION_IDS)[number];
export type WorkflowInvokeActionId = WorkflowActionId | WorkflowRunActionId;
export const isWorkflowInvokeActionId = (v: unknown): v is WorkflowInvokeActionId =>
  isWorkflowActionId(v) || (typeof v === "string" && (WORKFLOW_RUN_ACTION_IDS as readonly string[]).includes(v));

/** The target an action works on: none (Grilling), a Spec key, a Ticket id or a Grilling run. */
export type WorkflowActionTargetKind = "none" | "spec" | "ticket" | "grilling";
/** What completing the action is expected to produce in the Work list (or project files). */
export type WorkflowExpectedArtifact = "none" | "new-spec" | "new-ticket" | "grilling-artifact";

export type WorkflowActionDef = {
  id: WorkflowInvokeActionId;
  label: string;
  target: WorkflowActionTargetKind;
  /** Default CLI; `"session"` follows the Session the action runs in (to-spec, publish-notes). */
  cli: CliName | "session";
  expectedArtifact: WorkflowExpectedArtifact;
  /** The installed skill name the prompt invokes; absent for fixed-prompt follow-ups (publish-notes). */
  skill?: string;
  /** True when the action takes a target reference argument (`{ref}`). */
  takesRef: boolean;
  /** Data prompt template: `{skill}` (CLI prefix + skill), `{ref}`, `{topic}`, `{slug}` and `{artifact}` tokens. */
  promptTemplate: string;
};

/** Built-in mattpocock skills plus the Grilling follow-up. Keeping the definitions as data makes adding actions and CLI defaults configuration, not flow code. */
export const WORKFLOW_ACTIONS: Readonly<Record<WorkflowInvokeActionId, WorkflowActionDef>> = {
  "grill-with-docs": {
    id: "grill-with-docs",
    label: "Grill",
    target: "none",
    cli: "claude",
    expectedArtifact: "none",
    skill: "grill-with-docs",
    takesRef: false,
    promptTemplate: "{skill} {topic} (workbench conventions: feature slug: {slug}; when you receive the publish-notes instruction, write the summary to {artifact})",
  },
  "to-spec": { id: "to-spec", label: "to-spec", target: "grilling", cli: "session", expectedArtifact: "new-spec", skill: "to-spec", takesRef: false, promptTemplate: "{skill}" },
  "to-tickets": { id: "to-tickets", label: "to-tickets", target: "spec", cli: "claude", expectedArtifact: "new-ticket", skill: "to-tickets", takesRef: true, promptTemplate: "{skill} {ref}" },
  "implement-spec": { id: "implement-spec", label: "implement-spec", target: "spec", cli: "pi", expectedArtifact: "none", skill: "implement-spec", takesRef: true, promptTemplate: "{skill} {ref}" },
  implement: { id: "implement", label: "implement", target: "ticket", cli: "pi", expectedArtifact: "none", skill: "implement", takesRef: true, promptTemplate: "{skill} {ref}" },
  "publish-notes": {
    id: "publish-notes",
    label: "publish-notes",
    target: "grilling",
    cli: "session",
    expectedArtifact: "grilling-artifact",
    takesRef: false,
    promptTemplate:
      "Publish the grilling notes (publish-notes): write a self-contained single-file HTML page at {artifact} and overwrite it, covering the discussion decisions and the ADR and CONTEXT points changed or added by this Session (with a diff summary), with an Updated timestamp inside the page",
  },
};

/**
 * Actions whose execution is wired in this build. The catalog already describes every built-in action so later slices
 * only enable execution/UI and settings; availability and the daemon both filter by this list.
 */
export const WORKFLOW_ACTIONS_SUPPORTED: readonly WorkflowActionId[] = ["grill-with-docs", "to-spec", "to-tickets", "implement-spec", "implement"];
/** Every invoke action the daemon can execute (catalog actions plus run follow-ups). */
export const WORKFLOW_INVOKE_ACTIONS_SUPPORTED: readonly WorkflowInvokeActionId[] = [...WORKFLOW_ACTIONS_SUPPORTED, ...WORKFLOW_RUN_ACTION_IDS];

/** Actions whose CLI can be configured (global default + Project override); grill-with-docs is fixed Claude and to-spec follows its Session. */
export const WORKFLOW_CLI_ACTIONS = ["to-tickets", "implement-spec", "implement"] as const;
export type WorkflowCliActionId = (typeof WORKFLOW_CLI_ACTIONS)[number];
export type WorkflowCliField = "toTickets" | "implementSpec" | "implement";
/** Settings field names of the configurable actions, aligned with `Settings.workflow` and `ProjectOverrides.workflow`. */
export const WORKFLOW_CLI_FIELDS: Record<WorkflowCliActionId, WorkflowCliField> = { "to-tickets": "toTickets", "implement-spec": "implementSpec", implement: "implement" };
/** Ordered settings field names of the configurable actions, derived from `WORKFLOW_CLI_ACTIONS`. */
export const WORKFLOW_CLI_FIELD_LIST: readonly WorkflowCliField[] = WORKFLOW_CLI_ACTIONS.map((action) => WORKFLOW_CLI_FIELDS[action]);
export type WorkflowActionClis = Record<WorkflowCliField, CliName>;
/** Built-in defaults of the configurable actions, derived from the catalog so the two cannot drift. */
export const WORKFLOW_DEFAULT_CLIS = Object.fromEntries(WORKFLOW_CLI_ACTIONS.map((action) => [WORKFLOW_CLI_FIELDS[action], WORKFLOW_ACTIONS[action].cli])) as WorkflowActionClis;

/** The `workflow` settings field of a configurable action; undefined for fixed / follow-session actions. */
export const workflowCliFieldOf = (action: WorkflowActionId): WorkflowCliField | undefined => {
  const idx = (WORKFLOW_CLI_ACTIONS as readonly WorkflowActionId[]).indexOf(action);
  return idx >= 0 ? WORKFLOW_CLI_FIELDS[WORKFLOW_CLI_ACTIONS[idx]!] : undefined;
};

/**
 * The CLI of one Workflow action: the action's Project override (when configurable), else the global default, else
 * the catalog default. Fixed actions (`grill-with-docs` Claude) and session-following actions (`to-spec`) ignore overrides.
 */
export function resolveWorkflowActionCli(action: WorkflowActionId, global?: Partial<WorkflowActionClis>, project?: Partial<WorkflowActionClis>): CliName | "session" {
  const def = WORKFLOW_ACTIONS[action];
  const field = workflowCliFieldOf(action);
  if (!field) return def.cli;
  const own = project?.[field];
  if (isCliName(own)) return own;
  const value = global?.[field];
  if (isCliName(value)) return value;
  return def.cli as CliName;
}

/** The target reference shown in prompts (and session names): GitHub issue number or a local `.scratch` file path. */
export type WorkflowRef = { source: "github"; id: string } | { source: "local"; path: string };

/** `#125` for GitHub Specs/Tickets, a cwd-relative forward-slash path for local `.scratch` files. */
export function formatWorkflowRef(ref: WorkflowRef): string {
  if (ref.source === "github") return `#${ref.id}`;
  const p = ref.path.replace(/\\/g, "/");
  return p.startsWith("./") ? p.slice(2) : p;
}

/** The skill invocation prefix of a CLI, read from its adapter capability table (never by CLI name). */
export function skillInvocationPrefix(capabilities: Pick<CliCapabilities, "skillInvocation"> | undefined): string | undefined {
  const cap = capabilities?.skillInvocation;
  return cap?.supported && typeof cap.skillInvocationPrefix === "string" ? cap.skillInvocationPrefix : undefined;
}

/** The CLI's own skill invocation syntax, derived from its capability table prefix: `${prefix}${skill} args`. */
export function skillInvocation(capabilities: Pick<CliCapabilities, "skillInvocation"> | undefined, skill: string, args?: string): string {
  const head = `${skillInvocationPrefix(capabilities) ?? ""}${skill}`;
  const tail = args?.trim();
  return tail ? `${head} ${tail}` : head;
}

/** The prompt sent to a CLI for one action, expanded from the catalog's data template with the CLI's skill prefix. */
export type WorkflowPromptVars = {
  /** The chosen CLI's skill invocation prefix from its adapter capability table (`/`, `/skill:`, `$`). */
  skillPrefix: string;
  ref?: WorkflowRef;
  topic?: string;
  slug?: string;
};

export function workflowActionPrompt(action: WorkflowInvokeActionId | WorkflowActionDef, vars: WorkflowPromptVars): string {
  const def = typeof action === "string" ? WORKFLOW_ACTIONS[action] : action;
  const args = def.takesRef && vars.ref ? formatWorkflowRef(vars.ref) : "";
  const tokens: Record<string, string> = {
    skill: def.skill ? `${vars.skillPrefix}${def.skill}` : "",
    ref: args,
    topic: (vars.topic ?? "").trim(),
    slug: vars.slug ?? "",
    artifact: vars.slug ? grillingArtifactPath(vars.slug) : "",
  };
  return def.promptTemplate.replace(/\{(\w+)\}/g, (_m, key: string) => tokens[key] ?? "").replace(/\s+/g, " ").trim();
}

/** The relative path of a Grilling run's publish-notes Artifact (a local HTML page under `.scratch`). */
export function grillingArtifactPath(slug: string): string {
  return `.scratch/${slug}/grilling.html`;
}

/**
 * Kebab-case slug for a Grilling topic: ASCII lowercase, whitespace/symbols collapsed to `-`; empty or non-ASCII results
 * fall back to `grill-YYYYMMDD` so Chinese topics still get a safe `.scratch` directory. `now` is injectable for tests.
 */
export function grillSlug(topic: string, now: Date | number | (() => Date | number) = new Date()): string {
  const raw = typeof topic === "string" ? topic.trim().toLowerCase() : "";
  const slug = raw
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || /[^\x00-\x7F]/.test(slug)) {
    const stamp = typeof now === "function" ? now() : now;
    const d = stamp instanceof Date ? stamp : new Date(stamp);
    const ymd = `${String(d.getFullYear()).padStart(4, "0")}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    return `grill-${ymd}`;
  }
  return slug;
}

/** The created Session's name: `<action> <ref>` (`to-tickets #125`, `to-tickets login-flow`, `implement login-flow/02`). */
export function workflowSessionName(action: WorkflowActionId, ref?: WorkflowRef): string {
  if (!ref) return action;
  if (ref.source === "github") return `${action} #${ref.id}`;
  const path = ref.path.replace(/\\/g, "/").replace(/^\.\//, "");
  const specSlug = /^\.scratch\/([^/]+)\/spec\.md$/.exec(path)?.[1];
  if (specSlug) return `${action} ${specSlug}`;
  const ticket = /^\.scratch\/([^/]+)\/issues\/(\d+)[^/]*\.md$/i.exec(path);
  if (ticket) return `${action} ${ticket[1]}/${ticket[2]}`;
  return `${action} ${path}`;
}

/** What the Work pane knows about a target row when deciding which actions it offers. */
export type WorkflowRunInfo = {
  action: WorkflowActionId;
  stage?: WorkflowActionId;
  expected?: WorkflowExpectedArtifact;
  linkedSpecKey?: string;
  slug?: string;
  sessionState: SessionState;
};

export type WorkflowTargetInfo = {
  kind: "spec" | "ticket" | "grilling" | "none";
  /** Closed items offer no actions. */
  open?: boolean;
  /** For a Spec: whether any Ticket is linked to it in the current Work list. */
  hasTickets?: boolean;
  /** For a GitHub wayfinder map pseudo-row: never a Spec target. */
  map?: boolean;
  /** For a Grilling run: the run context deciding same-session follow-ups. */
  run?: WorkflowRunInfo;
};

/**
 * Pure run follow-up availability (ADR-0046): only an idle Grilling Session offers same-session actions.
 * - to-spec: before a Spec is linked (stage grill-with-docs);
 * - to-tickets: on a linked chain waiting to start to-tickets (stage to-tickets, expected not yet new-ticket);
 * - publish-notes: only before the chain starts (stage grill-with-docs), so it can never overwrite a chain's expected
 *   artifact or baseline; a run whose notes were published can still start to-spec.
 * Daemon validation and the Work pane share this function.
 */
export function availableWorkflowRunActions(run: WorkflowRunInfo, supported: readonly WorkflowInvokeActionId[] = WORKFLOW_INVOKE_ACTIONS_SUPPORTED): WorkflowInvokeActionId[] {
  if (run.action !== "grill-with-docs" || run.sessionState !== "idle") return [];
  const stage = run.stage ?? "grill-with-docs";
  const expected = run.expected ?? WORKFLOW_ACTIONS[run.action].expectedArtifact;
  const actions: WorkflowInvokeActionId[] = [];
  const add = (id: WorkflowInvokeActionId) => {
    if (supported.includes(id)) actions.push(id);
  };
  if (!run.linkedSpecKey && stage === "grill-with-docs") add("to-spec");
  if (run.linkedSpecKey && stage === "to-tickets" && expected !== "new-ticket") add("to-tickets");
  if (stage === "grill-with-docs" && run.slug) add("publish-notes");
  return actions;
}

/**
 * Pure availability matrix (ADR-0046):
 * open Spec without linked Tickets -> to-tickets; open Spec with linked Tickets -> implement-spec; open Ticket -> implement;
 * closed items and wayfinder map pseudo-rows -> none; a Grilling run target derives its same-session follow-ups through
 * `availableWorkflowRunActions`. Daemon validation and the Work pane share this function.
 */
export function availableWorkflowActions(target: WorkflowTargetInfo, supported: readonly WorkflowInvokeActionId[] = WORKFLOW_INVOKE_ACTIONS_SUPPORTED): WorkflowActionDef[] {
  const pick = (id: WorkflowInvokeActionId): WorkflowActionDef[] => (supported.includes(id) && WORKFLOW_ACTIONS[id] ? [WORKFLOW_ACTIONS[id]] : []);
  if (target.kind === "spec") {
    if (!target.open || target.map) return [];
    return pick(target.hasTickets ? "implement-spec" : "to-tickets");
  }
  if (target.kind === "ticket") {
    if (!target.open) return [];
    return pick("implement");
  }
  if (target.kind === "grilling" && target.run) return availableWorkflowRunActions(target.run, supported).flatMap(pick);
  return [];
}

/** A target reference in the wire and persisted metadata: Work Spec key (`github:<id>` / `scratch:<slug>`), Ticket id or Grilling Session. */
export type WorkflowTarget = { kind: "spec"; key: string } | { kind: "ticket"; id: string } | { kind: "grilling"; sessionId: string };

export type WorkflowRunStatus = "running" | "waiting" | "complete" | "exited";

/** The launch baseline captured when a run starts: existing Spec keys, Ticket ids under the target, or an artifact path/mtime. */
export type WorkflowBaseline = {
  specKeys?: string[];
  ticketIds?: string[];
  artifactPath?: string;
  artifactMtime?: number;
  /** Captured while the tracker was unavailable (fallback): newly visible tracker items are not "new". */
  partial?: boolean;
};

/** Persisted run metadata on a TUI Session record (`TuiMeta.workflow`): additive, registry version stays 1. */
export type WorkflowRunMeta = {
  action: WorkflowActionId;
  /** Current stage of a chained run (starts equal to the action; `to-spec` and `to-tickets` advance it). */
  stage?: WorkflowActionId;
  target?: WorkflowTarget;
  /** The key matching `target` in the Work list (`github:<id>` / `scratch:<slug>` / Ticket id). */
  targetKey?: string;
  expected?: WorkflowExpectedArtifact;
  baseline?: WorkflowBaseline;
  /** Grilling topic and slug. */
  topic?: string;
  slug?: string;
  /** Linked Spec key once a Grilling chain's new Spec appears. */
  linkedSpecKey?: string;
  /** Epoch ms when the current action was started (artifact mtime baseline). */
  startedAt?: number;
};

/** The lightweight workflow summary carried on a Session row (`SessionInfo.workflow`). */
export type WorkflowSessionInfo = {
  action: WorkflowActionId;
  target?: WorkflowTarget;
  targetKey?: string;
  expected?: WorkflowExpectedArtifact;
};

/** One Workflow run summary in `work.list` / the `workflow.runs` broadcast. */
export type WorkflowRunSummary = {
  sessionId: string;
  cwd: string;
  action: WorkflowActionId;
  stage?: WorkflowActionId;
  target?: WorkflowTarget;
  targetKey?: string;
  status: WorkflowRunStatus;
  expected?: WorkflowExpectedArtifact;
  /** Follow-up actions currently possible on this run (from the shared pure availability model). */
  actions: WorkflowInvokeActionId[];
  /** Session title and base state for the run row. */
  title: string;
  sessionState: SessionState;
  topic?: string;
  slug?: string;
  linkedSpecKey?: string;
};

export const workflowSessionInfo = (meta: WorkflowRunMeta): WorkflowSessionInfo => ({
  action: meta.action,
  ...(meta.target && { target: meta.target }),
  ...(meta.targetKey && { targetKey: meta.targetKey }),
  ...(meta.expected && { expected: meta.expected }),
});

/**
 * Derives a run's status from the Session base state and whether its expected artifact appeared (no transcript/hook parsing):
 * expected artifact found -> complete (even after the Session later exits); else exited -> exited; else needs_input/idle ->
 * waiting (paused for the user); else running.
 */
export function deriveWorkflowRunStatus(o: { expected: WorkflowExpectedArtifact; artifactFound: boolean; sessionState: SessionState }): WorkflowRunStatus {
  if (o.expected !== "none" && o.artifactFound) return "complete";
  if (o.sessionState === "exited") return "exited";
  if (o.sessionState === "needs_input" || o.sessionState === "idle") return "waiting";
  return "running";
}

/** Active run per ADR-0046: its Session has not exited and (when it expects an artifact) the artifact has not appeared yet. */
export function isWorkflowRunActive(o: { expected: WorkflowExpectedArtifact; artifactFound: boolean; sessionState: SessionState }): boolean {
  if (o.sessionState === "exited") return false;
  return o.expected === "none" || !o.artifactFound;
}

/** Current ids/keys that were not in the run's launch baseline. */
export function newWorkflowItems(baseline: readonly string[] | undefined, current: readonly string[]): string[] {
  const known = new Set(baseline ?? []);
  return current.filter((id) => !known.has(id));
}

/** A Spec as seen by the chain baseline/completion helpers: its Work key plus the fields that decide "newest". */
export type WorkflowSpecItem = {
  key: string;
  source: "github" | "scratch";
  id?: string;
  slug?: string;
  mtime?: number;
  map?: boolean;
};

/** New Specs beyond the launch baseline (wayfinder maps never count); a partial baseline never counts GitHub items as new. */
export function newWorkflowSpecs(baseline: Pick<WorkflowBaseline, "specKeys" | "partial"> | undefined, specs: readonly WorkflowSpecItem[]): WorkflowSpecItem[] {
  const known = new Set(baseline?.specKeys ?? []);
  return specs.filter((s) => !s.map && !known.has(s.key) && !(baseline?.partial && s.source === "github"));
}

/** Picks the newest new Spec deterministically: GitHub highest issue id, local `.scratch` latest spec mtime, key as tie-break. */
export function pickNewestWorkflowSpec<T extends WorkflowSpecItem>(specs: readonly T[]): T | undefined {
  const better = (a: T, b: T): boolean => {
    const ag = a.source === "github";
    const bg = b.source === "github";
    if (ag !== bg) return ag;
    if (ag) {
      const an = Number(a.id ?? 0);
      const bn = Number(b.id ?? 0);
      if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an > bn;
    } else {
      const am = a.mtime ?? 0;
      const bm = b.mtime ?? 0;
      if (am !== bm) return am > bm;
    }
    return a.key.localeCompare(b.key) > 0;
  };
  let best: T | undefined;
  for (const s of specs) if (!best || better(s, best)) best = s;
  return best;
}

/** New Ticket ids under the target Spec (`parentKey` links); a partial baseline never counts GitHub items as new. */
export function newWorkflowTickets(
  baseline: Pick<WorkflowBaseline, "ticketIds" | "partial"> | undefined,
  tickets: readonly { id: string; source: "github" | "scratch"; parentKey?: string }[],
  specKey: string,
): string[] {
  const known = new Set(baseline?.ticketIds ?? []);
  return tickets
    .filter((t) => t.parentKey === specKey && !known.has(t.id) && !(baseline?.partial && t.source === "github"))
    .map((t) => t.id);
}

const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0");
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const stringList = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => str(x, 4096));

/** Validates persisted `workflow` metadata: an invalid workflow is dropped whole while its Session row is kept. */
export function normaliseWorkflowMeta(raw: unknown): WorkflowRunMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isWorkflowActionId(r.action)) return undefined;
  const out: WorkflowRunMeta = { action: r.action };
  if (isWorkflowActionId(r.stage)) out.stage = r.stage;
  if (r.target && typeof r.target === "object" && !Array.isArray(r.target)) {
    const t = r.target as Record<string, unknown>;
    if (t.kind === "spec" && str(t.key, 4096)) out.target = { kind: "spec", key: t.key };
    else if (t.kind === "ticket" && str(t.id, 512)) out.target = { kind: "ticket", id: t.id };
    else if (t.kind === "grilling" && str(t.sessionId, 512)) out.target = { kind: "grilling", sessionId: t.sessionId };
  }
  if (str(r.targetKey, 4096)) out.targetKey = r.targetKey;
  if (r.expected === "none" || r.expected === "new-spec" || r.expected === "new-ticket" || r.expected === "grilling-artifact") out.expected = r.expected;
  if (r.baseline && typeof r.baseline === "object" && !Array.isArray(r.baseline)) {
    const b = r.baseline as Record<string, unknown>;
    const baseline: WorkflowBaseline = {};
    if (stringList(b.specKeys, 4000)) baseline.specKeys = b.specKeys;
    if (stringList(b.ticketIds, 4000)) baseline.ticketIds = b.ticketIds;
    if (str(b.artifactPath, 4096)) baseline.artifactPath = b.artifactPath;
    if (finite(b.artifactMtime)) baseline.artifactMtime = b.artifactMtime;
    if (b.partial === true) baseline.partial = true;
    if (Object.keys(baseline).length) out.baseline = baseline;
  }
  if (str(r.topic, 1000)) out.topic = r.topic;
  if (str(r.slug, 200)) out.slug = r.slug;
  if (str(r.linkedSpecKey, 4096)) out.linkedSpecKey = r.linkedSpecKey;
  if (finite(r.startedAt)) out.startedAt = r.startedAt;
  return out;
}

/** True when `value` is a known CLI name (re-exported helper for callers that validate action overrides). */
export { isCliName };
