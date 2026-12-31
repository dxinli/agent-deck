// One mapping of the daemon's settings to the app's derived settings, for both settings.get (connect, reconnect) and settings_changed.
import { isCliName, type ClaudeAccountInfo, type CliName, type Settings, type SettingsResult } from "@agent-deck/protocol";
import { setApp } from "./app-icon.ts";
import { setLabels } from "./labels.ts";
import { setCommitGenerator } from "./commit-generator.ts";
import { customEditor, type EditorInfo } from "./open-external-menu.ts";

export type SettingsChangedMessage = { settings: Settings; claudeAccounts?: ClaudeAccountInfo[] };

export type SettingsView = {
  /** Settings projects.overrides: Project overrides by Side id, then cwd. */
  projectOverrides?: Settings["projects"]["overrides"];
  /** sessions.defaultCli: the CLI a new TUI Session starts with when its Project sets no `cli` override. */
  defaultCli: CliName;
  ignoreSubmodules: boolean;
  perfMonitor: boolean;
  claudeAccount: string;
  claudeAccounts: ClaudeAccountInfo[];
  desktop: boolean;
  desktopForcedOff: boolean;
  claudeEnvToken: boolean;
  projectPatch: boolean;
  keepAwakeSupported?: boolean;
  computerAwake?: { on: boolean; supported: boolean };
  detectedEditors?: EditorInfo[];
  appEditors?: EditorInfo[];
};

type Facts = Pick<SettingsView, "desktopForcedOff" | "claudeEnvToken" | "projectPatch" | "keepAwakeSupported" | "detectedEditors">;
const NO_FACTS: Facts = { desktopForcedOff: false, claudeEnvToken: false, projectPatch: false };

function project(s: Settings, accounts: ClaudeAccountInfo[] | undefined, f: Facts): SettingsView {
  return {
    projectOverrides: s.projects?.overrides,
    defaultCli: isCliName(s.sessions?.defaultCli) ? s.sessions.defaultCli : "claude",
    ignoreSubmodules: s.git?.ignoreSubmodules === true,
    perfMonitor: s.performance?.monitor === true,
    claudeAccount: s.claude?.account ?? "",
    claudeAccounts: accounts ?? [],
    desktop: s.notifications?.desktop === true,
    desktopForcedOff: f.desktopForcedOff,
    claudeEnvToken: f.claudeEnvToken,
    projectPatch: f.projectPatch,
    keepAwakeSupported: f.keepAwakeSupported,
    detectedEditors: f.detectedEditors,
    computerAwake: s.power && f.keepAwakeSupported !== undefined ? { on: s.power.keepAwake, supported: f.keepAwakeSupported } : undefined,
    appEditors: f.detectedEditors && [...f.detectedEditors, ...customEditor(s.editor)],
  };
}

export function fromSettingsGet(r: SettingsResult): SettingsView {
  const d = r.daemon;
  return project(r.settings, r.claudeAccounts, {
    desktopForcedOff: !!d?.desktopForcedOff,
    claudeEnvToken: !!d?.claudeEnvToken,
    projectPatch: r.projectPatch === true,
    keepAwakeSupported: d?.keepAwake?.supported,
    detectedEditors: d?.editors?.filter((e) => e.id !== "custom"),
  });
}

export function applySettingsChanged(prev: SettingsView | undefined, m: SettingsChangedMessage): SettingsView {
  return project(m.settings, m.claudeAccounts, prev ?? NO_FACTS);
}

/** Applies `settings_changed` to this Hub's settings view; a Side's own change (stamped with its source `side`, ADR-0046) never edits it. */
export function applyHubSettingsChanged(prev: SettingsView | undefined, m: SettingsChangedMessage & { side?: string }): SettingsView | undefined {
  return m.side ? prev : applySettingsChanged(prev, m);
}

export function publishSettings(s: Settings, _source: "get" | "changed") {
  setLabels(s.labels);
  setCommitGenerator(s);
  setApp(s.app);
}
