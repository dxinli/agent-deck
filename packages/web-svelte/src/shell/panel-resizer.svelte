<script lang="ts">
  import { clampPanelWidth, panelKeyDelta, panelWidthAt } from "@web/app-layout.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { startResizeDrag } from "@/lib/resizer";

  /** Drag handle (or arrow keys) between the session and the fixed right side panel on wide screens. */
  interface Props {
    width: number;
    onResize: (w: number) => void;
  }
  let { width, onResize }: Props = $props();
</script>

<!-- The panel ends at the window edge. -->
<!-- A focusable separator is a window splitter (WAI-ARIA); Svelte lints it as a non-interactive element. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  role="separator"
  aria-orientation="vertical"
  aria-label={t("app.main.resizeSidePanel")}
  aria-valuenow={width}
  tabindex="0"
  class="hidden w-1.5 shrink-0 cursor-col-resize touch-none border-l bg-border/40 hover:bg-primary/30 focus-visible:bg-primary/30 lg:block"
  onpointerdown={startResizeDrag}
  onpointermove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && onResize(panelWidthAt(e.clientX, { viewport: window.innerWidth }))}
  onkeydown={(e) => {
    const d = panelKeyDelta(e.key);
    if (d) onResize(clampPanelWidth(width + d, window.innerWidth));
  }}
></div>
