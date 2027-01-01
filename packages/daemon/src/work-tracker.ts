// Issue-tracker detection and the GitHub provider (docs/agents/issue-tracker.md).
// Nothing here hardcodes a repository: `origin` of the Project's checkout is resolved at runtime.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpecReadResult, SpecSummary, TicketDetail, TicketSummary, TrackerState, WorkFilter, WorkSpecSummary, WorkTicketSummary } from "@agent-deck/protocol";
import { parseAcceptance, parseBlockedBy } from "./work-scratch.ts";

export const TRIAGE_ROLES = ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix"] as const;

export type GhResult = { ok: boolean; stdout: string; stderr: string; code?: number; stdinFailed?: boolean };
export type GhRunner = (args: string[], opts: { cwd: string; stdin?: string }) => Promise<GhResult>;

/** Runs the real `gh` CLI. Never called by tests: tests inject a fake runner. */
const GH_TIMEOUT_MS = 20_000;

type GhExecError = Error & { code?: string | number | null; signal?: string | null; killed?: boolean };

/** Diagnostic text for a failed `gh` process: `execFile` gives an empty `stderr` on timeout, signal kill or spawn error. */
export function ghFailureStderr(err: GhExecError | null, stderr: string, timeoutMs = GH_TIMEOUT_MS): string {
  if (stderr.trim()) return stderr;
  if (err?.killed && err.signal === "SIGTERM") return `gh timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (err && typeof err.code === "string") return err.message?.trim() || `gh failed to start (${err.code})`;
  if (err?.signal) return `gh terminated by signal ${err.signal}`;
  if (typeof err?.code === "number") return `gh exited with code ${err.code}`;
  return err?.message?.trim() || "gh failed";
}

export const runGh: GhRunner = (args, { cwd, stdin }) =>
  new Promise((resolve) => {
    let stdinFailed = false;
    const child = execFile("gh", args, { cwd, timeout: GH_TIMEOUT_MS, maxBuffer: 8 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      const errText = String(stderr ?? "");
      resolve({
        ok: !err,
        stdout: String(stdout ?? ""),
        stderr: err ? ghFailureStderr(err, errText, GH_TIMEOUT_MS) : errText,
        ...(err && typeof err.code === "number" ? { code: err.code } : {}),
        ...(stdinFailed ? { stdinFailed: true } : {}),
      });
    });
    if (stdin === undefined) return;
    if (!child.stdin) {
      stdinFailed = true;
      return;
    }
    // A child that exits before reading stdin makes the pipe emit EPIPE; without a listener that kills the daemon.
    child.stdin.on("error", () => {
      stdinFailed = true;
    });
    child.stdin.end(stdin);
  });

/** `docs/agents/issue-tracker.md`: GitHub when it names `gh issue`, local `.scratch` when it names the local format, else none. */
export function detectTracker(cwd: string): "github" | "local" | "none" {
  const file = join(cwd, "docs", "agents", "issue-tracker.md");
  let text: string;
  try {
    if (!existsSync(file)) return "none";
    text = readFileSync(file, "utf8");
  } catch {
    return "none";
  }
  if (/\bgh\s+issue\b/i.test(text) || /\bgithub\s+issues?\b/i.test(text)) return "github";
  if (/\.scratch\b/i.test(text) || /local\s+markdown/i.test(text)) return "local";
  return "none";
}

/** `owner/repo` from a GitHub remote URL (https, ssh, git or scp-like). Other hosts are not GitHub. */
export function repoFromUrl(url: string): string | undefined {
  const s = url.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  const https = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?(?:www\.)?github\.com\/([^/]+\/[^/]+)$/i.exec(s);
  if (https) return https[1];
  const scp = /^(?:[^@/]+@)?(?:www\.)?github\.com:([^/]+\/[^/]+)$/i.exec(s);
  return scp?.[1];
}

export type OriginResolver = (cwd: string) => Promise<string | undefined>;

/** The `origin` repository of `cwd`, resolved dynamically (never hardcoded). */
export const originRepo: OriginResolver = (cwd) =>
  new Promise((resolve) => {
    execFile("git", ["remote", "get-url", "origin"], { cwd, timeout: 10_000, encoding: "utf8" }, (err, stdout) => {
      resolve(err ? undefined : repoFromUrl(String(stdout ?? "")));
    });
  });

type GhIssueRef = { number?: number; state?: string };
type GhBlockedBy = { nodes?: GhIssueRef[]; totalCount?: number };

type GhIssue = {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
  labels?: { name: string }[] | string[];
  assignees?: { login: string }[] | string[];
  /** Current gh JSON: native blockers with their issue state. */
  blockedBy?: GhBlockedBy;
  /** Older gh JSON: count of open blockers. */
  issue_dependencies_summary?: { blocked_by?: number; blocking?: number };
  /** Current gh JSON: the parent issue when this issue is a sub-issue. */
  parent?: { number?: number } | number | null;
  /** Current gh JSON: summary of native sub-issue children, including closed ones (used for parent progress). */
  subIssuesSummary?: { total?: number; completed?: number } | null;
  /** REST issue objects carry this for pull requests; they are not issues. */
  pull_request?: unknown;
};

const SPEC_HEADINGS = ["## Problem Statement", "## Solution", "## User Stories"] as const;

/** GitHub Spec issue signature: `/to-spec`'s three level-2 headings at line start (trailing whitespace allowed). */
export function isSpecIssueBody(body: string | null | undefined): boolean {
  if (!body) return false;
  const lines = new Set(body.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/, "")));
  return SPEC_HEADINGS.every((heading) => lines.has(heading));
}

const isClosedState = (state: string | undefined): boolean => String(state ?? "").trim().toUpperCase() === "CLOSED";
const issueSpecStatus = (state: string | undefined): "open" | "closed" => (isClosedState(state) ? "closed" : "open");

type GithubSpecSummary = Extract<SpecSummary, { source: "github" }>;

const labelNames = (issue: GhIssue) => (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
const assigneeNames = (issue: GhIssue) => (issue.assignees ?? []).map((a) => (typeof a === "string" ? a : a.login));

const statusLabel = (labels: string[]) => TRIAGE_ROLES.find((r) => labels.includes(r)) ?? "open";

type GhJsonResult<T> = { ok: true; data: T } | { ok: false; reason: string; notFound?: boolean };

/** Only an explicit missing-issue error counts as not found; repo, permission, auth and HTTP failures do not. */
const ghIssueNotFound = (stderr: string): boolean => /(could not resolve to an issue\b|no such issue\b)/i.test(stderr);

function ghJson<T>(gh: GhRunner, cwd: string, args: string[]): Promise<GhJsonResult<T>> {
  return gh(args, { cwd }).then((r) => {
    if (!r.ok) {
      return {
        ok: false,
        reason: (r.stderr || "gh failed").trim().slice(0, 400),
        ...(ghIssueNotFound(r.stderr) ? { notFound: true } : {}),
      };
    }
    try {
      return { ok: true, data: JSON.parse(r.stdout) as T };
    } catch {
      return { ok: false, reason: "gh returned invalid JSON" };
    }
  });
}

const LIST_FIELDS = "number,title,body,labels,assignees,state";

/**
 * gh exposes native dependencies as `blockedBy`; older versions used `issue_dependencies_summary`. Try both, then plain
 * fields. Optional `extras` fields (e.g. `parent`, `subIssuesSummary`) are requested first and dropped on versions that
 * reject them. Stops immediately on non-field failures.
 */
const withDependencyFields = async <T>(
  gh: GhRunner,
  cwd: string,
  args: (fields: string) => string[],
  extras: string[] = [],
): Promise<GhJsonResult<T>> => {
  const base = LIST_FIELDS.split(",");
  const attempts: string[] = [];
  const add = (extra: string[], dep?: "blockedBy" | "issue_dependencies_summary") => {
    const fields = [...base, ...extra, ...(dep ? [dep] : [])].join(",");
    if (!attempts.includes(fields)) attempts.push(fields);
  };
  if (extras.length) {
    add(extras, "blockedBy");
    add(extras, "issue_dependencies_summary");
    add(extras);
  }
  add([], "blockedBy");
  add([], "issue_dependencies_summary");
  add([]);
  let r: GhJsonResult<T> = { ok: false, reason: "gh failed" };
  for (const f of attempts) {
    r = await ghJson<T>(gh, cwd, args(f));
    if (r.ok || r.notFound) return r;
    if (!isUnknownJsonField(r.reason)) return r;
  }
  return r;
};

/** Open native blockers from `blockedBy.nodes`; undefined when that JSON shape is absent. */
const openNativeBlockers = (i: GhIssue): string[] | undefined => {
  const nodes = i.blockedBy?.nodes;
  if (!nodes) return undefined;
  return nodes
    .filter((n) => n.number !== undefined && String(n.state ?? "OPEN").toUpperCase() === "OPEN")
    .map((n) => String(n.number));
};

const nativeBlockerCount = (i: GhIssue): number => {
  const ids = openNativeBlockers(i);
  if (ids) return ids.length;
  if (i.blockedBy) return i.blockedBy.totalCount ?? 0;
  return i.issue_dependencies_summary?.blocked_by ?? 0;
};

const nativeBlockers = (i: GhIssue): string[] => {
  const ids = openNativeBlockers(i);
  if (ids?.length) return ids;
  return nativeBlockerCount(i) > 0 ? ["?"] : [];
};

const ticketFields = (i: GhIssue) => {
  const labels = labelNames(i);
  const assigned = assigneeNames(i).length > 0;
  const body = i.body ?? "";
  const completed = isClosedState(i.state);
  const bodyBlockers = parseBlockedBy(body);
  const native = nativeBlockers(i);
  const blockers = bodyBlockers.length ? bodyBlockers : native;
  return { labels, assigned, body, completed, bodyBlockers, native, blockers };
};

const ticketDetail = (i: GhIssue): TicketDetail => {
  const f = ticketFields(i);
  const blocked = f.native.length > 0 || f.bodyBlockers.length > 0;
  return {
    id: String(i.number),
    title: i.title,
    source: "github",
    status: f.completed ? "closed" : f.assigned ? "claimed" : statusLabel(f.labels),
    labels: f.labels,
    blockers: f.blockers,
    blocked,
    claimed: f.assigned,
    completed: f.completed,
    frontier: !f.completed && !blocked && !f.assigned,
    body: f.body,
    acceptance: parseAcceptance(f.body),
  };
};

/** One GitHub Ticket row from a listed issue: status, labels, blockers and frontier from the issue plus the open set. */
const githubTicketRow = (i: GhIssue, openIds: ReadonlySet<string>): WorkTicketSummary => {
  const f = ticketFields(i);
  const blocked = f.native.length > 0 || f.bodyBlockers.some((b) => openIds.has(b));
  return {
    id: String(i.number),
    title: i.title,
    source: "github",
    status: f.completed ? "closed" : f.assigned ? "claimed" : statusLabel(f.labels),
    labels: f.labels,
    blockers: f.blockers,
    blocked,
    claimed: f.assigned,
    completed: f.completed,
    frontier: !f.completed && !blocked && !f.assigned,
  };
};

/** GitHub Spec/map sort: open before closed, then newest issue number first. */
const compareGithubSpecs = (a: { id: string; status: "open" | "closed" }, b: { id: string; status: "open" | "closed" }): number =>
  a.status === b.status ? Number(b.id) - Number(a.id) : a.status === "open" ? -1 : 1;

/** `wayfinder:map` labels mark a map parent issue (docs/agents/issue-tracker.md); it is a Work parent group, not a Spec (ADR-0035). */
const isWayfinderMap = (i: GhIssue): boolean => labelNames(i).includes("wayfinder:map");

/** Progress of a GitHub parent from the one `gh issue list` call's `subIssuesSummary` (closed children included). */
const subIssuesProgress = (i: GhIssue): { done: number; total: number } | undefined => {
  const s = i.subIssuesSummary;
  if (!s || typeof s !== "object") return undefined;
  const total = typeof s.total === "number" && Number.isFinite(s.total) ? Math.max(0, Math.trunc(s.total)) : 0;
  if (total === 0) return undefined;
  const completed = typeof s.completed === "number" && Number.isFinite(s.completed) ? Math.max(0, Math.trunc(s.completed)) : 0;
  return { done: Math.min(completed, total), total };
};

export type GithubTicketLookup =
  | { kind: "ticket"; ticket: TicketDetail }
  | { kind: "spec" }
  | { kind: "not_found" }
  | { kind: "failed"; reason: string };

/** Reads one GitHub issue and classifies it for Ticket operations: Spec issues are rejected, gh failures stay failed. */
export async function classifyGithubTicket(cwd: string, id: string, gh: GhRunner = runGh): Promise<GithubTicketLookup> {
  if (!/^\d+$/.test(id)) return { kind: "not_found" };
  const r = await withDependencyFields<GhIssue>(gh, cwd, (fields) => ["issue", "view", id, "--json", fields]);
  if (!r.ok) return r.notFound ? { kind: "not_found" } : { kind: "failed", reason: r.reason };
  if (!r.data || typeof r.data !== "object") return { kind: "not_found" };
  if (isSpecIssueBody(r.data.body)) return { kind: "spec" };
  return { kind: "ticket", ticket: ticketDetail(r.data) };
}

/** Lists all GitHub issues across REST pages whose body matches the `/to-spec` template as GitHub Specs. */
export async function listGithubSpecs(
  cwd: string,
  gh: GhRunner = runGh,
  resolveOrigin: OriginResolver = originRepo,
): Promise<{ ok: true; specs: GithubSpecSummary[]; repo?: string } | { ok: false; reason: string; repo?: string }> {
  const repo = await resolveOrigin(cwd);
  if (!repo) return { ok: false, reason: "this Project has no origin remote" };
  const r = await ghJson<unknown>(gh, cwd, ["api", "--paginate", "--slurp", `repos/${repo}/issues?state=all&per_page=100`]);
  if (!r.ok) return { ok: false, reason: r.reason, repo };
  if (!Array.isArray(r.data)) return { ok: false, reason: "gh returned invalid JSON", repo };
  const pages = r.data;
  const issues: unknown[] = [];
  if (pages.every((page) => Array.isArray(page))) {
    for (const page of pages) issues.push(...(page as unknown[]));
  } else if (pages.every((page) => page && typeof page === "object")) {
    issues.push(...pages);
  } else {
    return { ok: false, reason: "gh returned invalid JSON", repo };
  }
  const specs: GithubSpecSummary[] = [];
  for (const raw of issues) {
    if (!raw || typeof raw !== "object") continue;
    const issue = raw as GhIssue;
    if (issue.pull_request) continue;
    if (typeof issue.number !== "number" || typeof issue.title !== "string") continue;
    if (!isSpecIssueBody(issue.body)) continue;
    specs.push({
      source: "github",
      id: String(issue.number),
      title: issue.title,
      status: issueSpecStatus(issue.state),
    });
  }
  specs.sort(compareGithubSpecs);
  return { ok: true, specs, repo };
}

/** Reads one GitHub Spec issue by numeric id, verifying its body still matches the `/to-spec` template. */
export async function readGithubSpec(
  cwd: string,
  id: string,
  gh: GhRunner = runGh,
): Promise<{ ok: true; spec: SpecReadResult } | { ok: false; reason: string; notFound?: boolean }> {
  if (!/^\d+$/.test(id)) return { ok: false, reason: "not a GitHub issue number", notFound: true };
  const r = await ghJson<GhIssue | null>(gh, cwd, ["issue", "view", id, "--json", "number,title,body,state"]);
  if (!r.ok) return r;
  const data = r.data;
  if (!data || typeof data !== "object") return { ok: false, reason: `no such spec issue: ${id}`, notFound: true };
  const body = data.body ?? "";
  if (!isSpecIssueBody(body)) return { ok: false, reason: `no such spec: ${id}`, notFound: true };
  return {
    ok: true,
    spec: {
      source: "github",
      id: String(data.number ?? id),
      title: data.title ?? `#${id}`,
      status: issueSpecStatus(data.state),
      markdown: body,
    },
  };
}

/** Lists GitHub issues as Tickets. Uses native issue dependencies when the gh version supports them and falls back to `Blocked by:`. */
export async function listGithubTickets(
  cwd: string,
  gh: GhRunner = runGh,
  resolveOrigin: OriginResolver = originRepo,
): Promise<{ ok: true; tickets: TicketSummary[]; repo?: string } | { ok: false; reason: string; repo?: string }> {
  const repo = await resolveOrigin(cwd);
  if (!repo) return { ok: false, reason: "this Project has no origin remote" };
  const base = ["issue", "list", "--state", "open", "--limit", "200", "--json"];
  const r = await withDependencyFields<GhIssue[]>(gh, cwd, (fields) => [...base, fields]);
  if (!r.ok) return { ok: false, reason: r.reason, repo };
  if (!r.data) return { ok: false, reason: "gh failed", repo };
  const issues = r.data;
  const open = new Set(issues.map((i) => String(i.number)));
  const rows = issues.filter((i) => !isSpecIssueBody(i.body)).map((i): TicketSummary => githubTicketRow(i, open));
  return { ok: true, tickets: rows.sort((a, b) => Number(a.id) - Number(b.id)), repo };
}

export async function readGithubTicket(cwd: string, id: string, gh: GhRunner = runGh): Promise<TicketDetail | undefined> {
  const r = await classifyGithubTicket(cwd, id, gh);
  return r.kind === "ticket" ? r.ticket : undefined;
}

const repoArgs = (repo?: string) => (repo ? ["--repo", repo] : []);

/** `gh issue edit <n> --add-assignee @me`. */
export async function claimGithubTicket(cwd: string, id: string, repo: string | undefined, gh: GhRunner = runGh): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!/^\d+$/.test(id)) return { ok: false, reason: "not a GitHub issue number" };
  const r = await gh(["issue", "edit", id, "--add-assignee", "@me", ...repoArgs(repo)], { cwd });
  return r.ok ? { ok: true } : { ok: false, reason: (r.stderr || "gh failed").trim().slice(0, 400) };
}

/** `gh issue close <n>`. */
export async function closeGithubTicket(cwd: string, id: string, repo: string | undefined, gh: GhRunner = runGh): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!/^\d+$/.test(id)) return { ok: false, reason: "not a GitHub issue number" };
  const r = await gh(["issue", "close", id, ...repoArgs(repo)], { cwd });
  return r.ok ? { ok: true } : { ok: false, reason: (r.stderr || "gh failed").trim().slice(0, 400) };
}

const stdinUnavailable = (r: GhResult) => r.stdinFailed === true || /\bEPIPE\b/i.test(r.stderr);

async function withTempBodyFile<T>(body: string, run: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "agent-deck-gh-body-"));
  try {
    const file = join(dir, "body.md");
    writeFileSync(file, body, "utf8");
    return await run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Edits only the title and body: one `gh issue edit` with the body on stdin, touching no labels, assignees or state; retries with a temp file when stdin fails. */
export async function editGithubTicket(
  cwd: string,
  id: string,
  title: string,
  body: string,
  repo: string | undefined,
  gh: GhRunner = runGh,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!/^\d+$/.test(id)) return { ok: false, reason: "not a GitHub issue number" };
  const args = ["issue", "edit", id, "--title", title];
  const run = (bodyArgs: string[], opts: { stdin?: string } = {}) => gh([...args, ...bodyArgs, ...repoArgs(repo)], { cwd, ...opts });
  let first: GhResult | undefined;
  try {
    first = await run(["--body-file", "-"], { stdin: body });
  } catch {
    // Writing stdin failed (for example EPIPE): retry with a temporary body file below.
  }
  if (first?.ok) return { ok: true };
  if (first && !stdinUnavailable(first)) return { ok: false, reason: (first.stderr || "gh failed").trim().slice(0, 400) };
  let retry: GhResult;
  try {
    retry = await withTempBodyFile(body, (file) => run(["--body-file", file]));
  } catch (e) {
    return { ok: false, reason: (e instanceof Error ? e.message : "gh failed").trim().slice(0, 400) };
  }
  return retry.ok ? { ok: true } : { ok: false, reason: (retry.stderr || "gh failed").trim().slice(0, 400) };
}

/** Sets a canonical triage label, removing the other canonical triage roles. */
export async function setGithubTicketStatus(cwd: string, id: string, status: string, repo: string | undefined, gh: GhRunner = runGh): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!/^\d+$/.test(id)) return { ok: false, reason: "not a GitHub issue number" };
  const args = ["issue", "edit", id];
  if ((TRIAGE_ROLES as readonly string[]).includes(status)) {
    args.push("--add-label", status);
    for (const role of TRIAGE_ROLES) if (role !== status) args.push("--remove-label", role);
  } else {
    args.push("--add-label", status);
  }
  args.push(...repoArgs(repo));
  const r = await gh(args, { cwd });
  return r.ok ? { ok: true } : { ok: false, reason: (r.stderr || "gh failed").trim().slice(0, 400) };
}

/** `Part of #N` near the top of a wayfinder / map child issue. */
export function parsePartOf(body: string | null | undefined): string | undefined {
  if (!body) return undefined;
  const m = /^\s*Part of\s*:?\s*#(\d+)\b/im.exec(body);
  return m?.[1];
}

const explicitParent = (i: GhIssue): string | undefined => {
  const p = i.parent;
  if (typeof p === "number" && Number.isInteger(p)) return String(p);
  if (p && typeof p === "object" && typeof p.number === "number" && Number.isInteger(p.number)) return String(p.number);
  return parsePartOf(i.body);
};

const isUnknownJsonField = (reason: string): boolean =>
  /unknown\s+json|unknown\s+field|invalid\s+field|not a valid field|no such field|unsupported\s+field|invalid argument.*--json|--json.*invalid/i.test(reason);

export type GithubWorkResult =
  | { ok: true; specs: WorkSpecSummary[]; tickets: WorkTicketSummary[]; repo?: string }
  | { ok: false; reason: string; repo?: string };

/**
 * One aggregate GitHub list for the Work pane: Spec issues (body template, ADR-0035), wayfinder map parent groups,
 * Tickets, explicit parent links (sub-issue `parent` or `Part of #N`), native/body blockers, filtered by open/closed state.
 * Normally one `gh issue list --json` call; older gh versions that reject newer fields fall back through the supported
 * field sets, stopping immediately on non-field failures. The default `open` filter only requests open issues; `closed`
 * and `all` request `--state all` so a closed ticket's body `Blocked by: #N` still knows whether the blocker is open.
 * Bodies are required internally by ADR-0035 and explicit-relation parsing; the returned summaries never carry them.
 * Progress uses GitHub's `subIssuesSummary` (which includes hidden closed sub-issues) when present, else the visible
 * explicitly-linked children (so closed `Part of #N` children are not counted in the open filter).
 */
export async function listGithubWork(
  cwd: string,
  filter: WorkFilter,
  gh: GhRunner = runGh,
  resolveOrigin: OriginResolver = originRepo,
  resolvedRepo?: string,
): Promise<GithubWorkResult> {
  const repo = resolvedRepo ?? (await resolveOrigin(cwd));
  if (!repo) return { ok: false, reason: "this Project has no origin remote" };
  const state = filter === "open" ? "open" : "all";
  const r = await withDependencyFields<GhIssue[]>(
    gh,
    cwd,
    (fields) => ["issue", "list", "--state", state, "--limit", "200", "--json", fields],
    ["parent", "subIssuesSummary"],
  );
  if (!r.ok) return { ok: false, reason: r.reason, repo };
  if (!Array.isArray(r.data)) return { ok: false, reason: "gh returned invalid JSON", repo };

  const issues = r.data.filter((i) => i && typeof i === "object" && typeof i.number === "number" && typeof i.title === "string" && !i.pull_request);
  const openIds = new Set(issues.filter((i) => !isClosedState(i.state)).map((i) => String(i.number)));
  const matches = (issue: GhIssue) => (filter === "all" ? true : filter === "closed" ? isClosedState(issue.state) : !isClosedState(issue.state));
  const parents: { issue: GhIssue; map: boolean }[] = [];
  const ticketIssues: GhIssue[] = [];
  for (const issue of issues) {
    if (!matches(issue)) continue;
    const spec = isSpecIssueBody(issue.body);
    if (spec) {
      parents.push({ issue, map: false });
    } else if (isWayfinderMap(issue)) {
      parents.push({ issue, map: true });
    } else {
      ticketIssues.push(issue);
    }
  }
  const parentIds = new Set(parents.map((p) => String(p.issue.number)));
  const tickets: WorkTicketSummary[] = ticketIssues.map((issue) => {
    const row = githubTicketRow(issue, openIds);
    const parent = explicitParent(issue);
    if (parent && parentIds.has(parent)) row.parentKey = `github:${parent}`;
    return row;
  });
  // Fallback progress counts only explicitly-linked visible children; subIssuesSummary above overrides it when available.
  const visible = new Map<string, { done: number; total: number }>();
  for (const ticket of tickets) {
    if (!ticket.parentKey) continue;
    const p = visible.get(ticket.parentKey) ?? { done: 0, total: 0 };
    p.total += 1;
    if (ticket.completed) p.done += 1;
    visible.set(ticket.parentKey, p);
  }
  const specs: Extract<WorkSpecSummary, { source: "github" }>[] = parents.map(({ issue, map }) => {
    const id = String(issue.number);
    const progress = subIssuesProgress(issue) ?? visible.get(`github:${id}`) ?? { done: 0, total: 0 };
    return { source: "github" as const, id, title: issue.title, status: issueSpecStatus(issue.state), ...(map ? { map: true as const } : {}), progress };
  });
  specs.sort(compareGithubSpecs);
  tickets.sort((a, b) => Number(a.id) - Number(b.id));
  return { ok: true, specs, tickets, repo };
}

export const trackerState = (kind: "github" | "local" | "none", repo?: string, reason?: string): TrackerState =>
  kind === "github" ? { kind, ...(repo && { repo }), available: !reason, ...(reason && { reason }) } : kind === "local" ? { kind, available: true } : { kind, available: false };
