// Connection slice: the socket, the session list, the settings projection, the TUI Session broadcasts and the view cache (TUI-only, ADR-0011).
import { LOCAL_SIDE, type CliCapabilities, type CliName, type ListResult, type PermissionCard, type SessionInfo, type SessionListItem, type SettingsResult, type SideInfo, type SideListResult, type UpdateCheckResult, type FsMediaResult, type RecentProject, type Worktree } from "@agent-deck/protocol";
import { clearDrafts } from "@web/drafts.ts";
import { clearSaved } from "@web/editor-persist.ts";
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
import { applySettingsChanged, fromSettingsGet, publishSettings, type SettingsView } from "@web/settings-projection.ts";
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
  /** The Side the sidebar shows (ADR-0046): this Hub by default, remembered per browser; only ready Configured Sides are selectable. */
  let selectedSide = $state.raw<string>(loadSidebarSide());
  let sidesKnown = false;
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

  // Unpaired: the drafts of this browser go with its token.
  watch(
    () => status,
    () => {
      if (status !== "unauthorized") return;
      listVersion = listRows = undefined;
      app.cache.destroy();
      clearDrafts();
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
    try {
      const r = await client!.request<SideListResult>({ type: "side.list" });
      if (Array.isArray(r?.sides)) sides = r.sides;
    } catch {
      // An older daemon without side.list: no Sides in the normal UI (this Hub only).
    }
    sidesKnown = true;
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
    list = sessions.map((s) => ({ ...s, title: cleanTitle(s.title) }));
    // The list row carries the base state: a page load or a daemon restart seeds the header from it; a later broadcast still wins.
    for (const s of sessions) tuiStates[s.id] = { ...tuiStates[s.id], state: s.state };
    projects = listedProjects;
    if (g !== undefined) app.guide.decide(listedProjects.length);
    recentProjects = listedRecent;
    // One node's list: on a Side every cwd belongs to that Side; the Hub's own list keeps any legacy cwdSides it was given.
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
          } else forget(id);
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
    list = list.filter((s) => s.id !== sessionId);
    const before = app.ws.store.get().active;
    app.ws.store.dispatch({ type: "forget", id: sessionId, deleted });
    if (deleted && app.ws.store.get().active && app.ws.store.get().active !== before) app.ws.afterOpen(before);
  }

  const globalKey = () => accountScopeOf({ overrides: undefined, cwdSides, worktrees, account: settingsView?.claudeAccount ?? "", accounts: settingsView?.claudeAccounts ?? [] }, undefined).key;

  function connectApp(): () => void {
    const c = connect({
      onSessionsChanged: (m) => {
        if (m.deleted) forget(m.deleted, true);
        const before = selectedSide;
        void refreshSides().then(() => {
          // A Side switch / offline fallback already started the new node's list.
          if (selectedSide === before) void refreshList();
        });
      },
      onSettingsChanged: (m) => (publishSettings(m.settings, "changed"), (settingsView = applySettingsChanged(settingsView, m)), (settingsChanged += 1), (reposSeq += 1)),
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
          listStarted = false;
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
      app.ws.open(id);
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
    get sidebarSide() {
      return selectedSide;
    },
    setSidebarSide(id: string) {
      const next = id === LOCAL_SIDE ? LOCAL_SIDE : usableSides(sides).some((s) => s.id === id) ? id : LOCAL_SIDE;
      if (next === selectedSide) return;
      selectedSide = next;
      saveSidebarSide(next);
      resetNodeList();
      nodeSeq += 1;
      listStarted = true;
      void refreshList();
    },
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
