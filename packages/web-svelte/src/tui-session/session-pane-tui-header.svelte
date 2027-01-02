<script lang="ts">
  import type { ContextUsage, SessionInfo } from "@agent-deck/protocol";
  import PanelRightIcon from "@lucide/svelte/icons/panel-right";
  import ScrollTextIcon from "@lucide/svelte/icons/scroll-text";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { gapReason } from "@web/cli-capabilities.ts";
  import type { ActionTarget, SessionAction } from "@web/session-action.ts";
  import CliMarker from "@/components/app/cli-marker.svelte";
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
    /** Optional first-run hook-trust flag from the CLI adapter: "pending" while hooks await the user's trust. */
    hookTrust?: "pending";
    error: string | undefined;
    /** The Session view mode: the interactive terminal or the read-only full Transcript. */
    mode?: "tui" | "transcript";
    onModeChange?: (mode: "tui" | "transcript") => void;
    /** The session menu's target; absent on an external row (no lifecycle actions here). */
    target?: ActionTarget;
    /** The session menu's action (Resume / Close session / Delete). */
    onAction?: (a: SessionAction) => void;
    /** Starts Handoff from this pane's Session (present only for live owned TUI Sessions). */
    onHandoff?: () => void;
    /** A terminal CLI outside agent-deck runs this conversation: read-only here, no lifecycle actions. */
    external?: boolean;
    /** The Session's latest context window usage (tui.context); absent hides the meter. */
    contextUsage?: ContextUsage;
    /** Below lg: opens the full-screen Pane sheet from the Session header. Absent on wide screens. */
    onPanes?: () => void;
  }
  let { session, title, state, hooks, hookTrust, error, mode = "tui", onModeChange, target, onAction, onHandoff, external = false, contextUsage, onPanes }: Props = $props();
  /** A trust-specific, non-blocking notice replaces the generic stale-status warning while hooks await first-run trust. */
  const trustPending = $derived(hooks === "degraded" && hookTrust === "pending" && state !== "exited" && !external);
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
  {#if hooks === "degraded" && !trustPending}
    <span class="shrink-0 text-amber-600" title={t("tui.statusStaleHint")} role="img" aria-label={t("tui.statusStale")} data-testid="tui-hooks-degraded">
      <TriangleAlertIcon class="size-4" aria-hidden="true" />
    </span>
  {/if}
  {#if error}
    <span class="min-w-0 truncate text-xs text-destructive" title={error} data-testid="tui-session-error">{error}</span>
  {/if}
  <div class="ml-auto flex shrink-0 items-center gap-1">
    {#if contextUsage && !contextMeterGap}
      <ContextMeter context={contextUsage} />
    {/if}
    {#if onPanes}
      <button
        type="button"
        data-testid="panes-button"
        aria-label={t("app.main.panes")}
        title={t("app.main.panes")}
        onclick={() => onPanes?.()}
        class="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-11 lg:hidden"
      >
        <PanelRightIcon class="size-4" aria-hidden="true" />
      </button>
    {/if}
    {#if onModeChange && !external}
      <!-- Two mutually exclusive views: the interactive terminal, or the read-only Transcript. -->
      <div role="group" aria-label={t("tui.mode.label")} class="flex shrink-0 items-center rounded-md border bg-muted/40 p-0.5" data-testid="tui-mode-switch">
        <button
          type="button"
          data-testid="tui-mode-tui"
          aria-pressed={mode === "tui"}
          aria-label={t("tui.mode.tui")}
          title={t("tui.mode.tui")}
          onclick={() => onModeChange?.("tui")}
          class="flex items-center gap-1 rounded-sm px-1.5 py-1 text-xs transition-colors motion-reduce:transition-none {mode === 'tui' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}">
          <TerminalIcon class="size-3.5" aria-hidden="true" />
          <span class="hidden sm:inline">{t("tui.mode.tui")}</span>
        </button>
        <button
          type="button"
          data-testid="tui-transcript-toggle"
          aria-pressed={mode === "transcript"}
          aria-label={t("tui.transcript")}
          title={t("tui.transcript")}
          onclick={() => onModeChange?.("transcript")}
          class="flex items-center gap-1 rounded-sm px-1.5 py-1 text-xs transition-colors motion-reduce:transition-none {mode === 'transcript' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}">
          <ScrollTextIcon class="size-3.5" aria-hidden="true" />
          <span class="hidden sm:inline">{t("tui.transcript")}</span>
        </button>
      </div>
    {/if}
    {#if !external && target && onAction}
      <!-- Lifecycle only (Resume / Close session, Delete): Rename and Copy session ID stay in the sidebar row menu. -->
      <SessionMenu {target} {onAction} {onHandoff} surface="header" testId="tui-header-menu" class="text-muted-foreground" />
    {/if}
  </div>
</header>
{#if trustPending}
  <div class="flex shrink-0 items-start gap-2 border-b bg-amber-500/10 px-4 py-2 text-xs text-amber-700 dark:text-amber-400" role="status" data-testid="tui-hook-trust-notice">
    <TriangleAlertIcon class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
    <p>{t("tui.hookTrustPending")}</p>
  </div>
{/if}
