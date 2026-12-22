<script lang="ts">
  import type { ContextUsage, SessionInfo } from "@claude-ui/protocol";
  import ScrollTextIcon from "@lucide/svelte/icons/scroll-text";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { gapReason } from "@web/cli-capabilities.ts";
  import type { ActionTarget, SessionAction } from "@web/session-action.ts";
  import CliMarker from "@/components/app/cli-marker.svelte";
  import CliCapabilityGaps from "@/components/app/cli-capability-gaps.svelte";
  import SessionMenu from "@/components/app/session-actions-session-menu.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import ContextMeter from "./context-meter.svelte";

  /** The TUI Session's header (DESIGN section 11): the row title, the cwd, the base state only when it needs attention
   *  (Running / Needs input / Closed; idle is the CLI at its prompt, and the terminal itself shows it), a stale-status
   *  warning when the hook channel is degraded, the Transcript toggle, and the session menu (`...`: Resume / Close
   *  session and Delete; lifecycle only). The composer/timeline/permission shelf stay hidden for this mode (C1/C13): the
   *  transcript panel is read-only and the permission card is display-only. */
  interface Props {
    session: SessionInfo;
    /** The row title (list `title`): the first human prompt once the transcript names it, else the folder name. */
    title?: string;
    state?: "running" | "needs_input" | "idle" | "exited";
    /** The hook channel's health: "unknown" before the first event, "degraded" when no hook arrives. */
    hooks?: "ok" | "degraded" | "unknown";
    error: string | undefined;
    /** The read-only transcript panel is open. */
    transcriptOpen?: boolean;
    onToggleTranscript?: () => void;
    /** The session menu's target; absent on an external row (no lifecycle actions here). */
    target?: ActionTarget;
    /** The session menu's action (Resume / Close session / Delete). */
    onAction?: (a: SessionAction) => void;
    /** A terminal CLI outside claude-ui runs this conversation: read-only here, no lifecycle actions. */
    external?: boolean;
    /** The Session's latest context window usage (tui.context); absent hides the meter. */
    contextUsage?: ContextUsage;
  }
  let { session, title, state, hooks, error, transcriptOpen = false, onToggleTranscript, target, onAction, external = false, contextUsage }: Props = $props();
  const contextMeterGap = $derived(gapReason(session.capabilities, "contextMeter"));
</script>

<header class="flex h-12 shrink-0 items-center gap-2 border-b px-4" data-testid="tui-session-header">
  <span class="min-w-0 truncate font-medium" title={session.cwd} data-testid="tui-session-name">{title || session.cwd.split("/").pop()}</span>
  <CliMarker cli={session.cli} />
  <span class="hidden min-w-0 truncate text-muted-foreground sm:inline" title={session.cwd}>{session.cwd}</span>
  {#if state && state !== "idle"}
    <span class="flex shrink-0 items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs" data-testid="tui-session-state">
      {t(`tui.state.${state}`)}
    </span>
  {/if}
  {#if external}
    <span class="shrink-0 rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground" data-testid="tui-session-external">{t("tui.external")}</span>
  {/if}
  {#if hooks === "degraded"}
    <span class="shrink-0 text-amber-600" title={t("tui.statusStaleHint")} role="img" aria-label={t("tui.statusStale")} data-testid="tui-hooks-degraded">
      <TriangleAlertIcon class="size-4" aria-hidden="true" />
    </span>
  {/if}
  <CliCapabilityGaps cli={session.cli} capabilities={session.capabilities} compact />
  {#if error}
    <span class="min-w-0 truncate text-xs text-destructive" title={error} data-testid="tui-session-error">{error}</span>
  {/if}
  <div class="ml-auto flex shrink-0 items-center gap-1">
    {#if contextUsage && !contextMeterGap}
      <ContextMeter context={contextUsage} />
    {/if}
    {#if onToggleTranscript && !external}
      <!-- A control, not a status pill: the border and the icon keep it apart from the state. -->
      <button
        class="flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-xs transition-colors {transcriptOpen ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted'}"
        data-testid="tui-transcript-toggle"
        aria-pressed={transcriptOpen}
        aria-label={t("tui.transcript")}
        title={t("tui.transcript")}
        onclick={onToggleTranscript}>
        <ScrollTextIcon class="size-3.5" aria-hidden="true" />
        <span class="hidden sm:inline">{t("tui.transcript")}</span>
      </button>
    {/if}
    {#if !external && target && onAction}
      <!-- Lifecycle only (Resume / Close session, Delete): Rename and Copy session ID stay in the sidebar row menu. -->
      <SessionMenu {target} {onAction} surface="header" testId="tui-header-menu" class="text-muted-foreground" />
    {/if}
  </div>
</header>
