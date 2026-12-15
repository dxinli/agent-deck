<script lang="ts">
  import type { SessionListItem, SessionState } from "@claude-ui/protocol";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import { cn } from "@web/lib/utils";
  import type { QuickCompactGate } from "@web/store.ts";
  import { displayTitle, stateName } from "@web/sessions.ts";
  import EngineTag from "@/components/app/engine-tag.svelte";
  import RenameInput from "@/components/app/session-actions-rename-input.svelte";
  import SessionContextMenu from "@/components/app/session-actions-session-context-menu.svelte";
  import SessionMenu from "@/components/app/session-actions-session-menu.svelte";
  import SideBadge from "@/components/app/sides.svelte";
  import type { ActionTarget, SessionAction } from "@/components/app/session-actions.svelte";
  import { TitleSkeleton } from "@/components/ui/skeleton";
  import { SideLabel } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import { PAD, stateLabel, type Depth } from "./sidebar.ts";
  import StateIcon from "./sidebar-state-icon.svelte";

  interface Props {
    s: SessionListItem;
    /** Title still a placeholder after a prompt: the row shows a skeleton. */
    loading: boolean;
    /** An implicit Resume or external-terminal adoption on this row is in flight: it shows busy and ignores clicks. */
    resuming?: boolean;
    /** Relative time of the last activity ("5m"). */
    ago: string;
    st: SessionState;
    compactGate?: QuickCompactGate;
    unread: boolean;
    active: boolean;
    renaming: boolean;
    menuRename: boolean;
    /** Indent level (PAD). */
    depth: Depth;
    /** Classic layout: the row says its state as text and, in a linked worktree, its branch. */
    classic?: boolean;
    branch?: string;
    /** Classic, merged group: the project cwd of a session not on this machine; the row shows its Side badge. */
    sideCwd?: string;
    /** A worker under its coordinator: the row shows its name, place and state as text. */
    workerName?: string;
    place?: string;
    /** A coordinator with listed workers: how many Close finished / Remove closed would act on. */
    coordinator: boolean;
    finished: number;
    closedN: number;
    /** The Clean up dialog is available: the coordinator menu offers Clean up workers…. */
    cleanable?: boolean;
    /** The language in use: texts of the pure helpers (state names, "Untitled") follow it. */
    lang?: string;
    onOpen: (id: string) => void;
    onAction: (id: string, a: SessionAction) => void;
    onRenamed: (id: string, title: string | undefined) => void;
  }

  let { s, ago, st, compactGate, loading, resuming = false, unread, active, renaming, menuRename, depth, classic, branch, sideCwd, workerName, place, coordinator, finished, closedN, cleanable, lang, onOpen, onAction, onRenamed }: Props = $props();
  const sideBadge = SideLabel.get();
  const sideName = $derived(sideCwd ? sideBadge(sideCwd)?.label : undefined);
  const label = $derived.by(() => (void lang, resuming ? t("sidebar.resuming") : stateLabel(st)));
  const stateText = $derived.by(() => (void lang, classic && !workerName ? (resuming ? t("sidebar.resuming") : stateName(st)) : undefined));
  const title = $derived.by(() => (void lang, displayTitle(s.title)));
  // TUI rows: an external terminal conversation shows the pane header's Terminal badge; an exited/closed row a muted Closed marker.
  const externalTui = $derived(s.mode === "tui" && s.externalTui === true);
  const closedTui = $derived(s.mode === "tui" && st === "closed");
  const tuiLabels = $derived([externalTui && t("tui.external"), closedTui && t("tui.state.exited")].filter(Boolean));
  const statePart = $derived(closedTui ? undefined : (stateText ?? label));
  const target = $derived<ActionTarget>({
    title: s.title,
    archived: s.archived,
    busy: st === "running" || st === "needs_input",
    transcript: s.transcript,
    compactGate,
    copyId: true,
    // R15: a TUI row hides the SDK-only menu items and offers Resume once the session exited (the row state maps exited→closed).
    tui: s.mode === "tui" ? { exited: st === "closed", external: s.externalTui } : undefined,
    worker: workerName ? { closed: st === "closed" } : undefined,
    coordinator: coordinator ? { finished, closed: closedN, cleanUp: cleanable } : undefined,
  });
  const act = (a: SessionAction) => onAction(s.id, a);
  const ariaLabel = $derived(
    (workerName ? [workerName, t("sidebar.worker"), stateName(st), place, unread && t("sidebar.unread")] : [title, ...tuiLabels, statePart, branch && t("sidebar.branchNamed", { branch }), sideName, unread && t("sidebar.unread")]).filter(Boolean).join(", "),
  );
  const tip = $derived(
    workerName
      ? `${title}\n${s.cwd}`
      : tuiLabels.length
        ? `${title} (${[...tuiLabels, statePart, branch, sideName].filter(Boolean).join(", ")})`
        : stateText
          ? `${title} (${[stateText, branch, sideName].filter(Boolean).join(", ")})`
          : label
            ? `${title} (${label})`
            : title,
  );
</script>

{#snippet tuiBadges()}
  {#if tuiLabels.length}
    <span class="flex shrink-0 items-center gap-1 self-center">
      {#if externalTui}
        <span class="shrink-0 whitespace-nowrap rounded bg-muted px-2 py-0.5 text-muted-foreground text-xs" data-testid="session-external-badge">{t("tui.external")}</span>
      {/if}
      {#if closedTui}
        <span class="shrink-0 whitespace-nowrap rounded bg-muted px-2 py-0.5 text-muted-foreground text-xs" data-testid="session-closed-badge">{t("tui.state.exited")}</span>
      {/if}
    </span>
  {/if}
{/snippet}

{#if renaming}
  <li class={cn("flex h-8 items-center pr-1.5 max-md:h-11", PAD[depth])}>
    <RenameInput title={s.title} onDone={(text) => onRenamed(s.id, text)} fromMenu={menuRename} />
  </li>
{:else}
  <SessionContextMenu {target} onAction={act}>
    {#snippet children({ props })}
      <li {...props} class="group relative">
        <button
          data-testid="session-item"
          data-part="session-item"
          data-session-id={s.id}
          data-state={st}
          class={cn(
            "flex h-10 w-full cursor-pointer items-center gap-2 rounded-md pr-8 max-md:pr-12 text-left text-sm outline-none transition-colors hover:bg-secondary/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none max-md:h-11",
            PAD[depth],
            active && "bg-secondary",
          )}
          aria-current={active ? "page" : undefined}
          aria-busy={resuming || undefined}
          data-worker={workerName}
          data-resuming={resuming || undefined}
          aria-label={ariaLabel}
          onclick={() => !resuming && onOpen(s.id)}
          title={tip}
        >
          {#if s.mode !== "tui"}<EngineTag engine={s.engine} />{/if}
          {#if workerName}
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="truncate font-medium text-foreground">{workerName}</span>
              <span class="truncate text-muted-foreground text-xs">{`${place} · ${stateName(st)}`}</span>
            </span>
          {:else if stateText}
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="flex min-w-0 items-baseline gap-1.5">
                {#if loading}<TitleSkeleton title={s.title} class="h-3.5 w-28" />{:else}<span class="min-w-0 truncate font-medium text-foreground">{title}</span>{/if}
                {#if branch}<span class="min-w-0 shrink-[2] truncate text-muted-foreground text-xs" data-testid="session-branch">{branch}</span>{/if}
                {#if sideCwd && sideName}<span class="self-center"><SideBadge cwd={sideCwd} short /></span>{/if}
                {@render tuiBadges()}
              </span>
              <span class="truncate text-muted-foreground text-xs" data-testid="session-state">{stateText}</span>
            </span>
          {:else if loading}
            <span class="flex min-w-0 flex-1 items-center gap-1.5">
              <TitleSkeleton title={s.title} class="h-3.5 w-28" />
              {@render tuiBadges()}
            </span>
          {:else}
            <span class="flex min-w-0 flex-1 items-center gap-1.5">
              <span class="min-w-0 truncate font-medium text-foreground">{title}</span>
              {@render tuiBadges()}
            </span>
          {/if}
          {#if unread}<span class="size-1.5 shrink-0 rounded-full bg-info" data-testid="unread-marker" aria-hidden="true"></span>{/if}
          {#if resuming}
            <LoaderCircleIcon class="size-4 shrink-0 animate-spin text-faint motion-reduce:animate-none" aria-hidden="true" data-testid="session-resuming-icon" />
          {:else}
            <StateIcon state={st} />
          {/if}
          {#if resuming && !stateText}
            <span class="shrink-0 text-muted-foreground text-xs" data-testid="session-resuming">{t("sidebar.resuming")}</span>
          {:else}
            <span class="shrink-0 text-muted-foreground text-xs tabular-nums">{ago}</span>
          {/if}
        </button>
        <SessionMenu {target} onAction={act} class="-translate-y-1/2 absolute top-1/2 right-1 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100" />
      </li>
    {/snippet}
  </SessionContextMenu>
{/if}
