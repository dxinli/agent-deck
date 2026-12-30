<script lang="ts">
  // Git pane (Side panel): merged Current changes (working tree) and commit history, with one shared Git toolbar.
  // History column: fixed Current changes row + commit list, default height Current changes + 6 commits, draggable/remembered,
  // lazy-loads 20 commits per batch. Detail area: unified file list + diff layout for Current changes and selected commits.
  // Every time the pane opens it lands on Current changes.
  import ArchiveIcon from "@lucide/svelte/icons/archive";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import type { GitCommit, GitLogResult } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { EMPTY_VIEW } from "@web/app-shell.ts";
  import { RESIZE_STEP } from "@web/app-layout.ts";
  import { emptyGraph, layoutPage, type GraphRow, type GraphState } from "@web/git-graph.ts";
  import { ALL, HEAD, INPUT, short } from "@web/git-graph-panel-model.ts";
  import { clampHistoryHeight, defaultHistoryHeight, HISTORY_PAGE, historyHeightAt, loadHistoryHeight, saveHistoryHeight } from "@web/git-pane-model.ts";
  import { runRemoteOp, type OpReply, type StashRequest } from "@web/git-remote-ops.ts";
  import type { RemoteRequest } from "@web/git-requests.ts";
  import { ackGraphFocus } from "@web/graph-focus.ts";
  import { cn } from "@web/lib/utils";
  import { repoLabel, selectorVisible, type RepoList } from "@web/repo-choice.ts";
  import { untrack } from "svelte";
  import { Button } from "@/components/ui/button";
  import ChangesPanel from "./changes-panel.svelte";
  import CommitDetail from "./git-commit-detail.svelte";
  import CommitRows from "./git-graph-panel-commit-rows.svelte";
  import BranchMenu from "./git-branch-menu.svelte";
  import BranchPopup from "./git-branch-popup.svelte";
  import FetchMenu from "./git-fetch-menu.svelte";
  import GitOpResult from "./git-op-result.svelte";
  import RepoSelector from "./repo-selector.svelte";
  import StashSection from "./git-stash.svelte";
  import type { Client } from "./changes-panel.types.ts";
  import { graphFocus } from "@/lib/runes/graph-focus.svelte";
  import { remoteOp } from "@/lib/runes/git-remote-ops.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { narrow as narrowRune } from "@/lib/runes/narrow.svelte";
  import { panelAsk } from "@/lib/runes/panel-ask.svelte";
  import { selectedRepo } from "@/lib/runes/repo-choice.svelte";
  import { containerWidth } from "@/lib/runes/container-width.svelte";
  import { startResizeDrag } from "@/lib/resizer";

  /** Detail file list + diff sit side by side from this container width; narrower containers stack them. */
  const DETAIL_WIDE_PX = 640;

  type Page = { commits: GitCommit[]; rows: GraphRow[]; state: GraphState };
  const NO_PAGE: Page = { commits: [], rows: [], state: emptyGraph() };
  type Selection = { kind: "changes" } | { kind: "commit"; hash: string };
  type CommitReveal = { hash: string; seq: number; repoPath?: string };
  type PopOutTarget = { kind: "changes" } | { kind: "commit"; hash: string; repoCwd: string; exact: boolean };

  interface Props {
    client: Client;
    cwd: string;
    hidden?: boolean;
    repos?: RepoList;
    ignoreSubmodules?: boolean;
    sessionId?: string;
    emptyText?: string;
    /** File tree / file dialog "Show changes": selects Current changes and reveals the file (new seq repeats it). */
    reveal?: { path: string; seq: number };
    /** File tree commit / timeline "Show commit": selects that commit once loaded (new seq repeats it). */
    commitReveal?: CommitReveal;
    /** Palette Commit / Push: selects Current changes and switches its commit box to Uncommitted (new seq repeats it). */
    showChangesSeq?: number;
    /** The Pane sheet (below lg) always stacks the detail layout. */
    stacked?: boolean;
    onOpen: (path: string) => void;
    onCopy?: (text: string, what: string) => void;
    onCount?: (n: number) => void;
    onPopOut?: (target: PopOutTarget) => void;
    onReload?: () => void;
    onSend?: (text: string) => void;
    onGitWrite?: () => void;
    onResolve?: (prompt: string) => void;
    project?: string;
    generateGap?: string;
  }

  let { client, cwd, hidden = false, repos, ignoreSubmodules, sessionId, emptyText, reveal, commitReveal, showChangesSeq, stacked = false, onOpen, onCopy, onCount, onPopOut, onReload, onSend, onGitWrite, onResolve, project, generateGap }: Props = $props();

  const isNarrow = narrowRune();
  const rowH = $derived(isNarrow.current ? 44 : 28);
  const viewportH = () => (typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 800);
  let storedHeight = $state<number | undefined>(loadHistoryHeight());
  const historyHeight = $derived(clampHistoryHeight(storedHeight ?? defaultHistoryHeight(rowH), rowH, viewportH()));
  function setHistoryHeight(h: number | undefined) {
    const next = h === undefined ? undefined : clampHistoryHeight(h, rowH, viewportH());
    storedHeight = next;
    saveHistoryHeight(next);
  }
  let historyEl = $state<HTMLDivElement | null>(null);

  // Repository selection (shared with the embedded Changes view through the repo choice store).
  const sel = selectedRepo(() => repos, () => cwd);
  const repoList = $derived(repos?.list ?? undefined);
  const selectorShown = $derived(!!repoList && selectorVisible(repoList));
  const gitCwd = $derived(sel.target?.path ?? cwd);
  const exact = $derived(!!sel.target);
  const repoName = $derived(selectorShown && sel.repo ? repoLabel(sel.repo) : undefined);
  const chooseRepo = (rel: string) => sel.choose(rel);

  let rootEl = $state<HTMLDivElement | null>(null);
  const width = containerWidth(() => rootEl);
  const stackedNow = $derived(stacked || (width.current !== undefined && width.current < DETAIL_WIDE_PX));

  // --- shared Git toolbar + history ---
  let text = $state("");
  let author = $state("");
  let ref = $state(HEAD);
  let q = $state.raw({ text: "", author: "" });
  $effect(() => {
    const tx0 = text;
    const au0 = author;
    const timer = setTimeout(() => {
      const tx = tx0.trim();
      const au = au0.trim();
      if (q.text !== tx || q.author !== au) q = { text: tx, author: au };
    }, 300);
    return () => clearTimeout(timer);
  });
  let page = $state.raw<Page>(NO_PAGE);
  const commits = $derived(page.commits);
  const rows = $derived(page.rows);
  let more = $state(false);
  let loading = $state(false);
  let loadingMore = $state(false);
  let error = $state<string>();
  let loadError = $state<string>();
  let notGit = $state(false);
  let branches = $state.raw<string[]>([]);
  let head = $state<string>();
  let reload = $state(0);
  let freshNext = false;
  let gen = 0;
  const focus = graphFocus(() => gitCwd);
  let scroller = $state<HTMLDivElement>();
  let rowsApi = $state<{ scrollToIndex: (i: number) => void }>();

  const filter = (skip: number) => ({ type: "git.log" as const, cwd: gitCwd, ...(exact && { exact: true as const }), skip, limit: HISTORY_PAGE, ...(ref !== ALL && { ref }), ...(q.author && { author: q.author }), ...(q.text && { text: q.text }) });
  const filtered = $derived(!!(q.text || q.author));

  const fetchFirst = () => {
    if (hidden) return;
    const id = ++gen;
    loading = true;
    loadingMore = false;
    error = undefined;
    loadError = undefined;
    const fresh = freshNext;
    freshNext = false;
    client.request<GitLogResult>({ ...filter(0), ...(fresh && { fresh: true }) }).then(
      (r) => {
        if (id !== gen) return;
        loading = false;
        notGit = r.log === null;
        const cs = r.log?.commits ?? [];
        const l = layoutPage(cs, emptyGraph());
        page = { commits: cs, rows: l.rows, state: l.state };
        more = r.log?.more ?? false;
        if (r.log?.branches) {
          branches = r.log.branches;
          head = r.log.head;
        }
      },
      (e: RequestError) => {
        if (id !== gen) return;
        loading = false;
        error = e.message;
        page = NO_PAGE;
        more = false;
      },
    );
  };
  const retryFirst = () => {
    error = undefined;
    freshNext = true;
    reload += 1;
  };
  $effect(() => {
    void [gitCwd, exact, ref, q, reload, hidden];
    if (hidden) return;
    untrack(fetchFirst);
  });

  const loadMore = () => {
    if (hidden || loading || loadingMore || !more || !!loadError || !!error || notGit) return;
    const id = gen;
    loadingMore = true;
    client.request<GitLogResult>(filter(commits.length)).then(
      (r) => {
        if (id !== gen) return;
        loadingMore = false;
        const p = page;
        const have = new Set(p.commits.map((c) => c.hash));
        const add = (r.log?.commits ?? []).filter((x) => !have.has(x.hash));
        const l = layoutPage(add, p.state);
        page = { commits: [...p.commits, ...add], rows: [...p.rows, ...l.rows], state: l.state };
        more = r.log?.more ?? false;
      },
      (e: RequestError) => {
        if (id !== gen) return;
        loadingMore = false;
        loadError = e.message;
      },
    );
  };
  const retryMore = () => {
    if (!loadError) return;
    loadError = undefined;
    loadMore();
  };

  // Remote operations (Fetch, Push, Pull, branch actions, stash): one at a time per repository.
  const remote = remoteOp(() => gitCwd);
  const op = $derived(remote.current.running);
  const settled = $derived(remote.current.settled);
  const runRemote = (msg: RemoteRequest | StashRequest, done: string | ((r: OpReply) => string), running: string, onFail?: (e: RequestError) => boolean, onDone?: () => void) => void (!notGit && runRemoteOp(client, msg, done, running, onDone && (() => onDone()), onFail));
  let lastSettled = untrack(() => ({ cwd: gitCwd, settled: remote.current.settled }));
  $effect(() => {
    const c = gitCwd;
    const s = remote.current.settled;
    if (lastSettled.cwd === c && lastSettled.settled === s) return;
    const same = lastSettled.cwd === c;
    lastSettled = { cwd: c, settled: s };
    if (!same) return;
    untrack(() => {
      freshNext = true;
      reload += 1;
    });
  });

  // Stash section: opened by its toolbar button or the palette's Stash command.
  let stashOpen = $state(false);
  let stashAsk = $state(0);
  panelAsk(
    () => "stash",
    () => {
      stashOpen = true;
      stashAsk += 1;
    },
  );

  // Annotate (palette): show that commit in the history.
  $effect(() => {
    const f = focus.current;
    if (!f) return;
    untrack(() => {
      ref = HEAD;
      author = "";
      text = f.hash;
      wanted = f.hash;
      ackGraphFocus(gitCwd, f);
    });
  });

  // --- selection: Current changes by default; every time the pane opens again it returns to it ---
  let selection = $state<Selection>({ kind: "changes" });
  let wanted = $state<string>();
  let changeCount = $state(0);
  let changesRefresh = $state(0);
  const refreshAll = () => {
    freshNext = true;
    reload += 1;
    changesRefresh += 1;
    onReload?.();
  };
  $effect(() => {
    if (!hidden) return;
    untrack(() => {
      selection = { kind: "changes" };
      loadError = undefined;
    });
  });
  // Another repository: start on Current changes and drop the old history (a pending commit reveal keeps waiting).
  let lastGitCwd = untrack(() => gitCwd);
  $effect(() => {
    const at = gitCwd;
    if (lastGitCwd === at) return;
    lastGitCwd = at;
    untrack(() => {
      page = NO_PAGE;
      more = false;
      error = undefined;
      loadError = undefined;
      loading = false;
      loadingMore = false;
      branches = [];
      head = undefined;
      if (!wanted) {
        selection = { kind: "changes" };
        ref = HEAD;
      }
    });
  });
  // File tree "Show changes": select Current changes.
  let lastReveal = untrack(() => reveal?.seq ?? 0);
  $effect(() => {
    const seq = reveal?.seq ?? 0;
    if (seq === lastReveal) return;
    lastReveal = seq;
    untrack(() => (selection = { kind: "changes" }));
  });
  // Palette Commit / Push: show Current changes.
  let lastShowChanges = untrack(() => showChangesSeq ?? 0);
  $effect(() => {
    const seq = showChangesSeq ?? 0;
    if (seq === lastShowChanges) return;
    lastShowChanges = seq;
    untrack(() => (selection = { kind: "changes" }));
  });
  // File tree commit / timeline / annotate: select the commit once the filtered history contains it.
  let lastCommitReveal = untrack(() => commitReveal?.seq ?? 0);
  $effect(() => {
    const cr = commitReveal;
    if (!cr || cr.seq === lastCommitReveal) return;
    lastCommitReveal = cr.seq;
    untrack(() => {
      ref = HEAD;
      author = "";
      text = cr.hash;
      wanted = cr.hash;
      if (q.text === cr.hash && q.author === "") reload += 1;
    });
  });
  $effect(() => {
    const cs = commits;
    const w = wanted;
    if (!w || !cs.some((c) => c.hash === w)) return;
    untrack(() => {
      wanted = undefined;
      selection = { kind: "commit", hash: w };
      rowsApi?.scrollToIndex(cs.findIndex((c) => c.hash === w));
    });
  });

  const selectedHash = $derived(selection.kind === "commit" ? selection.hash : undefined);
  const index = $derived(commits.findIndex((c) => c.hash === selectedHash));
  const currentIndex = $derived(selection.kind === "changes" ? -1 : index);
  const selectCommit = (hash: string) => {
    wanted = undefined;
    selection = { kind: "commit", hash };
  };
  const selectAt = (i: number) => {
    if (i < 0) {
      selection = { kind: "changes" };
      scroller?.scrollTo({ top: 0 });
      return;
    }
    const c = commits[Math.max(0, Math.min(i, commits.length - 1))];
    if (!c) return;
    selectCommit(c.hash);
    rowsApi?.scrollToIndex(commits.indexOf(c));
  };
  const onHistoryKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (loadError || error)) {
      e.preventDefault();
      if (loadError) retryMore();
      else retryFirst();
      return;
    }
    const next = { ArrowDown: currentIndex + 1, ArrowUp: currentIndex <= -1 ? -1 : currentIndex - 1, Home: -1, End: commits.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (next >= commits.length) {
      if (more && !loadError && !loadingMore) loadMore();
      return;
    }
    selectAt(next);
  };

</script>

<div bind:this={rootEl} class={cn("@container min-h-0 min-w-0 flex-1 flex-col", hidden ? "hidden" : "flex")} data-testid="git-pane">
  <!-- Shared Git toolbar: repository, branch switch (merge/rebase/stash entries), text/author filters, Fetch/Pull/Push, Refresh, Stash. -->
  <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 max-md:py-2" data-testid="git-toolbar">
    {#if selectorShown && repoList}
      <RepoSelector list={repoList} truncated={repos?.truncated} selected={sel.repo} onSelect={chooseRepo} class="h-8" />
    {/if}
    <BranchPopup
      {client}
      cwd={gitCwd}
      {exact}
      {repoName}
      busy={!!op}
      onRun={runRemote}
      {branches}
      {head}
      value={ref}
      label={ref === ALL ? t("files.graph.allBranches") : ref === HEAD ? (head && branches.includes(head) ? `${HEAD} (${short(head)})` : HEAD) : short(ref)}
      headLabel={head && branches.includes(head) ? `${HEAD} (${short(head)})` : HEAD}
      allLabel={t("files.graph.allBranches")}
      onChange={(v) => (ref = v)}
    />
    <label class="relative flex min-w-32 flex-1 items-center">
      <SearchIcon class="pointer-events-none absolute left-2 size-4 text-faint" aria-hidden="true" />
      <input type="search" bind:value={text} placeholder={t("files.graph.textOrHash")} aria-label={t("files.graph.textOrHash")} class={cn(INPUT, "pl-8")} data-testid="graph-filter-text" />
    </label>
    <input type="search" bind:value={author} placeholder={t("files.graph.author")} aria-label={t("files.graph.author")} class={cn(INPUT, "w-32 flex-none")} data-testid="graph-filter-author" />
    <FetchMenu {client} {cwd} {exact} {repoName} busy={!!op} {notGit} onRun={runRemote} {branches} {head} />
    <Button size="icon-sm" variant="ghost" class="max-md:size-11" onclick={refreshAll} title={t("app.dock.refresh")} aria-label={t("app.dock.refresh")} data-testid="git-refresh">
      <RefreshCwIcon />
    </Button>
    <Button size="icon-sm" variant="ghost" class="max-md:size-11" aria-pressed={stashOpen} onclick={() => (stashOpen = !stashOpen)} title={t("files.graph.stashes")} aria-label={t("files.graph.stashes")} data-testid="git-stashes">
      <ArchiveIcon />
    </Button>
  </div>
  <span role="status" class="sr-only">{op ?? ""}</span>
  <GitOpResult cwd={gitCwd} />
  {#if !notGit}
    <StashSection {client} cwd={gitCwd} {exact} {repoName} version={reload} busy={!!op} onRun={runRemote} open={stashOpen} pushAsk={stashAsk} />
  {/if}

  <div class="flex min-h-0 flex-1 flex-col">
    <!-- History column: fixed Current changes row, then the commit list; height is draggable and remembered. -->
    <div bind:this={historyEl} class="flex max-h-[60%] shrink-0 flex-col overflow-hidden border-b" style="height: {historyHeight}px" data-testid="git-history">
      <button
        id="git-current-changes"
        type="button"
        aria-pressed={selection.kind === "changes"}
        aria-current={selection.kind === "changes" ? "true" : undefined}
        onclick={() => (selection = { kind: "changes" })}
        class={cn("flex w-full shrink-0 cursor-pointer items-center gap-2 border-b px-2 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none", selection.kind === "changes" && "bg-secondary")}
        style="height: {rowH}px"
        data-testid="current-changes-row"
      >
        <span class="min-w-0 flex-1 truncate font-medium">{t("files.git.currentChanges")}</span>
        {#if changeCount > 0}<span class="shrink-0 rounded-full bg-secondary px-1.5 text-muted-foreground text-xs tabular-nums" data-testid="current-changes-count">{changeCount}</span>{/if}
      </button>
      <div class="relative flex min-h-0 flex-1 flex-col">
        {#if error}
          <div role="alert" class="flex items-center gap-2 p-2 text-destructive text-sm" data-testid="git-history-error">
            <span class="min-w-0 flex-1">{error}</span>
            <Button size="sm" variant="outline" class="max-md:h-11" onclick={retryFirst} data-testid="git-history-retry">{t("files.retry")}</Button>
          </div>
        {:else if notGit}
          <p class="m-auto p-3 text-muted-foreground text-sm" data-testid="git-history-not-git">{t("files.graph.notGit")}</p>
        {:else if !commits.length && !loading}
          <p class="m-auto p-3 text-muted-foreground text-sm" data-testid="git-history-empty">{filtered || (ref !== ALL && ref !== HEAD) ? t("files.graph.noMatch") : t("files.graph.noCommits")}</p>
        {:else}
          <BranchMenu {client} cwd={gitCwd} {exact} {repoName} busy={!!op} onRun={runRemote} hash={() => selectedHash} tagsOf={(h) => commits.find((c) => c.hash === h)?.refs ?? []}>
            {#snippet children({ props })}
              <div
                {...props}
                bind:this={scroller}
                role="listbox"
                aria-label={t("files.graph.commits")}
                tabindex="0"
                aria-activedescendant={selection.kind === "changes" ? "git-current-changes" : selectedHash && index >= 0 ? `commit-${selectedHash}` : undefined}
                onkeydown={(e) => {
                  onHistoryKey(e);
                  props.onkeydown?.(e);
                }}
                class="min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                data-testid="commit-list"
              >
                <CommitRows bind:this={rowsApi} scroller={() => scroller} {commits} {rows} selected={selectedHash} {filtered} h={rowH} {more} canLoad={more && !loading && !loadingMore && !loadError && !error} onLoadMore={loadMore} onPick={selectCommit} loadAt={2} initialHeight={rowH * 6} />
              </div>
            {/snippet}
          </BranchMenu>
          {#if loadError}
            <div role="alert" class="flex shrink-0 items-center gap-2 border-t px-2 py-1 text-destructive text-xs" data-testid="git-history-more-error">
              <span class="min-w-0 flex-1 truncate">{loadError}</span>
              <Button size="sm" variant="outline" class="max-md:h-11" onclick={retryMore} data-testid="git-history-retry">{t("files.retry")}</Button>
            </div>
          {/if}
          {#if loading || loadingMore}
            <p role="status" class="pointer-events-none absolute right-2 bottom-1 rounded bg-card px-2 text-muted-foreground text-xs" data-testid="git-history-loading">{t("files.graph.loading")}</p>
          {/if}
        {/if}
      </div>
    </div>
    <!-- Bottom-edge resizer: drag or arrow keys; remembered per browser, double click restores the default. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("files.git.resizeHistory")}
      aria-valuenow={historyHeight}
      tabindex="0"
      class="h-1.5 shrink-0 cursor-row-resize touch-none bg-border/40 hover:bg-primary/30 focus-visible:bg-primary/30"
      data-testid="git-history-resizer"
      onpointerdown={startResizeDrag}
      onpointermove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && historyEl && setHistoryHeight(historyHeightAt(e.clientY, { top: historyEl.getBoundingClientRect().top, rowHeight: rowH, viewport: viewportH() }))}
      ondblclick={() => setHistoryHeight(undefined)}
      onkeydown={(e) => {
        const d = ({ ArrowUp: -RESIZE_STEP, ArrowDown: RESIZE_STEP } as Record<string, number>)[e.key];
        if (d) {
          e.preventDefault();
          setHistoryHeight(clampHistoryHeight(historyHeight + d, rowH, viewportH()));
        }
      }}
    ></div>

    <!-- Detail area: Current changes (workspace view) or a read-only commit. -->
    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-testid="git-detail" data-selection={selection.kind}>
      <div class={cn("flex min-h-0 min-w-0 flex-1 flex-col", selection.kind !== "changes" && "hidden")} data-testid="git-current-changes-detail">
        {#key sessionId ?? "new"}
          <ChangesPanel
            {client}
            view={EMPTY_VIEW}
            {cwd}
            {sessionId}
            hidden={hidden || selection.kind !== "changes"}
            embedded
            stacked={stackedNow}
            onOpen={onOpen}
            {onCopy}
            onCount={(n: number) => {
              changeCount = n;
              onCount?.(n);
            }}
            onPopOut={() => onPopOut?.({ kind: "changes" })}
            reveal={reveal}
            refreshSeq={changesRefresh}
            commitBoxSeq={showChangesSeq}
            {emptyText}
            {repos}
            {ignoreSubmodules}
            {onReload}
            {onGitWrite}
            {onResolve}
            {project}
            {onSend}
            {generateGap}
          />
        {/key}
      </div>
      {#if selectedHash}
        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
          {#key selectedHash}
            <CommitDetail
              {client}
              cwd={gitCwd}
              rootCwd={cwd}
              {exact}
              hash={selectedHash}
              reload={reload}
              refs={commits.find((c) => c.hash === selectedHash)?.refs ?? []}
              stacked={stackedNow}
              repos={repoList}
              onOpen={onOpen}
              onPopOut={(hash: string) => onPopOut?.({ kind: "commit", hash, repoCwd: gitCwd, exact })}
              onShowRepo={chooseRepo}
              {onSend}
            />
          {/key}
        </div>
      {/if}
    </div>
  </div>
</div>
