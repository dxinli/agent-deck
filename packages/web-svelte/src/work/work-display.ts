// Shared display helpers of the Work pane: tracker status, ticket badges, parent keys and localized request failures.
import type { SpecSummary, TicketSummary, TrackerState, WorkSpecSummary } from "@agent-deck/protocol";
import type { RequestError } from "@web/client.ts";
import type { Key } from "@web/i18n.ts";
import { t } from "@/lib/runes/i18n.svelte";

/** Tracker status line shared by the Spec and Tickets panes. */
export function trackerText(state: TrackerState): string {
  if (state.kind === "github") {
    if (!state.available && state.reason) return t("app.work.tracker.unavailable", { reason: state.reason });
    return state.repo ? t("app.work.tracker.github", { repo: state.repo }) : t("app.work.tracker.githubGeneric");
  }
  if (state.kind === "local") return t("app.work.tracker.local");
  return t("app.work.tracker.none");
}

/** The identity of a Spec in work lists and parent relations (`github:<id>` or `scratch:<slug>`). */
export const workSpecKey = (spec: WorkSpecSummary | SpecSummary): string => (spec.source === "github" ? `github:${spec.id}` : `scratch:${spec.slug}`);

/** One status badge for a Ticket row: Closed, Blocked, Claimed, Frontier, Open, else the raw status. */
export function ticketBadge(ticket: TicketSummary): { key: string; label: string } {
  if (ticket.completed) return { key: "closed", label: t("app.work.status.closed") };
  if (ticket.blocked) return { key: "blocked", label: t("app.work.tickets.blocked") };
  if (ticket.claimed) return { key: "claimed", label: t("app.work.tickets.claimed") };
  if (ticket.frontier) return { key: "frontier", label: t("app.work.tickets.frontier") };
  if (ticket.status === "open") return { key: "open", label: t("app.work.status.open") };
  return { key: "status", label: ticket.status };
}

/** True when `path` is the `.scratch` directory of `cwd` or below it. */
export function isScratchPath(cwd: string, path: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, "/");
  const p = norm(path);
  const base = norm(cwd).replace(/\/+$/, "");
  if (p === `${base}/.scratch` || p.startsWith(`${base}/.scratch/`)) return true;
  if (!p.startsWith("/")) return p === ".scratch" || p.startsWith(".scratch/");
  return false;
}

/** Localized text for a request failure; known error codes get a readable message, others use the pane fallback. */
export function workErrorText(e: RequestError, fallback: Key): string {
  switch (e.code) {
    case "not_found":
      return t("app.work.error.notFound");
    case "path_not_allowed":
      return t("app.work.error.pathNotAllowed");
    case "bad_request":
      return t("app.work.error.badRequest");
    case "tracker_unavailable":
      return t("app.work.error.trackerUnavailable");
    case "gh_failed":
      return t("app.work.error.ghFailed", { message: e.message });
    case "unsupported_action":
      return t("app.work.error.unsupportedAction");
    default:
      return t(fallback, { message: e.message });
  }
}
