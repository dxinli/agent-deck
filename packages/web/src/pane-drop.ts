// What a drag of a session tab or a docked session tab does on each drop target (GH-402). Panes have fixed panels and cannot be dragged.
import { type DockArea } from "./layout.ts";
import { kindOf } from "./pane-ref.ts";
import { type DropZone, type SplitDir, isSession } from "./split.ts";

/** A strip tab (`tab`: file, artifact or session) or a docked session tab (`docked`). */
export type Drag = { tab: string } | { docked: string };
/** `docked`: session id → its dock area. */
export type DropCtx = { docked: Readonly<Record<string, DockArea>> };

export type DockDrop = { do: "toFiles"; ref: string } | { do: "toArtifacts"; ref: string } | { do: "dock"; id: string };
export type MainDrop =
  | { do: "undock"; id: string; over?: number }
  | { do: "undockSplit"; id: string; dir: SplitDir; before: boolean };

/** Drop on a dock area, its drop strip or one of its pane tabs; undefined: refused. Panes never move between panels. */
export function dockDrop(d: Drag, area: DockArea, ctx: DropCtx): DockDrop | undefined {
  if ("docked" in d) return ctx.docked[d.docked] === area ? undefined : { do: "dock", id: d.docked };
  const k = kindOf(d.tab);
  if (k === "file") return area === "side" ? { do: "toFiles", ref: d.tab } : undefined;
  if (k === "artifact") return area === "side" ? { do: "toArtifacts", ref: d.tab } : undefined;
  return isSession(d.tab) && !ctx.docked[d.tab] ? { do: "dock", id: d.tab } : undefined;
}

/** Drop on the tab strip or the session area (`over`: split under the pointer in the centre zone); undefined: the strip tab's own drop rules apply. */
export function mainDrop(d: Drag, zone: DropZone | "strip", ctx: DropCtx, over = -1): MainDrop | undefined {
  if ("tab" in d) return undefined;
  const edge = zone !== "center" && zone !== "strip";
  const dir: SplitDir = zone === "left" || zone === "right" ? "row" : "col";
  const before = zone === "left" || zone === "top";
  const at = zone === "center" && over >= 0 ? { over } : {};
  return edge ? { do: "undockSplit", id: d.docked, dir, before } : { do: "undock", id: d.docked, ...at };
}
