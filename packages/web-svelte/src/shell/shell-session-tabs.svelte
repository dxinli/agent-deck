<script lang="ts">
  // The session tabs of the `main` snippet: every visited tab stays mounted (hidden), so switching tabs never destroys its xterm/Attach (C4).
  // An active tab whose Side is offline / removed without a loaded row keeps its identity with a placeholder (ADR-0046; full reconnect is #191).
  import type { OpenViewer } from "@web/viewer.ts";
  import { sideStatus } from "@web/side-info.ts";
  import { NEW_TAB } from "@web/tabs.ts";
  import { FileLinkContext, ViewerContext } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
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
  {:else if id !== NEW_TAB && onScreen && app.ws.offlineTab?.id === id}
    {@const off = app.ws.offlineTab}
    {@const info = app.conn.sides?.find((x) => x.id === off.side)}
    {@const label = app.conn.sideOf.titleOf(off.side) ?? info?.label ?? off.side}
    {@const status = sideStatus(info)?.text ?? t("side.notRunning")}
    <div class="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-1 p-6 text-center" data-testid="tab-offline" data-session-id={id} data-side={off.side}>
      <p class="max-w-md truncate font-medium text-sm">{off.title ?? label}</p>
      <p class="text-muted-foreground text-xs">{label} · {status}</p>
    </div>
  {/if}
{/each}
