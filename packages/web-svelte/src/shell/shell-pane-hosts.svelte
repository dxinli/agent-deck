<script lang="ts">
  // Portals into `panels.hosts` (App.tsx 4672-4804): the pane contents render here once; each host sits in the slot of the area that holds the pane.
  // The top element of each content moves into its host (`portal`); Changes and Graph have no wrapper of their own, so they get a `contents` one (DOM deviation, design 4).
  import { addonViewOf, enabledAddons } from "@web/addons.ts";
  import { gapReason } from "@web/cli-capabilities.ts";
  import { areaOf, paneLabel, type PaneId } from "@web/layout.ts";
  import { inDir } from "@web/paths.ts";
  import { projectOf } from "@web/sessions.ts";
  import { NEW_TAB } from "@web/tabs.ts";
  import { EMPTY_VIEW } from "@web/app-shell.ts";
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
  const paneLabelOf = (p: PaneId) => paneLabel(p);
  const onSend = () => pn.setPane("session");
  const changesOpen = (path: string) => ((pn.openFile = { path }), pn.reveal("files"));
</script>

{#if tgt && client}
  <!-- Files -->
  {#if areaOf(pn.layout, "files") !== "main"}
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
          onShowChanges={(path: string) => ((pn.changesReveal = { path, seq: (pn.changesReveal?.seq ?? 0) + 1 }), pn.reveal("changes"))}
          onFindInFiles={() => app.cmds.showFind()}
          openPath={pn.openFile?.path}
          openLine={pn.openFile?.line}
          openFocus={pn.openFile?.focus}
          onOpenTab={(path: string) => app.paneTab.openFileTab(path)}
          onItem={(path: string) => app.paneTab.focusFileTab(path)}
          revealPath={pn.treeReveal && inDir(pn.treeReveal.path, tgt.cwd) ? pn.treeReveal : undefined}
          onRevealed={() => (pn.treeReveal = undefined)}
          onOpened={() => (pn.openFile = undefined)}
          watch={pn.changedPaths}
          showTree={pn.fileTree}
          onToggleTree={() => (pn.fileTree = !pn.fileTree)}
          gitStamp={pn.treeStamp}
          repos={pn.repoList}
          onShowGraph={() => pn.reveal("graph")}
          onOpenCommit={pn.openCommit}
          visible={pn.inSight("files")}
          refresh={pn.refreshSeq("files")}
          sync={false}
        />
      {/await}
    </div>
  {/if}

  <!-- Changes: keyed by the session (React `key`); the new-session tab has its own panel. -->
  <div class="contents" {@attach portal(() => pn.hosts.changes)}>
    {#key sid ?? NEW_TAB}
      {#if sid}
        <!-- A TUI session has no transcript view; its Changes panel still works in the git modes (view = EMPTY_VIEW). -->
        {#await import("@/git/changes-panel.svelte")}
          <PaneFallback />
        {:then m}
          {@const ChangesPanel = m.default}
          <ChangesPanel
            hidden={!pn.shows("changes")}
            onCopy={(text: string, what: string) => app.ui.copyText(text, what)}
            onCount={(n: number) => (pn.listedChanges = { id: tgt.key, n })}
            {client}
            view={EMPTY_VIEW}
            cwd={tgt.cwd}
            onOpen={changesOpen}
            sessionId={sid}
            onPopOut={() => pn.openViewer({ kind: "changes" })}
            reveal={pn.changesReveal}
            repos={pn.repoList}
            ignoreSubmodules={app.conn.ignoreSubmodules}
            onReload={pn.reloadRepos}
            refresh={pn.refreshSeq("changes")}
            onGitWrite={pn.editors.nudge}
            onResolve={(prompt: string) => (app.addons.addonApi.insert(sid, prompt), pn.setPane("session"))}
            {onSend}
            project={projectOf(tgt.cwd, app.conn.worktrees)}
            {...(generateGap && { generateGap })}
          />
        {/await}
      {:else}
        <!-- The new-session tab: no session yet, so nothing was edited; git modes work for the draft's project. -->
        {#await import("@/git/changes-panel.svelte")}
          <PaneFallback />
        {:then m}
          {@const ChangesPanel = m.default}
          <ChangesPanel
            onCopy={(text: string, what: string) => app.ui.copyText(text, what)}
            hidden={!pn.shows("changes")}
            onCount={(n: number) => (pn.listedChanges = { id: NEW_TAB, n })}
            {client}
            view={EMPTY_VIEW}
            cwd={tgt.cwd}
            onOpen={changesOpen}
            sessionId={NEW_TAB}
            reveal={pn.changesReveal}
            {onSend}
            repos={pn.repoList}
            ignoreSubmodules={app.conn.ignoreSubmodules}
            onReload={pn.reloadRepos}
            refresh={pn.refreshSeq("changes")}
            onGitWrite={pn.editors.nudge}
            onResolve={() => app.send.newSession(tgt.cwd)}
            project={projectOf(tgt.cwd, app.conn.worktrees)}
            emptyText={t("app.changes.empty")}
          />
        {/await}
      {/if}
    {/key}
  </div>

  <!-- Graph -->
  <div class="contents" {@attach portal(() => pn.hosts.graph)}>
    {#if pn.isGit && areaOf(pn.layout, "graph") !== "main" && (pn.shows("graph") || pn.graphCwd === tgt.cwd)}
      {#await import("@/git/git-graph-panel-graph-pane.svelte")}
        <p class="m-auto text-muted-foreground text-sm">{t("app.main.loadingGraph")}</p>
      {:then m}
        {@const GraphPane = m.default}
        <GraphPane hidden={!pn.shows("graph")} {client} cwd={tgt.cwd} repos={pn.repos === null ? null : pn.repoList} onRefresh={pn.reloadRepos} refresh={pn.refreshSeq("graph")} />
      {/await}
    {/if}
  </div>

  <!-- Spec -->
  {#if areaOf(pn.layout, "plan") !== "main"}
    <div class={pn.shows("plan") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.plan)}>
      {#await import("@/work/spec-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const SpecPanel = m.default}
        <SpecPanel {client} cwd={tgt.cwd} visible={pn.inSight("plan")} refresh={pn.refreshSeq("plan")} />
      {/await}
    </div>
  {/if}

  <!-- Tickets -->
  {#if areaOf(pn.layout, "tickets") !== "main"}
    <div class={pn.shows("tickets") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.tickets)}>
      {#await import("@/work/tickets-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const TicketsPanel = m.default}
        <TicketsPanel {client} cwd={tgt.cwd} visible={pn.inSight("tickets")} refresh={pn.refreshSeq("tickets")} />
      {/await}
    </div>
  {/if}

  <!-- Artifacts -->
  {#if areaOf(pn.layout, "artifacts") !== "main"}
    <div class={pn.shows("artifacts") ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts.artifacts)}>
      {#await import("@/work/artifacts-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const ArtifactsPanel = m.default}
        <ArtifactsPanel {client} cwd={tgt.cwd} view={sid ? app.ws.viewOf(sid) : undefined} visible={pn.inSight("artifacts")} refresh={pn.refreshSeq("artifacts")} />
      {/await}
    </div>
  {/if}

  <!-- Addon panes -->
  {#each pn.addonPanes as id (id)}
    {@const v = addonViewOf(enabledAddons(app.addons.addons.addons), id)}
    {#if v && sid && areaOf(pn.layout, id) !== "main"}
      <div class={pn.shows(id) ? "flex min-h-0 flex-1 flex-col" : "hidden"} {@attach portal(() => pn.hosts[id])}>
        {#key `${id}:${sid}`}
          <AddonFrame addon={v.addon} entry={v.view.entry} role="pane" view={v.view.id} sessionId={sid} />
        {/key}
      </div>
    {/if}
  {/each}
{/if}
