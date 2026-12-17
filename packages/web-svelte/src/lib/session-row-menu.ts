import type { ActionTarget, SessionAction } from "@web/session-action.ts";

/** Anything bits-ui can float a menu against: a trigger element or a cursor point (`Measurable`). */
export type RowMenuAnchor = HTMLElement | { getBoundingClientRect(): DOMRect };

/** A session row asks the sidebar for its one shared menu instead of mounting a menu per row (hundreds of rows in a search). */
export type RowMenuRequest = {
  kind: "menu" | "context";
  /** The row that opened it (keeps that row's `...` visible while the popup is up). */
  rowId: string;
  target: ActionTarget;
  onAction: (a: SessionAction) => void;
  anchor: RowMenuAnchor;
};

/** A zero-size anchor at a viewport point (a pointer position or a row's corner), so a custom-anchored menu opens there. */
export const pointAnchor = (x: number, y: number): RowMenuAnchor => ({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) });