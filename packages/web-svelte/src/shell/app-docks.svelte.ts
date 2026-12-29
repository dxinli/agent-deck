// Docks slice: legacy drag slot of the fixed panels. Panels take no tab drops: file / artifact tabs stay in their fixed panes,
// and sessions live only in the top strip and main area.
import { type DockArea } from "@web/layout.ts";
import { type Drag } from "@web/pane-drop.ts";
import { type DropAt } from "@/chrome/dock-area.ts";
import type { App, DocksSlice } from "./app-types.ts";

export function createDocks(_app: App): DocksSlice {
  let dropAt = $state.raw<DropAt>();
  let stripDrag = $state.raw<Drag>();
  let sideEl = $state<HTMLElement | null>(null);
  let bottomEl = $state<HTMLElement | null>(null);

  $effect(() => {
    const end = () => ((dropAt = undefined), (stripDrag = undefined));
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    return () => (window.removeEventListener("dragend", end), window.removeEventListener("drop", end));
  });

  const dragging = (_a: DockArea) => false;
  const takes = (_a: DockArea) => (_e: { dataTransfer: DataTransfer | null }) => false;
  const dropTab = (_a: DockArea) => {
    stripDrag = undefined;
    dropAt = undefined;
  };
  const tabDrop = (a: DockArea) => ({
    accepts: takes(a),
    onDropTab: (_e: unknown) => dropTab(a),
  });
  const dropCls = (_a: DockArea) => "";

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
