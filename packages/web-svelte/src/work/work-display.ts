// Shared display helpers of the Work pane: tracker status, ticket badges, parent keys and localized request failures.
import type { TicketSummary, TrackerState } from "@agent-deck/protocol";
import type { RequestError } from "@web/client.ts";
import type { Key } from "@web/i18n.ts";
import { t } from "@/lib/runes/i18n.svelte";

export { workSpecKey } from "@web/work-keys.ts";

/** Project Artifact title without a trailing feature slug its group header already shows ("Notes · slug" → "Notes"). */
export function artifactDisplayTitle(title: string, feature: string): string {
  if (!feature) return title;
  const escaped = feature.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = title.replace(new RegExp(`(?:\\s*[·•|—–]\\s*|\\s+-\\s+)${escaped}\\s*$`, "i"), "").trim();
  return stripped || title;
}

/** Warning for a tracker that needs attention; healthy trackers stay out of the Work pane header. */
export function trackerText(state: TrackerState): string | undefined {
  if (state.kind === "github" && !state.available) {
    return state.reason ? t("app.work.tracker.unavailable", { reason: state.reason }) : t("app.work.error.trackerUnavailable");
  }
  return undefined;
}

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
    case "target_closed":
      return t("app.work.error.targetClosed");
    case "action_unavailable":
      return t("app.work.error.actionUnavailable");
    case "cwd_not_allowed":
      return t("app.work.error.pathNotAllowed");
    case "session_not_idle":
      return t("app.work.error.sessionNotIdle");
    case "prompt_delivery_unsupported":
      return t("app.work.error.promptDeliveryUnsupported", { message: e.message });
    case "not_running":
      return t("app.work.error.notRunning");
    case "input_backlog":
      return t("app.work.error.inputBacklog");
    case "pty_write_failed":
      return t("app.work.error.ptyWriteFailed");
    case "session_not_found":
      return t("app.work.error.notFound");
    default:
      // Adapter binary-missing errors are `<cli>_missing`; mapping the suffix keeps the UI independent of CLI names.
      if (e.code?.endsWith("_missing")) return t("app.work.error.cliMissing", { message: e.message });
      return t(fallback, { message: e.message });
  }
}
