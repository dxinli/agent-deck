<script lang="ts">
  // Titlebar tabs (OpenCode titlebar-tab-strip): avatar + title + close; middle click closes, drag reorders, overflow scrolls.
  // Reorder without drag (WCAG 2.5.7): Alt+Shift+Arrow or Ctrl+Shift+PageUp/PageDown on a focused tab, or the tab context menu.
  // Flat strip: Session tabs and the New session tab in stored order, no grouping, collapse, compact or pin.
  // Below md the strip collapses into a switcher (a Select showing the active tab).
  // Tab context menu: Close others / to the right / all, Reopen closed tab, Copy session ID / cwd path, Reveal in sidebar, Clean up tabs submenu; Shift+F10 or the ContextMenu key opens it.
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import { cn } from "@web/lib/utils";
  import { refreshLabel, type PaneId, type RefreshBlock } from "@web/layout.ts";
  import { ringLocate } from "@web/locate.ts";
  import { count, offer } from "@web/recommendations.ts";
  import type { SessionAction } from "@web/session-action.ts";
  import type { CleanupMenu, CleanupRule } from "@web/tab-cleanup.ts";
  import type { TabCommand } from "@web/tab-menu.ts";
  import { NEW_TAB, closeMany, closeTab, closeTargets, projectName } from "@web/tabs.ts";
  import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
  import { TitleSkeleton } from "@/components/ui/skeleton";
  import { SideLabel } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import { shakeToLocate } from "@/lib/runes/locate.svelte";
  import { phone as phoneRune } from "@/lib/runes/narrow.svelte";
  import IconButton from "./tabs-bar-icon-button.svelte";
  import PhoneClose from "./tabs-bar-phone-close.svelte";
  import SwipeRow from "./tabs-bar-swipe-row.svelte";
  import TabIcon from "./tabs-bar-tab-icon.svelte";
  import Tab from "./tabs-bar-tab.svelte";
  import { createTriggerSwipe } from "./tabs-bar-trigger-swipe";
  import { GHOST, QUIET_PRESSED, TAB_DRAG_TYPE, justSwiped, rowStatusText, srStatus, status, type TabInfo } from "./tabs-bar";

  interface Props {
    /** GH-402: a strip tab starts (id) or ends (undefined) a drag; App shows what the tab can be dropped on. */
    onDragTab?: (id?: string) => void;
    /** GH-402: the whole strip takes drags that are no strip tab (a dock pane tab, a docked session tab): `active` outlines it while one that fits is dragged, `over` fills it. Native listeners (as `useAreaDrop`). */
    drop?: { active: boolean; over: boolean; accept: (e: { dataTransfer: DataTransfer | null }) => boolean; onOver: () => void; onLeave: () => void; onDrop: (e: globalThis.DragEvent) => void };
    tabs: string[];
    activeId?: string;
    info: (id: string) => TabInfo;
    onSelect: (id: string, click?: boolean) => void;
    onClose: (id: string) => void;
    /** A row of the phone switcher closed by a left swipe or Delete (the list stays open); default `onClose`. The owner can offer Undo. */
    onSwipeClose?: (id: string) => void;
    onMove: (from: string, to: string) => void;
    /** The tab menu's commands for tab `id` (close others / right / all, reopen, copy, reveal); absent: the menu has Move and Close tab only. */
    onTabCommand?: (id: string, c: TabCommand) => void;
    /** Clean up tabs (GH-378): counts and kept line for the whole strip; read when a menu opens. Absent: no cleanup items. */
    cleanupMenu?: () => CleanupMenu;
    /** Runs a cleanup rule. */
    onCleanup?: (rule: CleanupRule) => void;
    /** A closed tab can be reopened. */
    canReopen?: boolean;
    /** Split view (GH-356): the tab menu offers Split right / down per tab (disabled while `canSplit(id)` is false); absent (narrow screen): no split items. */
    canSplit?: (id: string) => boolean;
    /** The tab shown in the split that is not active: marked with the split's icon. */
    splitShown?: { id: string; dir: "row" | "col"; /** Its split, 1 = left or top. */ n: number; /** The split is not drawn for lack of room. */ hidden?: boolean };
    /** The unified refresh of the active main-area pane tab: its pane, why it is blocked (an addon pane), and the action. Absent: no refresh button. */
    refresh?: { pane: PaneId; block?: RefreshBlock; onClick: (pane: PaneId) => void };
    onNew: () => void;
    /** Sidebar toggle (md and up), OpenCode's legacy-layout `sidebar` icon: aria-pressed while the sessions sidebar shows, no pressed fill.
     * Not OpenCode's `grid-plus`: that one opens its Home page, this one only shows and hides the sidebar. */
    home?: boolean;
    onHome?: () => void;
    /** Session tab that shows the title editor. */
    renaming?: string;
    /** The editor was opened from a menu (RenameInput `fromMenu`). */
    renamingFromMenu?: boolean;
    onAction: (id: string, a: SessionAction) => void;
    onRenamed: (id: string, title: string | undefined) => void;
  }


  let { tabs: given, activeId, info, onSelect, onClose, onSwipeClose, onMove, onTabCommand, cleanupMenu, onCleanup, canReopen, canSplit, splitShown, refresh, onNew, home, onHome, renaming, renamingFromMenu, onAction, onRenamed, onDragTab, drop }: Props = $props();

  // The states only the session header showed: error and closed, noted in the switcher below md where the header row is gone.
  const stateNote = (x: TabInfo) => (x.state === "exited" ? t("tui.state.exited") : "");
  const tabs = $derived(given);

  let strip = $state<HTMLDivElement | null>(null);
  let wrap = $state<HTMLDivElement | null>(null);
  let switcher = $state<HTMLDivElement | null>(null);
  let newButton = $state<HTMLButtonElement | null>(null);
  $effect(() => {
    const n = wrap;
    if (!n) return;
    // A strip tab's drag is the tabs' own (reorder); everything else asks `accept`.
    const mine = (e: globalThis.DragEvent) => !!drop && !e.dataTransfer?.types.includes(TAB_DRAG_TYPE) && drop.accept(e);
    const over = (e: globalThis.DragEvent) => {
      if (!mine(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "move";
      if (!drop!.over) drop!.onOver();
    };
    const leave = (e: globalThis.DragEvent) => drop && !n.contains(e.relatedTarget as Node | null) && drop.onLeave();
    const drp = (e: globalThis.DragEvent) => {
      if (!mine(e)) return;
      e.preventDefault();
      drop!.onDrop(e);
    };
    n.addEventListener("dragover", over);
    n.addEventListener("dragleave", leave);
    n.addEventListener("drop", drp);
    return () => {
      n.removeEventListener("dragover", over);
      n.removeEventListener("dragleave", leave);
      n.removeEventListener("drop", drp);
    };
  });
  // Tab to focus once the parent applied a keyboard close or move; none left → the New session button.
  let refocus: { id?: string } | undefined;
  $effect(() => {
    void tabs;
    const r = refocus;
    refocus = undefined;
    if (!r) return;
    ((r.id ? strip?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(r.id)}"] [role="tab"]`) : undefined) ?? newButton)?.focus();
  });
  const closeKeepFocus = (id: string) => {
    refocus = { id: closeTab(tabs, id, activeId ?? id).active };
    onClose(id);
  };
  const tabCommand = (id: string, c: TabCommand) => {
    // Bulk closes: focus goes to the tab that takes over.
    const kind = c === "closeOthers" ? "others" : c === "closeRight" ? "right" : c === "closeAll" ? "all" : undefined;
    // Close others keeps the clicked tab (the owner shows it): focus it.
    if (kind) refocus = { id: kind === "others" ? id : closeMany(tabs, closeTargets(tabs, id, kind), activeId ?? id).active };
    onTabCommand?.(id, c);
  };
  // A cleanup never closes the active tab: focus stays there (the clicked tab may be gone).
  const cleanUp = (rule: CleanupRule) => {
    if (activeId) refocus = { id: activeId };
    onCleanup?.(rule);
  };
  const moveBy = (id: string, by: -1 | 1) => {
    const to = tabs[tabs.indexOf(id) + by];
    if (!to) return;
    refocus = { id };
    onMove(id, to);
  };
  // The count, not the array: `tabs` is a new array on every render with equal props, and the effect below must not re-run for that.
  const tabCount = $derived(tabs.length);
  const activeTab = $derived(activeId);
  $effect(() => {
    void activeTab;
    void tabCount;
    const el = strip;
    const reveal = () => el?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    // The strip narrows on a window resize or sidebar toggle: keep the active tab in view. The observer's first callback (after layout,
    // before paint) is the reveal for this change: a direct call here forced a synchronous layout of the page inside the commit.
    if (!el || typeof ResizeObserver === "undefined") return reveal();
    const ro = new ResizeObserver(reveal);
    ro.observe(el);
    return () => ro.disconnect();
  });
  // Shake to locate: ring the active tab.
  shakeToLocate(() => {
    if (!activeId || activeId === NEW_TAB) return;
    ringLocate(strip?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeId)}"]`));
  });
  // When the last swipe on a switcher row ended: the click that follows it must not select the row (the select commits a selection on click).
  const swiped = { at: -Infinity };
  // Vertical swipe on the switcher button: previous / next tab in the list's order, no wrap.
  const order = $derived(given);
  const trigger = createTriggerSwipe({ order: () => order, activeId: () => activeId, onSelect: (id) => onSelect(id), swiped });
  const showSwitcher = $derived(given.length > 0);
  $effect(() => {
    if (!showSwitcher) return;
    const el = switcher?.querySelector<HTMLElement>('[data-testid="tab-switcher"]');
    return el ? trigger.attach(el) : undefined;
  });
  // Picking the neighbour of the active tab from the phone switcher three times suggests the swipe.
  const phone = phoneRune();
  const tipSwipe = (v: string) => {
    const a = activeId ? order.indexOf(activeId) : -1;
    const b = order.indexOf(v);
    if (phone.current && a >= 0 && b >= 0 && Math.abs(a - b) === 1) offer("phoneSwipe", { phone: phone.current, n: count("adjacentPick") });
  };
  const active = $derived(activeId ? info(activeId) : undefined);
  const sideOf = SideLabel.get();
  // Below sm the session header row is gone: the switcher says where the session is, "<project or project · branch> · <side>".
  const place = (x: TabInfo) => [x.worktree ?? (x.cwd ? projectName(x.cwd) : ""), x.cwd ? sideOf(x.cwd)?.label : ""].filter(Boolean).join(" · ");
  // Only one tab is in the Tab order; arrows, Home and End move between tabs (WAI-ARIA tabs, automatic activation). Delete closes.
  const focusable = $derived(activeId && tabs.includes(activeId) ? activeId : tabs[0]);
  const ring = $derived(tabs);
  const onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    const id = target.closest<HTMLElement>("[data-tab-id]")?.dataset.tabId;
    const at = id ? ring.indexOf(id) : -1;
    if (at < 0 || target.getAttribute("role") !== "tab") return;
    if (e.key === "Delete") return closeKeepFocus(id!);
    const by = e.altKey && e.shiftKey ? { ArrowLeft: -1, ArrowRight: 1 }[e.key] : e.ctrlKey && e.shiftKey ? { PageUp: -1, PageDown: 1 }[e.key] : undefined;
    if (by) {
      e.preventDefault();
      return moveBy(id!, by as -1 | 1);
    }
    const n = ring.length;
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + n, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = ring[to % n]!;
    onSelect(next);
    strip?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(next)}"] [role="tab"]`)?.focus();
  };

  // The switcher's selected value follows the active tab; a swipe-cancelled pick is put back.
  let selected = $state("");
  $effect.pre(() => {
    selected = activeId ?? "";
  });
  let selectOpen = $state(false);
</script>

<!-- Below md: 44px hit areas, 8px apart (touch-target-size, touch-spacing). -->
<div
  bind:this={wrap}
  class={cn("flex min-w-0 flex-1 items-center gap-1.5 max-md:gap-2", drop?.active && "rounded-md -outline-offset-2", drop?.active && (drop.over ? "bg-primary/5 outline-2 outline-primary" : "outline-1 outline-primary/40 outline-dashed"))}
  data-testid="tab-strip-area"
  data-drop-target={drop?.active && drop.over ? "" : undefined}
>
  {#if onHome}
    <IconButton class={`w-9! max-md:hidden ${QUIET_PRESSED}`} label={t("app.tabs.toggleSidebar")} onClick={onHome} pressed={home} testId="tab-home" command="sidebar.toggle">
      <PanelLeftIcon />
    </IconButton>
  {/if}
  <!-- A vertical wheel scrolls the strip sideways, like a browser tab strip. -->
  <!-- svelte-ignore a11y_interactive_supports_focus (roving tabindex lives on the tabs) -->
  <div
    bind:this={strip}
    role="tablist"
    aria-label={t("app.tabs.openSessions")}
    class="hidden min-w-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] md:flex [&::-webkit-scrollbar]:hidden"
    data-testid="tab-strip"
    onwheel={(e) => !e.deltaX && (e.currentTarget.scrollLeft += e.deltaY)}
    onkeydown={onKeyDown}
  >
    {#each tabs as id, i (id)}
      <Tab
        {id}
        t={info(id)}
        active={id === activeId}
        focusable={id === focusable}
        first={i === 0}
        last={i === tabs.length - 1}
        {onSelect}
        {onClose}
        {onMove}
        {onDragTab}
        cleanup={cleanupMenu && onCleanup ? () => cleanupMenu() : undefined}
        onCleanup={cleanupMenu && onCleanup ? cleanUp : undefined}
        onMenuMove={(by) => moveBy(id, by)}
        onMenuClose={() => closeKeepFocus(id)}
        canOthers={tabs.some((x) => x !== id)}
        canRight={i < tabs.length - 1}
        canAll={tabs.length > 0}
        canReopen={!!canReopen}
        canSplit={canSplit?.(id)}
        splitDir={splitShown?.id === id ? splitShown.dir : undefined}
        splitN={splitShown?.id === id ? splitShown.n : undefined}
        splitHidden={splitShown?.id === id && !!splitShown.hidden}
        onCommand={onTabCommand ? (c) => tabCommand(id, c) : undefined}
        renaming={renaming === id}
        menuRename={!!renamingFromMenu}
        onAction={(a) => onAction(id, a)}
        onRenamed={(title) => onRenamed(id, title)}
      />
    {/each}
  </div>
  {#if showSwitcher}
    <div bind:this={switcher} class="flex h-7 min-w-0 flex-1 max-md:h-11 md:hidden">
      <!-- Only a picked row (tap, click, Enter/Space) switches tabs. A pick right after a swipe is undone; a value the select changes by itself (rows changing under the active tab) is no pick. -->
      <Select
        repick
        bind:value={selected}
        bind:open={selectOpen}
        onValueChange={(v) => {
          selected = activeId ?? "";
          if (justSwiped(swiped) || !v) return;
          tipSwipe(v);
          onSelect(v);
        }}
        onOpenChange={(o) => justSwiped(swiped) && (selectOpen = !o)}
      >
        <SelectTrigger
          aria-label={t("app.tabs.switchTab")}
          data-testid="tab-switcher"
          class={`${GHOST} max-md:h-11! min-w-0 flex-1 touch-none overflow-hidden bg-secondary! px-1.5 font-medium text-foreground`}
          {...trigger.props}
        >
          {#if active && activeId}<TabIcon s={status(activeId, active)} cwd={active.cwd} kind={active.kind} />{/if}
          <span {@attach (el) => (trigger.setTitle(el), () => trigger.setTitle(null))} class="flex min-w-0 flex-col text-left">
            <span class="truncate" data-slot="tab-switcher-title">
              {#if active?.titleLoading}<TitleSkeleton title={active.title} />{:else}{active?.title ?? t("app.tabs.openTabs")}{/if}
            </span>
            {#if active && place(active)}<span class="truncate font-normal text-muted-foreground text-xs leading-4" data-slot="tab-switcher-place">{place(active)}</span>{/if}
          </span>
          <span class="ml-auto text-muted-foreground tabular-nums">{given.length}</span>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} side="bottom" align="start" class="w-auto min-w-56 max-w-[calc(100vw-2rem)] overscroll-contain p-0.5">
          {#each given as id (id)}
            {@const x = info(id)}
            {@const s = status(id, x)}
            {@const label = rowStatusText(s, stateNote(x))}
            {@const srName = srStatus(s, stateNote(x))}
            <SwipeRow {id} {swiped} label={srName ? [x.title, place(x), srName].filter(Boolean).join(", ") : undefined} onClose={onSwipeClose ?? onClose}>
              <TabIcon {s} cwd={x.cwd} kind={x.kind} path={x.path} />
              <span class="flex min-w-0 flex-1 flex-col">
                {#if x.titleLoading}<TitleSkeleton title={x.title} />{:else}<span class="truncate">{x.title}</span>{/if}
                {#if place(x)}<span class="truncate text-muted-foreground text-xs leading-4">{place(x)}</span>{/if}
              </span>
              {#if label}<span class="text-muted-foreground text-xs leading-none">{label}</span>{/if}
            </SwipeRow>
          {/each}
        </SelectContent>
      </Select>
    </div>
  {/if}
  {#if activeId}
    <PhoneClose label={t("app.tabs.closeTab", { title: active?.title ?? t("app.tabs.closeTabFallback") })} onClose={() => onClose(activeId)} cleanup={cleanupMenu && onCleanup ? () => cleanupMenu() : undefined} onCleanup={cleanUp} />
  {/if}
  {#if refresh}
    <IconButton label={refreshLabel(refresh.block)} disabled={!!refresh.block} onClick={() => refresh.onClick(refresh.pane)} testId="tab-refresh">
      <RotateCwIcon />
    </IconButton>
  {/if}
  <IconButton label={t("app.tabs.newSession")} onClick={onNew} testId="tab-new" command="session.new" bind:ref={newButton}>
    <PlusIcon />
  </IconButton>
</div>
