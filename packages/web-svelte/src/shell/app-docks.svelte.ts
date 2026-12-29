// Docks slice: sessions docked in the side or bottom panel, docked session selection and drag/drop (Docked sessions are removed in a later ticket).
import { DOCKED_DRAG_TYPE } from "@web/dock-drag.ts";
import { type DockArea } from "@web/layout.ts";
import { type Drag, type DropCtx, type MainDrop, dockDrop, mainDrop } from "@web/pane-drop.ts";
import { displayTitle } from "@web/sessions.ts";
import type { DropZone, SplitRefusal } from "@web/split.ts";
import { TAB_DRAG_TYPE, tuiSessionState } from "@web/tab-status.ts";
import { flushDrafts } from "@web/use-draft.ts";
import { canSplit, dockedHere as dockedOf, placeRefused } from "@web/workspace-layout.ts";
import { type DockedCommand, type DockedSession, type DropAt, areaDrop } from "@/chrome/dock-area.ts";
import { isFileTarget, type OpenViewer } from "@web/viewer.ts";
import { watch } from "./runes.svelte.ts";
import type { App, DocksSlice } from "./app-types.ts";

export function createDocks(app: App): DocksSlice {
  let dropAt = $state.raw<DropAt>();
  // GH-402: a strip tab or a docked session tab being dragged, and whether the tab strip is the drop target.
  // The source can unmount mid-drag (no dragend): a drop or dragend anywhere ends the drag.
  let stripDrag = $state.raw<Drag>();
  let stripOver = $state(false);
  let sideEl = $state<HTMLElement | null>(null);
  let bottomEl = $state<HTMLElement | null>(null);
  let dockedVisible = $state.raw<string[]>([]);
  const pn = () => app.panels;

  $effect(() => {
    const end = () => ((dropAt = undefined), (stripDrag = undefined), (stripOver = false));
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => (window.removeEventListener("dragend", end), window.removeEventListener("drop", end));
  });

  /** GH-401: the sessions docked in `a`, in strip order (none below lg). */
  const dockedHere = (a: DockArea) => dockedOf(app.ws.lay, a);
  /** The docked session an area shows: its selected one, else the first while the area has no selectable pane. */
  const dockSelOf = (a: DockArea) => {
    const l = dockedHere(a);
    const sel = app.ws.dockSel[a];
    return sel && l.includes(sel) ? sel : pn().selectable(a).length === 0 ? l[0] : undefined;
  };
  // GH-401: the docked sessions that show are on screen too: seen, with their Aside popups and notifications.
  const dockedShownKey = $derived([pn().sideShown && dockSelOf("side"), pn().bottomShown && dockSelOf("bottom")].filter(Boolean).join());
  watch(
    () => dockedShownKey,
    () => void (dockedVisible = dockedShownKey ? dockedShownKey.split(",") : []),
  );

  /** Docks session `id` (the strip tab menu, the palette, the other dock): the main area shows its strip neighbour, a split holding it ends. */
  function dockSession(id: string, area: DockArea) {
    if (!app.ws.lg || !app.ws.store.get().tabs.includes(id)) return;
    flushDrafts();
    const before = app.ws.store.get().active;
    app.ws.store.dispatch({ type: "dock", id, area });
    app.ws.afterOpen(before);
  }
  /** Back in the main area: a normal strip tab, shown. */
  function undockSession(id: string) {
    flushDrafts();
    ctls.delete(id);
    app.ws.openUi(id);
    app.ws.store.dispatch({ type: "undock", id });
    app.ws.focusShownPrompt(id);
  }
  const dockedProps = (a: DockArea) => ({
    sessions: dockedHere(a).map((id): DockedSession => {
      const item = app.conn.list.find((l) => l.id === id);
      const tuiState = app.conn.tuiStates[id]?.state ?? item?.state;
      return { id, title: displayTitle(item?.title || app.conn.titles[id] || "Untitled"), cwd: app.ws.sessionOf(id)?.cwd, state: tuiSessionState(tuiState) ?? item?.state, unread: app.tabs.unread.has(id) } as DockedSession;
    }),
    activeSession: dockSelOf(a),
    onSelectSession: (id: string) => app.ws.store.dispatch({ type: "pickDocked", area: a, id }),
    onSessionCommand: (id: string, c: DockedCommand) => void (c === "close" ? app.ws.close(id) : c === "main" ? undockSession(id) : dockSession(id, c === "moveSide" ? "side" : "bottom")),
  });

  /** GH-503: the contexts of a docked session's pane, stable per id. They act for the docked session, not the shown one. */
  const ctls = new Map<string, { viewer: OpenViewer; link: (path: string, line?: number) => void; quote: (q: string) => void }>();
  const dockCtl = (id: string) => {
    let c = ctls.get(id);
    if (!c) {
      const here = () => ({ id, cwd: app.ws.cwdOfOwner(id) });
      c = {
        viewer: (target, opener) => {
          const o = here();
          const from = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
          if (!o.cwd) return;
          if (isFileTarget(target)) pn().popFile(target.path, target.line, from, { id, cwd: o.cwd });
          else pn().viewer = { target, sessionId: id, cwd: o.cwd, opener: from };
        },
        link: (path, line) => {
          const o = here();
          if (o.cwd) pn().openFileLink(path, line, { id, cwd: o.cwd });
        },
        quote: () => {},
      };
      ctls.set(id, c);
    }
    return c;
  };

  const dropCtx = (): DropCtx => ({ docked: app.ws.docked });
  /** What the pointer's drag is, when it is not a strip tab (those keep the tabs' own rules). */
  const dragged = $derived<Drag | undefined>(stripDrag);
  /** A strip tab or docked session tab can be dropped on dock area `a`. */
  const stripOk = (a: DockArea) => !!stripDrag && !!dockDrop(stripDrag, a, dropCtx());
  const dragging = (a: DockArea) => stripOk(a);
  const takes = (a: DockArea) => (e: { dataTransfer: DataTransfer | null }) => stripOk(a) && !!(e.dataTransfer?.types.includes(TAB_DRAG_TYPE) || e.dataTransfer?.types.includes(DOCKED_DRAG_TYPE));
  const dropTab = (a: DockArea) => {
    const d = stripDrag;
    stripDrag = undefined;
    dropAt = undefined;
    const r = d && dockDrop(d, a, dropCtx());
    if (!r) return;
    if (r.do === "toFiles") app.paneTab.moveToFiles(r.ref);
    else if (r.do === "dock") dockSession(r.id, a);
  };
  const tabDrop = (a: DockArea) => ({
    accepts: (e: { dataTransfer: DataTransfer | null }) => takes(a)(e),
    onDropTab: (_e: unknown) => dropTab(a),
    onDragDocked: (id?: string) => void (stripDrag = id ? { docked: id } : undefined),
  });

  /** Executes a drop on the tab strip or the session area: undocks a docked session (optionally into a split). */
  function runMain(r: MainDrop | undefined) {
    if (!r) return;
    const shownSplit = (o?: number) => o !== undefined && !!app.ws.store.get().split && app.split.splitOn;
    undockSession(r.id);
    if (r.do === "undockSplit") app.split.splitTab(r.id, r.dir, r.before);
    else if (shownSplit(r.over)) app.split.showInSplit(r.id, r.over!);
  }
  /** Why a docked tab dropped on the session area does nothing (the overlay says it): a split left without a session. */
  function mainRefusal(d: Drag, zone: DropZone, over: number): SplitRefusal | undefined {
    const r = mainDrop(d, zone, dropCtx(), over);
    if (!r) return undefined;
    const ws = app.ws.store.get();
    if (r.do === "undockSplit") return canSplit(ws, r.id, r.dir, r.before, true) ? undefined : "session";
    return r.over !== undefined && ws.split && app.split.splitOn && placeRefused(ws.split, r.id, r.over) ? "session" : undefined;
  }
  /** The tab strip takes docked session tabs that mean "main area". */
  const stripDropOf = () => (dragged && !("tab" in dragged) ? mainDrop(dragged, "strip", dropCtx()) : undefined);

  /** Drop on an area (header or body): append at its end. */
  const dropHandlers = (a: DockArea) => ({
    over: (e: globalThis.DragEvent) => {
      if (!takes(a)(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "move";
      if (dropAt?.area !== a) dropAt = { area: a };
    },
    leave: (e: globalThis.DragEvent) => void (!(e.currentTarget as Node).contains(e.relatedTarget as Node | null) && (dropAt = undefined)),
    drop: (e: globalThis.DragEvent) => {
      if (!takes(a)(e)) return;
      e.preventDefault();
      dropTab(a);
    },
  });
  /** While dragging every area is outlined; the one under the pointer is filled. */
  const dropCls = (a: DockArea) => (dragging(a) ? (dropAt?.area === a ? "outline-2 outline-primary -outline-offset-2 bg-primary/5" : "outline-1 outline-dashed outline-primary/40 -outline-offset-2") : "");
  // The two docks take drops of strip and docked session tabs (React `useAreaDrop`): native listeners on the section, read at each event.
  $effect(() => {
    const el = sideEl;
    if (el) return areaDrop(() => dropHandlers("side"))(el);
  });
  $effect(() => {
    const el = bottomEl;
    if (el) return areaDrop(() => dropHandlers("bottom"))(el);
  });

  return {
    get dropAt() {
      return dropAt;
    },
    set dropAt(v) {
      dropAt = v;
    },
    get stripDrag() {
      return stripDrag;
    },
    set stripDrag(v) {
      stripDrag = v;
    },
    get stripOver() {
      return stripOver;
    },
    set stripOver(v) {
      stripOver = v;
    },
    get sideEl() {
      return sideEl;
    },
    set sideEl(v) {
      sideEl = v;
    },
    get bottomEl() {
      return bottomEl;
    },
    set bottomEl(v) {
      bottomEl = v;
    },
    dockSession,
    undockSession,
    dockedHere,
    dockSelOf,
    get dockedVisible() {
      return dockedVisible;
    },
    dockedProps,
    dockCtl,
    forgetCtl: (id) => void ctls.delete(id),
    get dropCtx() {
      return dropCtx();
    },
    get dragged() {
      return dragged;
    },
    dragging,
    takes,
    dropTab,
    tabDrop,
    runMain,
    mainRefusal,
    stripDropOf,
    dropCls,
  };
}
