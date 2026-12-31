// Per-browser Work pane choices: the Specs & Tickets / Artifacts view and the Open | Closed filter.
import type { WorkFilter } from "@agent-deck/protocol";

export type WorkView = "specs" | "artifacts";

export const WORK_FILTER_KEY = "agent-deck.workFilter";
export const WORK_VIEW_KEY = "agent-deck.workView";

let filterMemory: WorkFilter | undefined;
let viewMemory: WorkView | undefined;

// A stored "all" from before the All option was removed falls back to Open.
export const parseWorkFilter = (raw: string | null): WorkFilter => (raw === "closed" ? "closed" : "open");
export const parseWorkView = (raw: string | null): WorkView => (raw === "artifacts" ? "artifacts" : "specs");

export function loadWorkFilter(): WorkFilter {
  try {
    return (filterMemory = parseWorkFilter(localStorage.getItem(WORK_FILTER_KEY)));
  } catch {
    return filterMemory ?? "open";
  }
}

export function saveWorkFilter(filter: WorkFilter) {
  filterMemory = filter;
  try {
    localStorage.setItem(WORK_FILTER_KEY, filter);
  } catch {
    // Storage blocked: the choice lasts until the page reloads.
  }
}

export function loadWorkView(): WorkView {
  try {
    return (viewMemory = parseWorkView(localStorage.getItem(WORK_VIEW_KEY)));
  } catch {
    return viewMemory ?? "specs";
  }
}

export function saveWorkView(view: WorkView) {
  viewMemory = view;
  try {
    localStorage.setItem(WORK_VIEW_KEY, view);
  } catch {
    // Storage blocked: the choice lasts until the page reloads.
  }
}
