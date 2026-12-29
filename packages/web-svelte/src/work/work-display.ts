// Shared display text for the Spec and Tickets panes: tracker status and localized request failures.
import type { TrackerState } from "@agent-deck/protocol";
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
