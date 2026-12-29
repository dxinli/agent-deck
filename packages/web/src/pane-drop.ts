// What a drag of a strip tab does on each drop target (GH-402). Session tabs cannot enter a dock; panes have fixed panels and cannot be dragged.
import { type DockArea } from "./layout.ts";
import { kindOf } from "./pane-ref.ts";

/** A strip tab (`tab`: file, artifact or session). */
export type Drag = { tab: string };

export type DockDrop = { do: "toFiles"; ref: string } | { do: "toArtifacts"; ref: string };

/** Drop on a dock area, its drop strip or one of its pane tabs; undefined: refused. Session tabs never enter a dock; fixed panels do not move. */
export function dockDrop(d: Drag, area: DockArea): DockDrop | undefined {
  const k = kindOf(d.tab);
  if (k === "file") return area === "side" ? { do: "toFiles", ref: d.tab } : undefined;
  if (k === "artifact") return area === "side" ? { do: "toArtifacts", ref: d.tab } : undefined;
  return undefined;
}
