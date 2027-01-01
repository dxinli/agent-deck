// Pure data of the Settings dialog: the daemon-side sections (SECTIONS) and the overridden-row set. Copied from settings-dialog.tsx (never import a .tsx).
import { CLI_NAMES, DEFAULT_PULL_REQUEST_TEMPLATE, PULL_REQUEST_TEMPLATE_MAX, WORKFLOW_CLI_ACTIONS, WORKFLOW_CLI_FIELDS, WORKFLOW_CLI_FIELD_LIST, type ProjectOverrides, type Settings, type SettingsPatch, type SettingsResult } from "@agent-deck/protocol";
import type { Key } from "@web/i18n.ts";

export type Category = "App" | "Sessions" | "Integrations" | "System";
export type Group = { id: string; title: string; category: Category };

export type Row = { sec: keyof Settings; key: string } & ({ kind: "switch" } | { kind: "number"; min: number; max: number } | { kind: "list" } | { kind: "text"; placeholder?: string; max?: number } | { kind: "line"; placeholder?: string } | { kind: "select"; options: { value: string; label?: Key }[]; parse?: (v: string) => unknown });
/** One titled block of daemon rows; `advanced` rows go in the collapsed Advanced block at its end. */
export type DaemonSection = { id: string; title: Key; intro?: Key; rows: Row[]; advanced?: Row[] };

/** This browser's Web Push switch (App owns the subscription: it needs the daemon connection). */
export type PushUi = { on: boolean; supported: boolean; busy: boolean; error?: string; toggle: () => void };

/** The Settings save the sections call. `quiet`: a refusal throws and is not shown in the dialog banner. */
export type Save = (patch: SettingsPatch, field?: string, rethrow?: boolean, quiet?: boolean) => Promise<void>;
export type Daemon = SettingsResult["daemon"];

export const SECTIONS = {
  launcher: {
    id: "launcher",
    title: "settings.section.launcher",
    intro: "settings.launcher.intro",
    rows: [
      { sec: "launcher", key: "port", kind: "number", min: 1, max: 65535 },
      { sec: "launcher", key: "roots", kind: "list" },
      { sec: "launcher", key: "open", kind: "switch" },
      { sec: "launcher", key: "tailscale", kind: "switch" },
      { sec: "launcher", key: "lan", kind: "switch" },
      { sec: "launcher", key: "updateCheck", kind: "switch" },
      { sec: "launcher", key: "osNotify", kind: "switch" },
    ],
  },
  repositories: {
    id: "git",
    title: "settings.section.git",
    intro: "settings.git.intro",
    rows: [{ sec: "git", key: "autoRepositoryDetection", kind: "select", options: ["true", "false", "subFolders", "openEditors"].map((value) => ({ value })), parse: (v) => (v === "true" ? true : v === "false" ? false : v) }],
    advanced: [
      { sec: "git", key: "repositoryScanIgnoredFolders", kind: "list" },
      { sec: "git", key: "scanRepositories", kind: "list" },
      { sec: "git", key: "ignoredRepositories", kind: "list" },
      { sec: "git", key: "detectSubmodules", kind: "switch" },
      { sec: "git", key: "ignoreSubmodules", kind: "switch" },
    ],
  },
  commitMessage: {
    id: "commitMessage",
    title: "settings.section.commitMessage",
    rows: [
      { sec: "git", key: "commitMessageFormat", kind: "select", options: [{ value: "off", label: "settings.git.format.off" }, { value: "conventional", label: "settings.git.format.conventional" }] },
      { sec: "git", key: "commitMessageModel", kind: "line", placeholder: "haiku" },
      { sec: "git", key: "commitMessageInstruction", kind: "text" },
    ],
  },
  pullRequest: {
    id: "pullRequest",
    title: "settings.section.pullRequest",
    rows: [{ sec: "git", key: "pullRequestTemplate", kind: "text", placeholder: DEFAULT_PULL_REQUEST_TEMPLATE, max: PULL_REQUEST_TEMPLATE_MAX }],
  },
  history: {
    id: "history",
    title: "settings.section.history",
    rows: [
      { sec: "history", key: "enabled", kind: "switch" },
      { sec: "history", key: "exclude", kind: "list" },
    ],
  },
  performance: { id: "performance", title: "settings.section.performance", rows: [{ sec: "performance", key: "monitor", kind: "switch" }] },
  sessions: {
    id: "sessions",
    title: "settings.section.sessions",
    intro: "settings.sessions.intro",
    rows: [{ sec: "sessions", key: "defaultCli", kind: "select", options: CLI_NAMES.map((value) => ({ value, label: `tui.cli.${value}` as Key })) }],
  },
  workflow: {
    id: "workflow",
    title: "settings.section.workflow",
    intro: "settings.workflow.intro",
    rows: WORKFLOW_CLI_ACTIONS.map((action) => {
      const key = WORKFLOW_CLI_FIELDS[action];
      return { sec: "workflow" as const, key, kind: "select" as const, options: CLI_NAMES.map((value) => ({ value, label: `tui.cli.${value}` as Key })) };
    }),
  },
} satisfies Record<string, DaemonSection>;

/** The global rows (`section.key`) the Project overrides; a string is overridden when it is not empty, as the daemon reads it. */
export function overriddenRows(o: ProjectOverrides): Set<string> {
  const rows = new Set<string>();
  if (o.history?.enabled !== undefined) rows.add("history.enabled");
  if (o.commitMessage?.model) rows.add("git.commitMessageModel");
  if (o.commitMessage?.format) rows.add("git.commitMessageFormat");
  if (o.cli !== undefined) rows.add("sessions.defaultCli");
  for (const field of WORKFLOW_CLI_FIELD_LIST) if (o.workflow?.[field]) rows.add(`workflow.${field}`);
  return rows;
}