<script lang="ts">
  // The `overlays` part 3: the open-path dialogs, Open project, the config dialogs (MCP, addons, plugins, settings) and addon command frames.
  import type { FsListResult, SideCheck, SideSetup, SshAddResult } from "@claude-ui/protocol";
  import { projectOf } from "@web/sessions.ts";
  import { projectName } from "@web/tabs.ts";
  import { pushSupported } from "@web/push.ts";
  import { sideOfCwd as sideOfCwdOf } from "@web/project-settings.ts";
  import DialogFallback from "@/components/app/lazy-dialog-dialog-fallback.svelte";
  import OnFirstOpen from "@/components/app/lazy-dialog.svelte";
  import { useApp } from "./app-context.ts";
  import ShellAddonCommands from "./shell-addon-commands.svelte";

  const app = useApp();
  const act = app.actions;
  const pt = app.paneTab;
  const cmds = app.cmds;
  const request = <T,>(m: Parameters<NonNullable<typeof app.conn.client>["request"]>[0]) => app.conn.client!.request(m) as Promise<T>;
  const proj = $derived(app.send.project);
  const root = $derived(proj ? projectOf(proj, app.conn.worktrees) : undefined);
</script>

<OnFirstOpen
  open={pt.pathDialog !== undefined || pt.outsideAsk !== undefined || pt.folderAsk !== undefined}
  load={() => import("@/files/open-path-dialogs.svelte")}
  props={{
    pathDialog: pt.pathDialog,
    onPathChange: (v: { value: string; error?: string } | undefined) => (pt.pathDialog = v),
    onSubmitPath: pt.submitPath,
    outsideOpen: pt.outsideAsk !== undefined,
    outsidePath: pt.lastOutsideAsk?.path ?? "",
    onOutside: (ok: boolean) => (pt.outsideAsk?.done(ok), (pt.outsideAsk = undefined)),
    folderOpen: pt.folderAsk !== undefined,
    folderPath: pt.lastFolderAsk ?? "",
    onFolderYes: () => {
      const p = pt.folderAsk!;
      pt.folderAsk = undefined;
      act.openProject(p).catch((e: Error) => app.ui.setToast(e.message));
    },
    onFolderNo: () => (pt.folderAsk = undefined),
  }}
>
  {#snippet fallback()}{/snippet}
</OnFirstOpen>

<OnFirstOpen
  open={!!act.openingProject}
  load={() => import("@/git/open-project.svelte")}
  props={{
    open: !!act.openingProject,
    mode: act.openingProject || "open",
    onOpenChange: (o: boolean) => o || (act.openingProject = false),
    onCreate: act.createProject,
    onClone: act.cloneRepo,
    onCancelClone: ({ parent, id, side }: { parent: string; id: string; side?: string }) => app.conn.request({ type: "project.cloneCancel", path: parent, id, ...(side && { side }) }),
    list: async (path?: string, side?: string) => (await app.conn.request<FsListResult>({ type: "fs.list", ...(path && { path }), ...(side && { side }) })).entries,
    onPick: act.openProject,
    recent: app.conn.recentProjects,
    sides: app.conn.sides,
    ssh: !!app.conn.ssh,
    onAddSshHost: async (command: string) => {
      const r = await app.conn.request<SshAddResult>({ type: "ssh.add", command });
      await app.conn.refreshList();
      return r.side;
    },
    onStartSide: (side: string, setup?: SideSetup) => app.conn.request({ type: "side.start", side, ...(setup && { setup }) }),
    onCheckSide: (side: string) => app.conn.request<SideCheck>({ type: "side.check", side }),
    onUpdateRemote: (side: string) => app.conn.request({ type: "side.updateRemote", side }),
    sideOf: app.conn.sideOf.sideOf,
  }}
/>
{#if cmds.mcp}
  <OnFirstOpen
    open={cmds.mcp.open}
    load={() => import("@/composer/mcp-dialog.svelte")}
    props={{
      open: cmds.mcp.open,
      cwd: cmds.mcp.cwd,
      changed: app.conn.configChanged[cmds.mcp.cwd],
      request,
      onClose: () => (cmds.mcp = { ...cmds.mcp!, open: false }),
    }}
  />
{/if}
{#if cmds.skillsDialog}
  <OnFirstOpen
    open={cmds.skillsDialog.open}
    load={() => import("@/composer/skills-dialog.svelte")}
    props={{
      open: cmds.skillsDialog.open,
      cwd: cmds.skillsDialog.cwd,
      changed: app.conn.configChanged[cmds.skillsDialog.cwd],
      request,
      onClose: () => (cmds.skillsDialog = { ...cmds.skillsDialog!, open: false }),
    }}
  />
{/if}
<ShellAddonCommands />
<OnFirstOpen
  open={cmds.addonsOpen}
  load={() => import("@/transcript/addons-dialog.svelte")}
  props={{
    open: cmds.addonsOpen,
    changed: app.addons.addonsRev,
    log: app.addons.addonLog.log,
    onClearLog: (name: string) => app.addons.addonLog.change({ drop: name }),
    request,
    onClose: () => (cmds.addonsOpen = false),
  }}
/>
{#if cmds.plugins}
  <OnFirstOpen
    open={cmds.plugins.open}
    load={() => import("@/composer/plugins-dialog.svelte")}
    props={{
      open: cmds.plugins.open,
      cwd: cmds.plugins.cwd,
      changed: app.conn.configChanged[cmds.plugins.cwd],
      request,
      onClose: () => (cmds.plugins = { ...cmds.plugins!, open: false }),
    }}
  />
{/if}
{#snippet settingsFallback()}<DialogFallback size="settings" />{/snippet}
<OnFirstOpen
  open={cmds.settingsOpen}
  fallback={settingsFallback}
  load={() => import("@/chrome/settings-dialog.svelte")}
  props={{
    open: cmds.settingsOpen,
    onLogin: () => ((cmds.settingsOpen = false), app.term.openLogin()),
    onCodexLogin: () => ((cmds.settingsOpen = false), app.term.runInTerminal("codex login")),
    onProjectSettings: root ? () => ((cmds.settingsOpen = false), (act.projectSettings = { open: true, cwd: root })) : undefined,
    project: root ? { cwd: root, name: projectName(root), side: sideOfCwdOf(app.conn.cwdSides, root) } : undefined,
    cliCapabilities: app.conn.cliCapabilities,
    update: app.conn.update,
    onCheckUpdate: () => app.conn.checkUpdate(),
    sides: app.conn.sides,
    push: { on: app.alerts.pushOn, supported: pushSupported(), busy: app.alerts.pushBusy, error: app.alerts.pushError, toggle: () => void app.alerts.togglePush() },
    changed: app.conn.settingsChanged,
    request,
    onClose: () => (cmds.settingsOpen = false),
    tabGrouping: app.tabs.grouping,
    onTabGrouping: (g: typeof app.tabs.grouping) => (app.tabs.grouping = g),
    onRestartGuide: () => app.guide.startGuide("settings"),
    tabCompact: app.tabs.compact,
    onTabCompact: (on: boolean) => (app.tabs.compact = on),
    tabAutoClose: app.tabs.autoClose,
    onTabAutoClose: (v: typeof app.tabs.autoClose) => (app.tabs.autoClose = v),
    onShortcuts: () => ((cmds.settingsOpen = false), (cmds.shortcutsOpen = true)),
    onAddons: () => ((cmds.settingsOpen = false), (cmds.addonsOpen = true)),
  }}
/>
