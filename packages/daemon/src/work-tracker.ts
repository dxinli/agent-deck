// Issue-tracker detection and the GitHub provider (docs/agents/issue-tracker.md).
// Nothing here hardcodes a repository: `origin` of the Project's checkout is resolved at runtime.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SpecReadResult, SpecSummary, TicketDetail, TicketSummary, TrackerState } from "@agent-deck/protocol";
import { parseAcceptance, parseBlockedBy } from "./work-scratch.ts";

export const TRIAGE_ROLES = ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix"] as const;

export type GhResult = { ok: boolean; stdout: string; stderr: string; code?: number };
export type GhRunner = (args: string[], opts: { cwd: string }) => Promise<GhResult>;

/** Runs the real `gh` CLI. Never called by tests: tests inject a fake runner. */
export const runGh: GhRunner = (args, { cwd }) =>
  new Promise((resolve) => {
    execFile("gh", args, { cwd, timeout: 20_000, maxBuffer: 8 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? ""), ...(err && typeof err.code === "number" ? { code: err.code } : {}) });
    });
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
};

const SPEC_HEADINGS = ["## Problem Statement", "## Solution", "## User Stories"] as const;

/** GitHub Spec issue signature: `/to-spec`'s three level-2 headings at line start (trailing whitespace allowed). */
export function isSpecIssueBody(body: string | null | undefined): boolean {
  if (!body) return false;
  const lines = new Set(body.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/, "")));
  return SPEC_HEADINGS.every((heading) => lines.has(heading));
}

const issueSpecStatus = (state: string | undefined): "open" | "closed" =>
  String(state ?? "").toUpperCase() === "CLOSED" ? "closed" : "open";

type GithubSpecSummary = Extract<SpecSummary, { source: "github" }>;

const labelNames = (issue: GhIssue) => (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
const assigneeNames = (issue: GhIssue) => (issue.assignees ?? []).map((a) => (typeof a === "string" ? a : a.login));

const statusLabel = (labels: string[]) => TRIAGE_ROLES.find((r) => labels.includes(r)) ?? "open";

function ghJson<T>(gh: GhRunner, cwd: string, args: string[]): Promise<{ ok: boolean; data?: T; reason?: string }> {
  return gh(args, { cwd }).then((r) => {
    if (!r.ok) return { ok: false, reason: (r.stderr || "gh failed").trim().slice(0, 400) };
    try {
      return { ok: true, data: JSON.parse(r.stdout) as T };
    } catch {
      return { ok: false, reason: "gh returned invalid JSON" };
    }
  });
}

const LIST_FIELDS = "number,title,body,labels,assignees,state";

/** gh exposes native dependencies as `blockedBy`; older versions used `issue_dependencies_summary`. Try both, then plain fields. */
const withDependencyFields = async <T>(
  gh: GhRunner,
  cwd: string,
  args: (fields: string) => string[],
): Promise<{ ok: boolean; data?: T; reason?: string }> => {
  const fields = [`${LIST_FIELDS},blockedBy`, `${LIST_FIELDS},issue_dependencies_summary`, LIST_FIELDS];
  let r = await ghJson<T>(gh, cwd, args(fields[0]!));
  for (const f of fields.slice(1)) {
    if (r.ok) return r;
    r = await ghJson<T>(gh, cwd, args(f));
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

/** Lists open and closed GitHub issues whose body matches the `/to-spec` template as GitHub Specs. */
export async function listGithubSpecs(
  cwd: string,
  gh: GhRunner = runGh,
  resolveOrigin: OriginResolver = originRepo,
): Promise<{ ok: true; specs: GithubSpecSummary[]; repo?: string } | { ok: false; reason: string; repo?: string }> {
  const repo = await resolveOrigin(cwd);
  if (!repo) return { ok: false, reason: "this Project has no origin remote" };
  const r = await ghJson<GhIssue[]>(gh, cwd, ["issue", "list", "--state", "all", "--limit", "200", "--json", "number,title,body,state"]);
  if (!r.ok || !r.data) return { ok: false, reason: r.reason ?? "gh failed", repo };
  if (!Array.isArray(r.data)) return { ok: false, reason: "gh returned invalid JSON", repo };
  const specs: GithubSpecSummary[] = [];
  for (const issue of r.data) {
    if (typeof issue.number !== "number" || typeof issue.title !== "string") continue;
    if (!isSpecIssueBody(issue.body)) continue;
    specs.push({
      source: "github",
      id: String(issue.number),
      title: issue.title,
      status: issueSpecStatus(issue.state),
    });
  }
  specs.sort((a, b) =>
    a.status === b.status ? Number(b.id) - Number(a.id) : a.status === "open" ? -1 : 1,
  );
  return { ok: true, specs, repo };
}

const ghIssueNotFound = (stderr: string): boolean => {
  if (/command not found/i.test(stderr)) return false;
  return /(could not resolve to an issue|no such issue|not found)/i.test(stderr);
};

/** Reads one GitHub Spec issue by numeric id, verifying its body still matches the `/to-spec` template. */
export async function readGithubSpec(
  cwd: string,
  id: string,
  gh: GhRunner = runGh,
): Promise<{ ok: true; spec: SpecReadResult } | { ok: false; reason: string; notFound?: boolean }> {
  if (!/^\d+$/.test(id)) return { ok: false, reason: "not a GitHub issue number", notFound: true };
  const r = await gh(["issue", "view", id, "--json", "number,title,body,state"], { cwd });
  if (!r.ok) {
    const reason = (r.stderr || "gh failed").trim().slice(0, 400);
    return { ok: false, reason, ...(ghIssueNotFound(r.stderr) ? { notFound: true } : {}) };
  }
  let data: GhIssue | null;
  try {
    data = JSON.parse(r.stdout) as GhIssue | null;
  } catch {
    return { ok: false, reason: "gh returned invalid JSON" };
  }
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
  if (!r.ok || !r.data) return { ok: false, reason: r.reason ?? "gh failed", repo };
  const issues = r.data;
  const open = new Set(issues.map((i) => String(i.number)));
  const rows = issues.filter((i) => !isSpecIssueBody(i.body)).map((i): TicketSummary => {
    const labels = labelNames(i);
    const assigned = assigneeNames(i).length > 0;
    const body = i.body ?? "";
    const bodyBlockers = parseBlockedBy(body);
    const native = nativeBlockers(i);
    const blockers = bodyBlockers.length ? bodyBlockers : native;
    const blocked = native.length > 0 || bodyBlockers.some((b) => open.has(b));
    const completed = String(i.state ?? "").toUpperCase() === "CLOSED";
    return {
      id: String(i.number),
      title: i.title,
      source: "github",
      status: completed ? "closed" : assigned ? "claimed" : statusLabel(labels),
      labels,
      blockers,
      blocked,
      claimed: assigned,
      completed,
      frontier: !completed && !blocked && !assigned,
    };
  });
  return { ok: true, tickets: rows.sort((a, b) => Number(a.id) - Number(b.id)), repo };
}

export async function readGithubTicket(cwd: string, id: string, gh: GhRunner = runGh): Promise<TicketDetail | undefined> {
  if (!/^\d+$/.test(id)) return undefined;
  const r = await withDependencyFields<GhIssue>(gh, cwd, (fields) => ["issue", "view", id, "--json", fields]);
  if (!r.ok || !r.data) return undefined;
  const i = r.data;
  const labels = labelNames(i);
  const assigned = assigneeNames(i).length > 0;
  const body = i.body ?? "";
  const completed = String(i.state ?? "").toUpperCase() === "CLOSED";
  const bodyBlockers = parseBlockedBy(body);
  const native = nativeBlockers(i);
  const blockers = bodyBlockers.length ? bodyBlockers : native;
  const blocked = native.length > 0 || bodyBlockers.length > 0;
  return {
    id: String(i.number),
    title: i.title,
    source: "github",
    status: completed ? "closed" : assigned ? "claimed" : statusLabel(labels),
    labels,
    blockers,
    blocked,
    claimed: assigned,
    completed,
    frontier: !completed && !blocked && !assigned,
    body,
    acceptance: parseAcceptance(body),
  };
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

export const trackerState = (kind: "github" | "local" | "none", repo?: string, reason?: string): TrackerState =>
  kind === "github" ? { kind, ...(repo && { repo }), available: !reason, ...(reason && { reason }) } : kind === "local" ? { kind, available: true } : { kind, available: false };
