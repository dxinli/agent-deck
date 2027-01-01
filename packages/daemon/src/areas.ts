// The areas of one connection (CONTEXT.md "Area"): each owns the handlers of a set of client message types.
// A type set is a template-literal `Extract`, so a new type in wire.ts is a typecheck error until its area handles it.
import { createGitArea } from "./area-git.ts";
import { createWorktreeArea } from "./area-worktree.ts";
import { createSettingsArea } from "./area-settings.ts";
import { createFilesArea } from "./area-files.ts";
import { createTerminalArea } from "./area-terminal.ts";
import { createTuiArea } from "./area-tui.ts";
import { createConfigArea } from "./area-config.ts";
import { createSessionsArea } from "./area-sessions.ts";
import { createProjectArea } from "./area-project.ts";
import { createWorkArea, type WorkTypes } from "./area-work.ts";
import { createDaemonArea } from "./area-daemon.ts";
import { createMachineArea } from "./area-machine.ts";
import { createDatabasesArea, type DatabasesTypes } from "./area-databases.ts";
import { createProviderArea } from "./area-provider.ts";
import type { DaemonContext } from "./daemon-context.ts";
import { createDispatch, type ClientType, type Connection, type DispatchedType, type Handlers } from "./dispatch.ts";

export type GitTypes = Extract<ClientType, `git.${string}`>;
export type DaemonTypes = Extract<ClientType, `daemon.${string}`>;
export type WorktreeTypes = Extract<ClientType, `worktree.${string}`>;
export type FilesTypes = Exclude<Extract<ClientType, `fs.${string}`>, "fs.upload"> | Extract<ClientType, `history.${string}` | "media.read">;
export type TerminalTypes = Extract<ClientType, `terminal.${string}`>;
export type MachineTypes = Extract<ClientType, `machine.${string}`>;
export type { DatabasesTypes };
export type TuiTypes = Extract<ClientType, `tui.${string}`>;
export type ConfigTypes = Extract<ClientType, `mcp.${string}` | `plugins.${string}` | `marketplace.${string}` | `skills.${string}`>;
export type ProjectTypes = "project.create" | "project.clone" | "project.cloneCancel";
export type ProviderTypes = Extract<ClientType, `provider.${string}`>;
export type SettingsTypes = "settings.get" | "settings.set" | "settings.project" | "launcher.shortcut" | Extract<ClientType, `jira.${string}` | `claude.account.${string}` | `codex.account.${string}` | `perf.${string}` | `push.${string}` | `addons.${string}` | `update.${string}`>;

/** The sessions, the remainder of the dispatched types: every new type has exactly one home. */
export type SessionsTypes = Exclude<DispatchedType, ProjectTypes | ProviderTypes | SettingsTypes | DaemonTypes | GitTypes | WorktreeTypes | FilesTypes | TerminalTypes | TuiTypes | ConfigTypes | WorkTypes | MachineTypes | DatabasesTypes>;

/** The areas of one connection and the one dispatch over them. */
export function connectAreas(ctx: DaemonContext, conn: Connection) {
  const settings = createSettingsArea(ctx, conn);
  const daemon = createDaemonArea(ctx);
  const git = createGitArea(ctx);
  const worktree = createWorktreeArea(ctx);
  const files = createFilesArea(ctx, conn);
  const terminal = createTerminalArea(ctx, conn);
  const tui = createTuiArea(ctx, conn);
  const config = createConfigArea(ctx, conn);
  const project = createProjectArea(ctx, conn);
  const work = createWorkArea(ctx);
  const machine = createMachineArea(ctx, conn);
  const databases = createDatabasesArea(ctx, conn);
  const provider = createProviderArea(ctx);
  const sessions = createSessionsArea(ctx, conn);
  // Every dispatched type has a handler: a missing key is a typecheck error.
  ({ ...settings.handlers, ...daemon.handlers, ...git.handlers, ...worktree.handlers, ...files.handlers, ...terminal.handlers, ...tui.handlers, ...config.handlers, ...project.handlers, ...work.handlers, ...machine.handlers, ...databases.handlers, ...provider.handlers, ...sessions.handlers }) satisfies Handlers<DispatchedType>;
  return createDispatch([settings, daemon, git, worktree, files, terminal, tui, config, project, work, machine, databases, provider, sessions]);
}
export type { Handlers };
