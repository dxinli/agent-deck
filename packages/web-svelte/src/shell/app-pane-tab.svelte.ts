// Tool view actions slice: the machine Tool views (Filesystem, HOME Terminal, Databases), open-by-path and `agent-deck open` hashes.
// Session files live in the Files pane and machine files edit in the Filesystem Tool view.
import { LOCAL_SIDE, type FsOutsideResult } from "@agent-deck/protocol";
import { ensureReadable, type Readable } from "@web/open-path.ts";
import { toolUrl, type ToolView } from "@web/tool-routes.ts";
import { openFromHash } from "@web/tabs.ts";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, PaneTabSlice } from "./app-types.ts";
import { sticky, watch } from "./runes.svelte.ts";

export function createPaneTab(app: App): PaneTabSlice {
  // The Project the Databases page should scroll to (Project menu jump), with a sequence so a repeat jump re-runs.
  let databasesTarget = $state.raw<{ cwd: string; seq: number }>();
  let databasesTargetSeq = 0;

  /** Open file by path (GH-1112): the Filesystem Tool view locates the file; `agent-deck open <folder>` keeps the "add as project?" flow. */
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
  /** A file by absolute path (validated with `fs.outside`) opens the Filesystem Tool view on the local Side and locates its canonical path. */
  async function openByPath(path: string) {
    const r = await ensureFile(path);
    if ("cancelled" in r) return;
    if ("error" in r) return app.ui.setToast(r.error);
    app.panels.fileDialog = undefined;
    app.route.open("filesystem", toolUrl("filesystem", { side: LOCAL_SIDE, path: r.path }));
  }
  const submitPath = () => {
    const v = pathDialog?.value.trim() ?? "";
    if (!v) return;
    if (!/^(?:[a-z]:[\\/]|[\\/])/i.test(v)) return void (pathDialog = { value: pathDialog!.value, error: t("files.openPath.absolute") });
    pathDialog = undefined;
    void openByPath(v);
  };
  // `agent-deck open <path>` (GH-1112) opens the page at #open-file=<path> or #open-folder=<path>: handled once the list is known, the hash replaced first (no loop).
  // A file now goes to the Filesystem Tool view (same tab); a folder keeps the project / new-session flow.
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

  /** Open a Tool view route in the same browser tab, with optional Side / path query. */
  const openToolView = (tool: ToolView, query?: Record<string, string | undefined>) => {
    app.route.open(tool, toolUrl(tool, query));
  };
  /** The whole-machine Filesystem Tool view (`/tools/filesystem?side=...`) of a Side. */
  const openFilesystem = (side: string) => openToolView("filesystem", { side });
  /** The HOME Terminal Tool view (`/tools/home-terminal?side=...`) of a Side. */
  const openHomeTerminal = (side: string) => openToolView("home-terminal", { side });
  /** The Databases Tool view (`/tools/databases`): independent of any Session. `projectCwd`: scroll to that Project's block. */
  const openDatabases = (projectCwd?: string) => {
    databasesTarget = projectCwd ? { cwd: projectCwd, seq: ++databasesTargetSeq } : undefined;
    openToolView("databases");
  };
  return {
    get databasesTarget() {
      return databasesTarget;
    },
    openByPath,
    openFilesystem,
    openHomeTerminal,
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
