// Tool view actions slice: the machine Tool views (Filesystem, HOME Terminal, Databases), open-by-path and `agent-deck open` hashes.
// Session files live in the Files pane and machine files edit in the Filesystem Tool view.
import { LOCAL_SIDE, type FsOutsideResult } from "@agent-deck/protocol";
import { toolPath, toolUrl } from "@web/tool-routes.ts";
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
  let folderAsk = $state<string>();
  const lastFolder = sticky(() => folderAsk);
  /** A file by absolute path opens the Filesystem Tool view on the local Side and locates it in the in-page editor. */
  async function openByPath(path: string) {
    app.panels.fileDialog = undefined;
    app.route.open("filesystem", toolUrl("filesystem", { side: LOCAL_SIDE, path }));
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

  /** The whole-machine Filesystem Tool view (`/tools/filesystem?side=...`) of a Side. */
  const openFilesystem = (side: string) => {
    const path = toolUrl("filesystem", { side });
    app.route.open("filesystem", path);
    return path;
  };
  /** The HOME Terminal Tool view (`/tools/home-terminal?side=...`) of a Side. */
  const openHomeTerminal = (side: string) => {
    const path = toolUrl("home-terminal", { side });
    app.route.open("home-terminal", path);
    return path;
  };
  /** The Databases Tool view (`/tools/databases`): independent of any Session. `projectCwd`: scroll to that Project's block. */
  const openDatabases = (projectCwd?: string) => {
    databasesTarget = projectCwd ? { cwd: projectCwd, seq: ++databasesTargetSeq } : undefined;
    const path = toolPath("databases");
    app.route.open("databases", path);
    return path;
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
  };
}
