// Issue-tracker detection and the GitHub provider (docs/agents/issue-tracker.md).
// Nothing here hardcodes a repository: `origin` of the Project's checkout is resolved at runtime.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TicketDetail, TicketSummary, TrackerState } from "@agent-deck/protocol";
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

type GhIssue = {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
  labels?: { name: string }[] | string[];
  assignees?: { login: string }[] | string[];
  issue_dependencies_summary?: { blocked_by?: number; blocking?: number };
};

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
const LIST_FIELDS_DEPS = `${LIST_FIELDS},issue_dependencies_summary`;

/** Lists GitHub issues as Tickets. Uses native issue dependencies when the gh version supports them and falls back to `Blocked by:`. */
export async function listGithubTickets(
  cwd: string,
  gh: GhRunner = runGh,
  resolveOrigin: OriginResolver = originRepo,
): Promise<{ ok: true; tickets: TicketSummary[]; repo?: string } | { ok: false; reason: string; repo?: string }> {
  const repo = await resolveOrigin(cwd);
  if (!repo) return { ok: false, reason: "this Project has no origin remote" };
  const base = ["issue", "list", "--state", "open", "--limit", "200", "--json"];
  let r = await ghJson<GhIssue[]>(gh, cwd, [...base, LIST_FIELDS_DEPS]);
  if (!r.ok) r = await ghJson<GhIssue[]>(gh, cwd, [...base, LIST_FIELDS]);
  if (!r.ok || !r.data) return { ok: false, reason: r.reason ?? "gh failed", repo };
  const issues = r.data;
  const open = new Set(issues.map((i) => String(i.number)));
  const rows = issues.map((i): TicketSummary => {
    const labels = labelNames(i);
    const assigned = assigneeNames(i).length > 0;
    const body = i.body ?? "";
    const bodyBlockers = parseBlockedBy(body);
    const nativeBlocked = (i.issue_dependencies_summary?.blocked_by ?? 0) > 0;
    const blockers = bodyBlockers.length ? bodyBlockers : nativeBlocked ? ["?"] : [];
    const blocked = nativeBlocked || bodyBlockers.some((b) => open.has(b));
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
  const r = await ghJson<GhIssue>(gh, cwd, ["issue", "view", id, "--json", LIST_FIELDS_DEPS]);
  if (!r.ok || !r.data) return undefined;
  const i = r.data;
  const labels = labelNames(i);
  const assigned = assigneeNames(i).length > 0;
  const body = i.body ?? "";
  const completed = String(i.state ?? "").toUpperCase() === "CLOSED";
  const nativeBlocked = (i.issue_dependencies_summary?.blocked_by ?? 0) > 0;
  const blockers = parseBlockedBy(body);
  return {
    id: String(i.number),
    title: i.title,
    source: "github",
    status: completed ? "closed" : assigned ? "claimed" : statusLabel(labels),
    labels,
    blockers: blockers.length ? blockers : nativeBlocked ? ["?"] : [],
    blocked: nativeBlocked || blockers.length > 0,
    claimed: assigned,
    completed,
    frontier: !completed && !nativeBlocked && blockers.length === 0 && !assigned,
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
