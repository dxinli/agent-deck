// Top-level Tool view routes (ADR-0040): the app renders a whole-page Tool view for `/tools/<tool>`, else the workspace.
// Plain TypeScript: pathname parsing, history source records and the last workspace URL fallback; no DOM except guarded localStorage.
import { isLegacyMachineRef } from "./pane-ref.ts";
export const TOOL_VIEWS = ["filesystem", "home-terminal", "databases"] as const;
export type ToolView = (typeof TOOL_VIEWS)[number];

export const TOOL_PATHS: Record<ToolView, string> = {
  filesystem: "/tools/filesystem",
  "home-terminal": "/tools/home-terminal",
  databases: "/tools/databases",
};

export const toolPath = (tool: ToolView): string => TOOL_PATHS[tool];

/** A Tool view URL, with optional query parameters for pages that carry a Side / path. */
export function toolUrl(tool: ToolView, query?: Record<string, string | undefined>): string {
  const base = toolPath(tool);
  if (!query) return base;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, value);
  const q = params.toString();
  return q ? `${base}?${q}` : base;
}

/** The Side and path query parameters of a Tool view URL (`?side=...&path=...`); absent or empty keys drop. */
export type ToolQuery = { side?: string; path?: string };

export function parseToolQuery(search: string): ToolQuery {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const side = params.get("side")?.trim();
  const path = params.get("path");
  return { ...(side ? { side } : {}), ...(path ? { path } : {}) };
}

const normPath = (pathname: string): string => {
  const p = pathname.trim().split(/[?#]/, 1)[0] || "/";
  const trimmed = p.length > 1 ? p.replace(/\/+$/, "") : p;
  return trimmed || "/";
};

/** The Tool view of a pathname; undefined for workspace paths and unknown `/tools/*` paths. */
export function toolFromPath(pathname: string): ToolView | undefined {
  const p = normPath(pathname);
  return TOOL_VIEWS.find((tool) => TOOL_PATHS[tool] === p);
}

/** True for the `/tools` namespace, including unknown tool paths that fall back to the workspace. */
export function isToolPath(pathname: string): boolean {
  const p = normPath(pathname);
  return p === "/tools" || p.startsWith("/tools/");
}

export type Route = { kind: "workspace" } | { kind: "tool"; tool: ToolView } | { kind: "unknown-tool" };

/** The top-level route of a pathname: a known Tool view, the workspace, or an unknown `/tools/*` path to normalize to workspace. */
export function routeFromPath(pathname: string): Route {
  const tool = toolFromPath(pathname);
  if (tool) return { kind: "tool", tool };
  return isToolPath(pathname) ? { kind: "unknown-tool" } : { kind: "workspace" };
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
