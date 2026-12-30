<script lang="ts">
  // Split Fetch button of the Graph tab (Graph tab): the left part fetches all remotes; the chevron opens
  // the actions of the selected branch (same BranchActions as the chip's context menu). The branch selector at the top
  // of the dropdown lists local and remote branches with a speed search; the choice is remembered while the panel lives.
  import CheckIcon from "@lucide/svelte/icons/check";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import { name, ofRepo } from "@web/git-branch-model.ts";
  import { cn } from "@web/lib/utils";
  import { POPUP } from "@web/session-action.ts";
  import { Button } from "@/components/ui/button";
  import { ButtonGroup, ButtonGroupSeparator } from "@/components/ui/button-group";
  import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
  import { t } from "@/lib/runes/i18n.svelte";
  import type { BranchActionsHost, Client, OnRun } from "./git-branch-menu.types";
  import BranchActions from "./git-branch-menu-branch-actions.svelte";
  import BranchDialogs from "./git-branch-menu-dialogs.svelte";
  import { branchHost } from "./git-branch-menu-host.svelte";
  import PopItem from "./git-branch-popup-pop-item.svelte";
  import PopSep from "./git-branch-popup-pop-sep.svelte";

  type Props = { client: Client; cwd: string; exact?: boolean; repoName?: string; busy: boolean; notGit?: boolean; onRun: OnRun; branches: string[]; head?: string };
  let { client, cwd, exact = false, repoName, busy, notGit = false, onRun, branches, head }: Props = $props();

  const host = branchHost(() => ({ client, cwd, exact, repoName, busy, onRun }));
  const of = (text: string) => ofRepo(text, repoName);

  let open = $state(false);
  let view = $state<"actions" | "branches">("actions");
  let picked = $state<string>();
  let q = $state("");
  let remotesOpen = $state(false);
  let searchEl = $state<HTMLInputElement>();
  let branchButton = $state<HTMLButtonElement>();

  // The panel lives per repository: another folder starts again from HEAD.
  let lastCwd: string | undefined;
  $effect(() => {
    const dir = cwd;
    if (lastCwd === undefined) {
      lastCwd = dir;
      return;
    }
    if (dir === lastCwd) return;
    lastCwd = dir;
    picked = undefined;
    view = "actions";
    q = "";
    open = false;
  });
  // A branch that disappeared on reload falls back to HEAD.
  $effect(() => {
    if (picked && !branches.includes(picked)) picked = undefined;
  });
  const target = $derived(picked && branches.includes(picked) ? picked : head && branches.includes(head) ? head : undefined);
  const needle = $derived(q.trim().toLowerCase());
  const localBranches = $derived(branches.filter((b) => b.startsWith("refs/heads/") && (!needle || name(b).toLowerCase().includes(needle))));
  const remoteBranches = $derived(branches.filter((b) => b.startsWith("refs/remotes/") && !b.endsWith("/HEAD") && (!needle || name(b).toLowerCase().includes(needle))));
  const short = (ref: string) => name(ref);

  const onOpenChange = (o: boolean) => {
    open = o;
    if (o) {
      view = "actions";
      q = "";
      remotesOpen = false;
    }
  };
  const close = () => (open = false);
  const fetchAll = () => onRun({ type: "git.fetch", cwd, ...(exact && { exact: true as const }) }, of(t("files.graph.fetched")), `${of(t("files.graph.fetching"))}…`);
  const pickBranch = (ref: string) => {
    picked = ref;
    q = "";
    view = "actions";
  };
  // Keep keyboard focus inside the popover when its pane changes.
  $effect(() => {
    if (!open) return;
    if (view === "branches") searchEl?.focus();
    else branchButton?.focus();
  });
  const onEscape = (e: KeyboardEvent) => {
    if (view !== "branches") return;
    e.preventDefault();
    if (q) q = "";
    else view = "actions";
  };
  // Choosing an action closes the dropdown; its dialog is rendered by the host below, outside the popup.
  const actionHost: BranchActionsHost = {
    get busy() {
      return host.busy;
    },
    close,
    checkout: (r, smart) => (close(), host.checkout(r, smart)),
    pick: (k, i) => (close(), host.pick(k, i)),
    newBranch: (a, l) => (close(), host.newBranch(a, l)),
  };
</script>

<ButtonGroup aria-label={t("files.graph.fetchAll")}>
  <Button
    variant="secondary"
    size="sm"
    class="max-md:h-11 max-md:px-3"
    aria-disabled={busy || notGit}
    onclick={fetchAll}
    title={t("files.graph.fetchAll")}
    aria-label={t("files.graph.fetch")}
    aria-busy={busy}
    data-testid="graph-fetch"
  >
    {#if busy}<LoaderCircleIcon class="animate-spin motion-reduce:animate-none" />{:else}<RefreshCwIcon />{/if}
    <span>{t("files.graph.fetch")}</span>
  </Button>
  <ButtonGroupSeparator />
  <Popover bind:open {onOpenChange}>
    <PopoverTrigger disabled={notGit}>
      {#snippet child({ props })}
        <Button
          {...props}
          variant="secondary"
          size="icon-sm"
          class="max-md:size-11"
          aria-label={t("files.graph.fetchMenu")}
          title={t("files.graph.fetchMenu")}
          data-testid="graph-fetch-menu"
        >
          <ChevronDownIcon />
        </Button>
      {/snippet}
    </PopoverTrigger>
    <PopoverContent
      align="end"
      sideOffset={4}
      positionerClass="z-50"
      onEscapeKeydown={onEscape}
      class={cn(POPUP, "flex max-h-[min(24rem,var(--available-height))] w-72 max-w-[calc(100vw-1rem)] flex-col p-1")}
      data-testid="graph-fetch-popover"
    >
      {#if view === "branches"}
        <input
          bind:this={searchEl}
          type="search"
          bind:value={q}
          aria-label={t("files.graph.searchBranches")}
          placeholder={t("files.graph.searchBranches")}
          class="mb-1 h-8 w-full shrink-0 rounded-md bg-secondary/60 px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
          data-testid="graph-fetch-branch-search"
        />
        <div role="listbox" aria-label={t("files.graph.branch")} class="min-h-0 flex-1 overflow-y-auto">
          {#if localBranches.length}
            <div class="px-2 pt-1 font-medium text-muted-foreground text-xs">{t("files.graph.local")}</div>
            {#each localBranches as b (b)}
              <button
                type="button"
                role="option"
                aria-selected={b === target}
                onclick={() => pickBranch(b)}
                class="flex h-8 w-full cursor-pointer select-none items-center gap-1 rounded-md px-2 text-left text-sm outline-none hover:bg-secondary focus-visible:bg-secondary max-md:h-11"
                data-testid="graph-fetch-branch-row"
                data-ref={b}
              >
                <span class="min-w-0 flex-1 truncate">{short(b)}</span>
                {#if b === target}<CheckIcon class="size-4 shrink-0 text-ref-head" aria-hidden="true" />{/if}
              </button>
            {/each}
          {/if}
          {#if remoteBranches.length}
            <button
              type="button"
              aria-expanded={needle !== "" || remotesOpen}
              onclick={() => (remotesOpen = !remotesOpen)}
              class="flex h-8 w-full items-center gap-1 rounded-md px-2 text-left font-medium text-muted-foreground text-xs hover:bg-secondary max-md:h-11"
              data-testid="graph-fetch-remote-group"
            >
              <ChevronRightIcon class={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", (needle || remotesOpen) && "rotate-90")} aria-hidden="true" />
              {t("files.graph.remote")}
            </button>
            {#if needle || remotesOpen}
              {#each remoteBranches as b (b)}
                <button
                  type="button"
                  role="option"
                  aria-selected={b === target}
                  onclick={() => pickBranch(b)}
                  class="flex h-8 w-full cursor-pointer select-none items-center gap-1 rounded-md px-2 pl-6 text-left text-sm outline-none hover:bg-secondary focus-visible:bg-secondary max-md:h-11"
                  data-testid="graph-fetch-branch-row"
                  data-ref={b}
                >
                  <span class="min-w-0 flex-1 truncate">{short(b)}</span>
                  {#if b === target}<CheckIcon class="size-4 shrink-0 text-ref-head" aria-hidden="true" />{/if}
                </button>
              {/each}
            {/if}
          {/if}
          {#if !localBranches.length && !remoteBranches.length}<p class="px-2 py-1 text-muted-foreground">{t("files.graph.noBranch")}</p>{/if}
        </div>
      {:else}
        <button
          bind:this={branchButton}
          type="button"
          onclick={() => (view = "branches")}
          aria-label={t("files.graph.fetchBranch", { branch: target ? short(target) : t("files.graph.chooseBranch") })}
          class="flex h-8 w-full shrink-0 items-center gap-1 rounded-md px-2 text-left text-sm hover:bg-secondary focus-visible:bg-secondary max-md:h-11"
          data-testid="graph-fetch-branch"
        >
          <span class="text-muted-foreground">{t("files.graph.branch")}</span>
          <span class="min-w-0 flex-1 truncate">{target ? short(target) : t("files.graph.chooseBranch")}</span>
          <ChevronDownIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
        {#if target}
          <div role="menu" aria-label={t("files.graph.branchActions", { branch: short(target) })}>
            {#key target}
              <BranchActions {client} {cwd} {exact} gitRef={target} host={actionHost} Item={PopItem} Sep={PopSep} />
            {/key}
          </div>
        {:else}
          <p class="px-2 py-2 text-muted-foreground text-sm" data-testid="graph-fetch-no-branch">{head ? t("files.graph.noCommits") : t("files.graph.fetchDetached")}</p>
        {/if}
      {/if}
    </PopoverContent>
  </Popover>
</ButtonGroup>
<BranchDialogs {host} />
