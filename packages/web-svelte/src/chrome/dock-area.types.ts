// Copied from the React source (the types live in a .tsx; never import a .tsx). Owner may extend, never remove.
import type { DockArea } from "@web/layout.ts";

export type DropAt = { area: DockArea };
export type DragEv = { dataTransfer: DataTransfer | null };
