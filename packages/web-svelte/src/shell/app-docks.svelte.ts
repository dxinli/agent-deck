// Docks slice: drags of legacy strip item tabs onto the fixed Side panel (a file moves to Files, an artifact to Artifacts).
// Sessions live only in the top strip and main area and never enter a dock; panes have fixed panels and cannot be dragged.
import { TAB_DRAG_TYPE } from "@web/tab-status.ts";
import { type DockArea } from "@web/layout.ts";
import { type Drag, dockDrop } from "@web/pane-drop.ts";
import { type DropAt, areaDrop } from "@/chrome/dock-area.ts";
import type { App, DocksSlice } from "./app-types.ts";

export function createDocks(app: App): DocksSlice {
  let dropAt = $state.raw<DropAt>();
  // A strip tab being dragged: drop targets need its id during dragover (browsers hide the data then).
  let stripDrag = $state.raw<Drag>();
  let sideEl = $state<HTMLElement | null>(null);
  let bottomEl = $state<HTMLElement | null>(null);

  $effect(() => {
    const end = () => ((dropAt = undefined), (stripDrag = undefined));
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => (window.removeEventListener("dragend", end), window.removeEventListener("drop", end));
  });

  /** A strip tab can be dropped on dock area `a`. */
  const stripOk = (a: DockArea) => !!stripDrag && !!dockDrop(stripDrag, a);
  const dragging = (a: DockArea) => stripOk(a);
  const takes = (a: DockArea) => (e: { dataTransfer: DataTransfer | null }) => stripOk(a) && !!e.dataTransfer?.types.includes(TAB_DRAG_TYPE);
  const dropTab = (a: DockArea) => {
    const d = stripDrag;
    stripDrag = undefined;
    dropAt = undefined;
    const r = d && dockDrop(d, a);
    if (!r) return;
    if (r.do === "toFiles") app.paneTab.moveToFiles(r.ref);
  };
  const tabDrop = (a: DockArea) => ({
    accepts: (e: { dataTransfer: DataTransfer | null }) => takes(a)(e),
    onDropTab: (_e: unknown) => dropTab(a),
  });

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
  /** While dragging an accepted tab over an area it is outlined; the one under the pointer is filled. */
  const dropCls = (a: DockArea) => (dragging(a) ? (dropAt?.area === a ? "outline-2 outline-primary -outline-offset-2 bg-primary/5" : "outline-1 outline-dashed outline-primary/40 -outline-offset-2") : "");
  // The two docks take drops of legacy strip tabs (React `useAreaDrop`): native listeners on the section, read at each event.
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
    dragging,
    takes,
    dropTab,
    tabDrop,
    dropCls,
  };
}
