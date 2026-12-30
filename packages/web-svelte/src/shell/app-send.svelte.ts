// Send slice: the TUI new-session draft, session creation, uploads and file search (TUI-only, ADR-0011).
import { baseName } from "@web/paths.ts";
import { usableProjects, usableWorktree } from "@web/sessions.ts";
import { NEW_TAB } from "@web/tabs.ts";
import { draftToken, rotateDraftToken, uploadOwnerFor, uploadWithRetry, type UploadOwner } from "@web/upload-owner.ts";
import { readDataUrl } from "@web/read-images.ts";
import type { CliName, FsSearchResult, SessionListItem, UploadResult } from "@agent-deck/protocol";
import type { App, SendSlice } from "./app-types.ts";
import { raf, watch } from "./runes.svelte.ts";

export function createSend(app: App): SendSlice {
  let draftCwd = $state.raw<string>();
  let draftTitle = $state.raw<string>();
  let newPrompt = $state.raw<HTMLElement | null>(null);
  let draftUpload = draftToken();

  const status = () => app.conn.status;
  const client = () => app.conn.client!;
  const setError = (m: string | undefined) => (app.conn.error = m);

  const draftShown = $derived(app.ws.activeId === NEW_TAB && app.ws.tabs.includes(NEW_TAB));
  const startableProjects = $derived(usableProjects(app.conn.projects, app.conn.list));
  const startable = $derived([...startableProjects, ...Object.values(app.conn.worktrees).flatMap((l) => l.filter(usableWorktree).map((w) => w.path))]);
  const draftProject = $derived(draftCwd && startable.includes(draftCwd) ? draftCwd : (startableProjects[0] ?? startable[0]));
  const project = $derived(draftShown ? draftProject : app.ws.shown?.cwd);

  watch(
    () => app.ws.tabs.includes(NEW_TAB),
    () => {
      if (!app.ws.tabs.includes(NEW_TAB)) draftTitle = undefined;
    },
  );

  /** M0: a TUI Session starts in tmux (the real Claude Code CLI in the browser). Nothing is sent on the user's behalf. */
  async function createSession(cwd: string, opts: { name?: string; cli?: CliName } = {}) {
    setError(undefined);
    if (status() !== "connected") throw new Error(`the daemon is ${status()}`);
    const title = (opts.name ?? draftTitle)?.trim() || undefined;
    const r = await client().request<{ session: SessionListItem }>({ type: "tui.create", name: title || baseName(cwd), cwd, ...(opts.cli && { cli: opts.cli }) });
    if (title) {
      draftTitle = undefined;
      app.conn.titles = { ...app.conn.titles, [r.session.id]: title };
      client()
        .request({ type: "tui.rename", sessionId: r.session.id, name: title })
        .catch((e: Error) => (setError(e.message), void app.conn.refreshList()));
    }
    app.conn.infos = { ...app.conn.infos, [r.session.id]: r.session };
    void app.conn.refreshList();
    app.ws.openUi(r.session.id);
    app.ws.store.dispatch({ type: "created", id: r.session.id });
    draftUpload = rotateDraftToken();
  }

  function newSession(cwd?: string) {
    const id = app.ws.activeId;
    draftCwd = cwd ?? (id && id !== NEW_TAB ? app.ws.sessionOf(id)?.cwd : undefined) ?? draftCwd;
    app.panels.bottomMax = false;
    app.ws.open(NEW_TAB);
    raf(() => void newPrompt?.focus());
  }

  const upload = (owner: () => UploadOwner, uploadCwd?: string, rotate: () => void = () => {}) => async (file: File) => {
    const data = (await readDataUrl(file)).replace(/^data:[^,]*,/, "");
    return uploadWithRetry(async (o) => (await client().request<UploadResult>({ type: "fs.upload", name: file.name, data, ...o, ...(uploadCwd && { cwd: uploadCwd }) })).path, owner, rotate);
  };
  const search = (cwd: string) => (query: string) => (status() === "connected" ? client().request<FsSearchResult>({ type: "fs.search", cwd, query }, { timeoutMs: 10_000 }).then((r) => r.paths) : Promise.reject(new Error(`the daemon is ${status()}`)));

  return {
    newSession,
    createSession,
    get newPrompt() {
      return newPrompt;
    },
    set newPrompt(v) {
      newPrompt = v;
    },
    get draftCwd() {
      return draftCwd;
    },
    set draftCwd(v) {
      draftCwd = v;
    },
    get draftTitle() {
      return draftTitle;
    },
    set draftTitle(v) {
      draftTitle = v;
    },
    get draftShown() {
      return draftShown;
    },
    get startable() {
      return startable;
    },
    get draftProject() {
      return draftProject;
    },
    get project() {
      return project;
    },
    upload,
    get uploadDraft() {
      return upload(() => uploadOwnerFor(undefined, draftProject as string, draftUpload), draftProject, () => void (draftUpload = rotateDraftToken()));
    },
    search,
  };
}
