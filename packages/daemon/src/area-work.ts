// Area: Matt Pocock skills artifacts for a Project (CONTEXT.md "Spec", "Ticket", "Artifact").
// Specs and local Tickets come from `.scratch` in the Project's checkout; Tickets use the recognized issue tracker
// (`docs/agents/issue-tracker.md`) when available and fall back to `.scratch`. No CLI transcript is parsed.
import { workListKey, type TicketDetail, type TicketUpdateAction, type WorkFilter, type WorkListResult, type WorkSpecSummary, type WorkTicketSummary } from "@agent-deck/protocol";
import type { DaemonContext } from "./daemon-context.ts";
import type { Area, Msg, Respond } from "./dispatch.ts";
import { listScratchArtifacts } from "./work-artifacts.ts";
import {
  claimGithubTicket,
  classifyGithubTicket,
  closeGithubTicket,
  detectTracker,
  editGithubTicket,
  listGithubSpecs,
  listGithubTickets,
  listGithubWork,
  originRepo,
  readGithubSpec,
  readGithubTicket,
  setGithubTicketStatus,
  trackerState,
  type OriginResolver,
} from "./work-tracker.ts";
import {
  listSpecs,
  listSpecsWithStatus,
  readSpec,
  scratchRootOf,
  scratchTicketDetail,
  scratchTicketSummaries,
  setTicketCheckbox,
  setTicketStatus,
  writeScratchFile,
} from "./work-scratch.ts";
import { WORK_CACHE_TTL_MS, WorkCache, setLru, trackerSignature, workCache, workSignature } from "./work-cache.ts";

export type WorkTypes =
  | "spec.list"
  | "spec.read"
  | "tickets.list"
  | "tickets.read"
  | "tickets.update"
  | "artifact.list"
  | "work.list";

export type WorkAreaContext = Pick<DaemonContext, "allowed" | "missingInRoots" | "ghRunner"> & {
  /** Test seam: resolves the GitHub `origin` without starting a git process. */
  originRepo?: OriginResolver;
  /** Test seam: the Work list cache (defaults to the daemon-wide instance). */
  cache?: WorkCache;
  /** Test seam: clock for the Work list cache TTL. */
  now?: () => number;
};

const str = (v: unknown, max = 4096) => typeof v === "string" && v !== "" && v.length <= max && !v.includes("\0");

export function createWorkArea(ctx: WorkAreaContext): Area<WorkTypes> {
  const { allowed, missingInRoots, ghRunner } = ctx;
  const resolveOrigin = ctx.originRepo ?? originRepo;
  const cache = ctx.cache ?? workCache;
  const now = ctx.now ?? Date.now;
  // Resolved tracker and origin per Project, reused while the tracker config and TTL are unchanged.
  const resolutions = new Map<string, { sig: string; at: number; tracker: "github" | "local" | "none"; repo?: string }>();
  const resolveWork = async (cwd: string, sig: string) => {
    const hit = resolutions.get(cwd);
    if (hit && hit.sig === sig && now() - hit.at < WORK_CACHE_TTL_MS) return hit;
    const tracker = detectTracker(cwd);
    const repo = tracker === "github" ? await resolveOrigin(cwd) : undefined;
    const next = { sig, at: now(), tracker, ...(repo && { repo }) };
    setLru(resolutions, cwd, next, 64);
    return next;
  };

  const projectCwd = (cwd: unknown): string | undefined => (str(cwd) ? allowed(cwd) : undefined);
  const failCwd = (r: Respond, cwd: unknown) =>
    r.fail(missingInRoots(cwd) ? "not_found" : "path_not_allowed", `outside the allowlisted roots: ${String(cwd)}`);

  const specList = async (msg: Msg<"spec.list">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    const root = scratchRootOf(cwd);
    const scratch = root ? listSpecs(root) : [];
    const detected = detectTracker(cwd);
    if (detected !== "github") return r.reply({ specs: scratch, tracker: trackerState(detected), fallback: false });
    const github = await listGithubSpecs(cwd, ghRunner, resolveOrigin);
    if (!github.ok) {
      return r.reply({ specs: scratch, tracker: trackerState("github", github.repo, github.reason), fallback: true });
    }
    return r.reply({ specs: [...github.specs, ...scratch], tracker: trackerState("github", github.repo), fallback: false });
  };

  const specRead = async (msg: Msg<"spec.read">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    if (msg.path !== undefined) {
      if (msg.id !== undefined) return r.fail("bad_request", "provide either path or id");
      if (!str(msg.path)) return r.fail("bad_request", "path must be a string of at most 4096 characters");
      const path = allowed(msg.path);
      if (!path) return r.fail(missingInRoots(msg.path) ? "not_found" : "path_not_allowed", `outside the allowlisted roots: ${msg.path}`);
      const root = scratchRootOf(cwd);
      const spec = root && readSpec(root, path);
      if (!spec) return r.fail("not_found", `no such spec: ${msg.path}`);
      return r.reply(spec);
    }
    const id = msg.id;
    if (id === undefined) return r.fail("bad_request", "provide either path or id");
    if (!str(id, 256) || !/^\d+$/.test(id)) return r.fail("bad_request", "id must be a numeric GitHub issue number");
    if (detectTracker(cwd) !== "github") return r.fail("not_found", `no such GitHub spec: ${id}`);
    const repo = await resolveOrigin(cwd);
    if (!repo) return r.fail("tracker_unavailable", "this Project has no origin remote");
    const res = await readGithubSpec(cwd, id, ghRunner);
    if (!res.ok) return r.fail(res.notFound ? "not_found" : "gh_failed", res.reason);
    return r.reply(res.spec);
  };

  const ticketsList = async (msg: Msg<"tickets.list">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    const detected = detectTracker(cwd);
    if (detected === "github") {
      const res = await listGithubTickets(cwd, ghRunner, resolveOrigin);
      if (res.ok) {
        return r.reply({ tickets: res.tickets, tracker: trackerState("github", res.repo), source: "github", fallback: false });
      }
      const root = scratchRootOf(cwd);
      const tickets = root ? scratchTicketSummaries(root) : [];
      return r.reply({ tickets, tracker: trackerState("github", res.repo, res.reason), source: "scratch", fallback: true });
    }
    const root = scratchRootOf(cwd);
    const tickets = root ? scratchTicketSummaries(root) : [];
    return r.reply({
      tickets,
      tracker: trackerState(detected),
      source: "scratch",
      fallback: detected === "none" && tickets.length > 0,
    });
  };

  const findTicket = async (cwd: string, id: string): Promise<TicketDetail | undefined> => {
    const root = scratchRootOf(cwd);
    if (id.includes("/")) return root ? scratchTicketDetail(root, id) : undefined;
    if (detectTracker(cwd) === "github") {
      const gh = await classifyGithubTicket(cwd, id, ghRunner);
      if (gh.kind === "ticket") return gh.ticket;
      if (gh.kind === "spec") return undefined;
    }
    const byNumber = root ? scratchTicketSummaries(root).find((t) => t.id.endsWith(`/${id}`)) : undefined;
    return byNumber && root ? scratchTicketDetail(root, byNumber.id) : undefined;
  };

  const ticketRead = async (msg: Msg<"tickets.read">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    if (!str(msg.id, 256)) return r.fail("bad_request", "id must be a string of at most 256 characters");
    const ticket = await findTicket(cwd, msg.id);
    if (!ticket) return r.fail("not_found", `no such ticket: ${msg.id}`);
    return r.reply({ ticket });
  };

  const ticketUpdate = async (msg: Msg<"tickets.update">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    if (!str(msg.id, 256)) return r.fail("bad_request", "id must be a string of at most 256 characters");
    const raw = msg.action as { kind?: unknown } | undefined;
    if (!raw || typeof raw.kind !== "string") return r.fail("bad_request", "action must be an object");
    const action = raw as TicketUpdateAction;

    // A `.scratch` ticket: `<feature>/<NN>`.
    if (msg.id.includes("/")) {
      const root = scratchRootOf(cwd);
      const detail = root ? scratchTicketDetail(root, msg.id) : undefined;
      if (!root || !detail || !detail.path) return r.fail("not_found", `no such ticket: ${msg.id}`);
      // `.scratch` tickets edit through `fs.write`; this action only edits GitHub issue titles and bodies.
      if (action.kind === "edit") return r.fail("unsupported_action", "edit writes through fs.write for .scratch tickets");
      let next: string | undefined;
      if (action.kind === "claim") next = setTicketStatus(detail.body, "claimed");
      else if (action.kind === "close") next = setTicketStatus(detail.body, "resolved");
      else if (action.kind === "status") {
        if (!str(action.status, 64)) return r.fail("bad_request", "status must be a string of at most 64 characters");
        next = setTicketStatus(detail.body, action.status);
      } else if (action.kind === "check") {
        next = setTicketCheckbox(detail.body, action.index, action.checked);
        if (next === undefined) return r.fail("bad_request", "no acceptance checkbox at that index");
      } else return r.fail("bad_request", "unknown ticket action");
      if (!writeScratchFile(root, detail.path, next)) return r.fail("fs_error", "the ticket file could not be written");
      cache.invalidateCwd(cwd);
      const updated = scratchTicketDetail(root, msg.id);
      if (!updated) return r.fail("fs_error", "the ticket vanished after writing");
      return r.reply({ ticket: updated });
    }

    // A tracker ticket: a GitHub issue number.
    if (detectTracker(cwd) !== "github") return r.fail("tracker_unavailable", "this Project has no recognized issue tracker");
    const repo = await resolveOrigin(cwd);
    if (!repo) return r.fail("tracker_unavailable", "this Project has no origin remote");
    const target = await classifyGithubTicket(cwd, msg.id, ghRunner);
    if (target.kind === "failed") return r.fail("gh_failed", target.reason);
    if (target.kind !== "ticket") return r.fail("not_found", `no such ticket: ${msg.id}`);
    if (action.kind === "check") return r.fail("unsupported_action", "acceptance checkboxes are only editable in .scratch tickets");
    if (action.kind === "edit") {
      const rawTitle = typeof action.title === "string" ? action.title : "";
      const title = rawTitle.trim();
      const body = typeof action.body === "string" ? action.body : undefined;
      if (!title || rawTitle.length > 256 || rawTitle.includes("\0")) return r.fail("bad_request", "title must be a non-empty string of at most 256 characters");
      if (body === undefined || body.includes("\0")) return r.fail("bad_request", "body must be a string without NUL characters");
      const res = await editGithubTicket(cwd, msg.id, title, body, repo, ghRunner);
      if (!res.ok) return r.fail("gh_failed", res.reason);
    } else {
      const res =
        action.kind === "claim"
          ? await claimGithubTicket(cwd, msg.id, repo, ghRunner)
          : action.kind === "close"
            ? await closeGithubTicket(cwd, msg.id, repo, ghRunner)
            : action.kind === "status"
              ? str(action.status, 64)
                ? await setGithubTicketStatus(cwd, msg.id, action.status, repo, ghRunner)
                : { ok: false as const, reason: "status must be a string of at most 64 characters" }
              : { ok: false as const, reason: "unknown ticket action" };
      if (!res.ok) return r.fail("gh_failed", res.reason);
    }
    cache.invalidateCwd(cwd);
    const ticket = await readGithubTicket(cwd, msg.id, ghRunner);
    if (!ticket) return r.fail("not_found", `no such ticket: ${msg.id}`);
    return r.reply({ ticket });
  };

  const workList = async (msg: Msg<"work.list">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    const filter: WorkFilter = msg.filter === undefined ? "open" : msg.filter;
    if (filter !== "open" && filter !== "closed" && filter !== "all") return r.fail("bad_request", 'filter must be "open", "closed" or "all"');
    if (msg.fresh !== undefined && typeof msg.fresh !== "boolean") return r.fail("bad_request", "fresh must be a boolean");
    const key = workListKey(cwd, filter);
    const sig = workSignature(cwd);
    if (!msg.fresh) {
      const hit = cache.get<WorkListResult>(key, now(), sig);
      if (hit) return r.reply(hit);
    }
    const result = await computeWorkList(cwd, filter);
    cache.set(key, result, now(), { sig, cwd, filter });
    return r.reply(result);
  };

  const localWorkResult = (
    specs: WorkSpecSummary[],
    tickets: WorkTicketSummary[],
    artifacts: WorkListResult["artifacts"],
    tracker: WorkListResult["tracker"],
    source: WorkListResult["source"],
    fallback: boolean,
  ): WorkListResult => ({ specs, tickets, artifacts, tracker, source, fallback });

  const computeWorkList = async (cwd: string, filter: WorkFilter): Promise<WorkListResult> => {
    const root = scratchRootOf(cwd);
    const scratchSpecsAll = root ? listSpecsWithStatus(root) : [];
    const scratchTicketsAll = root ? scratchTicketSummaries(root) : [];
    const artifacts = listScratchArtifacts(cwd);
    const matches = (closed: boolean) => (filter === "all" ? true : filter === "closed" ? closed : !closed);
    // Child progress counts every `.scratch` ticket of the feature, including closed ones hidden by the Open filter.
    const progressByFeature = new Map<string, { done: number; total: number }>();
    for (const ticket of scratchTicketsAll) {
      if (!ticket.feature) continue;
      const p = progressByFeature.get(ticket.feature) ?? { done: 0, total: 0 };
      p.total += 1;
      if (ticket.completed) p.done += 1;
      progressByFeature.set(ticket.feature, p);
    }
    const scratchSpecs: WorkSpecSummary[] = scratchSpecsAll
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
    const specKeys = new Set(scratchSpecs.map((s) => (s.source === "scratch" ? `scratch:${s.slug}` : `github:${s.id}`)));
    const scratchTickets: WorkTicketSummary[] = scratchTicketsAll.filter((t) => matches(t.completed)).map((t) => {
      const key = t.feature ? `scratch:${t.feature}` : undefined;
      return key && specKeys.has(key) ? { ...t, parentKey: key } : t;
    });
    const resolved = await resolveWork(cwd, trackerSignature(cwd));
    if (resolved.tracker !== "github") {
      return localWorkResult(scratchSpecs, scratchTickets, artifacts, trackerState(resolved.tracker), "scratch", false);
    }
    if (!resolved.repo) {
      return localWorkResult(scratchSpecs, scratchTickets, artifacts, trackerState("github", undefined, "this Project has no origin remote"), "scratch", true);
    }
    const github = await listGithubWork(cwd, filter, ghRunner, resolveOrigin, resolved.repo);
    if (!github.ok) {
      return localWorkResult(scratchSpecs, scratchTickets, artifacts, trackerState("github", github.repo, github.reason), "scratch", true);
    }
    return localWorkResult([...github.specs, ...scratchSpecs], github.tickets, artifacts, trackerState("github", github.repo), "github", false);
  };

  const artifactList = async (msg: Msg<"artifact.list">, r: Respond) => {
    const cwd = projectCwd(msg.cwd);
    if (!cwd) return failCwd(r, msg.cwd);
    return r.reply({ artifacts: listScratchArtifacts(cwd) });
  };

  return {
    handlers: {
      "spec.list": specList,
      "spec.read": specRead,
      "tickets.list": ticketsList,
      "tickets.read": ticketRead,
      "tickets.update": ticketUpdate,
      "artifact.list": artifactList,
      "work.list": workList,
    },
  };
}
