<script lang="ts">
  // The `tabs` snippet: the tabs bar in the titlebar (App.tsx 4119-4188).
  import { canSplit } from "@web/workspace-layout.ts";
  import TabsBar from "@/chrome/tabs-bar.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const split = $derived(app.ws.split);
  const splitShown = $derived(
    split && app.split.splitShown ? { id: split.ids[1 - split.at]!, dir: split.dir, n: 2 - split.at } : split && app.split.splitCramped ? { id: split.ids[1 - split.at]!, dir: split.dir, n: 2 - split.at, hidden: true } : undefined,
  );
</script>

<TabsBar
  tabs={app.ws.strip}
  activeId={app.ws.activeId}
  info={(id) => app.tabs.tabInfo(id)}
  renaming={app.actions.renaming?.in === "tab" ? app.actions.renaming.id : undefined}
  renamingFromMenu={app.actions.renaming?.menu}
  onAction={app.actions.sessionAction("tab")}
  onRenamed={(id, title) => app.actions.renamed(id, title)}
  onSelect={(id) => app.ws.open(id)}
  onClose={(id) => void app.ws.close(id)}
  onSwipeClose={(id) => app.tabs.closeFromList(id)}
  onMove={(from, to) => void app.ws.store.dispatch({ type: "move", from, to })}
  onTabCommand={(id, c) => app.tabs.tabCommand(id, c)}
  cleanupMenu={() => app.tabs.cleanupInfo()}
  onCleanup={(rule) => app.tabs.cleanUp(rule)}
  canReopen={!!app.tabs.reopen}
  canSplit={app.ws.lg ? (id) => canSplit(app.ws.lay, id, "row") : undefined}
  {splitShown}
  onNew={() => app.send.newSession()}
  home={app.ui.sidebar}
  onHome={() => (app.ui.sidebar = !app.ui.sidebar)}
  onDragTab={app.ws.lg ? (id) => (app.docks.stripDrag = id ? { tab: id } : undefined) : undefined}
/>
