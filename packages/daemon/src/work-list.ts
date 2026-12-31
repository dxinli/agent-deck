// The aggregate Work pane reader shared by area-work (`work.list`) and the Workflow monitor: one aggregate GitHub
// list per Project/filter, local `.scratch` Specs/Tickets/Artifacts, and a short-lived tracker resolution cache.
import type { ScratchArtifact, WorkFilter, WorkListResult, WorkSpecSummary, WorkTicketSummary, TrackerState } from "@agent-deck/protocol";
import { listScratchArtifacts } from "./work-artifacts.ts";
import { listSpecsWithStatus, scratchRootOf, scratchTicketSummaries } from "./work-scratch.ts";
import { detectTracker, listGithubWork, originRepo, trackerState, type GhRunner, type OriginResolver } from "./work-tracker.ts";
import { WORK_CACHE_TTL_MS, setLru, trackerSignature } from "./work-cache.ts";

export type LocalWork = { specs: WorkSpecSummary[]; tickets: WorkTicketSummary[]; artifacts: ScratchArtifact[] };

export type WorkResolution = { sig: string; at: number; tracker: "github" | "local" | "none"; repo?: string };

export type WorkReader = {
  /** Resolved tracker + origin of a Project (cached while the tracker doc is unchanged within the TTL). */
  resolve(cwd: string): Promise<WorkResolution>;
  /** Full Work list (local `.scratch` plus GitHub when configured). */
  read(cwd: string, filter: WorkFilter): Promise<WorkListResult>;
  /** Local `.scratch` portion only (no gh call; used for immediate local fs.changed checks). */
  readLocal(cwd: string, filter: WorkFilter): LocalWork;
};

const matchesFilter = (filter: WorkFilter) => (closed: boolean) => (filter === "all" ? true : filter === "closed" ? closed : !closed);

/** Local `.scratch` Specs (with progress), Tickets (parent-linked when their Spec is in the filtered set) and Artifacts. */
export function readScratchWork(cwd: string, filter: WorkFilter): LocalWork {
  const root = scratchRootOf(cwd);
  const scratchSpecsAll = root ? listSpecsWithStatus(root) : [];
  const scratchTicketsAll = root ? scratchTicketSummaries(root) : [];
  const artifacts = listScratchArtifacts(cwd);
  const matches = matchesFilter(filter);
  // Child progress counts every `.scratch` ticket of the feature, including closed ones hidden by the Open filter.
  const progressByFeature = new Map<string, { done: number; total: number }>();
  for (const ticket of scratchTicketsAll) {
    if (!ticket.feature) continue;
    const p = progressByFeature.get(ticket.feature) ?? { done: 0, total: 0 };
    p.total += 1;
    if (ticket.completed) p.done += 1;
    progressByFeature.set(ticket.feature, p);
  }
  const specs: WorkSpecSummary[] = scratchSpecsAll
    .filter((s) => matches(s.status === "closed"))
    .map((s) => ({
      source: "scratch",
      slug: s.slug,
      title: s.title,
      path: s.path,
      ...(s.mtime !== undefined && { mtime: s.mtime }),
      status: s.status,
      progress: progressByFeature.get(s.slug) ?? { done: 0, total: 0 },
    }));
  const specKeys = new Set(specs.map((s) => (s.source === "scratch" ? `scratch:${s.slug}` : `github:${s.id}`)));
  const tickets: WorkTicketSummary[] = scratchTicketsAll
    .filter((t) => matches(t.completed))
    .map((t) => {
      const key = t.feature ? `scratch:${t.feature}` : undefined;
      return key && specKeys.has(key) ? { ...t, parentKey: key } : t;
    });
  return { specs, tickets, artifacts };
}

const localResult = (
  specs: WorkSpecSummary[],
  tickets: WorkTicketSummary[],
  artifacts: ScratchArtifact[],
  tracker: TrackerState,
  source: WorkListResult["source"],
  fallback: boolean,
): WorkListResult => ({ specs, tickets, artifacts, tracker, source, fallback });

export function createWorkReader(deps: { ghRunner: GhRunner; originRepo?: OriginResolver; now?: () => number }): WorkReader {
  const resolveOrigin = deps.originRepo ?? originRepo;
  const now = deps.now ?? Date.now;
  const resolutions = new Map<string, WorkResolution>();
  const resolve = async (cwd: string): Promise<WorkResolution> => {
    const sig = trackerSignature(cwd);
    const hit = resolutions.get(cwd);
    if (hit && hit.sig === sig && now() - hit.at < WORK_CACHE_TTL_MS) return hit;
    const tracker = detectTracker(cwd);
    const repo = tracker === "github" ? await resolveOrigin(cwd) : undefined;
    const next: WorkResolution = { sig, at: now(), tracker, ...(repo && { repo }) };
    setLru(resolutions, cwd, next, 64);
    return next;
  };
  const readLocal = (cwd: string, filter: WorkFilter): LocalWork => readScratchWork(cwd, filter);
  const read = async (cwd: string, filter: WorkFilter): Promise<WorkListResult> => {
    const local = readLocal(cwd, filter);
    const resolved = await resolve(cwd);
    if (resolved.tracker !== "github") return localResult(local.specs, local.tickets, local.artifacts, trackerState(resolved.tracker), "scratch", false);
    if (!resolved.repo) return localResult(local.specs, local.tickets, local.artifacts, trackerState("github", undefined, "this Project has no origin remote"), "scratch", true);
    const github = await listGithubWork(cwd, filter, deps.ghRunner, resolveOrigin, resolved.repo);
    if (!github.ok) return localResult(local.specs, local.tickets, local.artifacts, trackerState("github", github.repo, github.reason), "scratch", true);
    return localResult([...github.specs, ...local.specs], github.tickets, local.artifacts, trackerState("github", github.repo), "github", false);
  };
  return { resolve, read, readLocal };
}
