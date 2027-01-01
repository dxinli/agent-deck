// Tool view actions slice: the unified Tool view entry, Databases deep links, open-by-path and `agent-deck open` hashes.
// Session files live in the Files pane and machine files edit in the Filesystem region of the Tool view.
import { tick } from "svelte";
import { LOCAL_SIDE, type FsOutsideResult } from "@agent-deck/protocol";
import { ensureReadable, type Readable } from "@web/open-path.ts";
import { projectOf } from "@web/sessions.ts";
import { openFromHash } from "@web/tabs.ts";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, PaneTabSlice } from "./app-types.ts";
import { sticky, watch } from "./runes.svelte.ts";

export function createPaneTab(app: App): PaneTabSlice {
  /** Open file by path (GH-1112): the Filesystem region locates the file; `agent-deck open <folder>` keeps the "add as project?" flow. */
  let pathDialog = $state.raw<{ value: string; error?: string }>();
  let outsideAsk = $state.raw<{ path: string; done: (ok: boolean) => void }>();
  const lastOutside = sticky(() => outsideAsk);
  let folderAsk = $state<string>();
  const lastFolder = sticky(() => folderAsk);
  // One dialog, one question at a time: a second tab that needs a confirm waits for the first answer.
  let outsideQueue: Promise<unknown> = Promise.resolve();
  const confirmOutside = (path: string) => {
    const ask = outsideQueue.then(() => new Promise<boolean>((done) => (outsideAsk = { path, done })));
    outsideQueue = ask;
    return ask;
  };
  const ensureFile = (path: string): Promise<Readable> => ensureReadable(path, (m) => app.conn.client!.request(m), confirmOutside);
  /** A file by absolute path (validated with `fs.outside`) opens the Tool view on the local Side and locates its canonical path. */
  async function openByPath(path: string) {
    const r = await ensureFile(path);
    if ("cancelled" in r) return;
    if ("error" in r) return app.ui.setToast(r.error);
    app.panels.fileDialog = undefined;
    app.route.open({ side: LOCAL_SIDE, path: r.path });
  }
  const submitPath = () => {
    const v = pathDialog?.value.trim() ?? "";
    if (!v) return;
    if (!/^(?:[a-z]:[\\/]|[\\/])/i.test(v)) return void (pathDialog = { value: pathDialog!.value, error: t("files.openPath.absolute") });
    pathDialog = undefined;
    void openByPath(v);
  };
  // `agent-deck open <path>` (GH-1112) opens the page at #open-file=<path> or #open-folder=<path>: handled once the list is known, the hash replaced first (no loop).
  // A file now goes to the Tool view (same tab); a folder keeps the project / new-session flow.
  const handleOpenHash = () => {
    const o = openFromHash(location.hash);
    if (!o) return;
    history.replaceState(null, "", location.pathname + location.search);
    app.route.rememberWorkspace();
    if (o.kind === "file") void openByPath(o.path);
    else if (app.conn.projects.includes(o.path)) app.send.newSession(o.path);
    else
      // A folder outside the allowed folders cannot be a project: say so instead of asking.
      app.conn.client!.request<FsOutsideResult>({ type: "fs.outside", path: o.path }).then(
        (r) => (r.state === "ask" ? app.ui.setToast(t("files.openPath.folderOutside", { path: r.path })) : (folderAsk = r.path)),
        (e: Error & { code?: string }) => app.ui.setToast(e.code === "not_local" ? t("files.openPath.folderOutside", { path: o.path }) : e.message),
      );
  };
  watch(
    () => [app.conn.listLoaded, app.conn.status === "connected"],
    () => {
      if (app.conn.listLoaded && app.conn.status === "connected") handleOpenHash();
    },
  );
  $effect(() => {
    const on = () => void (openFromHash(location.hash) && handleOpenHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  });

  /**
   * The single Tools entry: open the unified Tool view at `/tools`. The optional `side` is the default Side the Tool
   * view starts on (e.g. the shown Session's Side), not part of the entry concept; omitting it uses the route fallback.
   */
  const openTools = (side?: string) => app.route.open(side ? { side } : {});
  /** Project menu Databases jump: open the workbench Project Databases pane for the Project (switching to its Session or a new-session draft when needed), never `/tools`. */
  const openDatabases = (projectCwd?: string) => {
    const target = projectCwd ? projectOf(projectCwd, app.conn.worktrees) : undefined;
    let switched = false;
    if (target) {
      const current = app.send.project ? projectOf(app.send.project, app.conn.worktrees) : undefined;
      if (current !== target) {
        const session = app.conn.list.find((s) => projectOf(s.cwd, app.conn.worktrees) === target);
        if (session) app.ws.openFrom(session.id, { side: app.conn.sessionSides[session.id] ?? app.conn.sidebarSide });
        else app.send.newSession(target);
        switched = true;
      }
    }
    const open = () => {
      if (target || app.panels.projectCwd) app.panels.reveal("databases");
    };
    // Switching the shown Session/draft closes an open Pane sheet; reveal after the new target settles.
    if (switched) void tick().then(open);
    else open();
  };
  return {
    openByPath,
    openTools,
    openDatabases,
    get pathDialog() {
      return pathDialog;
    },
    set pathDialog(v) {
      pathDialog = v;
    },
    get outsideAsk() {
      return outsideAsk;
    },
    set outsideAsk(v) {
      outsideAsk = v;
    },
    get lastOutsideAsk() {
      return lastOutside.current;
    },
    get folderAsk() {
      return folderAsk;
    },
    set folderAsk(v) {
      folderAsk = v;
    },
    get lastFolderAsk() {
      return lastFolder.current;
    },
    submitPath,
    ensureFile,
  };
}
