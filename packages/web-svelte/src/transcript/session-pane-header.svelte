<script lang="ts">
  import type { SessionInfo } from "@claude-ui/protocol";
  import { canOpenInTui, type ActionTarget, type SessionAction } from "@web/session-action.ts";
  import { shownState, tabState, type SessionView } from "@web/store.ts";
  import { projectName } from "@web/tabs.ts";
  import EngineTag from "@/components/app/engine-tag.svelte";
  import SessionMenu from "@/components/app/session-actions-session-menu.svelte";
  import SideBadge from "@/components/app/sides.svelte";
  import SessionSyncing from "./session-syncing.svelte";
  import ProjectAvatar from "../chrome/tabs-bar-project-avatar.svelte";

  interface Props {
    session: SessionInfo & { transcript?: boolean };
    view: SessionView;
    /** The transcript flag when the session info comes from a subscribe reply (SessionInfo carries none). */
    transcript?: boolean;
    /** "<project> · <branch>" of a linked worktree session. */
    place?: string;
    /** A reconnect's catch-up is still on its way. */
    syncing?: boolean;
    /** The SDK session header's handoff action (Continue in TUI). */
    onHeaderAction?: (a: SessionAction) => void;
  }

  let { session, view, transcript, place, syncing = false, onHeaderAction }: Props = $props();
  const state = $derived(shownState(view));
  const busy = $derived(tabState(view) === "running" || tabState(view) === "needs_input");
  // GH-37: only a potentially resumable Claude SDK Session gets the header menu; it owns nothing else.
  const resumable = $derived(canOpenInTui({ ...session, transcript: transcript ?? session.transcript }));
  const headerTarget = $derived<ActionTarget | undefined>(
    resumable
      ? { title: session.cwd.split("/").pop() ?? session.id, archived: false, busy, transcript: true, resumable: true }
      : undefined,
  );
</script>

<!-- From sm up: where the session is (project, side, cwd). Below sm the tab switcher says it, so the reading space starts at the top (GH-165). -->
<header class="flex h-12 shrink-0 items-center gap-2 border-b px-4" data-testid="session-header" data-part="session-header">
  <ProjectAvatar cwd={session.cwd} />
  <span class="min-w-0 truncate font-medium" title={session.cwd} data-testid="session-project">
    {place ?? projectName(session.cwd)}
  </span>
  <SideBadge cwd={session.cwd} />
  <EngineTag engine={session.engine} />
  <span class="min-w-0 truncate text-muted-foreground" title={session.cwd}>
    {session.cwd}
  </span>
  <SessionSyncing {syncing} class="ml-auto shrink-0" />
  <!-- Idle, running and needs input show in the tab and the send button. Only error and closed have no other place. -->
  {#if state === "error" || state === "closed"}
    <span class="rounded bg-muted px-2 py-0.5 text-xs" data-testid="session-state">
      {state}
    </span>
  {/if}
  {#if headerTarget}
    <!-- Handoff only: lifecycle and identity actions stay in the sidebar row menu (ADR 0017). -->
    <SessionMenu target={headerTarget} onAction={(a) => onHeaderAction?.(a)} surface="sdk-header" testId="session-header-menu" class="text-muted-foreground" />
  {/if}
</header>
