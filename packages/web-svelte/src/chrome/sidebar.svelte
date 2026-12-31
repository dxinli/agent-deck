<script lang="ts">
  // Sidebar session list: one collapsible group per known project (per repository), its worktrees as collapsible rows; search by title, project name or branch.
  import { tick, untrack } from "svelte";
  import type { SessionListItem, SessionState, Worktree } from "@agent-deck/protocol";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import ChevronsDownUpIcon from "@lucide/svelte/icons/chevrons-down-up";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";
  import FolderPlusIcon from "@lucide/svelte/icons/folder-plus";
  import FolderXIcon from "@lucide/svelte/icons/folder-x";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import HouseIcon from "@lucide/svelte/icons/house";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import LocateFixedIcon from "@lucide/svelte/icons/locate-fixed";
  import LockIcon from "@lucide/svelte/icons/lock";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SquarePenIcon from "@lucide/svelte/icons/square-pen";
  import XIcon from "@lucide/svelte/icons/x";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import { cn } from "@web/lib/utils";
  import { externalEntries } from "@web/open-external-menu.ts";
  import { POPUP, type SessionAction } from "@web/session-action.ts";
  import type { CleanupScope } from "@web/cleanup.ts";
  import { ringLocate } from "@web/locate.ts";
  import { count, offer, scrolledFar } from "@web/recommendations.ts";
  import { addTag, parseSessionQuery, type FilterTag, type ParsedQuery } from "@web/session-filters.ts";
  import { attentionOnly, byDay, classicGroup, collapseKeys, groupByCwd, groupKey, limitSessions, loadCollapsed, loadSidebarView, MORE, needsAttention, removableWorktree, revealKeys, rowKey, saveCollapsed, saveSidebarView, SHOWN, sortGroups, timeAgo, usableWorktree, VIEW_EVENT, type FilterContext, type MergeContext, type SessionGroup, type SidebarView, type WorktreeRow } from "@web/sessions.ts";
  import { groupEntries, groupSessions } from "@web/sidebar-menus.ts";
  import { projectName } from "@web/tabs.ts";
  import SideIcon from "@/components/app/sides-side-icon.svelte";
  import SideStatusLine from "@/components/app/sides-side-status-line.svelte";
  import SideBadge from "@/components/app/sides.svelte";
  import SessionMenuItems from "@/components/app/session-actions.svelte";
  import type { Attrs } from "@/components/ui/_attrs";
  import { Button } from "@/components/ui/button";
  import { Menu, MenuContent } from "@/components/ui/menu";
  import type { RowMenuRequest } from "@/lib/session-row-menu";
  import { OpenExternalContext, SideLabel, SideState } from "@/lib/context";
  import { labels } from "@/lib/runes/labels.svelte";
  import { locale, t } from "@/lib/runes/i18n.svelte";
  import { shakeToLocate } from "@/lib/runes/locate.svelte";
  import { narrow } from "@/lib/runes/narrow.svelte";
  import IconButton from "./tabs-bar-icon-button.svelte";
  import ProjectAvatar from "./tabs-bar-project-avatar.svelte";
  import SessionSearch from "./session-search.svelte";
  import { emptySearch, lastSegment, OVERLAY, PAD, type Depth } from "./sidebar.ts";
  import SidebarOptions from "./sidebar-options.svelte";
  import SessionRow from "./sidebar-session-row.svelte";
  import RowContextMenu from "./sidebar-menus-row-context-menu.svelte";
  import RowMenu from "./sidebar-menus-row-menu.svelte";
  import type { SideIconRef } from "./sidebar-menus.ts";
  import Tip from "./sidebar-tip.svelte";

  interface Props {
    list: SessionListItem[];
    /** Known project cwds from the daemon, newest first; a project with no session still gets a group. */
    projects: string[];
    /** Git worktrees of each project (session.list); a repository with linked ones shows a row per worktree. */
    worktrees?: Record<string, Worktree[]>;
    /** Repository key of each project with an origin (session.list `origins`) and the Side ids in the daemon's order: the projects of one repository merge into one group. */
    origins?: Record<string, string>;
    sideOrder?: string[];
    /** Live state of a session, falling back to its list state. */
    state: (s: SessionListItem) => SessionState;
    /** Title still a placeholder after a prompt (GH-133): the row shows a skeleton. */
    titleLoading?: (s: SessionListItem) => boolean;
    /** An implicit Resume or external-terminal adoption on a row: it shows busy and ignores clicks. */
    resuming?: (s: SessionListItem) => boolean;
    unread: Set<string>;
    activeId?: string;
    onOpen: (id: string) => void;
    /** New session in this project or worktree, without a directory picker; none: the first known project. */
    onNew: (cwd?: string) => void;
    /** Removes the project from the list; files stay. `all`: every project of a merged group (the group header's Remove). */
    onRemove: (cwd: string, all?: string[]) => void;
    /** New worktree in the project's repository: the Create worktree modal; `quick`: Shift+click or menu "New worktree", at once with a generated name. */
    onNewWorktree?: (cwd: string, quick: boolean) => void;
    /** Remove a linked worktree inside the roots that is not locked (the app confirms first). */
    onRemoveWorktree?: (project: string, path: string) => void;
    /** Pointer enter or focus on a worktree's trash button: the app reads its status ahead (GH-463). */
    onWarmWorktree?: (project: string, path: string) => void;
    /** This page removes the worktree now (the list's `removing` flag covers other clients and reloads). */
    removing?: (path: string) => boolean;
    /** Opens the Clean up dialog (GH-377) for a project's repository. */
    onCleanUp?: (scope: CleanupScope) => void;
    /** "Change name and icon…" of a project (GH-515). */
    onEditProject?: (cwd: string) => void;
    /** Opens the Project settings dialog of a project. */
    /** `side`: the Side title of the project, in a merged group, for the dialog title. */
    onProjectSettings?: (cwd: string, side?: string) => void;
    /** Opens the Databases page focused on this Project. */
    onDatabases?: (cwd: string) => void;
    onOpenProject: () => void;
    /** Session whose row shows the title editor. */
    renaming?: string;
    /** The editor was opened from a menu (RenameInput `fromMenu`). */
    renamingFromMenu?: boolean;
    onAction: (id: string, a: SessionAction) => void;
    /** New title, or undefined when the edit was cancelled. */
    onRenamed: (id: string, title: string | undefined) => void;
    /** `/resume` (GH-100): each new `seq` puts `text` into the search box, focuses it and puts the caret at the end. */
    search?: { text: string; seq: number };
    /** Reveal in sidebar (tab menu, GH-359): each new value runs Select active session with focus. */
    reveal?: number;
    /** Copy path of a project or worktree row; the app copies and toasts. */
    onCopy?: (text: string, what: string) => void;
  }

  let { list, projects, worktrees, origins, sideOrder, state: stateOf, titleLoading, resuming, unread, activeId, onOpen, onNew, onRemove, onNewWorktree, onRemoveWorktree, onWarmWorktree, removing, onCleanUp, onEditProject, onProjectSettings, onDatabases, onOpenProject, renaming, renamingFromMenu, onAction, onRenamed, search, reveal: revealSeq, onCopy }: Props = $props();

  const emptyId = $props.id();
  const loc = locale();
  // Project names and icons follow the Labels setting.
  const lbl = labels();
  const isNarrow = narrow();
  const sideOf = SideLabel.get();
  const sideInfo = SideState.get().of;
  const openExtRef = OpenExternalContext.get();
  const openExt = $derived(openExtRef.current);
  /** "Open in <app>" entries of a project or worktree folder; none for a folder that cannot open an app. */
  const appsOf = (cwd: string) => {
    const ext = openExt;
    if (!ext || !ext.canOpen(cwd)) return [];
    return externalEntries({ isDir: true, editors: ext.editors, local: ext.isLocal(cwd), remote: ext.isRemote(cwd) || !!ext.remoteBrowser }).map((x) => ({
      id: x.testId,
      label: x.label,
      disabled: x.disabled,
      onSelect: () => ext.run(cwd, x.how, cwd, { isDir: true }),
    }));
  };
  // Relative times and day groups move on without a list refresh.
  let now = $state(Date.now());
  $effect(() => {
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 60_000);
    return () => clearInterval(timer);
  });
  const ago = (ms: number) => (void loc.locale, timeAgo(ms, now));
  const dayGroups = (sessions: SessionListItem[]) => (void loc.locale, byDay(sessions, now));
  const pname = (cwd: string) => (void lbl.current, projectName(cwd));

  let tags = $state.raw<FilterTag[]>([]);
  let text = $state("");
  const query = $derived<ParsedQuery>({ tags, text: text.trim() });
  let searchOpen = $state(false);
  let searchEl = $state<HTMLInputElement | null>(null);
  let searchButton = $state<HTMLButtonElement | null>(null);
  async function openSearch() {
    searchOpen = true;
    await tick();
    searchEl?.focus();
  }
  async function closeSearch(restoreFocus = true) {
    searchOpen = false;
    tags = [];
    text = "";
    if (!restoreFocus) return;
    await tick();
    searchButton?.focus();
  }
  // A long scroll through the list, then 200 ms of stillness, suggests the search box.
  let scrolls: { t: number; top: number }[] = [];
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const onListScroll = (e: Event & { currentTarget: HTMLElement }) => {
    const el = e.currentTarget;
    const at = Date.now();
    scrolls = [...scrolls.filter((x) => at - x.t <= 10_000), { t: at, top: el.scrollTop }];
    clearTimeout(stopTimer);
    stopTimer = setTimeout(() => offer("searchSessions", { far: scrolledFar(scrolls, Date.now(), el.clientHeight), empty: !text && !tags.length }, () => void openSearch()), 200);
  };
  $effect(() => () => clearTimeout(stopTimer));
  const applySearch = async () => {
    if (!search) return;
    const p = parseSessionQuery(search.text);
    const next = p.text ? `${p.text} ` : "";
    tags = p.tags.reduce(addTag, [] as FilterTag[]);
    text = next;
    searchOpen = true;
    await tick();
    const input = searchEl;
    input?.focus();
    input?.setSelectionRange(next.length, next.length);
  };
  // Per request (seq), not per object: App may pass a new `search` object with the same seq.
  // A $derived only notifies when the number changes; reading `search` in the effect would rerun it for every new object.
  const searchSeq = $derived(search?.seq);
  $effect(() => {
    void searchSeq;
    untrack(() => void applySearch());
  });
  let view = $state.raw<SidebarView>(loadSidebarView());
  const setView = (patch: Partial<SidebarView>) => {
    const next = { ...loadSidebarView(), ...view, ...patch };
    view = next;
    saveSidebarView(next);
  };
  // Settings > Layout > Sidebar changes the same setting.
  $effect(() => {
    const sync = () => (view = loadSidebarView());
    window.addEventListener(VIEW_EVENT, sync);
    return () => window.removeEventListener(VIEW_EVENT, sync);
  });
  let collapsed = $state.raw(loadCollapsed());
  const toggle = (cwd: string) => {
    const next = new Set(collapsed);
    if (!next.delete(cwd)) next.add(cwd);
    saveCollapsed(next);
    collapsed = next;
  };

  // Sessions shown per group or row key (not persisted); a row's id to focus once "Load more" has shown it.
  let limits = $state<Record<string, number>>({});
  let focusId: string | undefined;
  let listEl = $state<HTMLElement | null>(null);
  $effect(() => {
    void limits;
    if (focusId) listEl?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(focusId)}"]`)?.focus();
    focusId = undefined;
  });
  const keepAttention = (s: SessionListItem) => needsAttention(s, { activeId, state: stateOf, unread });
  const merge = $derived<MergeContext | undefined>(view.merge && origins ? { origins, sideOf: (cwd) => sideInfo(cwd)?.id ?? LOCAL_SIDE, sideOrder: sideOrder ?? [], worktrees: worktrees ?? {}, sideLabel: (cwd) => sideOf(cwd)?.label } : undefined);
  // The menu item shows when merging can matter: several Sides, or two projects of one repository.
  const canMerge = $derived((sideOrder?.length ?? 0) > 1 || (origins ? new Set(Object.values(origins)).size < Object.keys(origins).length : false));
  const sideName = (cwd: string) => sideOf(cwd)?.label ?? sideInfo(cwd)?.label ?? t("sidebar.filter.thisMachine");
  const filters: FilterContext = { sideName, stateOf: (s) => stateOf(s), attention: (s) => keepAttention(s), get showMissing() { return view.showMissing; } };
  const values = () => ({ projects, worktrees: worktrees ?? {}, sideName, sideId: (cwd: string) => sideInfo(cwd)?.id ?? LOCAL_SIDE, sideOrder: sideOrder ?? [] });
  const shown = $derived.by(() => {
    void loc.locale;
    void lbl.current;
    const grouped = groupByCwd(list, query, projects, worktrees, merge, filters);
    return sortGroups(grouped, view.sort);
  });
  const searching = $derived(!!query.text || query.tags.length > 0);
  const filtering = $derived(view.needsAttention && !searching);
  const filtered = $derived(filtering ? attentionOnly(shown, keepAttention) : undefined);
  const kept = $derived(filtered ? filtered.groups : shown);
  // Classic: the worktrees' sessions merge into the project's list (no worktree rows); `branches` labels those of a linked worktree.
  const classic = $derived(view.layout === "classic");
  const arranged = $derived.by(() => {
    const branches = new Map<string, string>();
    const rowSides = new Map<string, string>();
    const groups = classic
      ? kept.map((g) => {
          const c = classicGroup(g);
          c.branch.forEach((b, id) => branches.set(id, b));
          c.side.forEach((cwd, id) => rowSides.set(id, cwd));
          return c.group;
        })
      : kept;
    return { branches, rowSides, groups };
  });
  const groups = $derived(arranged.groups);
  // Search can match hundreds of sessions: building every row in one task held the next keypress for hundreds of
  // milliseconds. A large search renders the first SEARCH_FIRST matches at once (enough to fill the viewport; and every
  // small search renders everything, so tests and short lists are unchanged), and keeps the rest as fixed-height
  // placeholders that mount their real row only as they scroll near the viewport (content-visibility still keeps
  // off-screen paint cheap). Scrolling mounts a row once; a mounted row stays mounted while the list lives.
  const SEARCH_FIRST = 20;
  const totalSearchRows = $derived.by(() => {
    let n = 0;
    for (const g of groups) {
      n += g.sessions.length;
      for (const r of g.worktrees) n += r.sessions.length;
    }
    return n;
  });
  const lazySearch = $derived(searching && totalSearchRows > SEARCH_FIRST);
  const eagerIds = $derived.by(() => {
    const ids = new Set<string>();
    if (!searching) return ids;
    for (const g of groups) {
      for (const s of g.sessions) {
        ids.add(s.id);
        if (ids.size >= SEARCH_FIRST) return ids;
      }
      for (const r of g.worktrees) {
        for (const s of r.sessions) {
          ids.add(s.id);
          if (ids.size >= SEARCH_FIRST) return ids;
        }
      }
    }
    return ids;
  });
  let mountedIds = $state.raw<ReadonlySet<string>>(new Set());
  let rowObserver: IntersectionObserver | undefined;
  $effect(() => {
    const root = listEl;
    if (!root || typeof IntersectionObserver === "undefined") {
      rowObserver = undefined;
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        let next: Set<string> | undefined;
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const id = (e.target as HTMLElement).dataset.lazyRow;
          observer.unobserve(e.target);
          if (!id) continue;
          next ??= new Set(mountedIds);
          next.add(id);
        }
        if (next && next.size !== mountedIds.size) mountedIds = next;
      },
      { root, rootMargin: "600px 0px" },
    );
    rowObserver = observer;
    for (const el of root.querySelectorAll<HTMLElement>("[data-lazy-row]")) observer.observe(el);
    return () => {
      observer.disconnect();
      if (rowObserver === observer) rowObserver = undefined;
    };
  });
  const observeRow = (el: HTMLElement) => {
    rowObserver?.observe(el);
    return () => rowObserver?.unobserve(el);
  };
  // One side status line per side: under its first listed project; in a merged group under the first row of that Side (in the flat
  // layout under the header: it has no rows).
  const status = $derived.by(() => {
    const statusAt = new Map<string, string[]>();
    const statusRows = new Set<string>();
    const seenSides = new Set<string>();
    for (const g of kept) {
      for (const [path, cwd] of g.repo ? g.worktrees.map((r) => [r.path, r.project ?? r.path] as const) : [[g.cwd, g.cwd] as const]) {
        const sid = sideInfo(cwd)?.id;
        if (!sid || seenSides.has(sid)) continue;
        seenSides.add(sid);
        if (g.repo && !classic) statusRows.add(path);
        else statusAt.set(groupKey(g), [...(statusAt.get(groupKey(g)) ?? []), cwd]);
      }
    }
    return { statusAt, statusRows };
  });
  // Menu targets come from the unfiltered, unsearched groups: search and Needs attention never shrink what an action covers.
  const unfiltered = $derived(groupByCwd(list, "", projects, worktrees, merge, filters));
  const baseGroup = (cwd: string) => unfiltered.find((g) => g.cwd === cwd);
  const menuBase = (prefix: string) => ({
    prefix,
    needsAttention: view.needsAttention,
    setNeedsAttention: (needsAttention: boolean) => setView({ needsAttention }),
  });
  const sideIcon = (cwd: string): SideIconRef => ({ sideCwd: cwd });
  /** The Side of each project of a merged group with several Sides, in the order of its rows; empty for any other group. */
  const sidesOf = (g: SessionGroup) =>
    g.repo && g.sides!.length > 1
      ? g.sides!.map((id) => {
          const cwd = g.members.find((m) => (sideInfo(m)?.id ?? LOCAL_SIDE) === id) ?? g.cwd;
          return { cwd, title: sideOf(cwd)?.label ?? lastSegment(cwd) };
        })
      : [];
  /** v1 Databases discovers Hub-local Projects only: a Side's project has no Databases block to jump to. */
  const localProject = (cwd: string) => (sideInfo(cwd)?.id ?? LOCAL_SIDE) === LOCAL_SIDE;
  const localMerged = (g: SessionGroup) => mergedProjects(g).filter((m) => localProject(m.cwd));
  const databasesMenu = (g: SessionGroup) => {
    if (!onDatabases) return undefined;
    if (!g.repo) return localProject(g.cwd) ? () => onDatabases(g.cwd) : undefined;
    const local = localMerged(g);
    if (local.length > 1) return local.map((m) => ({ label: `${t("sidebar.menu.databases")} · ${m.title}`, icon: sideIcon(m.cwd), onSelect: () => onDatabases(m.cwd) }));
    return local.length === 1 ? () => onDatabases(local[0]!.cwd) : undefined;
  };
  /** A Side's state in words for the Sides tooltip. */
  const sideStateText = (cwd: string) => {
    const st = sideInfo(cwd)?.state ?? "ready";
    return t(st === "ready" ? "sidebar.sideState.ready" : st === "error" ? "sidebar.sideState.error" : st === "off" ? "sidebar.sideState.off" : "sidebar.sideState.starting");
  };
  /** The added projects of a merged group in the order of its main rows (one Project settings item each), titled by Side and clone folder. */
  const mergedProjects = (g: SessionGroup) => {
    if (!g.repo) return [];
    const full = baseGroup(g.cwd) ?? g;
    const rows = full.worktrees.filter((r) => r.main);
    return rows.map((r) => {
      const cwd = r.project ?? r.path;
      return { cwd, title: [sideOf(cwd)?.label, r.clone].filter(Boolean).join(" · ") || lastSegment(cwd) };
    });
  };
  /** Whether a project's main checkout is inside the roots, so a worktree can be created there. */
  const canWorktree = (cwd: string) => !!worktrees?.[cwd]?.some((w) => w.main && !w.outsideRoots);
  /** Menu of a project row: context menu (prefix group-menu-) and kebab below md (project-menu-). */
  const groupMenu = (g: SessionGroup, prefix: string) => () =>
    groupEntries({
      ...menuBase(prefix),
      newSession: () => onNew(g.cwd),
      copyPath: onCopy && (() => (count("copyPath"), onCopy(g.cwd, "path"))),
      newWorktree:
        onNewWorktree &&
        (mergedProjects(g).length > 1
          ? (() => {
              const own = mergedProjects(g)
                .filter((m) => canWorktree(m.cwd))
                .map((m) => ({ label: t("sidebar.menu.createWorktreeSide", { side: m.title }), icon: sideIcon(m.cwd), onSelect: () => onNewWorktree(m.cwd, false) }));
              return own.length ? own : undefined;
            })()
          : canWorktree(g.cwd)
            ? (quick: boolean) => onNewWorktree(g.cwd, quick)
            : undefined),
      rename: onEditProject && (() => onEditProject(g.cwd)),
      projectSettings:
        onProjectSettings &&
        (mergedProjects(g).length > 1
          ? mergedProjects(g).map((m) => ({ label: t("sidebar.projectSettingsSide", { side: m.title }), icon: sideIcon(m.cwd), onSelect: () => onProjectSettings(m.cwd, m.title) }))
          : () => onProjectSettings(g.cwd, g.repo ? sideOf(g.cwd)?.label : undefined)),
      databases: databasesMenu(g),
      cleanUp: onCleanUp && (() => onCleanUp(g.repo ? { kind: "repository", cwds: g.members, name: pname(g.cwd) } : { kind: "project", cwd: g.cwd })),
      apps: appsOf(g.cwd),
      info: sidesOf(g).map((x) => ({ icon: sideIcon(x.cwd), label: x.title })),
      tail: { id: `${prefix}remove`, label: t("sidebar.menu.removeFromList"), onSelect: () => (g.repo ? onRemove(g.cwd, g.members) : onRemove(g.cwd)) },
    });
  const isBusy = (r: WorktreeRow) => !!(r.removing || removing?.(r.path));
  /** Menu of a worktree row; the main row of a project in a merged group also acts for that project (its Project settings, Remove from list). */
  const rowMenu = (g: SessionGroup, r: WorktreeRow, label: string, prefix: string) => () => {
    const project = r.project ?? g.cwd;
    const member = !!g.repo && r.main;
    return groupEntries({
      ...menuBase(prefix),
      newSession: !usableWorktree(r) || isBusy(r) ? undefined : () => onNew(r.path),
      copyPath: onCopy && (() => (count("copyPath"), onCopy(r.path, "path"))),
      newWorktree: member && onNewWorktree && canWorktree(project) ? (quick) => onNewWorktree(project, quick) : undefined,
      cleanUp: member && onCleanUp ? () => onCleanUp({ kind: "project", cwd: project }) : undefined,
      apps: appsOf(r.path),
      info: g.repo && g.sides!.length > 1 ? [{ icon: sideIcon(project), label: [sideOf(project)?.label, r.path].filter(Boolean).join(" · ") }] : undefined,
      projectSettings: member && onProjectSettings ? () => onProjectSettings(project, sideOf(project)?.label) : undefined,
      databases: member && onDatabases && localProject(project) ? () => onDatabases(project) : undefined,
      tail: member
        ? { id: `${prefix}remove`, label: t("sidebar.menu.removeFromList"), onSelect: () => onRemove(project) }
        : onRemoveWorktree && !isBusy(r) && removableWorktree(worktrees?.[project] ?? [], r)
          ? { id: `${prefix}remove`, label: t("sidebar.menu.deleteWorktree"), onSelect: () => onRemoveWorktree(project, r.path) }
          : undefined,
    });
  };
  const activeSession = $derived(list.find((s) => s.id === activeId));
  // One shared menu for every session row: mounting a bits-ui menu tree per row made a search over hundreds of
  // sessions rebuild hundreds of menu roots before the next frame could paint.
  let sessionMenu = $state.raw<RowMenuRequest>();
  let sessionMenuOpen = $state(false);
  const openSessionMenu = (req: RowMenuRequest) => {
    // The `...` button toggles its own menu (pointerdown opens, a second pointerdown closes); another row's replaces it.
    if (sessionMenuOpen && sessionMenu?.rowId === req.rowId && sessionMenu.kind === req.kind && sessionMenu.anchor === req.anchor) {
      sessionMenuOpen = false;
      return;
    }
    sessionMenu = req;
    sessionMenuOpen = true;
  };
  // Select active session: open what hides the row (clearing a search first), then scroll to it; `focus`: move the focus to it; `ring`: ring it (shake to locate, never moves the focus).
  let pendingReveal = $state<{ id: string; focus: boolean; ring: boolean }>();
  const activeKeys = $derived(activeSession ? revealKeys(activeSession.id, unfiltered) : undefined);
  const revealActive = (focus: boolean, ring = false) => {
    const keys = activeKeys;
    if (!activeSession || !keys) return;
    if (focus || ring) {
      tags = [];
      text = "";
    }
    const open = new Set(collapsed);
    for (const k of keys) open.delete(k);
    saveCollapsed(open);
    collapsed = open;
    pendingReveal = { id: activeSession.id, focus, ring };
  };
  // One-shot: a value present at mount (the list remounts after a re-pair) was served already.
  let servedReveal = untrack(() => revealSeq);
  $effect(() => {
    const seq = revealSeq;
    untrack(() => {
      if (seq && seq !== servedReveal) revealActive(true);
      servedReveal = seq;
    });
  });
  const known = $derived(!!activeKeys);
  const alwaysSelect = $derived(view.alwaysSelect);
  $effect(() => {
    const on = alwaysSelect;
    void activeId;
    const isKnown = known;
    untrack(() => {
      if (on && isKnown) revealActive(false);
    });
  });
  $effect(() => {
    const r = pendingReveal;
    if (!r) return;
    pendingReveal = undefined;
    const find = () => listEl?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(r.id)}"]`);
    const run = (row: HTMLElement | null | undefined) => {
      if (!r.ring) row?.scrollIntoView?.({ block: "nearest" });
      if (r.focus) row?.focus();
      if (r.ring) ringLocate(row);
    };
    const row = find();
    if (row) return run(row);
    // The reveal opened the groups that hid the row in this same pass (a list mounted with the reveal on): the row is in the DOM after the next update.
    void tick().then(() => run(find()));
  });
  // Shake to locate: reveal the active row like Select active session (no focus move), then ring it.
  shakeToLocate(() => {
    const el = listEl;
    const r = el?.getBoundingClientRect();
    // A hidden sidebar (display none, or a closed drawer moved off screen to the left) stays as it is.
    if (known && el?.checkVisibility?.() !== false && !(r && r.width > 0 && r.right <= 0)) revealActive(false, true);
  });
  const setCollapsedKeys = (update: (c: Set<string>) => Iterable<string>) => {
    const next = new Set(update(collapsed));
    saveCollapsed(next);
    collapsed = next;
  };
  const allKeys = $derived(collapseKeys(groups));
  const expandAll = () => setCollapsedKeys(() => []);
  const collapseAll = () => setCollapsedKeys((c) => [...c, ...allKeys]);
  /** Every project (and worktree) group is open: one icon toggles the tree, as the Files tree's does. */
  const allExpanded = $derived(!allKeys.some((k) => collapsed.has(k)));
  const toggleAll = () => (allExpanded ? collapseAll() : expandAll());
  // While searching every match shows, also in collapsed groups and rows.
  const isOpen = (key: string) => searching || !collapsed.has(key);
  const emptyText = $derived(t(filtering ? "sidebar.noAttentionSessions" : "sidebar.noSessionsYet"));
  const treeHint = $derived(searching ? t("sidebar.clearSearchFirst") : "");
  const sessionsAlways = (s: SessionListItem) => s.id === activeId || stateOf(s) === "running" || stateOf(s) === "needs_input";
</script>

{#snippet header()}
  <div class="flex min-h-7 items-center gap-1 pl-1.5 max-md:min-h-11">
    {#if !searchOpen}
      <!-- The folder icon is the header's title action, in place of the "Projects" label; the list controls stay right. -->
      <IconButton label={t("sidebar.openProject")} onClick={onOpenProject} testId="open-project">
        <FolderPlusIcon />
      </IconButton>
    {/if}
    {#if projects.length}
      {#if searchOpen}
        <SessionSearch
          {tags}
          {text}
          {values}
          bind:inputRef={searchEl}
          onChange={(next, to) => {
            tags = next;
            text = to;
          }}
          onClose={() => void closeSearch()}
          onDismiss={() => void closeSearch(false)}
        />
        <IconButton label={t("sidebar.closeSearch")} onClick={() => void closeSearch()} testId="sidebar-search-close">
          <XIcon />
        </IconButton>
      {:else}
        <IconButton bind:ref={searchButton} label={t("sidebar.searchSessions")} onClick={openSearch} testId="sidebar-search-toggle">
          <SearchIcon />
        </IconButton>
      {/if}
    {/if}
    {#if !searchOpen}
      <div class="ml-auto flex shrink-0 items-center gap-0.5">
        {#if projects.length}
          {#if !view.alwaysSelect}
            <IconButton label={t(known ? "sidebar.selectActive" : "sidebar.selectActiveNone")} disabled={!known} onClick={() => revealActive(true)} testId="sidebar-select-active">
              <LocateFixedIcon />
            </IconButton>
          {/if}
          {#if !isNarrow.current}
            <IconButton label={`${t(allExpanded ? "sidebar.collapseAll" : "sidebar.expandAll")}${treeHint}`} disabled={searching} onClick={toggleAll} testId="sidebar-toggle-all">
              {#if allExpanded}<ChevronsDownUpIcon />{:else}<ChevronsUpDownIcon />{/if}
            </IconButton>
          {/if}
          <SidebarOptions {view} onView={setView} {canMerge} onExpand={expandAll} onCollapse={collapseAll} {treeHint} narrow={isNarrow.current} />
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet row(x: SessionListItem, d: Depth)}
  <SessionRow
    s={x}
    ago={ago(x.lastActivity)}
    st={stateOf(x)}
    loading={!!titleLoading?.(x)}
    resuming={!!resuming?.(x)}
    unread={unread.has(x.id)}
    active={x.id === activeId}
    renaming={renaming === x.id}
    menuRename={!!renamingFromMenu}
    depth={d}
    {classic}
    branch={arranged.branches.get(x.id)}
    sideCwd={arranged.rowSides.get(x.id)}
    lang={loc.locale}
    menuOpen={sessionMenuOpen && sessionMenu?.rowId === x.id}
    onMenu={openSessionMenu}
    {onOpen}
    {onAction}
    {onRenamed}
  />
{/snippet}

{#snippet days(all: SessionListItem[], depth: 0 | 1, key: string, name: string)}
  <!-- While searching every match shows; the active, running and needs-input sessions always do. -->
  {@const limited = searching ? { shown: all, hidden: undefined } : limitSessions(all, limits[key] ?? SHOWN, sessionsAlways)}
  {@const sessions = limited.shown}
  {@const dayList = view.dayHeaders ? dayGroups(sessions) : sessions.length ? [{ title: "", sessions }] : []}
  {#each dayList as day (day.title)}
    <div>
      <!-- OpenCode Home day label: 28px, muted, weight 440, aligned with the row titles. -->
      {#if day.title}
        <h4 class={cn("flex h-7 items-center font-normal text-muted-foreground text-sm", PAD[depth])} data-testid="day-header" data-part="day-header">
          {day.title}
        </h4>
      {/if}
      <ul class="flex flex-col gap-0.5">
        {#each day.sessions as s (s.id)}
          {#if lazySearch && !eagerIds.has(s.id) && !mountedIds.has(s.id) && pendingReveal?.id !== s.id}
            <li class="h-10 max-md:h-11" data-lazy-row={s.id} aria-hidden="true" {@attach observeRow}></li>
          {:else}
            {@render row(s, depth)}
          {/if}
        {/each}
      </ul>
    </div>
  {/each}
  {#if limited.hidden}
    {@const hiddenId = limited.hidden.id}
    <button
      class={cn("flex h-8 w-full items-center rounded-md text-left text-muted-foreground text-sm outline-none transition-colors hover:bg-secondary/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none max-md:h-11 pointer-coarse:h-11", PAD[depth])}
      onclick={() => {
        focusId = hiddenId;
        limits = { ...limits, [key]: (limits[key] ?? SHOWN) + MORE };
      }}
      aria-label={t("sidebar.loadMoreIn", { name })}
      data-testid="load-more"
    >
      {t("sidebar.loadMore")}
    </button>
  {/if}
{/snippet}

{#if !projects.length}
  <div class="flex flex-col gap-2">
    {@render header()}
    <p class="px-1.5 text-muted-foreground text-sm">{t("sidebar.noProjects")}</p>
    <Button variant="secondary" size="sm" class="mx-1.5 self-start max-md:h-11" onclick={onOpenProject} data-testid="empty-open-project">
      <FolderPlusIcon /> {t("sidebar.addProject")}
    </Button>
  </div>
{:else}
  <div class="flex min-h-0 flex-col gap-2">
    {@render header()}
    {#if filtering}
      <p class="flex items-center gap-2 px-1.5 text-muted-foreground text-xs max-md:min-h-11" data-testid="needs-attention-chip">
        <span>{t("sidebar.needsAttentionChip", { count: filtered!.hiddenTotal })}</span>
        <button type="button" class="cursor-pointer rounded text-foreground underline outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:px-2" onclick={() => setView({ needsAttention: false })} data-testid="needs-attention-show-all">
          {t("sidebar.showAll")}
        </button>
      </p>
    {/if}
    <nav class="-mx-1 flex min-h-0 flex-col gap-2 overflow-y-auto px-1" aria-label={t("sidebar.sessions")} data-testid="session-list" bind:this={listEl} onscroll={onListScroll}>
      <span id={emptyId} hidden>{t("sidebar.emptyRow")}</span>
      {#if !groups.length}
        <p class="px-1.5 text-muted-foreground text-sm">
          {#if searching}{emptySearch(query, projects)}{:else if filtering}{t("sidebar.noAttentionShowAll")}{:else}{t("sidebar.noSessionsYet")}{/if}
        </p>
      {/if}
      {#each groups as g (groupKey(g))}
        {@const open = isOpen(groupKey(g))}
        {@const sidesLabel = g.repo && g.sides!.length > 1 ? t("sidebar.sidesCount", { count: g.sides!.length }) : undefined}
        {@const groupSides = sidesOf(g)}
        {#snippet groupTip()}
          <span class="font-medium">{pname(g.cwd)}</span>
          {#if sidesLabel}
            {#each groupSides as x (x.cwd)}
              <span class="flex items-center gap-1.5">
                <SideIcon cwd={x.cwd} class="text-background" />
                <span>{x.title}</span>
                <span class="opacity-70">· {sideStateText(x.cwd)}</span>
              </span>
            {/each}
          {:else}
            <span class="opacity-70">{g.cwd}</span>
          {/if}
        {/snippet}
        {#snippet groupToggle({ props }: { props: Attrs })}
          <button
            {...props}
            class="flex h-7 w-full items-center gap-2 rounded-md pr-1.5 pl-1.5 text-left max-md:pr-14 text-muted-foreground text-sm outline-none transition-colors hover:bg-secondary/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none max-md:h-11"
            aria-expanded={open}
            aria-label={sidesLabel ? t("sidebar.sidesNames", { name: pname(g.cwd), count: g.sides!.length, sides: groupSides.map((x) => x.title).join(", ") }) : sideOf(g.cwd) ? `${pname(g.cwd)} (${sideOf(g.cwd)!.label})` : undefined}
            onclick={() => toggle(groupKey(g))}
            data-testid="group-toggle"
            data-part="group-toggle"
          >
            <ProjectAvatar cwd={g.cwd} />
            <span class="min-w-0 truncate font-medium">{pname(g.cwd)}</span>
            {#if sidesLabel}
              <span class="inline-flex h-4 shrink-0 select-none items-center gap-1 whitespace-nowrap rounded-xs border-[0.5px] bg-muted px-1 font-[530] text-[11px] text-muted-foreground leading-none tabular-nums" data-testid="sides-chip">
                {sidesLabel}
              </span>
            {:else}
              <SideBadge cwd={g.cwd} short />
            {/if}
            {#if filtering && !!g.hidden}<span class="shrink-0 font-normal text-faint text-xs" data-testid="hidden-count">{t("sidebar.hiddenCount", { count: g.hidden })}</span>{/if}
            <ChevronRightIcon class={cn("ml-auto size-4 shrink-0 text-faint transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden="true" />
          </button>
        {/snippet}
        <section data-testid="session-group" data-cwd={g.cwd}>
          <RowContextMenu testId="group-menu" entries={groupMenu(g, "group-menu-")}>
            {#snippet children({ props })}
              <h3 {...props} class="relative">
                <Tip trigger={groupToggle} tip={groupTip} />
                <!-- Touch has no right-click: the kebab opens the same project menu (New session, Create worktree,
                     Remove…). On a desktop the row lists no actions: its right-click menu has them, and the right edge
                     stays the collapse chevron's. -->
                {#if isNarrow.current}
                  <span class="absolute inset-y-0 right-0.5 flex items-center gap-2">
                    <RowMenu label={pname(g.cwd)} testId="project-menu" entries={groupMenu(g, "project-menu-")} />
                  </span>
                {/if}
              </h3>
            {/snippet}
          </RowContextMenu>
          <!-- A collapsed merged group renders no rows: the lines meant for its rows show under the header then. -->
          {#each [...(status.statusAt.get(groupKey(g)) ?? []), ...(open ? [] : g.worktrees.filter((r) => status.statusRows.has(r.path)).map((r) => r.project ?? r.path))] as cwd (cwd)}
            <SideStatusLine {cwd} />
          {/each}
          {#if !searching && open && !g.sessions.length && !g.worktrees.length}<p class="py-1 pl-7 text-muted-foreground text-sm">{emptyText}</p>{/if}
          {#if open}{@render days(g.sessions, 0, g.cwd, pname(g.cwd))}{/if}
          {#if open}
            {#each g.worktrees as r (r.path)}
              {@const rowOpen = isOpen(rowKey(r.path))}
              {@const kind = t(r.main ? "sidebar.kindMain" : r.missing ? "sidebar.kindMissingWorktree" : "sidebar.kindWorktreeCap")}
              {@const branch = r.branch ?? lastSegment(r.path)}
              <!-- The project the row belongs to; in a merged group with several Sides the row has its Side icon; the Side title and the kind are in the accessible name and the tooltip. -->
              {@const project = r.project ?? g.cwd}
              {@const rowSide = g.repo && g.sides!.length > 1 ? sideOf(project) : undefined}
              {@const clone = g.repo && r.clone ? ` · ${r.clone}` : ""}
              <!-- Below md: only what follows the last "/" (the ticket part of "user/GH-1-fix"); the full name is the aria label and tooltip. Two rows of the project with the same tail keep the full branch; counted on all its rows, not just the searched ones. -->
              {@const sameTail = (g.repo ? g.worktrees.filter((w) => w.side === r.side) : (worktrees?.[g.cwd] ?? g.worktrees)).filter((w) => lastSegment(w.branch ?? lastSegment(w.path)) === lastSegment(branch)).length > 1}
              {@const shortBranch = sameTail ? branch : lastSegment(branch)}
              {@const label = `${rowSide ? `${rowSide.label} · ` : ""}${kind} : ${branch}${clone}`}
              <!-- The row text is the branch only: the kind is the row icon (house, branch), the Side an icon; the name and the tooltip say both. -->
              {@const rowText = `${isNarrow.current ? shortBranch : branch}${clone}`}
              {@const busy = isBusy(r)}
              <!-- A linked worktree with no session at all is one line: no chevron, a click starts a session there. -->
              {@const compact = !r.main && usableWorktree(r) && !r.sessions.length && !baseGroup(g.cwd)?.worktrees.find((x) => x.path === r.path)?.sessions.length}
              {#snippet worktreeTip()}
                <span>{`${rowSide ? `${rowSide.label} · ` : ""}${kind}`}</span>
                <span class="font-medium">{`${branch}${clone}`}</span>
                <span class="opacity-70">{r.missing ? t("sidebar.missingWorktreeTitle", { path: r.path }) : r.outsideRoots ? t("sidebar.outsideRootsTitle", { path: r.path }) : r.path}</span>
              {/snippet}
              {#snippet worktreeToggle({ props }: { props: Attrs })}
                <button
                  {...props}
                  class={cn("flex h-7 w-full items-center gap-2 rounded-md pl-6 text-left text-sm outline-none transition-colors hover:bg-secondary/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none max-md:h-11 max-md:pr-26 pointer-coarse:pr-26", r.outsideRoots ? "pr-8" : "pr-1.5", "text-muted-foreground", r.missing && "opacity-60")}
                  aria-expanded={compact ? undefined : rowOpen}
                  onclick={() => (compact ? onNew(r.path) : toggle(rowKey(r.path)))}
                  aria-label={`${label}${r.outsideRoots ? ` ${t("sidebar.outsideRoots")}` : ""}${busy ? `, ${t("sidebar.removing")}` : ""}`}
                  aria-describedby={compact ? emptyId : undefined}
                  data-testid="worktree-toggle"
                  data-empty={compact || undefined}
                >
                  {#if busy}
                    <LoaderCircleIcon class="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  {:else if r.main}
                    <HouseIcon class="size-4 shrink-0 text-foreground" aria-hidden="true" data-testid="main-mark" />
                  {:else if r.missing}
                    <FolderXIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />
                  {:else}
                    <GitBranchIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />
                  {/if}
                  {#if rowSide}<SideIcon cwd={project} />{/if}
                  <span class={cn("min-w-0 truncate", r.main ? "font-medium text-foreground" : compact ? "font-normal" : "font-medium")}>{rowText}</span>
                  {#if r.missing}
                    <span class="shrink-0 text-faint text-xs" data-testid="worktree-missing">{t("sidebar.missing")}</span>
                  {/if}
                  {#if busy}
                    <span class="shrink-0 text-xs" data-testid="worktree-removing">{t("sidebar.removing")}</span>
                  {/if}
                  {#if !compact}<ChevronRightIcon class={cn("ml-auto size-4 shrink-0 text-faint transition-transform motion-reduce:transition-none", rowOpen && "rotate-90")} aria-hidden="true" />{/if}
                </button>
              {/snippet}
              <div data-testid="worktree-row" data-path={r.path} data-missing={r.missing ? "true" : undefined}>
                <!-- OpenCode WorkspaceHeader: house or branch icon, <branch>, chevron; New session on hover. -->
                <RowContextMenu testId="worktree-context-menu" entries={rowMenu(g, r, label, "worktree-context-")}>
                  {#snippet children({ props })}
                    <div {...props} class={cn("group/worktree relative", busy && "*:pointer-events-none opacity-50")} data-removing={busy || undefined} aria-busy={busy || undefined}>
                      <Tip trigger={worktreeToggle} tip={worktreeTip} />
                      <!-- Touch has no tooltip: outside the roots a lock and on a Missing worktree a folder-x take New session's place (same slot as the touch actions). -->
                      {#if r.missing}
                        <span class="pointer-events-none absolute inset-y-0 right-0.5 flex items-center" aria-hidden="true">
                          <span class="grid size-6 place-items-center max-md:size-11 pointer-coarse:size-11">
                            <FolderXIcon class="size-4 text-faint" aria-hidden="true" />
                          </span>
                        </span>
                      {:else if r.outsideRoots}
                        <span class="pointer-events-none absolute inset-y-0 right-0.5 flex items-center" aria-hidden="true">
                          <span class="grid size-6 place-items-center max-md:size-11 pointer-coarse:size-11">
                            <LockIcon class="size-4 text-faint" data-testid="worktree-outside" />
                          </span>
                        </span>
                      {:else}
                        <span class={cn("absolute inset-y-0 right-7 flex items-center opacity-100 transition-opacity group-focus-within/worktree:opacity-100 group-hover/worktree:opacity-100 motion-reduce:transition-none md:opacity-0 md:invisible md:group-hover/worktree:visible md:group-focus-within/worktree:visible max-md:gap-2 pointer-coarse:gap-2 pointer-coarse:opacity-100 pointer-coarse:visible", OVERLAY)}>
                          <IconButton label={t("sidebar.newSessionIn", { name: label })} onClick={() => onNew(r.path)} disabled={busy} testId="worktree-new-session" class="size-6">
                            <SquarePenIcon />
                          </IconButton>
                          {#if isNarrow.current || (g.repo && r.main)}
                            <RowMenu {label} testId="worktree-menu" disabled={busy} entries={rowMenu(g, r, label, "worktree-menu-")} />
                          {:else if onRemoveWorktree && removableWorktree(worktrees?.[project] ?? [], r)}
                            <IconButton label={t("sidebar.removeNamed", { name: label })} onClick={() => onRemoveWorktree(project, r.path)} disabled={busy} onWarm={onWarmWorktree && (() => onWarmWorktree(project, r.path))} testId="worktree-remove" class="size-6">
                              <Trash2Icon />
                            </IconButton>
                          {/if}
                        </span>
                      {/if}
                    </div>
                  {/snippet}
                </RowContextMenu>
                {#if status.statusRows.has(r.path)}<SideStatusLine cwd={project} inset />{/if}
                {#if rowOpen && !compact && !r.sessions.length}<p class="py-1 pl-12 text-muted-foreground text-sm">{emptyText}</p>{/if}
                {#if rowOpen && !compact}{@render days(r.sessions, 1, rowKey(r.path), label)}{/if}
              </div>
            {/each}
          {/if}
        </section>
      {/each}
    </nav>
    <!-- One menu for every session row (opened by a row's `...` button or its context menu). -->
    <Menu bind:open={sessionMenuOpen}>
      {#if sessionMenu}
        <MenuContent
          anchor={sessionMenu.anchor}
          side="bottom"
          align={sessionMenu.kind === "menu" ? "end" : "start"}
          sideOffset={sessionMenu.kind === "menu" ? 4 : -5}
          alignOffset={sessionMenu.kind === "menu" ? 0 : 2}
          collisionPadding={5}
          positionerClass="z-50"
          class={cn(POPUP, "max-w-[calc(100vw-2rem)]")}
          finalFocus={() => (sessionMenu!.anchor instanceof HTMLElement ? sessionMenu!.anchor : true)}
        >
          <SessionMenuItems kind={sessionMenu.kind === "menu" ? "menu" : "context"} target={sessionMenu.target} onAction={sessionMenu.onAction} />
        </MenuContent>
      {/if}
    </Menu>
  </div>
{/if}
