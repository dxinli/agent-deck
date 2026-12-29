// GH-1016: with `launch_handler: focus-existing` an `agent-deck open` focuses the open app window and hands it the launch URL here
// (no reload). A new fragment (`#<sessionId>` deep link, `#token=…` pairing) is applied by changing the hash: main.ts reloads
// for a token, App's hash/popstate handlers route a session. A Tool view URL (pathname + search) is opened in place through
// history + popstate, keeping the workspace URL as its source. A token this browser already holds is ignored (no reload).

import { storedToken } from "./pairing.ts";
import { isToolPath, isWorkspaceUrl, saveLastWorkspaceUrl, toolHistoryState, toolSourceOf } from "./tool-routes.ts";

export type LaunchParams = { targetURL?: string };
export type LaunchQueue = { setConsumer: (fn: (p: LaunchParams) => void) => void };

type LaunchLocation = Pick<Location, "origin" | "hash"> & Partial<Pick<Location, "pathname" | "search">>;
type LaunchHistory = { readonly state?: unknown; pushState: (data: unknown, unused: string, url?: string | URL | null) => void };

const popState = () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(typeof PopStateEvent === "undefined" ? new Event("popstate") : new PopStateEvent("popstate"));
};

/** Applies a same-origin launch URL to this window: a Tool view path pushes a history entry, else a new fragment changes the hash. */
export function applyLaunch(
  p: LaunchParams,
  loc: LaunchLocation = location,
  held: string | undefined = storedToken(),
  hist: LaunchHistory | undefined = typeof history === "undefined" ? undefined : history,
): boolean {
  let u: URL;
  try {
    u = new URL(p.targetURL ?? "");
  } catch {
    return false;
  }
  if (u.origin !== loc.origin) return false;
  // A plain `agent-deck open` always carries the pairing token: a window paired with it stays as it is.
  if (held && new URLSearchParams(u.hash.slice(1)).get("token") === held) return false;
  if (isToolPath(u.pathname)) {
    const curPath = loc.pathname ?? "/";
    const curSearch = loc.search ?? "";
    const next = u.pathname + u.search + u.hash;
    if (next === curPath + curSearch + (loc.hash ?? "") || !hist) return false;
    const currentUrl = `${curPath}${curSearch}${loc.hash ?? ""}`;
    const source = toolSourceOf(hist.state) ?? (isWorkspaceUrl(currentUrl) ? currentUrl : undefined);
    if (source) saveLastWorkspaceUrl(source);
    hist.pushState(source ? toolHistoryState(source) : null, "", next);
    popState();
    return true;
  }
  if (!u.hash || u.hash === loc.hash) return false;
  loc.hash = u.hash;
  return true;
}

export const consumeLaunches = (q: LaunchQueue | undefined = (globalThis as { launchQueue?: LaunchQueue }).launchQueue) => q?.setConsumer((p) => void applyLaunch(p));
