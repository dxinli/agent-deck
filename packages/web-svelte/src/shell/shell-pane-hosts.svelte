<script lang="ts">
  // Portals into `panels.hosts` (App.tsx 4672-4804): the pane contents render here once; each host sits in the slot of the area that holds the pane.
  // The top element of each content moves into its host (`portal`); Changes and Graph have no wrapper of their own, so they get a `contents` one (DOM deviation, design 4).
  import { addonViewOf, enabledAddons } from "@web/addons.ts";
  import { gapReason } from "@web/cli-capabilities.ts";

  import { inDir } from "@web/paths.ts";
  import { projectOf } from "@web/sessions.ts";
  import AddonFrame from "@/markdown/addon-frame.svelte";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";
  import { portal } from "./runes.svelte.ts";

  const app = useApp();
  const pn = app.panels;
  const tgt = $derived(pn.panelTarget);
  const client = $derived(app.conn.client);
  const sid = $derived(tgt?.sessionId);
  // GH-54: commit message generation is Claude-only; gate it by the shown Session's capability flags.
  const shownCaps = $derived(sid ? app.ws.sessionOf(sid)?.capabilities : undefined);
  const generateGap = $derived(gapReason(shownCaps, "commitMessage"));
  const onSend = () => pn.setPane("session");
  const changesOpen = (path: string) => ((pn.openFile = { path }), pn.reveal("files"));
  const onResolve = (prompt: string) => {
    if (sid) {
      app.addons.addonApi.insert(sid, prompt);
      pn.setPane("session");
    } else if (tgt) app.send.newSession(tgt.cwd);
  };
</script>

{#if tgt && client}
  <!-- Files -->
  <div class={pn.shows("files") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.files)}>
      {#await import("@/files/files-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const FilesPanel = m.default}
        <FilesPanel
          {client}
          status={app.conn.status}
          cwd={tgt.cwd}
          side={app.conn.sideOf.sideOf(tgt.cwd)}
          sideLabel={app.conn.sideOf.label(tgt.cwd)}
          {onSend}
          onCopy={(text: string, what: string) => app.ui.copyText(text, what)}
          onViewer={(path: string) => pn.popFile(path)}
          editors={pn.editors}
          suspended={!!pn.fileDialog}
          onPopOut={() => pn.popFile()}
          onShowChanges={(path: string) => ((pn.changesReveal = { path, seq: (pn.changesReveal?.seq ?? 0) + 1 }), pn.reveal("git"))}
          onFindInFiles={() => app.cmds.showFind()}
          openPath={pn.openFile?.path}
          openLine={pn.openFile?.line}
          openFocus={pn.openFile?.focus}
          revealPath={pn.treeReveal && inDir(pn.treeReveal.path, tgt.cwd) ? pn.treeReveal : undefined}
          onRevealed={() => (pn.treeReveal = undefined)}
          onOpened={() => (pn.openFile = undefined)}
          watch={pn.changedPaths}
          showTree={pn.fileTree}
          onToggleTree={() => (pn.fileTree = !pn.fileTree)}
          gitStamp={pn.treeStamp}
          repos={pn.repoList}
          onShowGraph={() => pn.reveal("git")}
          onOpenCommit={pn.openCommit}
          visible={pn.inSight("files")}
          sync={false}
        />
      {/await}
  </div>

  <!-- Git pane: merged Current changes + commit history (ADR-0043); keyed by the session / new-session tab. -->
  <div class={pn.shows("git") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.git)}>
    {#key tgt.key}
      {#await import("@/git/git-pane.svelte")}
        <PaneFallback />
      {:then m}
        {@const GitPane = m.default}
        <GitPane
          {client}
          cwd={tgt.cwd}
          hidden={!pn.shows("git")}
          repos={pn.repoList}
          ignoreSubmodules={app.conn.ignoreSubmodules}
          sessionId={sid}
          emptyText={sid ? undefined : t("app.changes.empty")}
          reveal={pn.changesReveal}
          commitReveal={pn.gitCommitReveal}
          showChangesSeq={pn.gitChangesSeq}
          stacked={!app.ws.lg}
          onOpen={changesOpen}
          onCopy={(text: string, what: string) => app.ui.copyText(text, what)}
          onCount={(n: number) => (pn.listedChanges = { id: tgt.key, n })}
          onPopOut={(target) => pn.openViewer(target)}
          onReload={pn.reloadRepos}
          onGitWrite={pn.editors.nudge}
          onResolve={onResolve}
          onSend={onSend}
          project={projectOf(tgt.cwd, app.conn.worktrees)}
          {...(sid && generateGap ? { generateGap } : {})}
        />
      {/await}
    {/key}
  </div>

  <!-- Spec -->
  <div class={pn.shows("plan") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.plan)}>
      {#await import("@/work/spec-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const SpecPanel = m.default}
        <SpecPanel {client} cwd={tgt.cwd} visible={pn.inSight("plan")} />
      {/await}
  </div>

  <!-- Tickets -->
  <div class={pn.shows("tickets") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.tickets)}>
      {#await import("@/work/tickets-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const TicketsPanel = m.default}
        <TicketsPanel {client} cwd={tgt.cwd} visible={pn.inSight("tickets")} />
      {/await}
  </div>

  <!-- Artifacts -->
  <div class={pn.shows("artifacts") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.artifacts)}>
      {#await import("@/work/artifacts-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const ArtifactsPanel = m.default}
        <ArtifactsPanel {client} cwd={tgt.cwd} view={sid ? app.ws.viewOf(sid) : undefined} visible={pn.inSight("artifacts")} />
      {/await}
  </div>

  <!-- Project Databases -->
  <div class={pn.shows("databases") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.databases)}>
    {#await import("@/databases/project-databases-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const ProjectDatabasesPanel = m.default}
      <ProjectDatabasesPanel {client} projectCwd={pn.projectCwd} visible={pn.inSight("databases")} />
    {/await}
  </div>

  <!-- Addon panes -->
  {#each pn.addonPanes as id (id)}
    {@const v = addonViewOf(enabledAddons(app.addons.addons.addons), id)}
    {#if v && sid}
      <div class={pn.shows(id) ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts[id])}>
        {#key `${id}:${sid}`}
          <AddonFrame addon={v.addon} entry={v.view.entry} role="pane" view={v.view.id} sessionId={sid} />
        {/key}
      </div>
    {/if}
  {/each}
{/if}
