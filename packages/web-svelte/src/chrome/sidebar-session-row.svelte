<script lang="ts">
  import type { SessionListItem, SessionState } from "@agent-deck/protocol";
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import { onDestroy } from "svelte";
  import { cn } from "@web/lib/utils";
  import { displayTitle, stateName } from "@web/sessions.ts";
  import CliMarker from "@/components/app/cli-marker.svelte";
  import RenameInput from "@/components/app/session-actions-rename-input.svelte";
  import SideBadge from "@/components/app/sides.svelte";
  import LoaderMark from "@/components/app/slots-loader-mark.svelte";
  import type { ActionTarget, SessionAction } from "@/components/app/session-actions.svelte";
  import { TitleSkeleton } from "@/components/ui/skeleton";
  import { SideLabel } from "@/lib/context";
  import { keyContextMenu } from "@/lib/runes/context-menu-key.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { pointAnchor, type RowMenuRequest } from "@/lib/session-row-menu";
  import { PAD, stateLabel, type Depth } from "./sidebar.ts";

  interface Props {
    s: SessionListItem;
    /** Title still a placeholder after a prompt: the row shows a skeleton. */
    loading: boolean;
    /** An implicit Resume or external-terminal adoption on this row is in flight: it shows busy and ignores clicks. */
    resuming?: boolean;
    /** Relative time of the last activity ("5m"). */
    ago: string;
    st: SessionState;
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
    /** The language in use: texts of the pure helpers (state names, "Untitled") follow it. */
    lang?: string;
    /** The row's own menu is open (keeps its `...` visible while the shared popup is up). */
    menuOpen?: boolean;
    /** Opens the sidebar's one shared session menu (a menu per row was the expensive part of a long search list). */
    onMenu: (o: RowMenuRequest) => void;
    onOpen: (id: string) => void;
    onAction: (id: string, a: SessionAction) => void;
    onRenamed: (id: string, title: string | undefined) => void;
  }

  let { s, ago, st, loading, resuming = false, unread, active, renaming, menuRename, depth, classic, branch, sideCwd, lang, menuOpen = false, onMenu, onOpen, onAction, onRenamed }: Props = $props();
  const sideBadge = SideLabel.get();
  // One derived object per row: a dozen separate $derived nodes (each with its own dependency tracking and effect
  // machinery) made creating a row expensive when a search mounted hundreds of them.
  const d = $derived.by(() => {
    // Read the language so the texts of the pure helpers follow a language change.
    void lang;
    const external = s.external === true;
    const exited = st === "exited";
    const resumingLabel = resuming ? t("sidebar.resuming") : undefined;
    const label = resumingLabel ?? stateLabel(st);
    const stateText = classic ? (resumingLabel ?? stateName(st)) : undefined;
    const title = displayTitle(s.title);
    const externalLabel = external ? t("tui.external") : undefined;
    const closedLabel = exited ? t("tui.state.exited") : undefined;
    const rowLabels = [externalLabel, closedLabel].filter(Boolean);
    const sideName = sideCwd ? sideBadge(sideCwd)?.label : undefined;
    const statePart = exited ? undefined : (stateText ?? label);
    const ariaLabel = [title, ...rowLabels, statePart, branch && t("sidebar.branchNamed", { branch }), sideName, unread && t("sidebar.unread")].filter(Boolean).join(", ");
    const tip = rowLabels.length
      ? `${title} (${[...rowLabels, statePart, branch, sideName].filter(Boolean).join(", ")})`
      : stateText
        ? `${title} (${[stateText, branch, sideName].filter(Boolean).join(", ")})`
        : label
          ? `${title} (${label})`
          : title;
    return {
      external,
      exited,
      stateText,
      title,
      externalLabel,
      closedLabel,
      sideName,
      ariaLabel,
      tip,
      menuLabel: t("sidebar.actionsFor", { name: s.title }),
      actionsLabel: t("sidebar.actions"),
    };
  });
  const act = (a: SessionAction) => onAction(s.id, a);
  const key = keyContextMenu();
  const openMenu = (kind: RowMenuRequest["kind"], anchor: RowMenuRequest["anchor"]) =>
    onMenu({ kind, rowId: s.id, target: { title: s.title, exited: d.exited, external: d.external, copyId: true, canContinue: s.capabilities?.continueInTui?.supported !== false } satisfies ActionTarget, onAction: act, anchor });
  // Right click (or the ContextMenu key): the shared menu opens at the pointer (the key helper dispatches a synthetic contextmenu at the row).
  const oncontextmenu = (e: MouseEvent) => {
    key.oncontextmenu(e);
    if (e.defaultPrevented) return;
    e.preventDefault();
    openMenu("context", pointAnchor(e.clientX, e.clientY));
  };
  // Touch long press opens the same context menu (touch screens also have the always-visible `...` button).
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let pressAt: { x: number; y: number } | undefined;
  let pressFired = false;
  const cancelPress = () => {
    clearTimeout(pressTimer);
    pressTimer = undefined;
    pressAt = undefined;
  };
  const onpointerdown = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || e.button !== 0) return;
    cancelPress();
    pressFired = false;
    pressAt = { x: e.clientX, y: e.clientY };
    pressTimer = setTimeout(() => {
      const at = pressAt;
      pressTimer = undefined;
      pressAt = undefined;
      if (!at) return;
      pressFired = true;
      openMenu("context", pointAnchor(at.x, at.y));
    }, 500);
  };
  const onpointermove = (e: PointerEvent) => {
    if (pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > 8) cancelPress();
  };
  const onpointerup = () => {
    cancelPress();
    // The click that follows the release must not open the session when the press already opened the menu.
    if (pressFired) setTimeout(() => (pressFired = false), 0);
  };
  const onrowclick = () => {
    if (pressFired) return;
    if (!resuming) onOpen(s.id);
  };
  const onKebabPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    openMenu("menu", e.currentTarget as HTMLElement);
  };
  const onKebabClick = (e: MouseEvent) => {
    // Keyboard activation (Enter/Space) fires a click with detail 0; the pointer path opens on pointerdown.
    if (e.detail === 0) openMenu("menu", e.currentTarget as HTMLElement);
  };
  onDestroy(cancelPress);
</script>

{#snippet badges()}
  {#if d.external || !d.exited}
    <span class="ml-auto flex shrink-0 items-center gap-1 self-center">
      {#if d.external}
        <span class="grid size-4 shrink-0 place-items-center rounded bg-muted text-muted-foreground" title={d.externalLabel} data-testid="session-external-badge">
          <SquareTerminalIcon class="size-3" aria-hidden="true" />
          <span class="sr-only">{d.externalLabel}</span>
        </span>
      {/if}
      {#if !d.exited}
        <span class="size-2 shrink-0 rounded-full bg-success" aria-hidden="true" data-testid="session-open-dot"></span>
      {/if}
    </span>
  {/if}
{/snippet}

{#if renaming}
  <li class={cn("flex h-8 items-center pr-1.5 max-md:h-11", PAD[depth])}>
    <RenameInput title={s.title} onDone={(text) => onRenamed(s.id, text)} fromMenu={menuRename} />
  </li>
{:else}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <li
    class="group relative [contain-intrinsic-size:auto_2.5rem] [content-visibility:auto]"
    oncontextmenu={oncontextmenu}
    onkeydown={key.onkeydown}
    onpointerdown={onpointerdown}
    onpointermove={onpointermove}
    onpointerup={onpointerup}
    onpointercancel={onpointerup}
  >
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
      data-resuming={resuming || undefined}
      aria-label={d.ariaLabel}
      onclick={onrowclick}
      title={d.tip}
    >
      {#if d.stateText}
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="flex min-w-0 items-baseline gap-1.5">
            {#if loading}<TitleSkeleton title={s.title} class="h-3.5 w-28" />{:else}<span class="min-w-0 truncate font-medium text-foreground">{d.title}</span>{/if}
            <CliMarker cli={s.cli} />
            {#if branch}<span class="min-w-0 shrink-[2] truncate text-muted-foreground text-xs" data-testid="session-branch">{branch}</span>{/if}
            {#if sideCwd && d.sideName}<span class="self-center"><SideBadge cwd={sideCwd} short /></span>{/if}
            {@render badges()}
          </span>
          <span class="truncate text-muted-foreground text-xs" data-testid="session-state">{d.stateText}</span>
        </span>
      {:else if loading}
        <span class="flex min-w-0 flex-1 items-center gap-1.5">
          <TitleSkeleton title={s.title} class="h-3.5 w-28" />
          <CliMarker cli={s.cli} />
          {@render badges()}
        </span>
      {:else}
        <span class="flex min-w-0 flex-1 items-center gap-1.5">
          <span class="min-w-0 truncate font-medium text-foreground">{d.title}</span>
          <CliMarker cli={s.cli} />
          {@render badges()}
        </span>
      {/if}
      {#if unread}<span class="size-1.5 shrink-0 rounded-full bg-info" data-testid="unread-marker" aria-hidden="true"></span>{/if}
      {#if resuming}
        <LoaderCircleIcon class="size-4 shrink-0 animate-spin text-faint motion-reduce:animate-none" aria-hidden="true" data-testid="session-resuming-icon" />
      {:else if st === "running"}
        <LoaderMark>
          <LoaderCircleIcon class="size-4 shrink-0 animate-spin text-faint motion-reduce:animate-none" aria-hidden="true" />
        </LoaderMark>
      {:else if st === "needs_input"}
        <CircleAlertIcon class="size-4 shrink-0 text-warning" aria-hidden="true" />
      {/if}
      {#if resuming && !d.stateText}
        <span class="shrink-0 text-muted-foreground text-xs" data-testid="session-resuming">{t("sidebar.resuming")}</span>
      {:else}
        <span class="shrink-0 text-muted-foreground text-xs tabular-nums">{ago}</span>
      {/if}
    </button>
    <button
      type="button"
      aria-label={d.menuLabel}
      title={d.actionsLabel}
      data-testid="session-menu"
      data-popup-open={menuOpen ? "" : undefined}
      class="-translate-y-1/2 absolute top-1/2 right-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm text-faint opacity-0 outline-none hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 data-popup-open:opacity-100 max-md:size-11 pointer-coarse:opacity-100 [&_svg]:size-4"
      onpointerdown={onKebabPointerDown}
      onclick={onKebabClick}
    >
      <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-ellipsis lucide-icon" aria-hidden="true"><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" /></svg>
    </button>
  </li>
{/if}