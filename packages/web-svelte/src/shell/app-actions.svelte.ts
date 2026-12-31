// Actions slice: rename, delete, projects (open, create, clone, remove), worktrees, Clean up, labels, project settings, sidebar row state (TUI-only, ADR-0011).
import { LOCAL_SIDE, type ProjectOpenResult, type SessionListItem, type SessionState, type WorktreeBranchesResult, type WorktreeCreateResult, type WorktreeRemoveResult, type WorktreeStatusResult } from "@agent-deck/protocol";
import type { CloneProgressMessage, Request, RequestError } from "@web/client.ts";
import { lastSegment, type RemovingWt } from "@web/app-shell.ts";
import { ignoredText, type CleanupScope } from "@web/cleanup.ts";
import { inProject, patchSession, repoOf } from "@web/sessions.ts";
import { isMissingCwd, resumeDirectoryDefault, resumeDirectoryOptions, resumeProjectCandidates } from "@web/resume-directory.ts";
import { quickWorktreeTarget } from "@web/create-worktree.ts";
import type { SessionAction } from "@web/session-action.ts";
import { sameRecord } from "@web/stable.ts";
import { NEW_TAB } from "@web/tabs.ts";
import type { CloneProgress, ProjectMode } from "@/git/open-project.types.ts";
import { t } from "@/lib/runes/i18n.svelte";
import type { ActionsSlice, App } from "./app-types.ts";
import { stable, sticky } from "./runes.svelte.ts";

export function createActions(app: App): ActionsSlice {
  let renaming = $state.raw<ActionsSlice["renaming"]>();
  let deleting = $state.raw<string>();
  let removing = $state.raw<string>();
  let removingAll = $state.raw<string[]>();
  let openingProject = $state.raw<false | ProjectMode>(false);
  let worktreeJob = $state.raw<ActionsSlice["worktreeJob"]>();
  let creatingWt = $state.raw<string>();
  let creatingWtSide = $state.raw<string>();
  let removingWt = $state.raw<RemovingWt>();
  let removingPaths = $state.raw<ReadonlySet<string>>(new Set());
  let cleanup = $state.raw<CleanupScope>();
  let labeling = $state.raw<string>();
  let projectSettings = $state.raw<ActionsSlice["projectSettings"]>();
  let resumeDir = $state.raw<ActionsSlice["resumeDir"]>();
  let resuming = $state.raw<ReadonlySet<string>>(new Set());

  const lastRemoving = sticky(() => removing);
  const lastRemovingAll = sticky(() => removingAll);
  const lastRemovingWt = sticky(() => removingWt);

  let removed: { next?: string } | undefined;
  let removedWt: string | undefined;
  let askToken: object | undefined;
  const wtStatus = new Map<string, WorktreeStatusResult>();
  let warmed = { project: "", path: "", side: LOCAL_SIDE, at: 0, scan: "" };

  const client = () => app.conn.client!;
  const setError = (m: string | undefined) => (app.conn.error = m);
  const setToast = app.ui.setToast;
  /** A row of the current target (Hub or Side) or of a cached inactive Side (multi-Side tabs). */
  const rowOf = (id: string): SessionListItem | undefined => app.conn.list.find((s) => s.id === id) ?? (app.conn.infos[id] as SessionListItem | undefined);
  /** The owning Side of a session (learned from lists / Side-stamped frames, else the current sidebar target). */
  const sideOfSession = (id: string, row?: { cwd?: string }) => app.conn.sessionSides[id] ?? (row?.cwd ? app.conn.sideOf.sideOf(row.cwd) : app.conn.sidebarSide);
  const sideField = (side: string | undefined) => (side && side !== LOCAL_SIDE ? { side } : {});
  /** The Side owning a Project on the current sidebar target (ADR 0046): worktree requests carry it explicitly. */
  const sideOfProject = (cwd: string) => app.conn.cwdSides[cwd] ?? app.conn.sidebarSide;
  const sideArg = (side: string) => (side !== LOCAL_SIDE ? { side } : {});
  const wtKey = (side: string, path: string) => `${side}\0${path}`;

  $effect(() => {
    if (openingProject) void app.conn.refreshList();
  });

  async function newWorktree(project: string, branch?: string): Promise<string | undefined> {
    if (worktreeJob && !worktreeJob.error) return;
    setError(undefined);
    const side = sideOfProject(project);
    const extra = sideArg(side);
    worktreeJob = { project };
    app.send.newSession(project, side);
    try {
      const target = branch ? quickWorktreeTarget((await client().request<WorktreeBranchesResult>({ type: "worktree.branches", cwd: project, ...extra })).branches, branch) : {};
      const { path } = await client().request<WorktreeCreateResult>({ type: "worktree.create", cwd: project, ...extra, ...target });
      await app.conn.refreshList();
      if (app.send.draftCwd === project) app.send.draftCwd = path;
      worktreeJob = undefined;
      return path;
    } catch (e) {
      worktreeJob = { project, error: (e as Error).message };
    }
  }

  async function openInWorktree(project: string, path: string, side?: string) {
    creatingWt = undefined;
    setError(undefined);
    app.send.newSession(project, side ?? sideOfProject(project));
    await app.conn.refreshList();
    if (app.send.draftCwd === project) app.send.draftCwd = path;
  }

  const cleanupRequest = <T,>(m: Request) => {
    const type = m.type as string;
    const cwd = (m as { cwd?: string }).cwd;
    const side = cwd ? sideOfProject(cwd) : app.conn.sidebarSide;
    return client().request<T>(side !== LOCAL_SIDE && (type.startsWith("worktree.") || type === "git.fetch") ? ({ ...m, side } as Request) : m);
  };
  const setResuming = (id: string, on: boolean) => {
    const next = new Set(resuming);
    if (on) next.add(id);
    else next.delete(id);
    resuming = next;
  };

  /** The user-facing error of a Resume / Continue-in-TUI request (both restart and external adoption). */
  const resumeErrorText = (e: RequestError): string => {
    switch (e.code) {
      case "no_transcript":
        return t("tui.resumeMissing");
      case "cwd_not_allowed":
        return t("tui.resumeCwdInvalid");
      case "busy":
        return t("sidebar.action.handoffBusy");
      case "not_exited":
        return t("tui.resumeNotExited");
      case "session_running":
      case "session_owned":
      case "terminal_running":
        return t("tui.resumeBusy");
      case "session_deleted":
        return t("tui.resumeDeleted");
      default:
        return e.message;
    }
  };

  /** Resume (an exited external conversation): adopt it into a TUI Session, then open it and close its read-only tab. */
  async function continueInTui(sessionId: string, targetCwd?: string): Promise<void> {
    if (resuming.has(sessionId)) return;
    const row = rowOf(sessionId);
    if (!row) return;
    if (row.capabilities?.continueInTui?.supported === false) {
      setError(row.capabilities.continueInTui.reason ?? t("tui.resumeUnsupported"));
      return;
    }
    setError(undefined);
    setResuming(sessionId, true);
    const cwd = targetCwd ?? row.cwd;
    const side = sideOfSession(sessionId, row);
    try {
      const r = await client().request<{ session: SessionListItem }>({
        type: "tui.create",
        name: row.title || lastSegment(cwd),
        cwd,
        cli: row.cli,
        resumeSessionId: row.cliSessionId ?? sessionId,
        ...sideField(side),
      });
      app.conn.rememberSessionSide(r.session.id, side);
      if (app.ws.tabs.includes(sessionId)) app.ws.close(sessionId);
      app.ws.openFrom(r.session.id, { side });
    } catch (e) {
      const err = e as RequestError;
      if (err.message === "disconnected") return;
      setError(resumeErrorText(err));
      await app.conn.refreshList();
    } finally {
      setResuming(sessionId, false);
    }
  }

  function warmWorktree(project: string, path: string) {
    const w = warmed;
    const side = sideOfProject(project);
    if (w.path === path && w.side === side && Date.now() - w.at < 10_000) return;
    if (w.scan) void app.conn.client?.request({ type: "worktree.cancel", cwd: w.project, scan: w.scan, ...sideArg(w.side) }).catch(() => {});
    const scan = crypto.randomUUID();
    warmed = { project, path, side, at: Date.now(), scan };
    app.conn.client?.request<WorktreeStatusResult>({ type: "worktree.status", cwd: project, path, scan, ...sideArg(side) }).then(
      (st) => wtStatus.set(wtKey(side, path), st),
      () => {},
    );
  }

  async function askRemoveWorktree(project: string, path: string) {
    setError(undefined);
    const side = sideOfProject(project);
    const branch = app.conn.worktrees[project]?.find((w) => w.path === path)?.branch ?? lastSegment(path);
    const tok = {};
    askToken = tok;
    removingWt = { project, path, branch, cached: wtStatus.get(wtKey(side, path)), checking: true, side };
    try {
      const st = await client().request<WorktreeStatusResult>({ type: "worktree.status", cwd: project, path, ...sideArg(side) });
      if (askToken !== tok) return;
      wtStatus.set(wtKey(side, path), st);
      const c = removingWt;
      if (c?.path === path) removingWt = { ...c, branch: st.branch, status: st, checking: false, side };
    } catch (e) {
      if (askToken !== tok) return;
      const c = removingWt;
      if (c?.path === path) removingWt = { ...c, checking: false, error: (e as Error).message };
    }
  }

  function markRemoving(path: string, on: boolean) {
    const n = new Set(removingPaths);
    if (on) n.add(path);
    else n.delete(path);
    removingPaths = n;
  }

  async function removeWorktree(w: { project: string; path: string; branch?: string; status?: WorktreeStatusResult; side?: string }) {
    markRemoving(w.path, true);
    try {
      const st = w.status;
      const side = w.side ?? sideOfProject(w.project);
      const r = await client().request<WorktreeRemoveResult>({ type: "worktree.remove", cwd: w.project, path: w.path, ...sideArg(side), ...(st && { expectSafe: st.safety === "safe", expect: { uncommitted: st.uncommitted, ahead: st.ahead } }) });
      if (r?.ignoredDeleted) setToast(t("app.main.removedIgnored", { name: w.branch ?? lastSegment(w.path), ignored: ignoredText(r.ignoredDeleted) }));
      if (app.send.draftCwd === w.path) app.send.draftCwd = w.project;
      await app.conn.refreshList();
    } catch (e) {
      setError(t("app.main.worktreeNotRemoved", { name: w.branch ?? lastSegment(w.path), message: (e as Error).message }));
    } finally {
      markRemoving(w.path, false);
    }
  }

  function restartTui(sessionId: string, targetCwd?: string, side?: string): Promise<void> {
    if (resuming.has(sessionId)) return Promise.resolve();
    setError(undefined);
    setResuming(sessionId, true);
    return client()
      .request({ type: "tui.restart", sessionId, ...(targetCwd !== undefined && { cwd: targetCwd }), ...sideField(side) })
      .then(
        () => app.ws.openFrom(sessionId, side ? { side } : undefined),
        (e: RequestError) => {
          if (e.message === "disconnected") return;
          setError(resumeErrorText(e));
          void app.conn.refreshList();
        },
      )
      .finally(() => setResuming(sessionId, false));
  }

  /** Resume an exited row in the chosen directory (or its recorded cwd): an External conversation is adopted, a TUI Session restarted. */
  const resumeOrAdopt = (row: SessionListItem | undefined, sessionId: string, targetCwd?: string): Promise<void> => {
    const side = sideOfSession(sessionId, row);
    return row?.external ? continueInTui(sessionId, targetCwd) : restartTui(sessionId, targetCwd, side);
  };

  const stateOf = (s: SessionListItem) => app.conn.tuiStates[s.id]?.state ?? s.state;

  let resumeAsk = 0;
  /** A Missing-cwd Session resumes in the directory the user picks (the owning Side's opened Projects and their worktrees). */
  async function askResumeDir(sessionId: string): Promise<void> {
    const row = rowOf(sessionId);
    if (!row) return;
    setError(undefined);
    const token = ++resumeAsk;
    const side = sideOfSession(sessionId, row);
    let data = side === app.conn.sidebarSide ? { projects: app.conn.projects, worktrees: app.conn.worktrees, sessions: app.conn.list } : app.conn.sideData(side);
    if (!data && app.conn.sideData(side) === undefined) {
      await app.conn.hydrateSide(side);
      data = app.conn.sideData(side);
    }
    if (token !== resumeAsk) return;
    const projects = resumeProjectCandidates(data?.projects ?? [], data?.sessions ?? []);
    const worktrees = data?.worktrees ?? {};
    const initial = resumeDirectoryDefault(row.cwd, projects, worktrees);
    resumeDir = { sessionId, ...(initial !== undefined && { initial }), options: resumeDirectoryOptions(projects, worktrees) };
  }

  const cancelResumeDir = () => {
    resumeAsk += 1;
    resumeDir = undefined;
  };

  async function confirmResumeDir(targetCwd: string): Promise<void> {
    resumeAsk += 1;
    const target = resumeDir;
    resumeDir = undefined;
    if (!target) return;
    const row = rowOf(target.sessionId);
    await resumeOrAdopt(row, target.sessionId, targetCwd);
  }

  /** Sidebar row click: an exited owned TUI Session resumes; an exited external row adopts its conversation into a TUI Session; others open. */
  function openSessionRow(sessionId: string) {
    if (resuming.has(sessionId)) return;
    const row = app.conn.list.find((s) => s.id === sessionId);
    const side = sideOfSession(sessionId, row);
    if (!row) return app.ws.openFrom(sessionId);
    if (stateOf(row) !== "exited" || (row.external && row.capabilities?.continueInTui?.supported === false)) return app.ws.openFrom(sessionId, { side });
    if (isMissingCwd(row.cwd, app.conn.worktrees, row.missing)) return void askResumeDir(sessionId);
    return void resumeOrAdopt(row, sessionId);
  }

  function sessionAction(where: "list" | "tab") {
    return (sessionId: string, a: string) => {
      const act = a as SessionAction;
      const row = rowOf(sessionId);
      const side = sideOfSession(sessionId, row);
      setError(undefined);
      if (act === "rename" || act === "rename-inline") {
        if (row?.external) return;
        renaming = { id: sessionId, in: where, menu: act === "rename" };
        return;
      }
      if (act === "delete") {
        deleting = sessionId;
        return;
      }
      if (act === "restart") {
        const worktrees = side === app.conn.sidebarSide ? app.conn.worktrees : (app.conn.sideData(side)?.worktrees ?? {});
        if (row && isMissingCwd(row.cwd, worktrees, row.missing)) return void askResumeDir(sessionId);
        return void resumeOrAdopt(row, sessionId);
      }
      if (act === "close")
        return void client()
          .request({ type: "tui.close", sessionId, ...sideField(side) })
          .then(
            () => setToast(t("tui.closed")),
            (e: Error) => e.message !== "disconnected" && setError(e.message),
          );
      if (act === "copy-id") return app.ui.copyText(sessionId, "session ID");
    };
  }

  function renamed(sessionId: string, title: string | undefined) {
    renaming = undefined;
    if (sessionId === NEW_TAB) {
      if (title) app.send.draftTitle = title;
      return;
    }
    if (!title) return;
    const row = rowOf(sessionId);
    if (row?.external) return;
    const side = sideOfSession(sessionId, row);
    app.conn.list = patchSession(app.conn.list, sessionId, { title });
    app.conn.titles = { ...app.conn.titles, [sessionId]: title };
    app.ws.noteTabMeta(sessionId, { title });
    client()
      .request({ type: "tui.rename", sessionId, name: title, ...sideField(side) })
      .catch((e: Error) => (setError(e.message), void app.conn.refreshList()));
  }

  function deleteSession(sessionId: string) {
    deleting = undefined;
    const side = sideOfSession(sessionId, rowOf(sessionId));
    client()
      .request({ type: "tui.delete", sessionId, ...sideField(side) })
      .catch((e: Error) => setError(e.message));
  }

  /** Selects the Side (or `local`) a just-opened/created Project lives on before refreshing its list and starting its draft (ADR-0046). */
  async function projectAdded(cwd: string, side?: string) {
    openingProject = false;
    const target = side ?? LOCAL_SIDE;
    if (target !== app.conn.sidebarSide) app.conn.setSidebarSide(target);
    await app.conn.refreshList();
    app.send.newSession(cwd, target);
  }
  async function openProject(path: string, side?: string) {
    const { cwd } = await client().request<ProjectOpenResult>({ type: "project.open", cwd: path, ...(side && { side }) });
    await projectAdded(cwd, side);
  }
  async function createProject({ parent, name, gitInit, side }: { parent: string; name: string; gitInit: boolean; side?: string }) {
    const { cwd } = await client().request<ProjectOpenResult>({ type: "project.create", path: parent, name, gitInit, ...(side && { side }) });
    await projectAdded(cwd, side);
  }
  async function cloneRepo({ parent, url, name, id, side }: { parent: string; url: string; name: string; id: string; side?: string }, onProgress: (p: CloneProgress) => void) {
    const { cwd } = await client().stream<ProjectOpenResult, CloneProgressMessage>({ type: "project.clone", path: parent, url, name, id, ...(side && { side }) }, ({ line, phase, percent }) => onProgress({ line, phase, percent }));
    await projectAdded(cwd, side);
  }

  async function removeProject(cwd: string, all?: string[]) {
    setError(undefined);
    const roots = all?.length ? all : [cwd];
    const worktrees = app.conn.worktrees;
    const gone = app.conn.projects.filter((p) => roots.some((r) => repoOf(p, worktrees) === repoOf(r, worktrees)));
    // Only the current sidebar target (ADR-0046): a Side sends its explicit `side`; Hub-local keeps the plain message.
    const extra = sideArg(app.conn.sidebarSide);
    try {
      for (const p of gone.length ? gone : roots) await client().request({ type: "project.remove", cwd: p, ...extra });
      app.conn.projects = app.conn.projects.filter((x) => !gone.includes(x) && !roots.includes(x));
      app.ws.closeTabs(new Set(app.conn.list.filter((s) => roots.some((r) => inProject(r)(s))).map((s) => s.id)));
      if (app.send.draftCwd && roots.includes(app.send.draftCwd)) app.send.draftCwd = undefined;
      await app.conn.refreshList();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const listState = (s: SessionListItem): SessionState => stateOf(s);
  const rowStates = stable(() => Object.fromEntries(app.conn.list.map((s) => [s.id, listState(s)])), sameRecord);

  const slice = {
    get renaming() {
      return renaming;
    },
    set renaming(v) {
      renaming = v;
    },
    get deleting() {
      return deleting;
    },
    set deleting(v) {
      deleting = v;
    },
    get removing() {
      return removing;
    },
    set removing(v) {
      removing = v;
    },
    get removingAll() {
      return removingAll;
    },
    set removingAll(v) {
      removingAll = v;
    },
    get openingProject() {
      return openingProject;
    },
    set openingProject(v) {
      openingProject = v;
    },
    get worktreeJob() {
      return worktreeJob;
    },
    set worktreeJob(v) {
      worktreeJob = v;
    },
    get creatingWt() {
      return creatingWt;
    },
    set creatingWt(v) {
      creatingWt = v;
      if (v === undefined) creatingWtSide = undefined;
    },
    get creatingWtSide() {
      return creatingWtSide;
    },
    set creatingWtSide(v) {
      creatingWtSide = v;
    },
    get removingWt() {
      return removingWt;
    },
    set removingWt(v) {
      removingWt = v;
    },
    get cleanup() {
      return cleanup;
    },
    set cleanup(v) {
      cleanup = v;
    },
    get labeling() {
      return labeling;
    },
    set labeling(v) {
      labeling = v;
    },
    get projectSettings() {
      return projectSettings;
    },
    set projectSettings(v) {
      projectSettings = v;
    },
    get resumeDir() {
      return resumeDir;
    },
    set resumeDir(v) {
      resumeDir = v;
    },
    askResumeDir,
    confirmResumeDir,
    cancelResumeDir,
    sessionAction,
    openSessionRow,
    renamed,
    deleteSession,
    removeProject,
    openProject,
    createProject,
    cloneRepo,
    newWorktree,
    openInWorktree,
    askRemoveWorktree,
    removeWorktree,
    warmWorktree,
    removingPath: (path) => removingPaths.has(path),
    markRemoving,
    cleanupRequest,
    rowStateOf: (s) => rowStates.current[s.id] ?? s.state,
    rowLoadingOf: () => false,
    rowResumingOf: (s) => resuming.has(s.id),
    listState,
  } as Omit<ActionsSlice, "last" | "confirmRemoveProject" | "takeRemovedRow" | "confirmRemoveWorktree" | "cancelRemoveWorktree" | "takeRemovedWt">;
  return Object.assign(slice, {
    last: {
      get removing() {
        return lastRemoving.current;
      },
      get removingAll() {
        return lastRemovingAll.current;
      },
      get removingWt() {
        return lastRemovingWt.current;
      },
    },
    confirmRemoveProject() {
      const cwd = removing!;
      const cwds = [...document.querySelectorAll<HTMLElement>('[data-testid="session-group"]')].map((r) => r.dataset.cwd);
      const at = cwds.indexOf(cwd);
      removed = { next: cwds[at + 1] ?? cwds[at - 1] };
      const all = removingAll;
      removing = undefined;
      removingAll = undefined;
      void removeProject(cwd, all);
    },
    takeRemovedRow(): { next?: string } | undefined {
      const r = removed;
      removed = undefined;
      return r;
    },
    confirmRemoveWorktree() {
      const w = removingWt!;
      removedWt = w.project;
      askToken = undefined;
      removingWt = undefined;
      void removeWorktree(w);
    },
    cancelRemoveWorktree() {
      askToken = undefined;
      removingWt = undefined;
    },
    takeRemovedWt(): string | undefined {
      const p = removedWt;
      removedWt = undefined;
      return p;
    },
  } satisfies Pick<ActionsSlice, "last" | "confirmRemoveProject" | "takeRemovedRow" | "confirmRemoveWorktree" | "cancelRemoveWorktree" | "takeRemovedWt">);
}
