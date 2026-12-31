<script lang="ts">
  // The session tabs of the `main` snippet: every visited tab stays mounted (hidden), so switching tabs never destroys its xterm/Attach (C4).
  // The active tab whose owning Side is offline / blocked / removed shows an offline / reconnect overlay instead of a fake operable
  // session, even while a cached list row exists; when the Side returns the tab re-fetches its rows and attaches again (ADR-0046).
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
  const retrySetup = (action: "retry" | "update" | "updateRemote") => (action === "update" ? "needed" : action === "updateRemote" ? "updateRemote" : undefined);
</script>

{#each app.ws.strip as id (app.ws.tabKeys[id] ?? id)}
  {@const s = id === NEW_TAB ? undefined : app.ws.sessionOf(id)}
  {@const onScreen = app.split.onScreen(id)}
  {#if id !== NEW_TAB && app.ws.offlineTabs[id]}
    {@const off = app.ws.offlineTabs[id]!}
    {@const info = app.conn.sides?.find((x) => x.id === off.side)}
    {@const label = app.conn.sideOf.titleOf(off.side) ?? info?.label ?? off.side}
    {@const status = sideStatus(info)}
    {@const title = off.title ?? app.ws.tabTitleSnapshot(id) ?? app.conn.titles[id] ?? label}
    <div
      style:display={onScreen ? undefined : "none"}
      {...app.split.inSplit(id) ? app.split.splitProps(id) : { class: "flex min-h-0 min-w-0 flex-1 flex-col" }}
      class="items-center justify-center gap-1 p-6 text-center"
      data-testid="tab-offline"
      data-session-id={id}
      data-side={off.side}
      data-status={info?.state ?? "off"}
    >
      <p class="max-w-md truncate font-medium text-sm">{title}</p>
      <p class="text-muted-foreground text-xs">{label} · {status?.text ?? t("side.notRunning")}</p>
      {#if status?.action}
        <button
          type="button"
          class="mt-1 rounded-md border bg-background px-3 py-1 text-sm font-medium transition-colors hover:bg-muted max-md:min-h-11"
          data-testid="tab-offline-retry"
          onclick={() => app.conn.sideState.act(off.side, retrySetup(status.action!))}>{t(status.action === "retry" ? "side.retry" : "side.update")}</button>
      {/if}
    </div>
  {:else if s}
    <div data-session-id={id} style:display={onScreen ? undefined : "none"} {...app.split.inSplit(id) ? app.split.splitProps(id) : { class: "flex min-h-0 min-w-0 flex-1 flex-col" }}>
      <SessionTab {id} {s} visible={onScreen} />
    </div>
  {/if}
{/each}
