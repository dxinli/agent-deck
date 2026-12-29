// What a drag of a strip tab does on each drop target (GH-402). Panels take no tab drops and only Session tabs take part in split view.
// File / artifact tabs stay in their fixed panes (Files / Artifacts), and sessions never enter a dock.
import { type DockArea } from "./layout.ts";

/** A strip tab being dragged. */
export type Drag = { tab: string };

/** Fixed panels take no tab drops: file / artifact tabs no longer move to Files / Artifacts and sessions stay in the tab strip. */
export function dockDrop(_d: Drag, _area: DockArea): undefined {
  return undefined;
}
