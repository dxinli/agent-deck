// Actions slice: rename, delete, projects (open, create, clone, remove), worktrees, Clean up, labels, project settings, sidebar row state (TUI-only, ADR-0011).
import type { ProjectOpenResult, SessionListItem, SessionState, WorktreeBranchesResult, WorktreeCreateResult, WorktreeRemoveResult, WorktreeStatusResult } from "@agent-deck/protocol";
import type { CloneProgressMessage, Request, RequestError } from "@web/client.ts";
import { lastSegment, type RemovingWt } from "@web/app-shell.ts";
import { ignoredText, type CleanupScope } from "@web/cleanup.ts";
import { inProject, patchSession, repoOf } from "@web/sessions.ts";
import { isMissingCwd, resumeDirectoryDefault, resumeProjectCandidates } from "@web/resume-directory.ts";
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
  let warmed = { project: "", path: "", at: 0, scan: "" };

  const client = () => app.conn.client!;
  const setError = (m: string | undefined) => (app.conn.error = m);
  const setToast = app.ui.setToast;

  $effect(() => {
    if (openingProject) void app.conn.refreshList();
  });

  async function newWorktree(project: string, branch?: string): Promise<string | undefined> {
    if (worktreeJob && !worktreeJob.error) return;
    setError(undefined);
    worktreeJob = { project };
    app.send.newSession(project);
    try {
      const target = branch ? quickWorktreeTarget((await client().request<WorktreeBranchesResult>({ type: "worktree.branches", cwd: project })).branches, branch) : {};
      const { path } = await client().request<WorktreeCreateResult>({ type: "worktree.create", cwd: project, ...target });
      await app.conn.refreshList();
      if (app.send.draftCwd === project) app.send.draftCwd = path;
      worktreeJob = undefined;
      return path;
    } catch (e) {
      worktreeJob = { project, error: (e as Error).message };
    }
  }

  async function openInWorktree(project: string, path: string) {
    creatingWt = undefined;
    setError(undefined);
    app.send.newSession(project);
    await app.conn.refreshList();
    if (app.send.draftCwd === project) app.send.draftCwd = path;
  }

  const cleanupRequest = <T>(m: Request) => client().request<T>(m);
  const setResuming = (id: string, on: boolean) => {
    const next = new Set(resuming);
    if (on) next.add(id);
    else next.delete(id);
    resuming = next;
  };

  const resumeInTuiError = (e: RequestError): string =>
    e.code === "session_running"
      ? t("tui.resumeBusy")
      : e.code === "no_transcript"
        ? t("tui.resumeMissing")
        : e.code === "session_owned"
          ? t("tui.resumeBusy")
          : e.code === "session_deleted"
            ? t("tui.resumeDeleted")
            : e.code === "cwd_not_allowed"
              ? t("tui.resumeCwdInvalid")
              : e.code === "busy"
                ? t("sidebar.action.handoffBusy")
                : e.message;

  /** Resume (an exited external conversation): adopt it into a TUI Session, then open it and close its read-only tab. */
  async function continueInTui(sessionId: string, targetCwd?: string): Promise<void> {
    if (resuming.has(sessionId)) return;
    const row = app.conn.list.find((x) => x.id === sessionId);
    if (!row) return;
    if (row.capabilities?.continueInTui?.supported === false) {
      setError(row.capabilities.continueInTui.reason ?? t("tui.resumeUnsupported"));
      return;
    }
    setError(undefined);
    setResuming(sessionId, true);
    const cwd = targetCwd ?? row.cwd;
    try {
      const r = await client().request<{ session: SessionListItem }>({ type: "tui.create", name: row.title || lastSegment(cwd), cwd, cli: row.cli, resumeSessionId: row.cliSessionId ?? sessionId });
      if (app.ws.tabs.includes(sessionId)) app.ws.close(sessionId);
      app.ws.open(r.session.id);
    } catch (e) {
      const err = e as RequestError;
      if (err.message === "disconnected") return;
      setError(resumeInTuiError(err));
      await app.conn.refreshList();
    } finally {
      setResuming(sessionId, false);
    }
  }

  function warmWorktree(project: string, path: string) {
    const w = warmed;
    if (w.path === path && Date.now() - w.at < 10_000) return;
    if (w.scan) void app.conn.client?.request({ type: "worktree.cancel", cwd: w.project, scan: w.scan }).catch(() => {});
    const scan = crypto.randomUUID();
    warmed = { project, path, at: Date.now(), scan };
    app.conn.client?.request<WorktreeStatusResult>({ type: "worktree.status", cwd: project, path, scan }).then(
      (st) => wtStatus.set(path, st),
      () => {},
    );
  }

  async function askRemoveWorktree(project: string, path: string) {
    setError(undefined);
    const branch = app.conn.worktrees[project]?.find((w) => w.path === path)?.branch ?? lastSegment(path);
    const tok = {};
    askToken = tok;
    removingWt = { project, path, branch, cached: wtStatus.get(path), checking: true };
    try {
      const st = await client().request<WorktreeStatusResult>({ type: "worktree.status", cwd: project, path });
      if (askToken !== tok) return;
      wtStatus.set(path, st);
      const c = removingWt;
      if (c?.path === path) removingWt = { ...c, branch: st.branch, status: st, checking: false };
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

  async function removeWorktree(w: { project: string; path: string; branch?: string; status?: WorktreeStatusResult }) {
    markRemoving(w.path, true);
    try {
      const st = w.status;
      const r = await client().request<WorktreeRemoveResult>({ type: "worktree.remove", cwd: w.project, path: w.path, ...(st && { expectSafe: st.safety === "safe", expect: { uncommitted: st.uncommitted, ahead: st.ahead } }) });
      if (r?.ignoredDeleted) setToast(t("app.main.removedIgnored", { name: w.branch ?? lastSegment(w.path), ignored: ignoredText(r.ignoredDeleted) }));
      if (app.send.draftCwd === w.path) app.send.draftCwd = w.project;
      await app.conn.refreshList();
    } catch (e) {
      setError(t("app.main.worktreeNotRemoved", { name: w.branch ?? lastSegment(w.path), message: (e as Error).message }));
    } finally {
      markRemoving(w.path, false);
    }
  }

  const restartErrorText = (e: RequestError): string =>
    e.code === "no_transcript"
      ? t("tui.resumeMissing")
      : e.code === "cwd_not_allowed"
        ? t("tui.resumeCwdInvalid")
        : e.code === "busy"
          ? t("sidebar.action.handoffBusy")
          : e.code === "not_exited"
            ? t("tui.resumeNotExited")
            : e.code === "session_running" || e.code === "terminal_running"
              ? t("tui.resumeBusy")
              : e.message;

  function restartTui(sessionId: string, targetCwd?: string): Promise<void> {
    if (resuming.has(sessionId)) return Promise.resolve();
    setError(undefined);
    setResuming(sessionId, true);
    return client()
      .request({ type: "tui.restart", sessionId, ...(targetCwd !== undefined && { cwd: targetCwd }) })
      .then(
        () => app.ws.open(sessionId),
        (e: RequestError) => {
          if (e.message === "disconnected") return;
          setError(restartErrorText(e));
          void app.conn.refreshList();
        },
      )
      .finally(() => setResuming(sessionId, false));
  }

  const stateOf = (s: SessionListItem) => app.conn.tuiStates[s.id]?.state ?? s.state;

  /** A Missing-cwd Session resumes in the directory the user picks (opened Projects and their worktrees). */
  function askResumeDir(sessionId: string) {
    const row = app.conn.list.find((s) => s.id === sessionId);
    if (!row) return;
    setError(undefined);
    const projects = resumeProjectCandidates(app.conn.projects, app.conn.list);
    const initial = resumeDirectoryDefault(row.cwd, projects, app.conn.worktrees);
    resumeDir = { sessionId, ...(initial !== undefined && { initial }) };
  }

  const cancelResumeDir = () => {
    resumeDir = undefined;
  };

  async function confirmResumeDir(targetCwd: string): Promise<void> {
    const target = resumeDir;
    resumeDir = undefined;
    if (!target) return;
    const row = app.conn.list.find((s) => s.id === target.sessionId);
    if (row?.external) return continueInTui(target.sessionId, targetCwd);
    return restartTui(target.sessionId, targetCwd);
  }

  /** Sidebar row click: an exited owned TUI Session resumes; an exited external row adopts its conversation into a TUI Session; others open. */
  function openSessionRow(sessionId: string) {
    if (resuming.has(sessionId)) return;
    const row = app.conn.list.find((s) => s.id === sessionId);
    if (!row) return app.ws.open(sessionId);
    const missing = isMissingCwd(row.cwd, app.conn.worktrees, row.missing);
    if (row.external) {
      if (stateOf(row) === "exited" && row.capabilities?.continueInTui?.supported !== false) return void (missing ? askResumeDir(sessionId) : continueInTui(sessionId));
      return app.ws.open(sessionId);
    }
    if (stateOf(row) === "exited") return void (missing ? askResumeDir(sessionId) : restartTui(sessionId));
    return app.ws.open(sessionId);
  }

  function sessionAction(where: "list" | "tab") {
    return (sessionId: string, a: string) => {
      const act = a as SessionAction;
      const row = app.conn.list.find((s) => s.id === sessionId);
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
        const missing = !!row && isMissingCwd(row.cwd, app.conn.worktrees, row.missing);
        if (row?.external) return void (missing ? askResumeDir(sessionId) : continueInTui(sessionId));
        return void (missing ? askResumeDir(sessionId) : restartTui(sessionId));
      }
      if (act === "close")
        return void client()
          .request({ type: "tui.close", sessionId })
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
    const row = app.conn.list.find((s) => s.id === sessionId);
    if (row?.external) return;
    app.conn.list = patchSession(app.conn.list, sessionId, { title });
    client()
      .request({ type: "tui.rename", sessionId, name: title })
      .catch((e: Error) => (setError(e.message), void app.conn.refreshList()));
  }

  function deleteSession(sessionId: string) {
    deleting = undefined;
    client()
      .request({ type: "tui.delete", sessionId })
      .catch((e: Error) => setError(e.message));
  }

  async function openProject(path: string, side?: string) {
    const { cwd } = await client().request<ProjectOpenResult>({ type: "project.open", cwd: path, ...(side && { side }) });
    openingProject = false;
    await app.conn.refreshList();
    app.send.newSession(cwd);
  }

  async function projectAdded(cwd: string) {
    openingProject = false;
    await app.conn.refreshList();
    app.send.newSession(cwd);
  }
  async function createProject({ parent, name, gitInit, side }: { parent: string; name: string; gitInit: boolean; side?: string }) {
    const { cwd } = await client().request<ProjectOpenResult>({ type: "project.create", path: parent, name, gitInit, ...(side && { side }) });
    await projectAdded(cwd);
  }
  async function cloneRepo({ parent, url, name, id, side }: { parent: string; url: string; name: string; id: string; side?: string }, onProgress: (p: CloneProgress) => void) {
    const { cwd } = await client().stream<ProjectOpenResult, CloneProgressMessage>({ type: "project.clone", path: parent, url, name, id, ...(side && { side }) }, ({ line, phase, percent }) => onProgress({ line, phase, percent }));
    await projectAdded(cwd);
  }

  async function removeProject(cwd: string, all?: string[]) {
    setError(undefined);
    const roots = all?.length ? all : [cwd];
    const worktrees = app.conn.worktrees;
    const gone = app.conn.projects.filter((p) => roots.some((r) => repoOf(p, worktrees) === repoOf(r, worktrees)));
    try {
      for (const p of gone.length ? gone : roots) await client().request({ type: "project.remove", cwd: p });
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
