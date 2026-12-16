<script lang="ts">
  // A session docked in the side or bottom panel: mounted for as long as the area is, hidden = CSS.
  import type { DockArea } from "@web/layout.ts";
  import { FileLinkContext, ViewerContext } from "@/lib/context";
  import { useApp } from "./app-context.ts";
  import SessionTab from "./session-tab.svelte";

  let { id, area }: { id: string; area: DockArea } = $props();
  const app = useApp();
  // svelte-ignore state_referenced_locally
  const ctl = app.docks.dockCtl(id);
  ViewerContext.set(ctl.viewer);
  FileLinkContext.set(ctl.link);
  const s = $derived(app.ws.sessionOf(id));
  const sel = $derived(app.docks.dockSelOf(area) === id);
</script>

{#if s}
  <div class={sel ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"} data-docked-session={id}>
    <SessionTab {id} {s} docked />
  </div>
{/if}
