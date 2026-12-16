<script lang="ts">
  // The session tabs of the `main` snippet: every visited tab stays mounted (hidden), so switching tabs never destroys its xterm/Attach (C4).
  import type { OpenViewer } from "@web/viewer.ts";
  import { NEW_TAB } from "@web/tabs.ts";
  import { FileLinkContext, ViewerContext } from "@/lib/context";
  import { useApp } from "./app-context.ts";
  import SessionTab from "./session-tab.svelte";

  const app = useApp();
  ViewerContext.set(((t, opener) => app.panels.openViewer(t, opener)) as OpenViewer);
  FileLinkContext.set((p, l) => app.panels.openFileLink(p, l));
</script>

{#each app.ws.strip as id (app.ws.tabKeys[id] ?? id)}
  {@const s = id === NEW_TAB ? undefined : app.ws.sessionOf(id)}
  {@const onScreen = app.split.onScreen(id)}
  {#if s}
    <div data-session-id={id} style:display={onScreen ? undefined : "none"} {...app.split.inSplit(id) ? app.split.splitProps(id) : { class: "flex min-h-0 min-w-0 flex-1 flex-col" }}>
      <SessionTab {id} {s} visible={onScreen} />
    </div>
  {/if}
{/each}
