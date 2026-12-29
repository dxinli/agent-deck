<script lang="ts">
  // The body of one main-area ref tab: session files, standalone/machine files and the machine pages (Filesystem, HOME Terminal, Databases).
  // Built-in and addon panes live in their fixed panels and never render as main-area tabs.
  import { dirName, inDir } from "@web/paths.ts";
  import { editorKey, isStandalone, kindOf, ownerOf, pathOf, sideOfRef } from "@web/pane-ref.ts";
  import PaneFallback from "@/components/app/lazy-dialog-pane-fallback.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  let { ref }: { ref: string } = $props();
  const app = useApp();
  const pn = app.panels;
  const kind = $derived(kindOf(ref));
  const owner = $derived(ownerOf(ref));
  const here = $derived(app.split.onScreen(ref));
  const client = $derived(app.conn.client);
  const cwd = $derived(app.ws.cwdOfOwner(owner));
  const on = $derived(ref === app.ws.activeId);
  const split = $derived(app.split.inSplit(ref) ? app.split.splitProps(ref) : undefined);
  const boxClass = $derived(split ? `${split.class} flex flex-col` : here ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden");
  const boxAttrs = $derived(split ? { ...split, class: undefined } : {});
</script>

<div {...boxAttrs} class={boxClass} data-pane-tab-body={ref} tabindex="-1">
  {#if kind === "file" && isStandalone(ref)}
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
  {/if}
</div>
