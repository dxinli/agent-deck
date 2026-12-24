<script lang="ts">
  import type { SessionState } from "@agent-deck/protocol";
  import type { SessionView } from "@web/store.ts";
  import SessionArea from "./addon-preview-session-area.svelte";
  import Timeline from "./timeline.svelte";

  /** A sample session area with the read-only transcript timeline over a sample view. */
  let { id, view, state, connected = true }: { id: string; view: SessionView; state: SessionState | "error"; connected?: boolean; insert?: string } = $props();
</script>

<SessionArea {id} {view}>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-state={connected ? state : "disconnected"}>
    <div class="min-h-0 flex-1 overflow-auto p-3">
      <Timeline {view} />
    </div>
  </div>
</SessionArea>
