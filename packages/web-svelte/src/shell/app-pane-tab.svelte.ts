// Pane tab slice: file / artifact / standalone / machine page tabs in the main area, open by path, `agent-deck open` hashes
// (App.tsx 776-779, 2202-2223, 3085-3175, 3176-3236, 3588 (goToRequest 3387-3398), 3976-3982).
import type { FsOutsideResult } from "@agent-deck/protocol";
import { ensureReadable, type Readable } from "@web/open-path.ts";
import { dirName, inDir } from "@web/paths.ts";
import { DATABASES_REF, editorKey, filesystemRef, homeTerminalRef, identityOf, isFixedPaneRef, isStandalone, kindOf, ownerOf, paneTabFor, pathOf, sideOfRef, standaloneOwner } from "@web/pane-ref.ts";
import { isSession } from "@web/split.ts";
import { openFromHash } from "@web/tabs.ts";
import { LOCAL_SIDE } from "@agent-deck/protocol";
import { t } from "@/lib/runes/i18n.svelte";
import type { App, PaneTabSlice } from "./app-types.ts";
import { raf, sticky, watch } from "./runes.svelte.ts";

export function createPaneTab(app: App): PaneTabSlice {
  // GH-399 file tabs: the tab whose editor takes the focus (`seq` tells a repeat apart).
  let fileFocus = $state.raw<{ ref: string; seq: number }>();
  // The Project the Databases page should scroll to (Project menu jump), with a sequence so a repeat jump re-runs.
  let databasesTarget = $state.raw<{ cwd: string; seq: number }>();
  let databasesTargetSeq = 0;
  const bumpFocus = (ref: string) => (fileFocus = { ref, seq: (fileFocus?.seq ?? 0) + 1 });
  /** The Side of a Session file tab's owner: the Side of the Session's folder. */
  const sideOfSession = (owner: string) => {
    const cwd = app.ws.cwdOfOwner(owner);
    return cwd ? app.conn.sideOf.sideOf(cwd) : undefined;
  };

  // A legacy main-area Pane tab (built-in or addon pane) closes silently, and so does a later tab of an identity that is open already
  // (two stored Files tabs of one folder: another browser tab, an Undo race).
  watch(
    () => [app.ws.tabs, app.conn.list],
    () => {
      const seen = new Set<string>();
      const stray = app.ws.tabs.filter((tab) => {
        if (isFixedPaneRef(tab)) return true;
        const k = kindOf(tab);
        if (!k) return false;
        const id = identityOf(tab, app.ws.cwdOfOwner, sideOfSession);
        if (seen.has(id)) return true;
        seen.add(id);
        return false;
      });
      if (stray.length) app.tabs.closeGroup(stray);
    },
  );
  // A file tab that left the strip without Move to Files (its owner was removed or deleted) hands its file back to Files with the draft.
  watch(
    () => [app.ws.tabs, app.panels.editorTabs],
    () => {
      const open = new Set(app.ws.tabs.map((tab) => app.ws.editorKeyOfTab(tab)).filter((k): k is string => !!k));
      for (const [key, tab] of Object.entries(app.panels.editorTabs)) if (tab.item && !open.has(key)) app.panels.editors.toFiles(key);
    },
  );

  /** Files stays in its fixed side panel. */
  const showFiles = (_owner?: string) => app.panels.reveal("files");
  /** Open in tab (GH-399): `path` (inside the owner's folder) as a main-area tab right of the owner's tab, one tab per file. The file leaves Files with its draft, cursor and undo history. */
  const openFileTab = (path: string, owner = app.panels.paneOwner) => {
    const cwd = owner ? app.ws.cwdOfOwner(owner) : undefined;
    if (!owner || !cwd || !inDir(path, cwd)) return;
    const ref = paneTabFor(app.ws.store.get().tabs, "file", owner, app.ws.cwdOfOwner, path, undefined, sideOfSession);
    // A file not loaded yet is read by its tab (a reload does the same). The item flag first: the Files editor parks its cursor and undo history before the tab mounts.
    app.panels.editors.toItem(editorKey(sideOfSession(owner) ?? LOCAL_SIDE, path));
    app.panels.fileDialog = undefined;
    app.ws.openUi(ref);
    app.ws.store.dispatch({ type: "openPane", ref });
    bumpFocus(ref);
  };

  /** Open file by path (GH-1112): the path dialog, the confirm for a file outside the allowed folders, and the "add as a project?" of `agent-deck open <folder>`. */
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
  /** A file by absolute path in a standalone tab (no session, local side), also when it lies in a project. */
  async function openByPath(path: string) {
    const r = await ensureFile(path);
    if ("cancelled" in r) return;
    if ("error" in r) return app.ui.setToast(r.error);
    const ref = paneTabFor(app.ws.store.get().tabs, "file", standaloneOwner(LOCAL_SIDE), app.ws.cwdOfOwner, r.path, undefined, sideOfSession);
    app.panels.editors.toItem(editorKey(LOCAL_SIDE, r.path));
    app.panels.fileDialog = undefined;
    app.ws.openUi(ref);
    app.ws.store.dispatch({ type: "openPane", ref });
    bumpFocus(ref);
  }
  const submitPath = () => {
    const v = pathDialog?.value.trim() ?? "";
    if (!v) return;
    if (!/^(?:[a-z]:[\\/]|[\\/])/i.test(v)) return void (pathDialog = { value: pathDialog!.value, error: t("files.openPath.absolute") });
    pathDialog = undefined;
    void openByPath(v);
  };
  // `agent-deck open <path>` (GH-1112) opens the page at #open-file=<path> or #open-folder=<path>: handled once the list is known, the hash replaced first (no loop).
  const handleOpenHash = () => {
    const o = openFromHash(location.hash);
    if (!o) return;
    history.replaceState(null, "", location.pathname + location.search);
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

  /** A Files open of a path that is a file tab: that tab takes the focus. */
  const focusFileTab = (path: string, side = LOCAL_SIDE) => {
    const key = editorKey(side, path);
    const ref = app.ws.store.get().tabs.find((tab) => app.ws.editorKeyOfTab(tab) === key);
    // No ref (its owner is gone): the file goes back to Files with its draft.
    if (!ref) return void app.panels.editors.toFiles(key);
    app.panels.fileDialog = undefined;
    app.ws.open(ref);
    bumpFocus(ref);
  };
  /** Reveal in Files: the tree shows the file (or the breadcrumb folder `dir`) of a file tab, which stays a tab. A standalone file has no Session Files: the whole-machine Filesystem page of its Side opens. */
  const revealInFiles = (ref: string, dir?: string) => {
    const path = dir ?? pathOf(ref);
    if (!path) return;
    const side = sideOfRef(ref);
    if (side !== undefined) return void openFilesystem(side);
    app.panels.treeReveal = { path, dir: !!dir, seq: (app.panels.treeReveal?.seq ?? 0) + 1 };
    showFiles(ownerOf(ref));
  };
  /** Move to Files: the tab closes without a question or toast, the file shows in Files with its draft. */
  const moveToFiles = (ref: string) => {
    const path = pathOf(ref);
    if (!path) return;
    const key = app.ws.editorKeyOfTab(ref);
    if (key) app.panels.editors.toFiles(key);
    app.tabs.closeGroup([ref], true);
    revealInFiles(ref, undefined);
  };
  /** The whole-machine Filesystem page of a Side: one tab per Side (it stays while the Side is unavailable). */
  const openFilesystem = (side: string) => openPaneTab(filesystemRef(side));
  /** The HOME Terminal page of a Side: one tab per Side (its first active open creates the HOME shell). */
  const openHomeTerminal = (side: string) => openPaneTab(homeTerminalRef(side));
  /** The Databases page: one tab per browser, independent of any Session. `projectCwd`: scroll to that Project's block. */
  const openDatabases = (projectCwd?: string) => {
    databasesTarget = projectCwd ? { cwd: projectCwd, seq: ++databasesTargetSeq } : undefined;
    return openPaneTab(DATABASES_REF);
  };
  /**
   * "Open in tab" for a machine file (ADR 0015): a standalone `file:@<side>:<path>` tab sharing the Side + path Editor
   * state. The machine tab must be in the store before the tab body mounts, or it would fall back to the GH-1112 `fs` flow.
   */
  const openMachineFileTab = async (side: string, path: string) => {
    const key = editorKey(side, path);
    const existing = app.panels.editors.get().tabs[key];
    if (!existing) await app.panels.editors.open(path, { cwd: dirName(path), side, transport: "machine", item: true });
    else if (!existing.item) app.panels.editors.toItem(key);
    const ref = paneTabFor(app.ws.store.get().tabs, "file", standaloneOwner(side), app.ws.cwdOfOwner, path, undefined, sideOfSession);
    return openPaneTab(ref);
  };
  /** The tab of a pane ref takes the focus (its strip button; on a phone its body). */
  const focusTabOf = (ref: string) =>
    raf(() => {
      const strip = document.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(ref)}"] [role="tab"]`);
      const el = strip && strip.getClientRects().length > 0 ? strip : document.querySelector<HTMLElement>(`[data-pane-tab-body="${CSS.escape(ref)}"]`);
      if (el && el.getClientRects().length > 0) return void el.focus();
      return false;
    }, 60);
  /** Opens (or focuses) a pane tab right of its owner's tab. */
  const openPaneTab = (ref: string, focus = true) => {
    app.ws.openUi(ref);
    app.ws.store.dispatch({ type: "openPane", ref });
    if (focus) focusTabOf(ref);
    return ref;
  };
  return {
    get fileFocus() {
      return fileFocus;
    },
    set fileFocus(v) {
      fileFocus = v;
    },
    get databasesTarget() {
      return databasesTarget;
    },
    showFiles,
    openFileTab,
    openByPath,
    focusFileTab,
    revealInFiles,
    moveToFiles,
    openFilesystem,
    openHomeTerminal,
    openDatabases,
    openMachineFileTab,
    focusTabOf,
    openPaneTab,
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
