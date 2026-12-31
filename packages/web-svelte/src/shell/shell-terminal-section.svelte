<script lang="ts">
  // One terminal panel in its section (App.tsx 3908-3915, `terminalSection`), portaled into `host`. The host is read once: a host change would only move the element.
  import { untrack } from "svelte";
  import type { Client } from "@/files/terminal-panel.types.ts";
  import type { ConnectionStatus } from "@web/client.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { portal } from "./runes.svelte.ts";
  import type { TermProps } from "./terminal-props.ts";
  let { host, client, status, connectionEpoch, cwd, side, sideReady, p, dock }: { host: Element; client: Client; status: ConnectionStatus; connectionEpoch?: number; cwd: string; side: string; sideReady?: boolean; p: TermProps; dock: string } = $props();
</script>

<section class={p.shown ? "flex min-h-0 flex-1 flex-col" : "hidden"} data-testid="terminal-panel" data-dock={dock} data-side={side} {@attach portal(() => untrack(() => host))}>
  {#await import("@/files/terminal-panel.svelte")}
    <p class="m-auto text-muted-foreground text-sm">{t("app.main.loadingTerminal")}</p>
  {:then m}
    {@const TerminalPanel = m.default}
    <TerminalPanel {client} {status} {connectionEpoch} {cwd} {side} sideReady={sideReady ?? true} {...p} />
  {/await}
</section>
