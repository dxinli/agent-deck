// Send slice: the TUI new-session draft, session creation, uploads and file search (TUI-only, ADR-0011).
import { LOCAL_SIDE, type CliName, type FsSearchResult, type SessionListItem, type UploadResult } from "@agent-deck/protocol";
import { newTabDraftKey } from "@web/drafts.ts";
import { baseName } from "@web/paths.ts";
import { usableProjects, usableWorktree } from "@web/sessions.ts";
import { NEW_TAB } from "@web/tabs.ts";
import { draftToken, rotateDraftToken, uploadOwnerFor, uploadWithRetry, type UploadOwner } from "@web/upload-owner.ts";
import { readDataUrl } from "@web/read-images.ts";
import type { App, SendSlice } from "./app-types.ts";
import { raf, watch } from "./runes.svelte.ts";

type NodeDraft = { cwd?: string; title?: string };

export function createSend(app: App): SendSlice {
  // The new-session draft is per target (ADR-0048): this Hub and every Side keep their own project and title.
  let drafts = $state.raw<Record<string, NodeDraft>>({});
  let newPrompt = $state.raw<HTMLElement | null>(null);
  let draftUpload = draftToken();

  const status = () => app.conn.status;
  const client = () => app.conn.client!;
  const setError = (m: string | undefined) => (app.conn.error = m);
  const node = () => app.conn.sidebarSide;
  const draftOf = (n = node()) => drafts[n];
  const patchDraft = (n: string, patch: Partial<NodeDraft>) => {
    const next = { ...drafts[n], ...patch };
    const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as NodeDraft;
    const all = { ...drafts };
    if (Object.keys(clean).length) all[n] = clean;
    else delete all[n];
    drafts = all;
  };
  /** The Side (or Hub) that owns `cwd`: its derived Side mapping, else the target currently shown (its draft list). */
  const nodeOfCwd = (cwd: string) => app.conn.cwdSides[cwd] ?? app.conn.sidebarSide;

  const draftShown = $derived(app.ws.activeId === NEW_TAB && app.ws.tabs.includes(NEW_TAB));
  const startableProjects = $derived(usableProjects(app.conn.projects, app.conn.list));
  const startable = $derived([...startableProjects, ...Object.values(app.conn.worktrees).flatMap((l) => l.filter(usableWorktree).map((w) => w.path))]);
  const draftCwd = $derived(draftOf()?.cwd);
  const draftProject = $derived(draftCwd && startable.includes(draftCwd) ? draftCwd : (startableProjects[0] ?? startable[0]));
  const project = $derived(draftShown ? draftProject : app.ws.shown?.cwd);

  watch(
    () => app.ws.tabs.includes(NEW_TAB),
    () => {
      if (!app.ws.tabs.includes(NEW_TAB)) {
        const n = node();
        if (drafts[n]?.title !== undefined) patchDraft(n, { title: undefined });
      }
    },
  );

  /** M0: a TUI Session starts in tmux (the real Claude Code CLI in the browser). Nothing is sent on the user's behalf. */
  async function createSession(cwd: string, opts: { name?: string; cli?: CliName } = {}) {
    setError(undefined);
    if (status() !== "connected") throw new Error(`the daemon is ${status()}`);
    const nodeId = nodeOfCwd(cwd);
    const title = (opts.name ?? draftOf(nodeId)?.title)?.trim() || undefined;
    const r = await client().request<{ session: SessionListItem }>({
      type: "tui.create",
      name: title || baseName(cwd),
      cwd,
      ...(nodeId !== LOCAL_SIDE && { side: nodeId }),
      ...(opts.cli && { cli: opts.cli }),
    });
    if (title) {
      patchDraft(nodeId, { title: undefined });
      app.conn.titles = { ...app.conn.titles, [r.session.id]: title };
      client()
        .request({ type: "tui.rename", sessionId: r.session.id, name: title })
        .catch((e: Error) => (setError(e.message), void app.conn.refreshList()));
    }
    app.conn.infos = { ...app.conn.infos, [r.session.id]: r.session };
    app.conn.rememberSessionSide(r.session.id, nodeId);
    const snapTitle = title || r.session.title;
    app.ws.noteTabMeta(r.session.id, { side: nodeId, ...(snapTitle ? { title: snapTitle } : {}) });
    void app.conn.refreshList();
    app.ws.openUi(r.session.id);
    app.ws.store.dispatch({ type: "created", id: r.session.id });
    draftUpload = rotateDraftToken();
  }

  function newSession(cwd?: string, side?: string) {
    const id = app.ws.activeId;
    const nextCwd = cwd ?? (id && id !== NEW_TAB ? app.ws.sessionOf(id)?.cwd : undefined);
    const target = side ?? (nextCwd ? nodeOfCwd(nextCwd) : app.conn.sidebarSide);
    if (target !== app.conn.sidebarSide) app.conn.setSidebarSide(target);
    const n = app.conn.sidebarSide;
    if (nextCwd !== undefined && (!side || side === n)) patchDraft(n, { cwd: nextCwd });
    app.panels.bottomMax = false;
    app.ws.open(NEW_TAB);
    raf(() => void newPrompt?.focus());
  }

  const upload = (owner: () => UploadOwner, uploadCwd?: string, rotate: () => void = () => {}) => async (file: File) => {
    const data = (await readDataUrl(file)).replace(/^data:[^,]*,/, "");
    return uploadWithRetry(async (o) => (await client().request<UploadResult>({ type: "fs.upload", name: file.name, data, ...o, ...(uploadCwd && { cwd: uploadCwd }) })).path, owner, rotate);
  };
  const search = (cwd: string, side?: string) => (query: string) =>
    status() === "connected"
      ? client().request<FsSearchResult>({ type: "fs.search", cwd, query, ...(side && side !== LOCAL_SIDE && { side }) }, { timeoutMs: 10_000 }).then((r) => r.paths)
      : Promise.reject(new Error(`the daemon is ${status()}`));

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
      return draftOf()?.cwd;
    },
    set draftCwd(v) {
      patchDraft(node(), { cwd: v });
    },
    get draftTitle() {
      return draftOf()?.title;
    },
    set draftTitle(v) {
      patchDraft(node(), { title: v });
    },
    get draftKey() {
      return newTabDraftKey(node());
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
