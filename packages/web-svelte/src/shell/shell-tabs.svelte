<script lang="ts">
  // The `tabs` snippet: the tabs bar in the titlebar (App.tsx 4119-4188). Strip drags and drops: the docks.
  import { isAddonPane, type PaneId } from "@web/layout.ts";
  import { kindOf } from "@web/pane-ref.ts";
  import { otherGroupTargets } from "@web/tabs.ts";
  import { canSplit } from "@web/workspace-layout.ts";
  import { DOCKED_DRAG_TYPE, PANE_DRAG_TYPE } from "@web/dock-drag.ts";
  import TabsBar from "@/chrome/tabs-bar.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const split = $derived(app.ws.split);
  const stripDrop = $derived(app.docks.stripDropOf());
  const stripActive = $derived(!!stripDrop && !("refused" in stripDrop));
  // Main-area standalone pane tabs share the unified refresh: only the refreshable pane kinds (and addon panes, disabled with the reason) get the button.
  // Below lg the narrow pane switcher carries the unified refresh, so the tabs bar would otherwise duplicate it.
  const REFRESHABLE: readonly string[] = ["files", "graph", "plan", "tickets", "artifacts"];
  const refreshKind = $derived.by(() => {
    if (!app.ws.lg) return undefined;
    const k = app.ws.activeId ? kindOf(app.ws.activeId) : undefined;
    return k && (REFRESHABLE.includes(k) || isAddonPane(k)) ? (k as PaneId) : undefined;
  });
  const refresh = $derived(refreshKind ? { pane: refreshKind, block: app.panels.refreshBlock(refreshKind), onClick: (p: PaneId) => app.panels.refresh(p) } : undefined);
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
  onSelect={(id, click) => (click && kindOf(id) === "terminal" ? app.term.loudTerminal(id, { spawn: false }) : app.ws.open(id))}
  onClose={(id) => void app.ws.close(id)}
  onSwipeClose={(id) => app.tabs.closeFromList(id)}
  grouping={app.tabs.grouping}
  compact={app.tabs.compact && app.tabs.grouping !== "none"}
  onMove={(from, to) => void app.ws.store.dispatch({ type: "move", from, to })}
  onMoveGroup={(cwd, by) => void app.ws.store.dispatch({ type: "moveGroup", key: cwd, by })}
  onMoveGroupTo={(from, to) => void app.ws.store.dispatch({ type: "moveGroupTo", from, to })}
  onCloseGroup={(key, ids) => app.tabs.requestCloseGroup(key, ids)}
  onCloseOtherGroups={(key) => app.tabs.closeSeveral(otherGroupTargets(app.ws.strip, app.ws.pinnedSet, (id) => app.tabs.groupOfTab(id), key))}
  onTabCommand={(id, c) => app.tabs.tabCommand(id, c)}
  cleanupMenu={(scope) => app.tabs.cleanupInfo(scope)}
  onCleanup={(rule, scope) => app.tabs.cleanUp(rule, scope)}
  canReopen={!!app.tabs.reopen}
  pinned={app.ws.pinnedSet}
  canSplit={app.ws.lg ? (id) => canSplit(app.ws.lay, id, "row") : undefined}
  {splitShown}
  {refresh}
  onNew={() => app.send.newSession()}
  home={app.ui.sidebar}
  onHome={() => (app.ui.sidebar = !app.ui.sidebar)}
  onDragTab={app.ws.lg ? (id) => (app.docks.stripDrag = id ? { tab: id } : undefined) : undefined}
  drop={app.ws.lg
    ? {
        active: stripActive,
        over: app.docks.stripOver,
        accept: (e) => !!(e.dataTransfer?.types.includes(PANE_DRAG_TYPE) || e.dataTransfer?.types.includes(DOCKED_DRAG_TYPE)) && stripActive,
        onOver: () => (app.docks.stripOver = true),
        onLeave: () => (app.docks.stripOver = false),
        onDrop: () => {
          const r = app.docks.stripDropOf();
          app.docks.drag = undefined;
          app.docks.stripDrag = undefined;
          app.docks.stripOver = false;
          app.docks.runMain(r);
        },
      }
    : undefined}
/>
