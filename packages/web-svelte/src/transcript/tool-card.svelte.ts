// Replaces useExpanded (tool-card.tsx).
// Ids of cards the user expanded, kept outside the components so a remount (a Read merging into a context group,
// a tab switch, an item leaving the rendered window) keeps the state; bounded LRU (5,000 ids) instead of growing forever.
export const TOOL_CARD_EXPANDED_MAX = 5000;
const expanded = new Map<string, true>();

/** Whether a tool card id is expanded, refreshing its LRU position. */
export function isToolCardExpanded(id: string): boolean {
  if (!expanded.has(id)) return false;
  expanded.delete(id);
  expanded.set(id, true);
  return true;
}

/** Records a tool card's expand state, evicting the least recently used id past the bound. */
export function setToolCardExpanded(id: string, open: boolean): void {
  if (!open) {
    expanded.delete(id);
    return;
  }
  expanded.delete(id);
  expanded.set(id, true);
  while (expanded.size > TOOL_CARD_EXPANDED_MAX) expanded.delete(expanded.keys().next().value!);
}

/** Per-card expand state, collapsed by default; `force` holds the card open. Use `open` and `onOpenChange` on a Tool / Collapsible. */
export function useExpanded(id: () => string, force: () => boolean = () => false): { readonly open: boolean; onOpenChange: (next: boolean) => void } {
  let open = $state(isToolCardExpanded(id()));
  return {
    get open() {
      return open || force();
    },
    onOpenChange(next: boolean) {
      setToolCardExpanded(id(), next);
      open = next;
    },
  };
}
