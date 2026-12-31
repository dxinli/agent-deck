// Project overrides in the web app: lookup, whole-map writes and the draft defaults. The daemon applies the
// Permission mode, Claude account, inline task model and local history itself; the new-session tab reads Engine, model and effort here.
import { LOCAL_SIDE, WORKFLOW_ACTIONS, isCliName, workflowCliFieldOf, type CliName, type ProjectOverrides, type Settings, type SettingsResult, type WorkflowActionId, type Worktree } from "@agent-deck/protocol";
import type { Request } from "./client.ts";
import { projectOf } from "./sessions.ts";

export type OverrideMap = Settings["projects"]["overrides"];

const own = <T>(rec: Record<string, T> | undefined, key: string): T | undefined => (rec && Object.hasOwn(rec, key) ? rec[key] : undefined);

/** Side id of a folder: `local` unless it lives on a Side. */
export const sideOfCwd = (cwdSides: Record<string, string>, cwd: string) => own(cwdSides, cwd) ?? LOCAL_SIDE;

/** The Project entry that applies to `cwd` (its own, else its Project's when it is a Worktree; same order as the daemon) with the folder that holds it. */
function entryOf(all: OverrideMap | undefined, cwdSides: Record<string, string>, cwd: string | undefined, worktrees: Record<string, Worktree[]> = {}): { cwd: string; overrides: ProjectOverrides } | undefined {
  if (!cwd) return undefined;
  const at = (c: string) => {
    const overrides = own(own(all, sideOfCwd(cwdSides, c)), c);
    return overrides && { cwd: c, overrides };
  };
  return at(cwd) ?? at(projectOf(cwd, worktrees));
}

/** The overrides that apply to `cwd`: its own entry, else the entry of its Project when it is a Worktree (same order as the daemon). */
export const overridesOf = (all: OverrideMap | undefined, cwdSides: Record<string, string>, cwd: string | undefined, worktrees: Record<string, Worktree[]> = {}): ProjectOverrides => entryOf(all, cwdSides, cwd, worktrees)?.overrides ?? {};

/** What the account of a Session depends on: the Claude account setting, the saved token accounts and the Project overrides. */
export type AccountView = { overrides: OverrideMap | undefined; cwdSides: Record<string, string>; worktrees?: Record<string, Worktree[]>; account: string; accounts: { id: string }[] };

/**
 * The Claude account a Session in `cwd` runs on (GH-900), by the daemon's rule: the key is the setting value (`""` Default, `"cli"`, a token
 * account id; an unknown id counts as `""`), no Default/CLI merging. A Side Session keeps the Hub's account. `project` is the folder whose entry sets
 * the account, only when an override does.
 */
export function accountScopeOf(v: AccountView, cwd: string | undefined): { key: string; project?: string } {
  const key = (a: string) => (a === "" || a === "cli" || v.accounts.some((x) => x.id === a) ? a : "");
  const entry = cwd && sideOfCwd(v.cwdSides, cwd) === LOCAL_SIDE ? entryOf(v.overrides, v.cwdSides, cwd, v.worktrees) : undefined;
  return entry?.overrides.account === undefined ? { key: key(v.account) } : { key: key(entry.overrides.account), project: entry.cwd };
}

export const accountKeyOf = (v: AccountView, cwd: string | undefined) => accountScopeOf(v, cwd).key;

/** What the default CLI of a new Session in `cwd` depends on: the global default and the Project overrides. */
export type CliView = { projectOverrides?: OverrideMap; defaultCli?: CliName };

/** The CLI a new TUI Session in `cwd` starts with, by the daemon's rule: its Project `cli` override on the local Side, else the global default, else Claude. */
export function defaultCliOf(v: CliView, cwdSides: Record<string, string>, cwd: string | undefined, worktrees: Record<string, Worktree[]> = {}): CliName {
  const entry = cwd && sideOfCwd(cwdSides, cwd) === LOCAL_SIDE ? entryOf(v.projectOverrides, cwdSides, cwd, worktrees) : undefined;
  const own = entry?.overrides.cli;
  return isCliName(own) ? own : isCliName(v.defaultCli) ? v.defaultCli : "claude";
}

/** What the CLI of a Workflow action in `cwd` depends on: the global per-action defaults and the Project overrides. */
export type WorkflowCliView = { projectOverrides?: OverrideMap; workflow?: Settings["workflow"] };

/**
 * The CLI of one Workflow action in `cwd`, by the daemon's rule: the Project's per-action override on the local Side,
 * else the global `workflow` setting, else the action's default. `grill-with-docs` is fixed Claude and `to-spec`
 * follows its Session; both ignore overrides.
 */
export function workflowActionCliOf(v: WorkflowCliView, action: WorkflowActionId, cwdSides: Record<string, string>, cwd: string | undefined, worktrees: Record<string, Worktree[]> = {}): CliName | "session" {
  if (action === "to-spec") return "session";
  if (action === "grill-with-docs") return "claude";
  const field = workflowCliFieldOf(action);
  if (!field) return WORKFLOW_ACTIONS[action].cli;
  const entry = cwd && sideOfCwd(cwdSides, cwd) === LOCAL_SIDE ? entryOf(v.projectOverrides, cwdSides, cwd, worktrees) : undefined;
  const own = entry?.overrides.workflow?.[field];
  if (isCliName(own)) return own;
  const global = v.workflow?.[field];
  if (isCliName(global)) return global;
  return WORKFLOW_ACTIONS[action].cli as CliName;
}

/** The field value `undefined` unsets it. Returns the whole next map (a patch replaces the map), empty groups, Projects and Sides pruned. */
export function setOverride(all: OverrideMap | undefined, side: string, cwd: string, change: { [K in keyof ProjectOverrides]?: ProjectOverrides[K] | undefined }): OverrideMap {
  const prev = own(own(all, side), cwd) ?? {};
  const next: Record<string, unknown> = { ...prev };
  for (const [key, value] of Object.entries(change)) {
    if (value !== null && typeof value === "object") {
      const group = Object.fromEntries(Object.entries({ ...(prev as Record<string, Record<string, unknown>>)[key], ...value }).filter(([, v]) => v !== undefined));
      if (Object.keys(group).length) next[key] = group;
      else delete next[key];
    } else if (value === undefined) delete next[key];
    else next[key] = value;
  }
  const sides = Object.fromEntries(Object.entries(all ?? {}).map(([s, projects]) => [s, { ...projects }]));
  const projects = sides[side] ?? (sides[side] = {});
  if (Object.keys(next).length) projects[cwd] = next as ProjectOverrides;
  else delete projects[cwd];
  if (!Object.keys(projects).length) delete sides[side];
  return sides;
}

/**
 * The request that saves `change` of one Project (GH-903). `projectPatch` (the daemon advertises it): only this Project's entry, so another
 * browser's save of a different Project is never undone; an older daemon only takes the whole map.
 */
export function overridesRequest(all: OverrideMap | undefined, side: string, cwd: string, change: Parameters<typeof setOverride>[3], projectPatch: boolean | undefined): Request {
  const overrides = setOverride(all, side, cwd, change);
  if (!projectPatch) return { type: "settings.set", patch: { projects: { overrides } } };
  return { type: "settings.project", side, cwd, overrides: own(overrides[side], cwd) ?? null };
}

/** The origin (scheme, host, port) a Jira token belongs to; "" for no URL or one that is not a URL. */
export function jiraOriginOf(url: string): string {
  try {
    return url ? new URL(url).origin : "";
  } catch {
    return "";
  }
}

/** The Jira connection of a Project: each field its entry sets (an empty string is no value) over the global one, as the Hub resolves it. `cwd` is the Project's own folder. */
export function jiraOf(all: OverrideMap | undefined, side: string, cwd: string, global: Settings["jira"]): Settings["jira"] {
  const o = own(own(all, side), cwd)?.jira;
  return { ...global, ...(o?.url && { url: o.url }), ...(o?.email && { email: o.email }), ...(o?.jql && { jql: o.jql }), ...(o?.template && { template: o.template }) };
}

/** A token is saved for the origin of `url`. An older daemon reports only its one global token. */
export const jiraTokenFor = (r: Pick<SettingsResult, "jiraToken" | "jiraTokens">, url: string) => (r.jiraTokens ? r.jiraTokens.includes(jiraOriginOf(url)) : !!r.jiraToken);
