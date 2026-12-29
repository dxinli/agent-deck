<script lang="ts">
  import type { DockArea } from "@web/layout.ts";
  import { AREA_LABEL } from "@web/layout.ts";
  import type { DragEv } from "./dock-area.types.ts";

  interface Props {
    area: DockArea;
    over: boolean;
    onOver: () => void;
    onLeave: () => void;
    /** GH-402: other drags the strip takes (a strip tab, a docked session tab) and what dropping one does. */
    accepts?: (e: DragEv) => boolean;
    onDropTab?: (e: DragEv) => void;
  }

  /** Shown while dragging in place of an area that is not visible (closed or empty): drop here to open it. */
  let { area, over, onOver, onLeave, accepts, onDropTab }: Props = $props();
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  data-testid="drop-{area}"
  class="grid shrink-0 place-items-center rounded-xl border-2 border-dashed text-muted-foreground text-sm {over ? 'border-primary bg-primary/5' : 'border-primary/50'} {area === 'bottom' ? 'mt-2 h-16' : 'w-40'}"
  ondragover={(e) => {
    if (!accepts?.(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "move";
    if (!over) onOver();
  }}
  ondragleave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && onLeave()}
  ondrop={(e) => {
    if (!onDropTab || !accepts?.(e)) return;
    e.preventDefault();
    onDropTab(e);
  }}
>
  {AREA_LABEL[area]}
</div>
