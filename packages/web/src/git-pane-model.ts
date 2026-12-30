// Pure parts of the Git pane's history column: batch size, default height (Current changes + 6 commits), drag bounds and the remembered height.
export const HISTORY_PAGE = 20;
/** Commit rows shown by default below the fixed Current changes row. */
export const HISTORY_ROWS = 6;
/** Per-browser history column height in pixels; unset: resolves to Current changes + 6 commits. */
export const HISTORY_HEIGHT_KEY = "agent-deck.gitHistoryHeight";

export const defaultHistoryHeight = (rowHeight: number) => rowHeight * (HISTORY_ROWS + 1);

/** At least Current changes + one commit; at most 60% of the viewport. */
export const clampHistoryHeight = (h: number, rowHeight: number, viewport: number) => Math.round(Math.max(rowHeight * 2, Math.min(h, Math.max(rowHeight * 2, viewport * 0.6))));

/** Height at a pointer y: from the history column's top to the pointer. */
export const historyHeightAt = (clientY: number, o: { top: number; rowHeight: number; viewport: number }) => clampHistoryHeight(clientY - o.top, o.rowHeight, o.viewport);

export function loadHistoryHeight(): number | undefined {
  try {
    const n = Number(localStorage.getItem(HISTORY_HEIGHT_KEY));
    return n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

export function saveHistoryHeight(h: number | undefined) {
  try {
    if (h) localStorage.setItem(HISTORY_HEIGHT_KEY, String(h));
    else localStorage.removeItem(HISTORY_HEIGHT_KEY);
  } catch {
    // Storage blocked: the height lasts while the panel is open.
  }
}
