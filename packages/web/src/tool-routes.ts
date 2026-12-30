// Top-level Tool view routes (ADR-0042): the app renders one unified whole-page Tool view at `/tools`, else the workspace.
// Legacy single-tool paths redirect to `/tools` and carry a region trigger (`region` + optional project target) that the
// route slice exposes for the region containers (Filesystem / Terminal dock / Databases panel).
// Plain TypeScript: pathname parsing, redirect mapping, history source records and the last workspace URL fallback; no DOM except guarded localStorage.
import { isLegacyMachineRef } from "./pane-ref.ts";

export const TOOL_PATH = "/tools";
export const TOOL_VIEW = "tools" as const;
export type ToolView = typeof TOOL_VIEW;

export const TOOL_REGIONS = ["filesystem", "terminal", "databases"] as const;
export type ToolRegion = (typeof TOOL_REGIONS)[number];

/** Old single-tool paths: each redirects to `/tools` and triggers its region. */
export const LEGACY_TOOL_PATHS: Record<string, ToolRegion> = {
  "/tools/filesystem": "filesystem",
  "/tools/home-terminal": "terminal",
  "/tools/databases": "databases",
};

/** The Side, file path and Databases project target query parameters of a Tool view URL (`?side=...&path=...&project=...`). */
export type ToolQuery = { side?: string; path?: string; project?: string };

/** Navigation intent for opening the Tool view: the query plus a region to trigger (not encoded in the URL). */
export type ToolOpen = ToolQuery & { region?: ToolRegion };

/** A one-shot region trigger carried by the route slice after a legacy redirect or deep link; `seq` bumps on every trigger. */
export type ToolTrigger = { region: ToolRegion; project?: string; seq: number };

export const toolPath = (): string => TOOL_PATH;

/** The canonical `/tools` URL with optional query parameters. */
export function toolUrl(query?: ToolQuery): string {
  if (!query) return TOOL_PATH;
  const params = new URLSearchParams();
  for (const key of ["side", "path", "project"] as const) {
    const value = query[key];
    if (value !== undefined && value !== "") params.set(key, value);
  }
  const q = params.toString();
  return q ? `${TOOL_PATH}?${q}` : TOOL_PATH;
}

export function parseToolQuery(search: string): ToolQuery {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const side = params.get("side")?.trim();
  const path = params.get("path");
  const project = params.get("project")?.trim() || params.get("projectCwd")?.trim();
  return { ...(side ? { side } : {}), ...(path ? { path } : {}), ...(project ? { project } : {}) };
}

const normPath = (pathname: string): string => {
  const p = pathname.trim().split(/[?#]/, 1)[0] || "/";
  const trimmed = p.length > 1 ? p.replace(/\/+$/, "") : p;
  return trimmed || "/";
};

/** The region a legacy single-tool pathname redirects to; undefined for `/tools`, unknown paths and non-tool paths. */
export function legacyRegionFromPath(pathname: string): ToolRegion | undefined {
  return LEGACY_TOOL_PATHS[normPath(pathname)];
}

/** Canonical `/tools` redirect of a legacy Tool view path, keeping the Side, path and project target query. */
export function legacyToolRedirect(pathname: string, search = ""): { region: ToolRegion; url: string; query: ToolQuery } | undefined {
  const region = legacyRegionFromPath(pathname);
  if (!region) return undefined;
  const query = parseToolQuery(search);
  return { region, url: toolUrl(query), query };
}

/** True for the `/tools` namespace, including unknown tool paths that fall back to the workspace. */
export function isToolPath(pathname: string): boolean {
  const p = normPath(pathname);
  return p === TOOL_PATH || p.startsWith(`${TOOL_PATH}/`);
}

export type Route =
  | { kind: "workspace" }
  | { kind: "tool" }
  | { kind: "legacy-tool"; region: ToolRegion }
  | { kind: "unknown-tool" };

/** The top-level route of a pathname: canonical `/tools`, a legacy redirect, the workspace, or an unknown `/tools/*` fallback. */
export function routeFromPath(pathname: string): Route {
  const p = normPath(pathname);
  if (p === TOOL_PATH) return { kind: "tool" };
  const region = legacyRegionFromPath(p);
  if (region) return { kind: "legacy-tool", region };
  return isToolPath(p) ? { kind: "unknown-tool" } : { kind: "workspace" };
}

/** The region trigger of a Tool view navigation: the explicit / legacy region, else a project target opens Databases. */
export function toolTrigger(region: ToolRegion | undefined, query: ToolQuery, seq: number): ToolTrigger | undefined {
  const r = region ?? (query.project ? "databases" : undefined);
  return r ? { region: r, ...(query.project ? { project: query.project } : {}), seq } : undefined;
}

const SOURCE_KEY = "agentDeckToolSource";
export type ToolHistoryState = { [SOURCE_KEY]: string };

/** The history state recorded on a Tool view pushed from the workspace: `sourceUrl` includes the Session hash. */
export const toolHistoryState = (sourceUrl: string): ToolHistoryState => ({ [SOURCE_KEY]: sourceUrl });

/** The workspace URL behind a Tool view history entry; undefined for a direct open or junk. */
export function toolSourceOf(state: unknown): string | undefined {
  if (!state || typeof state !== "object") return undefined;
  const source = (state as Record<string, unknown>)[SOURCE_KEY];
  return typeof source === "string" && isWorkspaceUrl(source) ? source : undefined;
}

/** A same-origin relative workspace URL (not under `/tools`). */
export function isWorkspaceUrl(url: string): boolean {
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  const path = url.split(/[?#]/, 1)[0] || "/";
  return !isToolPath(path);
}

export const LAST_WORKSPACE_KEY = "agent-deck.lastWorkspaceUrl";

/** The most recent workspace URL (with its Session hash) of this browser, if one was stored. */
export function loadLastWorkspaceUrl(): string | undefined {
  try {
    const v = localStorage.getItem(LAST_WORKSPACE_KEY);
    return v && isWorkspaceUrl(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function saveLastWorkspaceUrl(url: string) {
  if (!isWorkspaceUrl(url)) return;
  try {
    localStorage.setItem(LAST_WORKSPACE_KEY, url);
  } catch {
    // Storage blocked: the fallback lasts for this page only.
  }
}

/** The workspace URL of a Location-like object. */
export const workspaceUrl = (location: { pathname: string; search?: string; hash?: string }): string =>
  (location.pathname || "/") + (location.search ?? "") + (location.hash ?? "");

/** The workspace URL to return to when a Tool view was opened directly: the stored URL if valid, else the empty workspace. */
export const fallbackWorkspaceUrl = (stored?: string): string => (stored && isWorkspaceUrl(stored) ? stored : "/");

/** Unknown `/tools/*` fallback: keep an explicit Session hash, else use the stored workspace URL or the empty workspace. */
export function unknownToolFallbackUrl(location: { search: string; hash: string }, stored?: string): string {
  return location.hash ? `/${location.search}${location.hash}` : fallbackWorkspaceUrl(stored);
}

/** The decoded fragment of a hash (`#foo` -> `foo`); undefined for no hash or malformed percent-encoding. */
function decodeHash(hash: string): string | undefined {
  if (!hash || !hash.startsWith("#")) return undefined;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return undefined;
  }
}

/** The removed standalone Databases tab hash (`#databases`), cleaned when old links load in the workspace. */
export function isLegacyDatabasesHash(hash: string): boolean {
  return decodeHash(hash) === "databases";
}

/** The removed Filesystem / HOME Terminal pages and standalone `file:@<side>:<path>` tab hashes. */
export function isLegacyMachineHash(hash: string): boolean {
  const decoded = decodeHash(hash);
  return decoded !== undefined && isLegacyMachineRef(decoded);
}
