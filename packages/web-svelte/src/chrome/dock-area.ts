// Pure exports of dock-area for the Svelte side: the stable pane hosts.
import { PANE_IDS, type PaneId } from "@web/layout.ts";

/**
 * Replaces usePaneHosts. One stable element per pane: its content is moved into it once and the element moves between slots (PaneSlot),
 * so a move never remounts the pane. `const hostsOf = paneHosts(); const hosts = $derived(hostsOf(addonPanes))`.
 */
export function paneHosts(): (addonIds?: readonly string[]) => Record<PaneId, HTMLDivElement> {
  const hosts = new Map<string, HTMLDivElement>();
  return (addonIds = []) => {
    // Addon panes come and go with their addons: a host is made when its pane first listed, and kept (the content moves, never remounts).
    for (const p of [...PANE_IDS, ...addonIds])
      if (!hosts.has(p)) {
        const d = document.createElement("div");
        d.style.display = "contents";
        d.dataset.paneHost = p;
        hosts.set(p, d);
      }
    return Object.fromEntries(hosts) as Record<PaneId, HTMLDivElement>;
  };
}
