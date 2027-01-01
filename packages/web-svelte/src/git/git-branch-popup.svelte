<script lang="ts">
  // Branch switcher of the Graph tab (Graph tab; IntelliJ parity): speed search over All branches, HEAD, Local and Remote;
  // All branches and HEAD set the graph's display range; clicking a Local or Remote branch checks it out (a remote branch with an existing
  // local branch of the same name switches to that local branch). Branch actions live in the Fetch split button's dropdown
  // (git-fetch-menu.svelte) and the chip's context menu.
  // `value`: "all" or "HEAD" (the Graph's display range); `branches`: full ref names, `head`: the current branch's full ref.
  // `headLabel`: the HEAD row's text ("HEAD (main)"); `label`: the trigger's text.
  import CheckIcon from "@lucide/svelte/icons/check";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import { LOCAL_SIDE, type GitBranchResult } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { withSide } from "@web/side-client.ts";
  import { ALL, HEAD } from "@web/git-graph-panel-model.ts";
  import { cn } from "@web/lib/utils";
  import type { BranchAskAction } from "@web/panel-ask.ts";
  import { POPUP } from "@web/session-action.ts";
  import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
  import { t } from "@/lib/runes/i18n.svelte";
  import { panelAsk } from "@/lib/runes/panel-ask.svelte";
  import type { Client, OnRun } from "./git-branch-menu.types";
  import BranchDialogs from "./git-branch-menu-dialogs.svelte";
  import { branchHost } from "./git-branch-menu-host.svelte";

  type Row = { id: string; kind: "all" | "head" | "local" | "remote" | "localGroup" | "remoteGroup" | "title"; value: string; label: string };
  /** GH-722: a branch pick started by a palette command; "new" has no pick (it opens the New branch dialog at once). */
  type Pick = Exclude<BranchAskAction, "new">;
  const PICK_TEXT = { checkout: "app.cmd.pickCheckout", checkoutSmart: "app.cmd.pickCheckoutSmart", merge: "app.cmd.pickMerge", rebase: "app.cmd.pickRebase" } as const;
  const short = (ref: string) => ref.replace(/^refs\/(heads|remotes|tags)\//, "");
  const isNav = (r: Row) => r.kind !== "title";

  type Props = { client: Client; cwd: string; /** The Side of the pane (ADR 0048). */ side?: string; exact?: boolean; repoName?: string; busy: boolean; onRun: OnRun; branches: string[]; head?: string; value: string; label: string; headLabel: string; allLabel: string; onChange: (value: string) => void };
  let { client: rawClient, cwd, side = LOCAL_SIDE, exact = false, repoName, busy, onRun, branches, head, value, label, headLabel, allLabel, onChange }: Props = $props();
  const client = $derived(withSide(rawClient, side));

  const host = branchHost(() => ({ client, cwd, exact, repoName, busy, onRun }));
  let open = $state(false);
  let q = $state("");
  let active = $state(0);
  let localOpen = $state(true);
  let remotesOpen = $state(false);
  // GH-722: a pick (palette Checkout, Smart checkout, Merge, Rebase) lists the branches to pick.
  let pick = $state<Pick>();
  let pickNote = $state<string>();
  let input = $state<HTMLInputElement>();
  const needle = $derived(q.trim());
  const rows = $derived.by<Row[]>(() => {
    const ok = (l: string) => !needle || l.toLowerCase().includes(needle.toLowerCase());
    const out: Row[] = [];
    // A pick (palette Checkout, Smart checkout, Merge, Rebase) lists the branches to pick; the current branch is not offered.
    const pickable = (b: string) => !pick || b !== head;
    if (!pick) {
      if (ok(allLabel)) out.push({ id: "all", kind: "all", value: "all", label: allLabel });
      if (ok(headLabel)) out.push({ id: "HEAD", kind: "head", value: "HEAD", label: headLabel });
    }
    const local = branches.filter((b) => b.startsWith("refs/heads/") && pickable(b) && ok(short(b)));
    if (local.length) {
      // A search expands both groups; without one each group toggles on its header.
      out.push(needle ? { id: "t-local", kind: "title", value: "", label: t("files.graph.local") } : { id: "localGroup", kind: "localGroup", value: "", label: t("files.graph.local") });
      if (needle || localOpen) out.push(...local.map((b) => ({ id: b, kind: "local" as const, value: b, label: short(b) })));
    }
    const remote = branches.filter((b) => b.startsWith("refs/remotes/") && !b.endsWith("/HEAD") && pickable(b) && ok(short(b)));
    if (remote.length) {
      out.push(needle ? { id: "t-remote", kind: "title", value: "", label: t("files.graph.remote") } : { id: "remoteGroup", kind: "remoteGroup", value: "", label: t("files.graph.remote") });
      if (needle || remotesOpen) out.push(...remote.map((b) => ({ id: b, kind: "remote" as const, value: b, label: short(b) })));
    }
    return out;
  });
  const nav = $derived(rows.filter(isNav));
  const cur = $derived(nav[Math.min(active, nav.length - 1)]);
  $effect(() => {
    void needle;
    void open;
    active = 0;
  });
  $effect(() => {
    const id = cur?.id;
    if (open) document.getElementById(`bp-${id}`)?.scrollIntoView?.({ block: "nearest" });
  });
  const close = () => {
    open = false;
    q = "";
    pick = undefined;
    pickNote = undefined;
    localOpen = true;
    remotesOpen = false;
  };
  // Picked branch: Checkout runs at once; Merge and Rebase read the branch first (their command and the reason one is blocked).
  const pickBranch = (ref: string) => {
    if (host.busy || !pick) return;
    if (pick === "checkout" || pick === "checkoutSmart") {
      const smart = pick === "checkoutSmart";
      close();
      return host.checkout(ref, smart);
    }
    const kind = pick;
    pickNote = undefined;
    client.request<GitBranchResult>({ type: "git.branch", cwd, ...(exact && { exact: true as const }), ref }).then(
      (r) => {
        const info = r.branch;
        if (!info) return void (pickNote = t("sidebar.git.notRepo"));
        if (!info[kind]) return void (pickNote = info.why?.[kind] ?? t("sidebar.git.failed"));
        close();
        host.pick(kind, info);
      },
      (e: RequestError) => void (pickNote = e.message || t("sidebar.git.failed")),
    );
  };
  // GH-722: the palette's branch commands (panel-ask.ts).
  panelAsk(
    () => "branch",
    (a) => {
      if (a.action === "new") return void host.newBranch(undefined, head ? short(head) : "HEAD");
      pickNote = undefined;
      pick = a.action;
      q = "";
      open = true;
    },
  );
  /** The local branch of the same name as a remote branch (`refs/remotes/origin/x/y` → `refs/heads/x/y`). */
  const localOf = (ref: string) => {
    const rest = ref.slice("refs/remotes/".length);
    const slash = rest.indexOf("/");
    return slash < 0 ? undefined : `refs/heads/${rest.slice(slash + 1)}`;
  };
  // Checkout keeps the graph's display range: All branches stays All branches; HEAD shows the new current branch.
  const checkoutBranch = (r: Row) => {
    if (host.busy) return;
    const same = r.kind === "remote" ? localOf(r.value) : undefined;
    const ref = same && branches.includes(same) ? same : r.value;
    if (ref === head) return close();
    const keep = value === ALL ? ALL : HEAD;
    close();
    if (keep !== value) onChange(keep);
    host.checkout(ref);
  };
  const choose = (r: Row) => {
    if (r.kind === "localGroup") return void (localOpen = !localOpen);
    if (r.kind === "remoteGroup") return void (remotesOpen = !remotesOpen);
    if (pick && (r.kind === "local" || r.kind === "remote")) return pickBranch(r.value);
    if (r.kind === "local" || r.kind === "remote") return checkoutBranch(r);
    onChange(r.value);
    close();
  };
  const onOpenChange = (o: boolean) => {
    if (o) return void (open = true);
    close();
  };
  // Esc clears the query first, then closes the popup. An outside press or a focus loss closes at once.
  const onEscape = (e: KeyboardEvent) => {
    if (q) {
      e.preventDefault();
      q = "";
    }
  };
  const onInputKey = (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => {
    const atEnd = e.currentTarget.selectionStart === e.currentTarget.value.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active = Math.max(0, Math.min(nav.length - 1, Math.min(active, nav.length - 1) + (e.key === "ArrowDown" ? 1 : -1)));
    } else if (e.key === "Enter" && cur) {
      e.preventDefault();
      choose(cur);
    } else if (e.key === "ArrowRight" && cur && atEnd && (cur.kind === "localGroup" || cur.kind === "remoteGroup")) {
      e.preventDefault();
      if (cur.kind === "localGroup") localOpen = true;
      else remotesOpen = true;
    } else if (e.key === "ArrowLeft" && cur && e.currentTarget.selectionStart === 0) {
      if (cur.kind === "localGroup" && localOpen) {
        e.preventDefault();
        localOpen = false;
      } else if (cur.kind === "remoteGroup" && remotesOpen) {
        e.preventDefault();
        remotesOpen = false;
      }
    }
  };
  // IntelliJ speed search: a printable key anywhere in the popup goes to the box.
  const onPopupKey = (e: KeyboardEvent) => {
    if (e.target === input || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
    if (e.key === " " && (e.target as HTMLElement).tagName === "BUTTON") return;
    input?.focus();
  };
</script>

{#snippet highlight(text: string)}
  {@const i = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1}
  {#if i < 0}{text}{:else}{text.slice(0, i)}<mark class="rounded-sm bg-[color-mix(in_srgb,var(--ref-head)_35%,transparent)] font-semibold text-inherit" data-testid="branch-popup-match">{text.slice(i, i + needle.length)}</mark>{text.slice(i + needle.length)}{/if}
{/snippet}

<Popover bind:open {onOpenChange}>
  <PopoverTrigger
    aria-label={t("files.graph.branch")}
    class="flex h-8 max-w-44 items-center justify-between gap-1 rounded-md bg-secondary/60 px-2 text-sm outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
    data-testid="graph-filter-branch"
  >
    <span class="truncate">{label}</span>
    <ChevronDownIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  </PopoverTrigger>
  <PopoverContent
    align="start"
    sideOffset={4}
    positionerClass="z-50"
    initialFocus={() => input ?? true}
    onEscapeKeydown={onEscape}
    class={cn(POPUP, "flex max-h-[min(24rem,var(--available-height))] w-72 max-w-[calc(100vw-1rem)] flex-col p-1")}
    onkeydown={onPopupKey}
    data-testid="branch-popup"
  >
    {#if pick}<p class="mb-1 px-2 font-medium text-xs" data-testid="branch-popup-pick">{t(PICK_TEXT[pick])}</p>{/if}
    {#if pickNote}<p class="mb-1 px-2 text-muted-foreground text-xs" role="alert" data-testid="branch-popup-pick-note">{pickNote}</p>{/if}
    <input
      bind:this={input}
      type="search"
      bind:value={q}
      onkeydown={onInputKey}
      role="combobox"
      aria-expanded="true"
      aria-controls="bp-list"
      aria-activedescendant={cur ? `bp-${cur.id}` : undefined}
      aria-label={t("files.graph.searchBranches")}
      placeholder={t("files.graph.searchBranches")}
      class="mb-1 h-8 w-full shrink-0 rounded-md bg-secondary/60 px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
      data-testid="branch-popup-search"
    />
    <div id="bp-list" role="listbox" aria-label={t("files.graph.branch")} class="min-h-0 flex-1 overflow-y-auto">
      {#each rows as r (r.id)}
        {#if r.kind === "title"}
          <div class="px-2 pt-1 font-medium text-muted-foreground text-xs">{r.label}</div>
        {:else}
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_to_interactive_role -->
          <div
            id={`bp-${r.id}`}
            role={r.kind === "localGroup" || r.kind === "remoteGroup" ? "button" : "option"}
            aria-selected={r.kind === "localGroup" || r.kind === "remoteGroup" ? undefined : r.value === value}
            aria-expanded={r.kind === "localGroup" ? localOpen : r.kind === "remoteGroup" ? remotesOpen : undefined}
            onclick={() => choose(r)}
            class={cn("flex h-8 cursor-pointer select-none items-center gap-1 rounded-md pr-0.5 pl-2 hover:bg-secondary max-md:min-h-11", r === cur && "bg-secondary", (r.kind === "localGroup" || r.kind === "remoteGroup") && "font-medium text-muted-foreground text-xs")}
            data-testid="branch-popup-row"
            data-kind={r.kind}
          >
            {#if r.kind === "localGroup" || r.kind === "remoteGroup"}
              <ChevronRightIcon class={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", (r.kind === "localGroup" ? localOpen : remotesOpen) && "rotate-90")} aria-hidden="true" />
            {/if}
            <span class="min-w-0 flex-1 truncate">{@render highlight(r.label)}</span>
            {#if r.kind === "local" && r.value === head}
              <CheckIcon class="size-4 shrink-0 text-ref-head" aria-label={t("files.graph.currentBranch")} data-testid="branch-popup-current" />
            {/if}
          </div>
        {/if}
      {/each}
      {#if !rows.length}<p class="px-2 py-1 text-muted-foreground">{t("files.graph.noBranch")}</p>{/if}
    </div>
  </PopoverContent>
</Popover>
<BranchDialogs {host} />
