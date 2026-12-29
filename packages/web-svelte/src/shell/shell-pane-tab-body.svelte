<script lang="ts">
  // The body of one pane tab by kind (App.tsx 3236-3385): Terminal portals into its host; Files, Git graph and files stay mounted hidden.
  import { addonViewOf, enabledAddons } from "@web/addons.ts";
  import { dirName, inDir } from "@web/paths.ts";
  import { isAddonPane } from "@web/layout.ts";
  import { editorKey, isStandalone, kindOf, ownerOf, pathOf, sideOfRef } from "@web/pane-ref.ts";
  import { repoProjectKey } from "@web/repo-choice.ts";
  import PaneSlot from "@/chrome/dock-area-pane-slot.svelte";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import AddonFrame from "@/markdown/addon-frame.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  let { ref }: { ref: string } = $props();
  const app = useApp();
  const pn = app.panels;
  const kind = $derived(kindOf(ref));
  const owner = $derived(ownerOf(ref));
  const here = $derived(app.split.onScreen(ref));
  const client = $derived(app.conn.client);
  const connected = $derived(app.conn.status === "connected");
  const cwd = $derived(app.ws.cwdOfOwner(owner));
  const on = $derived(ref === app.ws.activeId);
  const NO_WATCH: string[] = [];
  const split = $derived(app.split.inSplit(ref) ? app.split.splitProps(ref) : undefined);
  const boxClass = $derived(split ? `${split.class} flex flex-col` : here ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden");
  const boxAttrs = $derived(split ? { ...split, class: undefined } : {});
  const addonView = $derived(kind && isAddonPane(kind) ? addonViewOf(enabledAddons(app.addons.addons.addons), kind) : undefined);
  const loadingKey = $derived.by(() => {
    switch (kind) {
      case "files":
        return "app.main.loadingFiles" as const;
      case "graph":
        return "app.main.loadingGraph" as const;
      case "plan":
        return "app.main.loadingSpec" as const;
      case "tickets":
        return "app.main.loadingTickets" as const;
      case "artifacts":
        return "app.main.loadingArtifacts" as const;
      default:
        return "app.main.loadingGraph" as const;
    }
  });
</script>

<div {...boxAttrs} class={boxClass} data-pane-tab-body={ref} tabindex="-1">
  {#if kind && isAddonPane(kind)}
    {#if addonView}
      <AddonFrame addon={addonView.addon} entry={addonView.view.entry} role="pane" view={addonView.view.id} sessionId={owner} />
    {/if}
  {:else if kind === "terminal"}
    {#if app.term.termSeen.has(ref)}
      <PaneSlot host={ref === app.term.carryRef ? pn.hosts.terminal : app.term.hostOf(ref)} />
    {/if}
  {:else if kind === "file" && isStandalone(ref)}
    {#if client}
      {@const path = pathOf(ref)!}
      {@const refSide = sideOfRef(ref)}
      {@const machineKey = refSide ? editorKey(refSide, path) : undefined}
      {#if refSide && machineKey && pn.editorTabs[machineKey]?.transport === "machine"}
        {#await import("@/machine-fs/machine-file-tab.svelte")}
          <PaneFallback />
        {:then m}
          {@const MachineFileTab = m.default}
          <MachineFileTab
            store={pn.editors}
            {path}
            cwd={dirName(path)}
            side={refSide}
            {client}
            focusKey={app.paneTab.fileFocus?.ref === ref ? app.paneTab.fileFocus.seq : undefined}
            onLink={(p: string, line?: number) => void app.paneTab.openMachineFileTab(refSide, p)}
            onFocusTab={() => app.paneTab.focusTabOf(ref)}
          />
        {/await}
      {:else}
        {#await import("@/files/files-panel-standalone-file-tab.svelte")}
          <PaneFallback />
        {:then m}
          {@const StandaloneFileTab = m.default}
          <StandaloneFileTab
            store={pn.editors}
            {path}
            cwd={dirName(path)}
            side={refSide}
            {client}
            focusKey={app.paneTab.fileFocus?.ref === ref ? app.paneTab.fileFocus.seq : undefined}
            ensure={app.paneTab.ensureFile}
            onCancel={() => app.tabs.closeGroup([ref], true)}
            onLink={(p: string) => void app.paneTab.openByPath(p)}
            onFocusTab={() => app.paneTab.focusTabOf(ref)}
          />
        {/await}
      {/if}
    {/if}
  {:else if kind === "file"}
    {#if cwd && client}
      {#await import("@/files/files-panel-file-tab.svelte")}
        <PaneFallback />
      {:then m}
        {@const FileTab = m.default}
        <FileTab
          store={pn.editors}
          path={pathOf(ref)!}
          {cwd}
          side={app.conn.sideOf.sideOf(cwd)}
          {client}
          focusKey={app.paneTab.fileFocus?.ref === ref ? app.paneTab.fileFocus.seq : undefined}
          onSend={() => app.ws.open(owner)}
          onFolder={(dir: string) => app.paneTab.revealInFiles(ref, dir)}
          onLink={(p: string, line?: number) => ((pn.openFile = { path: p, line }), app.paneTab.showFiles(owner))}
          onMoveToFiles={() => app.paneTab.moveToFiles(ref)}
          onFocusTab={() => app.paneTab.focusTabOf(ref)}
        />
      {/await}
    {:else}
      <p class="m-auto text-muted-foreground text-sm">{t("app.main.loadingFile")}</p>
    {/if}
  {:else if kind === "filesystem"}
    {#if sideOfRef(ref) && client}
      {@const side = sideOfRef(ref)!}
      {#await import("@/machine-fs/machine-fs-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const MachineFsPanel = m.default}
        <MachineFsPanel
          {client}
          {side}
          editors={pn.editors}
          active={here && (app.ws.lg || pn.pane === "session")}
          sides={app.conn.sides}
          sideLabel={app.conn.sideOf.titleOf(side) ?? app.conn.sides?.find((x) => x.id === side)?.label ?? side}
          onSelectSide={(next: string) => app.paneTab.openFilesystem(next)}
          onOpenTab={(path: string) => void app.paneTab.openMachineFileTab(side, path)}
        />
      {/await}
    {:else}
      <p class="m-auto text-muted-foreground text-sm">{t("app.filesystem.loading")}</p>
    {/if}
  {:else if kind === "home-terminal"}
    {#if sideOfRef(ref) && client}
      {@const side = sideOfRef(ref)!}
      {#await import("@/home-terminal/home-terminal-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const HomeTerminalPanel = m.default}
        <HomeTerminalPanel
          {client}
          {side}
          active={here && (app.ws.lg || pn.pane === "session")}
          sides={app.conn.sides}
          sideLabel={app.conn.sideOf.titleOf(side) ?? app.conn.sides?.find((x) => x.id === side)?.label ?? side}
          onSelectSide={(next: string) => app.paneTab.openHomeTerminal(next)}
        />
      {/await}
    {:else}
      <p class="m-auto text-muted-foreground text-sm">{t("app.homeTerminal.loading")}</p>
    {/if}
  {:else if kind === "databases"}
    {#if client}
      {#await import("@/databases/databases-panel.svelte")}
        <PaneFallback />
      {:then m}
        {@const DatabasesPanel = m.default}
        <DatabasesPanel {client} active={here && (app.ws.lg || pn.pane === "session")} projectTarget={app.paneTab.databasesTarget} />
      {/await}
    {/if}
  {:else if !cwd || !client}
    <p class="m-auto text-muted-foreground text-sm">{t(loadingKey)}</p>
  {:else if kind === "files"}
    {#await import("@/files/files-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const FilesPanel = m.default}
      <FilesPanel
        {client}
        status={app.conn.status}
        {cwd}
        side={app.conn.sideOf.sideOf(cwd)}
        sideLabel={app.conn.sideOf.label(cwd)}
        onSend={() => app.ws.open(owner)}
        onCopy={(text: string, what: string) => app.ui.copyText(text, what)}
        onViewer={(path: string) => pn.popFile(path)}
        editors={pn.editors}
        sync={false}
        suspended={!!pn.fileDialog || !here}
        onPopOut={() => pn.popFile()}
        onShowChanges={(path: string) => ((pn.changesReveal = { path, seq: (pn.changesReveal?.seq ?? 0) + 1 }), pn.reveal("changes"))}
        onFindInFiles={() => app.cmds.showFind()}
        openPath={on ? pn.openFile?.path : undefined}
        openLine={on ? pn.openFile?.line : undefined}
        openFocus={on ? pn.openFile?.focus : undefined}
        onOpenTab={(p: string) => app.paneTab.openFileTab(p, owner)}
        onItem={(path: string) => app.paneTab.focusFileTab(path, app.conn.sideOf.sideOf(cwd))}
        revealPath={pn.treeReveal && inDir(pn.treeReveal.path, cwd) ? pn.treeReveal : undefined}
        onRevealed={() => (pn.treeReveal = undefined)}
        onOpened={() => (pn.openFile = undefined)}
        watch={NO_WATCH}
        showTree={pn.fileTree}
        onToggleTree={() => (pn.fileTree = !pn.fileTree)}
        gitStamp={pn.treeStamp}
        repos={cwd === pn.panelCwd ? pn.repoList : undefined}
        onShowGraph={() => pn.reveal("graph")}
        onOpenCommit={pn.openCommit}
        visible={here && (app.ws.lg || pn.pane === "session")}
        refresh={pn.refreshSeq("files")}
      />
    {/await}
  {:else if kind === "plan"}
    {#await import("@/work/spec-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const SpecPanel = m.default}
      <SpecPanel {client} {cwd} visible={here && (app.ws.lg || pn.pane === "session")} refresh={pn.refreshSeq("plan")} />
    {/await}
  {:else if kind === "tickets"}
    {#await import("@/work/tickets-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const TicketsPanel = m.default}
      <TicketsPanel {client} {cwd} visible={here && (app.ws.lg || pn.pane === "session")} refresh={pn.refreshSeq("tickets")} />
    {/await}
  {:else if kind === "artifacts"}
    {#await import("@/work/artifacts-panel.svelte")}
      <PaneFallback />
    {:then m}
      {@const ArtifactsPanel = m.default}
      <ArtifactsPanel {client} {cwd} view={app.ws.viewOf(owner)} visible={here && (app.ws.lg || pn.pane === "session")} refresh={pn.refreshSeq("artifacts")} />
    {/await}
  {:else if kind === "graph"}
    {#await import("@/git/graph-tab.svelte")}
      <p class="m-auto text-muted-foreground text-sm">{t("app.main.loadingGraph")}</p>
    {:then m}
      {@const GraphTab = m.default}
      <GraphTab {client} {cwd} hidden={!here || (!app.ws.lg && pn.pane !== "session")} {connected} openFiles={pn.openFiles} seq={app.conn.reposSeq} repoKey={repoProjectKey(cwd, app.conn.worktrees, app.conn.listLoaded)} refresh={pn.refreshSeq("graph")} />
    {/await}
  {/if}
</div>
