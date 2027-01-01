// Connection slice: the socket, the session list, the settings projection, the TUI Session broadcasts and the view cache (TUI-only, ADR-0011).
import { LOCAL_SIDE, type CliCapabilities, type CliName, type ListResult, type PermissionCard, type SessionInfo, type SessionListItem, type SettingsResult, type SideInfo, type SideListResult, type UpdateCheckResult, type FsMediaResult, type RecentProject, type Worktree } from "@agent-deck/protocol";
import { clearDrafts } from "@web/drafts.ts";
import { clearSaved } from "@web/editor-persist.ts";
import { clearMediaCache } from "@web/media.ts";
import { hashId, without } from "@web/app-shell.ts";
import { connect, type ConnectionStatus, type RequestError } from "@web/client.ts";
import { applyListReply } from "@web/list-delta.ts";
import { nextReloadFailed } from "@web/plugins.ts";
import { cleanTitle } from "@web/pasted-text.ts";
import { accountScopeOf } from "@web/project-settings.ts";
import { pushSubscription, sendSubscription } from "@web/push.ts";
import { loadSidebarSide, saveSidebarSide, sideLookup, usableSides } from "@web/side-info.ts";
import { projectCwd } from "@web/sessions.ts";
import { NEW_TAB } from "@web/tabs.ts";
import { applyHubSettingsChanged, fromSettingsGet, publishSettings, type SettingsView } from "@web/settings-projection.ts";
import type { UpdateInfo } from "@web/update.ts";
import { nextUpdate, undismissUpdate } from "@/chrome/update.ts";
import { labels } from "@/lib/runes/labels.svelte";
import { bumpMachineTerminalConnectionEpoch, dispatchMachineTerminal } from "@/home-terminal/machine-terminal-events.svelte.ts";
import { flushSync, untrack } from "svelte";
import type { Hydrated } from "@web/view-cache.ts";
import type { App, Client, ConnSlice } from "./app-types.ts";
import { watch } from "./runes.svelte.ts";

/** Live state changes ask for the session list through this trailing window: a burst in a turn makes one request and one render. */
export const LIST_REFRESH_COALESCE_MS = 300;

const byKey = <T,>(r: Record<string, T>) => Object.keys(r).sort().map((k) => [k, r[k]!]);
const reposKey = (projects: string[], worktrees: Record<string, Worktree[]>, origins: Record<string, string>) => JSON.stringify([projects, byKey(worktrees), byKey(origins)]);

export function createConn(app: App): ConnSlice {
  let client = $state.raw<Client>();
  let status = $state.raw<ConnectionStatus>("reconnecting");
  /** Bumped on every socket open: a reconnect that lands while `status` is still "connected" (BFCache) must re-attach. */
  let connectionEpoch = $state.raw(0);
  let error = $state.raw<string>();
  let infos = $state.raw<Record<string, SessionInfo>>({});
  let titles = $state.raw<Record<string, string>>({});
  let list = $state.raw<SessionListItem[]>([]);
  let listLoaded = $state.raw(false);
  let listCached = $state.raw(false);
  let projects = $state.raw<string[]>([]);
  let recentProjects = $state.raw<RecentProject[]>([]);
  let sides = $state.raw<SideInfo[]>();
  /** The Side the sidebar shows (ADR-0048): this Hub by default, remembered per browser; only ready Configured Sides are selectable. */
  let selectedSide = $state.raw<string>(loadSidebarSide());
  let sidesLoaded = $state.raw(false);
  let sidesRefresh = $state.raw(0);
  let sidesKnown = false;
  /** Session ownership (session id -> side id) learned from per-Side lists and Side-stamped frames; kept across Side switches. */
  let sessionSides = $state.raw<Record<string, string>>({});
  /** The last listed session ids per target: prunes rows a target's later list no longer contains. */
  let nodeRows: Record<string, Set<string>> = {};
  /** The last list data per target (projects, worktrees, rows): inactive-Side tabs and the resume directory picker read it. */
  let nodeMeta: Record<string, { projects: string[]; recentProjects: RecentProject[]; worktrees: Record<string, Worktree[]>; sessions: SessionListItem[] }> = {};
  /** Targets whose cached list must be pulled again (a Side returned / went offline, or sessions.changed on another Side). */
  const staleNodes = new Set<string>();
  const resolving = new Map<string, Promise<string | undefined>>();
  const hydrating = new Map<string, Promise<void>>();
  let listStarted = false;
  let nodeSeq = 0;
  /** TUI Session state per session id (fed by the tui.state broadcasts). Deep proxy: the handler writes in place. */
  let tuiStates = $state<Record<string, { state: "running" | "needs_input" | "idle" | "exited"; attached?: boolean; activity?: string; hooks?: "ok" | "degraded" | "unknown"; hookTrust?: "pending"; error?: string }>>({});
  let tuiCards = $state<Record<string, PermissionCard>>({});
  let transcriptTicks = $state<Record<string, number>>({});
  let cwdSides = $state.raw<Record<string, string>>({});
  let origins = $state.raw<Record<string, string>>({});
  let worktrees = $state.raw<Record<string, Worktree[]>>({});
  let cliCapabilities = $state.raw<Partial<Record<CliName, CliCapabilities>>>({});
  let settingsView = $state.raw<SettingsView>();
  let settingsChanged = $state.raw(0);
  let configChanged = $state.raw<Record<string, number>>({});
  let reloadFailed = $state.raw<Set<string>>(new Set());
  let reposSeq = $state.raw(0);
  let update = $state.raw<UpdateInfo>();
  let updateShown = $state.raw(0);
  let stale = $state.raw<string>();
  let staleDismissed: string | undefined;
  let restored: string[] | undefined;
  let listVersion: string | undefined;
  let listRows: ListResult["sessions"] | undefined;
  let listFull: ListResult | undefined;
  let listFlight: Promise<void> | undefined;
  let listQueued: Promise<void> | undefined;
  let refreshSoon: ReturnType<typeof setTimeout> | undefined;
  let gen = 0;

  const lbl = labels();
  const sideOf = $derived(sideLookup(sides, cwdSides, lbl.current.sides));
  const listShown = $derived(listLoaded || listCached);
  const sideState = {
    of: (cwd: string) => sides?.find((x) => x.id === sideOf.sideOf(cwd)),
    act: (side: string, setup?: "needed" | "updateRemote") => void client?.request(setup === "updateRemote" ? { type: "side.updateRemote", side } : { type: "side.start", side, ...(setup && { setup }) }).catch(() => {}),
  };

  /** The row an open shows: an old SDK-era id (a Claude Session ID) is the listed row that owns that conversation. */
  const resolveId = (id: string | undefined): string | undefined => {
    if (!id) return id;
    if (list.some((s) => s.id === id)) return id;
    return list.find((s) => s.cliSessionId === id)?.id ?? id;
  };

  /** Keeps the rows of one target's list (open tabs of other Sides stay renderable) and records its session ownership. */
  function rememberRows(rows: SessionListItem[], node: string, cwdSidesOfList?: Record<string, string>) {
    const nextSides = { ...sessionSides };
    const nextInfos = { ...infos };
    const nextTitles = { ...titles };
    const ids = new Set(rows.map((s) => s.id));
    for (const id of nodeRows[node] ?? []) {
      if (ids.has(id)) continue;
      delete nextSides[id];
      delete nextInfos[id];
      delete nextTitles[id];
    }
    for (const s of rows) {
      // Legacy Hub lists may still carry cwdSides for a cwd owned elsewhere; a per-Side list is always that Side.
      nextSides[s.id] = node === LOCAL_SIDE ? (cwdSidesOfList?.[s.cwd] ?? node) : node;
      nextInfos[s.id] = s;
      if (s.title) nextTitles[s.id] = cleanTitle(s.title);
    }
    nodeRows = { ...nodeRows, [node]: ids };
    sessionSides = nextSides;
    infos = nextInfos;
    titles = nextTitles;
  }

  function rememberNodeMeta(node: string, reply: Partial<ListResult> | undefined, sessions: SessionListItem[]) {
    const prev = nodeMeta[node];
    nodeMeta = {
      ...nodeMeta,
      [node]: {
        projects: Array.isArray(reply?.projects) ? reply.projects : (prev?.projects ?? []),
        recentProjects: Array.isArray(reply?.recentProjects) ? reply.recentProjects : (prev?.recentProjects ?? []),
        worktrees: reply?.worktrees ?? prev?.worktrees ?? {},
        sessions,
      },
    };
  }

  function rememberSessionSide(id: string, side: string) {
    if (!id || !side || sessionSides[id] === side) return;
    sessionSides = { ...sessionSides, [id]: side };
  }

  /** Pulls one target's list once (and caches its rows in `infos` / `titles` / `sessionSides`) so inactive-Side tabs can render. */
  function hydrateSide(node: string): Promise<void> {
    if (!client) return Promise.resolve();
    // An offline / blocked / removed Side is never asked for its list (its open tabs show the offline overlay).
    if (node !== LOCAL_SIDE && sidesLoaded && !usableSides(sides).some((s) => s.id === node)) return Promise.resolve();
    if (nodeRows[node] !== undefined && !staleNodes.has(node)) return Promise.resolve();
    const inflight = hydrating.get(node);
    if (inflight) return inflight;
    const p = (async () => {
      try {
        const reply = await client!.request<ListResult>({ type: "session.list", ...(node !== LOCAL_SIDE && { side: node }), since: "" });
        const rows = Array.isArray(reply?.sessions) ? reply.sessions : [];
        rememberRows(rows, node, reply?.cwdSides);
        rememberNodeMeta(node, reply, rows);
        staleNodes.delete(node);
      } catch {
        // Offline / not ready / older daemon: keep the tab without a row; reconnect handling is separate.
      }
    })().finally(() => hydrating.delete(node));
    hydrating.set(node, p);
    return p;
  }

  /** Resolves an opened session's owning side; asks the other ready Configured Sides' lists when it is not known (deep links, notifications). */
  function resolveSessionSide(sessionId: string): Promise<string | undefined> {
    const known = sessionSides[sessionId];
    if (known) return Promise.resolve(known);
    if (list.some((s) => s.id === sessionId)) return Promise.resolve(selectedSide);
    if (!client) return Promise.resolve(undefined);
    const inflight = resolving.get(sessionId);
    if (inflight) return inflight;
    const p = (async () => {
      const nodes = [LOCAL_SIDE, ...usableSides(sides).map((s) => s.id)];
      const seen = new Set<string>([selectedSide]);
      for (const node of nodes) {
        if (seen.has(node)) continue;
        seen.add(node);
        await hydrateSide(node);
        if (sessionSides[sessionId] === node) return node;
      }
      return undefined;
    })().finally(() => resolving.delete(sessionId));
    resolving.set(sessionId, p);
    return p;
  }

  /** Switches the sidebar selector to a ready Configured Side or this Hub; an offline / removed side leaves it unchanged. */
  function selectSideIfAvailable(side: string): boolean {
    if (side === LOCAL_SIDE) {
      setSelectedSide(LOCAL_SIDE);
      return true;
    }
    if (!usableSides(sides).some((s) => s.id === side)) return false;
    setSelectedSide(side);
    return true;
  }

  function setSelectedSide(id: string) {
    const next = id === LOCAL_SIDE ? LOCAL_SIDE : usableSides(sides).some((s) => s.id === id) ? id : LOCAL_SIDE;
    if (next === selectedSide) return;
    selectedSide = next;
    saveSidebarSide(next);
    resetNodeList();
    nodeSeq += 1;
    listStarted = true;
    void refreshList();
  }

  // Unpaired: the drafts of this browser go with its token.
  watch(
    () => status,
    () => {
      if (status !== "unauthorized") return;
      listVersion = listRows = undefined;
      app.cache.destroy();
      clearDrafts();
      clearMediaCache();
      app.panels.editors.forget();
      clearSaved();
    },
  );

  function resetNodeList() {
    list = [];
    projects = [];
    recentProjects = [];
    origins = {};
    worktrees = {};
    cwdSides = {};
    cliCapabilities = {};
    listVersion = undefined;
    listRows = undefined;
    listFull = undefined;
  }

  /** Reconciles the remembered Side selector with the ready Configured Sides; offline or removed Sides fall back to this Hub. */
  function reconcileSide() {
    const next = selectedSide === LOCAL_SIDE ? LOCAL_SIDE : usableSides(sides).some((s) => s.id === selectedSide) ? selectedSide : LOCAL_SIDE;
    if (next !== selectedSide) {
      selectedSide = next;
      saveSidebarSide(next);
      resetNodeList();
      nodeSeq += 1;
      listStarted = true;
      void refreshList();
      return;
    }
    if (!listStarted) {
      listStarted = true;
      void refreshList();
    }
  }

  async function refreshSides(): Promise<void> {
    const prevUsable = new Set(usableSides(sides).map((s) => s.id));
    try {
      const r = await client!.request<SideListResult>({ type: "side.list" });
      if (Array.isArray(r?.sides)) sides = r.sides;
    } catch {
      // An older daemon without side.list: no Sides in the normal UI (this Hub only).
    }
    sidesKnown = true;
    sidesLoaded = true;
    // A Side that went offline / returned invalidates its cached Side list so open tabs re-fetch when it is ready again.
    const nextUsable = new Set(usableSides(sides).map((s) => s.id));
    for (const id of new Set([...prevUsable, ...nextUsable])) if (id !== LOCAL_SIDE && prevUsable.has(id) !== nextUsable.has(id)) staleNodes.add(id);
    sidesRefresh += 1;
    reconcileSide();
  }

  function refreshList(): Promise<void> {
    if (selectedSide !== LOCAL_SIDE && !sidesKnown) return Promise.resolve();
    if (refreshSoon !== undefined) (clearTimeout(refreshSoon), (refreshSoon = undefined));
    if (!listFlight) return (listFlight = loadList().finally(() => (listFlight = undefined)));
    return (listQueued ??= listFlight.then(() => ((listQueued = undefined), refreshList())));
  }

  function refreshListSoon() {
    if (refreshSoon !== undefined) return;
    refreshSoon = setTimeout(() => {
      refreshSoon = undefined;
      void refreshList();
    }, LIST_REFRESH_COALESCE_MS);
  }

  function applyList(reply: ListResult, sessions: ListResult["sessions"], g?: number, node = selectedSide) {
    const { projects: listedProjects, recentProjects: listedRecent = [], cwdSides: listedCwdSides, origins: listedOrigins = {}, worktrees: listedWorktrees = {}, cliCapabilities: listedCliCapabilities } = reply;
    const reposBefore = listShown ? reposKey(projects, worktrees, origins) : undefined;
    if (g !== undefined) {
      app.cache.newer();
      const listed = new Set(sessions.map((s) => s.id));
      const first = restored !== undefined;
      app.ws.closeTabs(new Set(list.filter((s) => !listed.has(s.id) && !listedProjects.includes(projectCwd(s.cwd)) && !(first && s.id === hashId())).map((s) => s.id)));
    }
    rememberRows(sessions, node, listedCwdSides);
    rememberNodeMeta(node, reply, sessions);
    staleNodes.delete(node);
    list = sessions.map((s) => ({ ...s, title: cleanTitle(s.title) }));
    // The list row carries the base state: a page load or a daemon restart seeds the header from it; a later broadcast still wins.
    for (const s of sessions) tuiStates[s.id] = { ...tuiStates[s.id], state: s.state };
    projects = listedProjects;
    if (g !== undefined) app.guide.decide(listedProjects.length);
    recentProjects = listedRecent;
    // One target's list: on a Side every cwd belongs to that Side; the Hub's own list keeps any legacy cwdSides it was given.
    if (node === LOCAL_SIDE) cwdSides = listedCwdSides ?? {};
    else {
      const map: Record<string, string> = { ...(listedCwdSides ?? {}) };
      for (const p of [...sessions.map((s) => s.cwd), ...listedProjects, ...listedRecent.map((r) => r.cwd), ...Object.values(listedWorktrees).flatMap((ws) => ws.map((w) => w.path))]) if (p) map[p] = node;
      cwdSides = map;
    }
    origins = listedOrigins;
    worktrees = listedWorktrees;
    if (listedCliCapabilities) cliCapabilities = listedCliCapabilities;
    if (g !== undefined) {
      if (reposBefore !== undefined && reposBefore !== reposKey(listedProjects, listedWorktrees, listedOrigins)) reposSeq += 1;
      listLoaded = true;
    } else listCached = true;
  }

  async function loadList(whole = false): Promise<void> {
    const node = selectedSide;
    if (node !== LOCAL_SIDE && !sidesKnown) return;
    const seq = nodeSeq;
    const listGen = gen;
    try {
      const since = whole ? undefined : listVersion;
      const reply = await client!.request<ListResult>({ type: "session.list", ...(node !== LOCAL_SIDE && { side: node }), since: since ?? "" });
      if (node !== selectedSide || seq !== nodeSeq) return;
      const rows = reply.delta && since !== listVersion ? undefined : applyListReply(listRows, reply);
      if (!rows) {
        listVersion = listRows = undefined;
        return loadList(true);
      }
      listRows = rows;
      listVersion = reply.version;
      const sessions = rows;
      applyList(reply, sessions, listGen, node);
      {
        const { delta: _d, ids: _i, ...plain } = reply;
        listFull = { ...plain, sessions };
        app.cache.markList();
      }
      if (restored) {
        const known = new Set(sessions.map((s) => s.id));
        const old = restored.filter((id) => id !== NEW_TAB);
        restored = undefined;
        for (const id of new Set(old)) {
          if (known.has(id)) continue;
          const mapped = resolveId(id);
          if (mapped && known.has(mapped)) {
            if (mapped !== id) app.ws.follow(id, mapped);
            continue;
          }
          // A tab recorded on another Side (ready, offline or removed) keeps its identity; never drop it here.
          const recorded = app.ws.tabSnapshotSide(id) ?? sessionSides[id];
          if (recorded !== undefined) {
            if (recorded !== node) continue;
            forget(id);
            continue;
          }
          // No side recorded yet (an old local tab or a deep link to a Side session): look it up before dropping it.
          const resolved = await resolveSessionSide(id);
          if (resolved !== undefined) {
            app.ws.noteTabMeta(id, { side: resolved });
            continue;
          }
          forget(id);
        }
      }
    } catch (e) {
      if (node !== selectedSide || seq !== nodeSeq) return;
      const err = e as RequestError;
      if (node !== LOCAL_SIDE && (err.code === "side_not_ready" || err.code === "unknown_side")) {
        // The Side left before side.list refreshed: fall back to this Hub and never show stale Side data.
        selectedSide = LOCAL_SIDE;
        saveSidebarSide(LOCAL_SIDE);
        resetNodeList();
        nodeSeq += 1;
        listStarted = true;
        void refreshSides();
        void refreshList();
        return;
      }
      if (err.message !== "disconnected") error = err.message;
    }
  }

  function forget(sessionId: string, deleted = false) {
    const drop = <T>(r: Record<string, T>): Record<string, T> => (sessionId in r ? without(r, sessionId) : r);
    tuiStates = drop(tuiStates);
    tuiCards = drop(tuiCards);
    transcriptTicks = drop(transcriptTicks);
    sessionSides = drop(sessionSides);
    infos = drop(infos);
    titles = drop(titles);
    for (const ids of Object.values(nodeRows)) ids.delete(sessionId);
    list = list.filter((s) => s.id !== sessionId);
    app.ws.dropTabMeta(sessionId);
    const before = app.ws.store.get().active;
    app.ws.store.dispatch({ type: "forget", id: sessionId, deleted });
    if (deleted && app.ws.store.get().active && app.ws.store.get().active !== before) app.ws.afterOpen(before);
  }

  const globalKey = () => accountScopeOf({ overrides: undefined, cwdSides, worktrees, account: settingsView?.claudeAccount ?? "", accounts: settingsView?.claudeAccounts ?? [] }, undefined).key;

  function connectApp(): () => void {
    const c = connect({
      onSessionsChanged: (m) => {
        if (m.deleted) forget(m.deleted, true);
        // Open tabs on other ready Sides refresh their rows/titles too (each hydrate stays cached until needed).
        for (const s of usableSides(sides) ?? []) if (s.id !== LOCAL_SIDE && s.id !== selectedSide) staleNodes.add(s.id);
        const before = selectedSide;
        void refreshSides().then(() => {
          // A Side switch / offline fallback already started the new Side's list.
          if (selectedSide === before) void refreshList();
        });
      },
      onSettingsChanged: (m) => {
        // A Side's own settings_changed (stamped with its source side, ADR-0048) never edits this Hub's settings view.
        if (m.side) return;
        publishSettings(m.settings, "changed");
        settingsView = applyHubSettingsChanged(settingsView, m);
        settingsChanged += 1;
        reposSeq += 1;
      },
      onUpdate: (m) => (update = nextUpdate(update, m)),
      onStale: (note) => {
        if (staleDismissed !== note) stale = note;
      },
      onSlept: () => app.alerts.noteSlept(),
      onConfigChanged: (m) => {
        if (m.kind === "addons") return void (app.addons.addonsRev += 1);
        configChanged = { ...configChanged, [m.cwd]: (configChanged[m.cwd] ?? 0) + 1 };
        reloadFailed = nextReloadFailed(reloadFailed, m.reloadFailed);
      },
      onOpen: (hello) => {
        const g = ++gen;
        update = undefined;
        stale = undefined;
        c.request<SettingsResult>({ type: "settings.get" }).then((r) => (publishSettings(r.settings, "get"), (settingsView = fromSettingsGet(r)))).catch(() => {});
        if (hello && app.cache.onHello(hello, g, resume)) return;
        resume();
        function resume() {
          sidesKnown = false;
          sidesLoaded = false;
          listStarted = false;
          nodeRows = {};
          nodeMeta = {};
          staleNodes.clear();
          hydrating.clear();
          sidesRefresh += 1;
          void refreshSides();
          if (selectedSide === LOCAL_SIDE) {
            listStarted = true;
            void refreshList();
          }
          void pushSubscription().then((sub) => {
            app.alerts.pushOn = !!sub;
            if (sub) sendSubscription(c, sub).catch(() => {});
          });
        }
      },
      onStatus: (s) => {
        if (s === "connected") {
          connectionEpoch += 1;
          bumpMachineTerminalConnectionEpoch();
        }
        status = s;
      },
      onTui: (m) => {
        const sourceSide = (m as { side?: unknown }).side;
        if (typeof sourceSide === "string" && sourceSide && "sessionId" in m && typeof (m as { sessionId?: unknown }).sessionId === "string") rememberSessionSide((m as { sessionId: string }).sessionId, sourceSide);
        if (m.type === "tui.state") {
          const prev = tuiStates[m.sessionId];
          tuiStates[m.sessionId] = { state: m.state, attached: m.attached ?? prev?.attached, activity: m.activity, hooks: m.hooks, hookTrust: m.hookTrust, ...(m.error !== undefined && { error: m.error }) };
          if (m.state === "exited" && tuiCards[m.sessionId]) {
            const { [m.sessionId]: _closed, ...rest } = tuiCards;
            tuiCards = rest;
          }
        } else if (m.type === "permission") tuiCards[m.sessionId] = m.card;
        else if (m.type === "permission.resolved") {
          if (tuiCards[m.sessionId]?.cardId === m.cardId) {
            const { [m.sessionId]: _resolved, ...rest } = tuiCards;
            tuiCards = rest;
          }
        } else if (m.type === "transcript.changed") transcriptTicks[m.sessionId] = (transcriptTicks[m.sessionId] ?? 0) + 1;
      },
      // HOME Terminal (ADR 0015): fan machine.terminal.output/exit/geometry out to the mounted HOME Terminal pages,
      // across reconnects, daemon restarts and shared browsers (they also listen through client.onMachineTerminal()).
      onMachineTerminal: dispatchMachineTerminal,
    });
    client = c;
    const onFocus = () => void refreshList();
    window.addEventListener("focus", onFocus);
    const onWorkerMessage = (e: MessageEvent) => {
      if (e.data?.type !== "open" || typeof e.data.sessionId !== "string") return;
      const id = resolveId(e.data.sessionId) ?? e.data.sessionId;
      const side = typeof e.data.side === "string" && e.data.side ? e.data.side : undefined;
      if (side) rememberSessionSide(id, side);
      app.ws.openFrom(id, side ? { side } : {});
      app.ws.bumpScroll(id);
    };
    navigator.serviceWorker?.addEventListener("message", onWorkerMessage);
    return () => {
      window.removeEventListener("focus", onFocus);
      navigator.serviceWorker?.removeEventListener("message", onWorkerMessage);
      if (refreshSoon !== undefined) (clearTimeout(refreshSoon), (refreshSoon = undefined));
      c.close();
    };
  }

  return {
    get client() {
      return client;
    },
    get status() {
      return status;
    },
    get connectionEpoch() {
      return connectionEpoch;
    },
    get connected() {
      return status === "connected";
    },
    get error() {
      return error;
    },
    set error(v) {
      error = v;
    },
    get tuiStates() {
      return tuiStates;
    },
    get tuiCards() {
      return tuiCards;
    },
    get transcriptTicks() {
      return transcriptTicks;
    },
    get infos() {
      return infos;
    },
    set infos(v) {
      infos = v;
    },
    get titles() {
      return titles;
    },
    set titles(v) {
      titles = v;
    },
    get list() {
      return list;
    },
    set list(v) {
      list = v;
    },
    get listLoaded() {
      return listLoaded;
    },
    get listCached() {
      return listCached;
    },
    get listShown() {
      return listShown;
    },
    get projects() {
      return projects;
    },
    set projects(v) {
      projects = v;
    },
    get recentProjects() {
      return recentProjects;
    },
    get sides() {
      return sides;
    },
    get sidesLoaded() {
      return sidesLoaded;
    },
    get sidesRefresh() {
      return sidesRefresh;
    },
    get sidebarSide() {
      return selectedSide;
    },
    setSidebarSide(id: string) {
      setSelectedSide(id);
    },
    get sessionSides() {
      return sessionSides;
    },
    rememberSessionSide,
    resolveSessionSide,
    hydrateSide,
    sideData: (node) => nodeMeta[node],
    selectSideIfAvailable,
    get cwdSides() {
      return cwdSides;
    },
    get origins() {
      return origins;
    },
    get worktrees() {
      return worktrees;
    },
    get cliCapabilities() {
      return cliCapabilities;
    },
    get settingsView() {
      return settingsView;
    },
    set settingsView(v) {
      settingsView = v;
    },
    get ignoreSubmodules() {
      return settingsView?.ignoreSubmodules ?? false;
    },
    get computerAwake() {
      return settingsView?.computerAwake;
    },
    get claudeAccount() {
      return settingsView?.claudeAccount ?? "";
    },
    get claudeAccounts() {
      return settingsView?.claudeAccounts ?? [];
    },
    get claudeEnvToken() {
      return settingsView?.claudeEnvToken ?? false;
    },
    get appEditors() {
      return settingsView?.appEditors;
    },
    get settingsChanged() {
      return settingsChanged;
    },
    get configChanged() {
      return configChanged;
    },
    get reloadFailed() {
      return reloadFailed;
    },
    set reloadFailed(v) {
      reloadFailed = v;
    },
    get reposSeq() {
      return reposSeq;
    },
    set reposSeq(v) {
      reposSeq = v;
    },
    get update() {
      return update;
    },
    set update(v) {
      update = v;
    },
    get updateShown() {
      return updateShown;
    },
    get stale() {
      return stale;
    },
    set stale(v) {
      stale = v;
    },
    dismissStale() {
      staleDismissed = stale;
      stale = undefined;
    },
    get sideOf() {
      return sideOf;
    },
    sideState,
    sideArg: (cwd) => (Object.hasOwn(cwdSides, cwd) ? { side: cwdSides[cwd]! } : {}),
    request: ((m, o) => client!.request(m, o)) as ConnSlice["request"],
    refreshList,
    applyList,
    setListCursor(rows, version, full) {
      listRows = rows;
      listVersion = version;
      listFull = full;
    },
    get listFull() {
      return listFull;
    },
    forget,
    resolveId,
    globalKey,
    async checkUpdate() {
      const r = await client!.request<UpdateCheckResult>({ type: "update.check" });
      const latest = r.latest;
      if (latest) {
        undismissUpdate();
        update = update?.version === latest ? update : { version: latest, current: r.current };
        updateShown += 1;
      }
      return r;
    },
    fileImage: (path, cwd, sessionId) => client!.request<FsMediaResult>({ type: "fs.media", path, ...(sessionId && { sessionId }), ...(Object.hasOwn(cwdSides, cwd) ? { side: cwdSides[cwd]! } : {}) }).then((m) => m.url),
    start() {
      restored = untrack(() => app.ws.tabs);
      if (!app.cache.enabled) return connectApp();
      let off = false;
      let stop: (() => void) | undefined;
      const go = (h?: Hydrated) => {
        if (off) return;
        stop = connectApp();
        if (h) flushSync(() => app.cache.applyHydrated(h));
      };
      app.cache.hydrate().then(go, () => go());
      return () => {
        off = true;
        stop?.();
      };
    },
  };
}
