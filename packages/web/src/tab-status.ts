// Pure tab status and drag state (no React); tabs-bar.ts re-exports them.
import type { CliName, SessionState } from "@agent-deck/protocol";
import { t as tt } from "./i18n.ts";
import type { PaneKind } from "./pane-ref.ts";
import { NEW_TAB } from "./tabs.ts";

export type TabInfo = {
  title: string;
  cwd?: string;
  /** Project name for the tooltip. */
  project?: string;
  /** The tab's project is merged across several Sides (GH-1051): its tabs show their Side badge in place of the icon. */
  multiSide?: boolean;
  /** A terminal CLI outside agent-deck runs this TUI conversation: read-only, no lifecycle actions. */
  external?: true;
  /** The CLI that runs this session (data only; the tab marker derives its display label from it). */
  cli?: CliName;
  /** "<project> · <branch>" of a session in a linked worktree: a tooltip line. */
  worktree?: string; state?: SessionState; unread: boolean;
  transcript?: boolean;
  /** Prompted but the SDK title is not there yet (GH-133): the title shows a skeleton. */
  titleLoading?: boolean;
  /** A standalone page or file tab kind: its icon, no session state, a pane tab menu. */
  kind?: PaneKind;
  /** A standalone / machine file tab: its absolute path (icon by file type, tooltip). */
  path?: string;
  /** A tab with no session behind it (standalone / machine page or file). */
  standalone?: boolean;
};

export type TabStatus = "new" | "running" | "needs_input" | "unread" | "idle";

/** A TUI Session's state for its tab and sidebar row. */
export const tuiSessionState = (state: SessionState | undefined): SessionState | undefined => state;

export const status = (id: string, t: TabInfo): TabStatus =>
  id === NEW_TAB ? "new" : t.state === "running" ? "running" : t.state === "needs_input" ? "needs_input" : t.unread ? "unread" : "idle";

export const STATUS_LABEL: Record<TabStatus, string> = {
  new: "",
  get running() {
    return tt("app.tabs.status.running");
  },
  get needs_input() {
    return tt("app.tabs.status.needsInput");
  },
  get unread() {
    return tt("app.tabs.status.unread");
  },
  idle: "",
};

export const TAB_DRAG_TYPE = "application/x-agent-deck-tab";
let dragged: string | undefined;
/** Sets the dragged strip tab (undefined ends the drag). */
export const setDraggedTab = (id: string | undefined) => void (dragged = id);
/** The strip tab being dragged (dragover cannot read the data). */
export const draggedTab = () => dragged;
// A drop ends every drag; dragend does not fire on a source that was unmounted meanwhile.
if (typeof window !== "undefined") window.addEventListener("drop", () => (dragged = undefined), true);
