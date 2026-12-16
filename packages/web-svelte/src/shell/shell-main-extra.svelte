<script lang="ts">
  // The `mainExtra` snippet: siblings of the session area (new-session tab, editor sync, pane hosts, terminal panels).
  import EditorSyncHost from "./editor-sync-host.svelte";
  import ShellNewSession from "./shell-new-session.svelte";
  import ShellPaneHosts from "./shell-pane-hosts.svelte";
  import ShellTerminals from "./shell-terminals.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
</script>

<ShellNewSession />
{#if app.panels.panelTarget && app.conn.client}
  {#key app.conn.client}
    <EditorSyncHost client={app.conn.client} />
  {/key}
{/if}
<ShellPaneHosts />
<ShellTerminals />
