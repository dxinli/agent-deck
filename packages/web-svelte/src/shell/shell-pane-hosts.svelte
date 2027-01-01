<script lang="ts">
  // Portals into `panels.hosts` (App.tsx 4672-4804): the pane contents render here once; each host sits in the slot of the area that holds the pane.
  // The top element of each content moves into its host (`portal`); Changes and Graph have no wrapper of their own, so they get a `contents` one (DOM deviation, design 4).
  import type { SessionInfo } from "@agent-deck/protocol";
  import { addonViewOf, enabledAddons } from "@web/addons.ts";
  import { gapReason } from "@web/cli-capabilities.ts";

  import { inDir } from "@web/paths.ts";
  import { NEW_TAB } from "@web/tabs.ts";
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
  /** Narrow Pane sheet on a new-session draft (no desktop panel target): only Project Databases is hosted, scoped to the sheet. */
  const draftSheet = $derived(!pn.panelTarget && pn.sheetShown && app.send.draftShown && !!app.send.draftProject);
  const sid = $derived(tgt?.sessionId);
  const treeScope = $derived(tgt ? (tgt.sessionId ?? tgt.key) : "");
  // GH-54: commit message generation is Claude-only; gate it by the shown Session's capability flags.
  const shownCaps = $derived(sid ? app.ws.sessionOf(sid)?.capabilities : undefined);
  const generateGap = $derived(gapReason(shownCaps, "commitMessage"));
  const onSend = () => pn.setPane("session");
  const changesOpen = (path: string) => pn.openInFiles(path);
  /** Opens a Workflow run's Session: a newly created one is opened like createSession (replace New session tab, seed infos). */
  const openWorkflowSession = (id: string, session?: SessionInfo) => {
    if (session && !app.conn.infos[id] && !app.conn.list.some((s) => s.id === id)) app.conn.infos = { ...app.conn.infos, [id]: session };
    void app.conn.refreshList();
    if (app.ws.activeId === NEW_TAB && !app.ws.tabs.includes(id)) app.ws.store.dispatch({ type: "created", id });
    else app.ws.open(id);
  };
  const onResolve = (prompt: string) => {
    if (sid) {
      app.addons.addonApi.insert(sid, prompt);
      pn.setPane("session");
    } else if (tgt) app.send.newSession(tgt.cwd);
  };
</script>

{#if tgt && client}
  <!-- Files -->
  <div class={pn.shows("files") ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-side={tgt.side} {@attach portal(() => pn.hosts.files)}>
      {#await import("@/files/files-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const FilesPanel = m.default}
        <FilesPanel
          {client}
          cwd={tgt.cwd}
          side={tgt.side}
          sideLabel={app.conn.sideOf.labelOf(tgt.side) ?? app.conn.sideOf.titleOf(tgt.side)}
          {onSend}
          onCopy={(text: string, what: string) => app.ui.copyText(text, what)}
          onOpenFile={(path, o) => pn.popFile(path, undefined, undefined, { preview: !o?.pinned, focusEditor: o?.focusEditor })}
          editors={pn.editors}
          onShowChanges={(path: string) => ((pn.changesReveal = { path, seq: (pn.changesReveal?.seq ?? 0) + 1 }), pn.reveal("git"))}
          onFindInFiles={() => app.cmds.showFind()}
          revealPath={pn.treeReveal && inDir(pn.treeReveal.path, tgt.cwd) ? pn.treeReveal : undefined}
          onRevealed={() => (pn.treeReveal = undefined)}
          gitStamp={pn.treeStamp}
          repos={pn.repoList}
          onShowGraph={() => pn.reveal("git")}
          visible={pn.inSight("files")}
          scopeKey={treeScope}
          expandedDirs={app.ws.fileTreeExpandedOf(treeScope)}
          onExpandedChange={(dirs) => app.ws.saveFileTreeExpanded(treeScope, dirs)}
        />
      {/await}
  </div>

  <!-- Git pane: merged Current changes + commit history (ADR-0043); keyed by the session / new-session tab. -->
  <div class={pn.shows("git") ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-side={tgt.side} {@attach portal(() => pn.hosts.git)}>
    {#key tgt.key}
      {#await import("@/git/git-pane.svelte")}
        <PaneFallback />
      {:then m}
        {@const GitPane = m.default}
        <GitPane
          {client}
          cwd={tgt.cwd}
          side={tgt.side}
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

  <!-- Work: Specs & Tickets grouped list plus the Artifacts view -->
  <div class={pn.shows("work") ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-side={tgt.side} {@attach portal(() => pn.hosts.work)}>
      {#await import("@/work/work-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const WorkPanel = m.default}
        <WorkPanel {client} cwd={tgt.cwd} side={tgt.side} status={app.conn.status} visible={pn.inSight("work")} onOpenSession={openWorkflowSession} />
      {/await}
  </div>

  <!-- Project Databases -->
  <div class={pn.shows("databases") ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-side={tgt.side} {@attach portal(() => pn.hosts.databases)}>
    {#await import("@/databases/project-databases-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const ProjectDatabasesPanel = m.default}
      <ProjectDatabasesPanel {client} projectCwd={pn.projectCwd} side={tgt.side} visible={pn.inSight("databases")} />
    {/await}
  </div>

  <!-- Addon panes -->
  {#each pn.addonPanes as id (id)}
    {@const v = addonViewOf(enabledAddons(app.addons.addons.addons), id)}
    {#if v && sid}
      <div class={pn.shows(id) ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-side={tgt.side} {@attach portal(() => pn.hosts[id])}>
        {#key `${id}:${sid}`}
          <AddonFrame addon={v.addon} entry={v.view.entry} role="pane" view={v.view.id} sessionId={sid} side={tgt.side} cwd={tgt.cwd} />
        {/key}
      </div>
    {/if}
  {/each}
{/if}

{#if draftSheet && client}
  <div class={pn.shows("databases") ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-side={app.conn.sidebarSide} {@attach portal(() => pn.hosts.databases)}>
    {#await import("@/databases/project-databases-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const ProjectDatabasesPanel = m.default}
      <ProjectDatabasesPanel {client} projectCwd={pn.projectCwd} side={app.conn.sidebarSide} visible={pn.inSight("databases")} />
    {/await}
  </div>
{/if}
