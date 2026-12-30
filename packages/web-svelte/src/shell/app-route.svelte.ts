// Route slice: the app chooses between the workspace and a whole-page Tool view by URL pathname (ADR-0041).
// Tool view routes live outside workspace layout state; the same WebSocket / App instance stays mounted.
import { untrack } from "svelte";
import { hashTab } from "@web/app-shell.ts";
import {
  fallbackWorkspaceUrl,
  isLegacyDatabasesHash,
  isLegacyMachineHash,
  loadLastWorkspaceUrl,
  parseToolQuery,
  routeFromPath,
  saveLastWorkspaceUrl,
  toolHistoryState,
  toolPath,
  toolSourceOf,
  toolUrl,
  unknownToolFallbackUrl,
  workspaceUrl,
  type ToolQuery,
  type ToolView,
} from "@web/tool-routes.ts";
import { runFromHash } from "@web/tabs.ts";
import type { App, RouteSlice } from "./app-types.ts";
import { pre } from "./app-pre.svelte.ts";

export function createRoute(app: App): RouteSlice {
  /** Replace an unknown `/tools/*` path with the workspace fallback (stored last workspace URL or explicit Session hash). */
  const fallbackUnknownTool = () => history.replaceState(null, "", unknownToolFallbackUrl(location, loadLastWorkspaceUrl()));
  // Normalize an unknown `/tools/*` path (or a legacy Databases hash) before rendering; the workspace URL is the fallback.
  const initial = ((): { tool: ToolView | undefined; normalized: boolean } => {
    const route = routeFromPath(location.pathname);
    if (route.kind === "tool") return { tool: route.tool, normalized: false };
    if (route.kind === "unknown-tool") {
      fallbackUnknownTool();
      return { tool: undefined, normalized: true };
    }
    if (isLegacyDatabasesHash(location.hash) || isLegacyMachineHash(location.hash)) {
      history.replaceState(null, "", workspaceUrl({ pathname: location.pathname, search: location.search, hash: "" }));
      return { tool: undefined, normalized: true };
    }
    return { tool: undefined, normalized: false };
  })();
  let tool = $state.raw<ToolView | undefined>(initial.tool);
  let query = $state.raw<ToolQuery>(initial.tool ? parseToolQuery(location.search) : {});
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

  /** Opens a Tool view in the same browser tab, recording the workspace URL (including its Session hash) in history. */
  function open(name: ToolView, path = toolPath(name)) {
    if (tool === name && location.pathname + location.search === path) return;
    if (!tool) {
      const source = workspaceUrl(location);
      saveLastWorkspaceUrl(source);
      history.pushState(toolHistoryState(source), "", path);
    } else {
      const source = toolSourceOf(history.state);
      history.pushState(source ? toolHistoryState(source) : null, "", path);
    }
    tool = name;
    query = queryOf(path);
    app.ui.drawer = false;
  }

  /** Replaces the current Tool view URL query (Side / path) without adding a history entry; Back still leaves the Tool view. */
  function replaceQuery(name: ToolView, next?: Record<string, string | undefined>) {
    if (tool !== name) return;
    const path = toolUrl(name, next);
    history.replaceState(history.state, "", path);
    query = queryOf(path);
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
    saveLastWorkspaceUrl(fallback);
    syncWorkspace();
  }

  $effect(() => {
    const onPop = () => {
      const route = routeFromPath(location.pathname);
      if (route.kind === "tool") {
        tool = route.tool;
        query = parseToolQuery(location.search);
        return;
      }
      if (route.kind === "unknown-tool") {
        fallbackUnknownTool();
        tool = undefined;
        query = {};
        rememberWorkspace();
        syncWorkspace();
        return;
      }
      tool = undefined;
      query = {};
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
    open,
    replaceQuery,
    close,
    rememberWorkspace,
  };
}
