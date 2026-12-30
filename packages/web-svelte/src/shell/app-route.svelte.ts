// Route slice: the app chooses between the workspace and the unified whole-page Tool view at `/tools` by URL pathname (ADR-0042).
// Legacy single-tool paths redirect in place (replaceState) and expose a one-shot region trigger on `trigger`; the same
// trigger is reused for deep links (e.g. a project target query opens Databases). Tool view routes live outside workspace
// layout state; the same WebSocket / App instance stays mounted.
import { untrack } from "svelte";
import { hashTab } from "@web/app-shell.ts";
import {
  fallbackWorkspaceUrl,
  isLegacyDatabasesHash,
  isLegacyMachineHash,
  legacyToolRedirect,
  loadLastWorkspaceUrl,
  parseToolQuery,
  routeFromPath,
  saveLastWorkspaceUrl,
  TOOL_VIEW,
  toolHistoryState,
  toolSourceOf,
  toolTrigger,
  toolUrl,
  unknownToolFallbackUrl,
  workspaceUrl,
  type ToolOpen,
  type ToolQuery,
  type ToolTrigger,
  type ToolView,
} from "@web/tool-routes.ts";
import { runFromHash } from "@web/tabs.ts";
import type { App, RouteSlice } from "./app-types.ts";
import { pre } from "./app-pre.svelte.ts";

export function createRoute(app: App): RouteSlice {
  let triggerSeq = 0;
  const nextTrigger = (region: Parameters<typeof toolTrigger>[0], query: ToolQuery) => toolTrigger(region, query, ++triggerSeq);
  /** Replace an unknown `/tools/*` path with the workspace fallback (stored last workspace URL or explicit Session hash). */
  const fallbackUnknownTool = () => history.replaceState(null, "", unknownToolFallbackUrl(location, loadLastWorkspaceUrl()));
  // Normalize an unknown `/tools/*` path, redirect a legacy single-tool path, or clean a legacy hash before rendering.
  const initial = ((): { tool: ToolView | undefined; query: ToolQuery; trigger: ToolTrigger | undefined; normalized: boolean } => {
    const route = routeFromPath(location.pathname);
    if (route.kind === "tool") {
      const query = parseToolQuery(location.search);
      return { tool: TOOL_VIEW, query, trigger: nextTrigger(undefined, query), normalized: false };
    }
    if (route.kind === "legacy-tool") {
      const redirect = legacyToolRedirect(location.pathname, location.search)!;
      history.replaceState(history.state ?? null, "", redirect.url);
      return { tool: TOOL_VIEW, query: redirect.query, trigger: nextTrigger(redirect.region, redirect.query), normalized: false };
    }
    if (route.kind === "unknown-tool") {
      fallbackUnknownTool();
      return { tool: undefined, query: {}, trigger: undefined, normalized: true };
    }
    if (isLegacyDatabasesHash(location.hash) || isLegacyMachineHash(location.hash)) {
      history.replaceState(null, "", workspaceUrl({ pathname: location.pathname, search: location.search, hash: "" }));
      return { tool: undefined, query: {}, trigger: undefined, normalized: true };
    }
    return { tool: undefined, query: {}, trigger: undefined, normalized: false };
  })();
  let tool = $state.raw<ToolView | undefined>(initial.tool);
  let query = $state.raw<ToolQuery>(initial.query);
  let trigger = $state.raw<ToolTrigger | undefined>(initial.trigger);
  const queryOf = (path: string): ToolQuery => {
    const i = path.indexOf("?");
    return parseToolQuery(i < 0 ? "" : path.slice(i));
  };

  /** Keep the workspace URL (with its Session hash) as the fallback for direct Tool view visits. */
  function rememberWorkspace() {
    if (tool) return;
    saveLastWorkspaceUrl(workspaceUrl(location));
  }

  /** Bring the workspace state in line with the current workspace URL hash (after a fallback navigation that is not a popstate). */
  function syncWorkspace() {
    const tab = app.conn.resolveId(hashTab());
    if (tab) {
      app.ws.openUi(tab);
      app.ws.bumpScroll(tab);
    }
    app.ws.store.dispatch({ type: "url", tab, run: runFromHash(location.hash) });
  }

  if (!initial.tool) rememberWorkspace();
  // A normalized unknown / legacy path may now point at a workspace Session: open it once all slices exist.
  pre(() => {
    if (initial.normalized) untrack(syncWorkspace);
  });

  /** Opens the unified Tool view in the same browser tab, recording the workspace URL (including its Session hash) in history. */
  function open(next: ToolOpen = {}) {
    const { region, ...rest } = next;
    const path = toolUrl(rest);
    const nextQuery = queryOf(path);
    const same = tool !== undefined && location.pathname + location.search === path;
    const hasTrigger = region !== undefined || !!nextQuery.project;
    if (same && !hasTrigger) return;
    if (!same) {
      if (!tool) {
        const source = workspaceUrl(location);
        saveLastWorkspaceUrl(source);
        history.pushState(toolHistoryState(source), "", path);
      } else {
        const source = toolSourceOf(history.state);
        history.pushState(source ? toolHistoryState(source) : null, "", path);
      }
    }
    tool = TOOL_VIEW;
    query = nextQuery;
    trigger = hasTrigger ? nextTrigger(region, nextQuery) : undefined;
    app.ui.drawer = false;
  }

  /** Replaces the current Tool view URL query (Side / path) without adding a history entry; Back still leaves the Tool view. */
  function replaceQuery(next: ToolQuery = {}) {
    if (!tool) return;
    const path = toolUrl(next);
    history.replaceState(history.state ?? null, "", path);
    query = queryOf(path);
  }

  /** Consumes the current region trigger without touching browser history or the URL. */
  function clearTrigger() {
    trigger = undefined;
  }

  /**
   * In-app Back / Close: prefer history back when the Tool view was pushed from the workspace. A direct visit has no
   * source history, so it replaces the entry with the stored last workspace URL / Session or the empty workspace.
   */
  function close() {
    if (!tool) return;
    if (toolSourceOf(history.state)) {
      history.back();
      return;
    }
    const fallback = fallbackWorkspaceUrl(loadLastWorkspaceUrl());
    history.replaceState(null, "", fallback);
    tool = undefined;
    query = {};
    trigger = undefined;
    saveLastWorkspaceUrl(fallback);
    syncWorkspace();
  }

  $effect(() => {
    const onPop = () => {
      const route = routeFromPath(location.pathname);
      if (route.kind === "tool") {
        const q = parseToolQuery(location.search);
        tool = TOOL_VIEW;
        query = q;
        trigger = nextTrigger(undefined, q);
        return;
      }
      if (route.kind === "legacy-tool") {
        const redirect = legacyToolRedirect(location.pathname, location.search)!;
        history.replaceState(history.state ?? null, "", redirect.url);
        tool = TOOL_VIEW;
        query = redirect.query;
        trigger = nextTrigger(redirect.region, redirect.query);
        return;
      }
      if (route.kind === "unknown-tool") {
        fallbackUnknownTool();
        tool = undefined;
        query = {};
        trigger = undefined;
        rememberWorkspace();
        syncWorkspace();
        return;
      }
      tool = undefined;
      query = {};
      trigger = undefined;
      rememberWorkspace();
    };
    const onHash = () => {
      if (!tool) rememberWorkspace();
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("hashchange", onHash);
    };
  });

  return {
    get tool() {
      return tool;
    },
    get query() {
      return query;
    },
    get trigger() {
      return trigger;
    },
    open,
    replaceQuery,
    clearTrigger,
    close,
    rememberWorkspace,
  };
}
