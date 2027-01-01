<script lang="ts">
  // Split Fetch button of the Graph tab (Graph tab): the left part fetches all remotes; the chevron opens
  // the actions of the current branch (same BranchActions as the chip's context menu), with no branch picker.
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { withSide } from "@web/side-client.ts";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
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

  type Props = { client: Client; cwd: string; /** The Side of the pane (ADR 0048). */ side?: string; exact?: boolean; repoName?: string; busy: boolean; notGit?: boolean; onRun: OnRun; branches: string[]; head?: string };
  let { client: rawClient, cwd, side = LOCAL_SIDE, exact = false, repoName, busy, notGit = false, onRun, branches, head }: Props = $props();
  const client = $derived(withSide(rawClient, side));

  const host = branchHost(() => ({ client, cwd, exact, repoName, busy, onRun }));
  const of = (text: string) => ofRepo(text, repoName);

  let open = $state(false);
  // The actions belong to HEAD's branch; detached HEAD (no `head`) or an unborn branch (not in `branches`) has none.
  const target = $derived(head && branches.includes(head) ? head : undefined);
  const close = () => (open = false);
  const fetchAll = () => onRun({ type: "git.fetch", cwd, ...(exact && { exact: true as const }) }, of(t("files.graph.fetched")), `${of(t("files.graph.fetching"))}…`);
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
    {#if busy}<LoaderCircleIcon class="animate-spin motion-reduce:animate-none" />{/if}
    <span>{t("files.graph.fetch")}</span>
  </Button>
  <ButtonGroupSeparator />
  <Popover bind:open>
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
      class={cn(POPUP, "flex max-h-[min(24rem,var(--available-height))] w-72 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto p-1")}
      data-testid="graph-fetch-popover"
    >
      {#if target}
        <div role="menu" aria-label={t("files.graph.branchActions", { branch: name(target) })}>
          {#key target}
            <BranchActions {client} {cwd} {exact} gitRef={target} host={actionHost} Item={PopItem} Sep={PopSep} />
          {/key}
        </div>
      {:else}
        <p class="px-2 py-2 text-muted-foreground text-sm" data-testid="graph-fetch-no-branch">{head ? t("files.graph.noCommits") : t("files.graph.fetchDetached")}</p>
      {/if}
    </PopoverContent>
  </Popover>
</ButtonGroup>
<BranchDialogs {host} />
