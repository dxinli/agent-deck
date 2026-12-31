<script lang="ts">
  // Commit detail of the Git pane (read-only): metadata at the top and the same files + diff layout as Current changes,
  // with filter, A/D/M markers, diff stats, Open in editor and Maximize2. Embedded in the side panel, the metadata is hidden
  // (it shows in the Maximize2 popup), the header stays compact and has a back button before the file count; unified / split,
  // previous / next file and Expand all live in the Maximize2 popup.
  import ArchiveIcon from "@lucide/svelte/icons/archive";
  import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import ChevronsDownUpIcon from "@lucide/svelte/icons/chevrons-down-up";
  import ChevronsUpDownIcon from "@lucide/svelte/icons/chevrons-up-down";
  import Columns2Icon from "@lucide/svelte/icons/columns-2";
  import ListIcon from "@lucide/svelte/icons/list";
  import ListTreeIcon from "@lucide/svelte/icons/list-tree";
  import Maximize2Icon from "@lucide/svelte/icons/maximize-2";
  import Rows2Icon from "@lucide/svelte/icons/rows-2";
  import { LOCAL_SIDE, type FsReadResult, type GitCommitDetail, type GitCommitResult, type GitFileChange, type GitRepo } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { withSide } from "@web/side-client.ts";
  import { fileStats, type Stats } from "@web/changes.ts";
  import { fileTree, listItems, slashed, treeOrder, KIND_COLOR, KIND_KEY, type Folder, type Row } from "@web/changes-panel-model.ts";
  import { loadListView, loadListWidth, loadStyle, saveListView, saveListWidth, saveStyle, type DiffStyle } from "@web/changes-panel-prefs.ts";
  import { isLargeStats } from "@web/diff-stats.ts";
  import { readFailure } from "@web/files.ts";
  import { pathKey } from "@web/file-tree-model.ts";
  import { gitEol } from "@web/git-changes.ts";
  import { DATETIME } from "@web/git-graph-panel-model.ts";
  import { dateFormat } from "@web/i18n.ts";
  import { cn } from "@web/lib/utils";
  import { joinPath, relPath } from "@web/paths.ts";
  import { filePath } from "@web/tools.ts";
  import { untrack } from "svelte";
  import FileIcon from "@/components/app/file-icon.svelte";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";
  import ChangesFilter from "./changes-filter.svelte";
  import ChangesRows from "./changes-panel-rows.svelte";
  import FileDiff from "./changes-panel-file-diff.svelte";
  import KindBadge from "./changes-panel-kind-badge.svelte";
  import ListResizer from "./changes-panel-list-resizer.svelte";
  import StatsText from "./changes-panel-stats-text.svelte";
  import type { Client } from "./changes-panel.types.ts";

  type Side = { before?: string; after?: string; error?: string; notice?: boolean; stats?: Stats; large?: boolean };
  const STYLES = ["unified", "split"] as const;

  interface Props {
    client: Client;
    /** The Side of the pane (ADR 0046): requests name it explicitly. */
    side?: string;
    /** Repository top for the requests. */
    cwd: string;
    /** Session/panel cwd used to show relative paths and open files in the editor. */
    rootCwd: string;
    exact?: boolean;
    hash: string;
    /** Bumped to read the commit and its file sides again. */
    reload?: number;
    /** The commit's refs from the loaded history list. */
    refs?: string[];
    /** Stacked (accordion) layout for a narrow container / Pane sheet. */
    stacked?: boolean;
    /** Embedded in the Git pane side panel: keeps the compact header; full diff controls live in the Maximize2 popup. */
    embedded?: boolean;
    /** The project's repositories, for a submodule file's "Show changes in". */
    repos?: GitRepo[];
    onOpen: (path: string) => void;
    /** Embedded sidebar: returns to Current changes. */
    onBack?: () => void;
    onPopOut?: (hash: string) => void;
    onShowRepo?: (rel: string) => void;
    onSend?: (text: string) => void;
  }

  let { client: rawClient, cwd, side = LOCAL_SIDE, rootCwd, exact = false, hash, reload, refs, stacked = false, embedded = false, repos, onOpen, onBack, onPopOut, onShowRepo, onSend }: Props = $props();
  const client = $derived(withSide(rawClient, side));

  const ex = $derived(exact ? { exact: true as const } : {});
  let detail = $state.raw<GitCommitDetail>();
  let error = $state<string>();
  let loading = $state(true);
  let gen = 0;
  $effect(() => {
    void [client, cwd, exact, hash, reload];
    let live = true;
    const id = ++gen;
    loading = true;
    error = undefined;
    untrack(() => {
      client.request<GitCommitResult>({ type: "git.commit", cwd, ...ex, hash }).then(
        (r) => {
          if (!live || id !== gen) return;
          loading = false;
          detail = r.commit;
        },
        (e: RequestError) => {
          if (!live || id !== gen) return;
          loading = false;
          detail = undefined;
          error = e.message;
        },
      );
    });
    return () => void (live = false);
  });

  let filter = $state("");
  let selected = $state<string>();
  let chosen = $state<DiffStyle>(loadStyle());
  let listView = $state(loadListView());
  let closed = $state<Record<string, boolean>>({});
  let expanded = $state<Record<string, boolean>>({});
  let listWidth = $state<number | undefined>(loadListWidth());
  $effect(() => saveListWidth(listWidth));
  const style = $derived<DiffStyle>(chosen);
  const choose = (s: DiffStyle) => {
    chosen = s;
    saveStyle(s);
  };

  // The commit's files as rows of the shared file list / diff layout.
  let sides = $state.raw<Record<string, Side>>({});
  const asked = new Set<string>();
  // Another commit or repository: nothing of the previous one stays.
  let lastAt = untrack(() => `${cwd}\n${hash}`);
  $effect(() => {
    const at = `${cwd}\n${hash}`;
    if (lastAt === at) return;
    lastAt = at;
    untrack(() => {
      detail = undefined;
      sides = {};
      asked.clear();
      selected = undefined;
      closed = {};
      expanded = {};
      filter = "";
    });
  });
  let lastReload = untrack(() => reload ?? 0);
  $effect(() => {
    const k = reload ?? 0;
    if (lastReload === k) return;
    lastReload = k;
    untrack(() => {
      sides = {};
      asked.clear();
    });
  });

  const rowOf = (f: GitFileChange): Row => {
    const path = joinPath(cwd, f.path);
    const s = sides[path];
    const at = repos?.find((r) => !r.outsideRoots && pathKey(r.path) === pathKey(path));
    const stats = f.added !== undefined ? { added: f.added, removed: f.removed ?? 0 } : s?.stats;
    const large = isLargeStats(stats) || !!s?.large;
    return {
      path,
      rel: f.path,
      kind: f.status,
      ...(f.untracked && { untracked: true }),
      ...(f.oldPath !== undefined && { oldPath: f.oldPath, oldShown: relPath(joinPath(cwd, f.oldPath), rootCwd) }),
      ...(f.submodule && { submodule: f.submodule }),
      ...(at && at.kind === "submodule" && { repoRel: at.rel }),
      ...(stats && { stats }),
      ...(large && { large: true }),
      ...(s && { before: s.before, after: s.after, error: s.error, notice: s.notice }),
    };
  };
  const rows = $derived<Row[]>(detail ? detail.files.map(rowOf) : []);
  const total = $derived(rows.reduce((a, r) => ({ added: a.added + (r.stats?.added ?? 0), removed: a.removed + (r.stats?.removed ?? 0) }), { added: 0, removed: 0 }));

  const q = $derived(filter.trim().toLowerCase());
  const matched = $derived(q ? rows.filter((r) => relPath(r.path, rootCwd).toLowerCase().includes(q)) : rows);
  const tree = $derived(fileTree(matched, rootCwd));
  const flat = $derived(stacked || listView === "list");
  const shown = $derived(
    flat
      ? matched
          .map((r) => ({ r, k: slashed(relPath(r.path, rootCwd)) }))
          .sort((a, b) => a.k.localeCompare(b.k))
          .map((x) => x.r)
      : treeOrder(tree),
  );
  const wideItems = $derived(listItems(tree, closed, flat ? shown : undefined));
  const allExpanded = $derived(shown.length > 0 && shown.every((r) => expanded[r.path]));
  const active = $derived(shown.find((r) => r.path === selected) ?? shown[0]);
  const index = $derived(active ? shown.indexOf(active) : -1);

  let narrowWindow = $state.raw<[number, number]>([0, -1]);
  // Relative paths, as `d.files` names them: the sides loop matches `f.path` against them.
  const relsOf = (rs: Row[]) => rs.flatMap((r) => (r.rel === undefined ? [] : [r.rel]));
  const wanted = $derived(stacked ? relsOf(shown.slice(narrowWindow[0], narrowWindow[1] + 1).filter((r) => expanded[r.path])) : active?.rel !== undefined ? [active.rel] : []);
  const wantedKey = $derived(JSON.stringify(wanted));
  $effect(() => {
    const d = detail;
    if (!d || d.hash !== hash) return;
    void [client, cwd, exact, d.hash, wantedKey, reload];
    untrack(() => {
      const want = new Set(wanted);
      const reqGen = gen;
      for (const f of d.files) {
        if (f.submodule || !want.has(f.path)) continue;
        const path = joinPath(cwd, f.path);
        const key = `${reqGen}:${f.path}`;
        if (asked.has(key)) continue;
        asked.add(key);
        const parent = d.parents[0];
        const readAt = (h: string, p: string) => client.request<FsReadResult>({ type: "git.fileAt", cwd, ...ex, hash: h, path: p }).then((r) => r.content);
        Promise.all([
          f.status === "A" || !parent ? Promise.resolve("") : readAt(parent, f.oldPath ?? f.path),
          f.status === "D" ? Promise.resolve("") : readAt(d.hash, f.path),
        ]).then(
          ([before, rawAfter]) => {
            if (reqGen !== gen) return;
            const after = gitEol(before, rawAfter);
            const stats = f.added === undefined ? fileStats(before, after, f.path) : undefined;
            sides = { ...sides, [path]: { before, after, ...(stats && { stats }), ...(!stats && f.added === undefined && before !== after && { large: true }) } };
          },
          (e: RequestError) => {
            if (reqGen !== gen) return;
            const fail = readFailure(e);
            sides = { ...sides, [path]: { error: fail.text, notice: fail.notice } };
          },
        );
      }
    });
  });

  let listEl = $state<HTMLDivElement | null>(null);
  let listScroll = $state<HTMLDivElement | null>(null);
  let accordionScroll = $state<HTMLDivElement | null>(null);
  let wideRows = $state<ChangesRows>();
  let narrowRows = $state<ChangesRows>();
  let scrollTo = $state<string>();
  const scrollRow = (path: string) => {
    const i = stacked ? shown.findIndex((r) => r.path === path) : wideItems.findIndex((it) => it.kind === "file" && it.row.path === path);
    if (i >= 0) (stacked ? narrowRows : wideRows)?.scrollToIndex(i);
    return i >= 0 && !!(stacked ? narrowRows : wideRows);
  };
  $effect(() => {
    const p = scrollTo;
    void [wideItems, shown, closed, expanded, wideRows, narrowRows];
    if (p && untrack(() => scrollRow(p))) untrack(() => (scrollTo = undefined));
  });
  const cycle = (step: number) => {
    if (!shown.length) return;
    const next = shown[(index + step + shown.length) % shown.length]!.path;
    selected = next;
    if (stacked) expanded = { ...expanded, [next]: true };
    scrollTo = next;
  };
  $effect(() => {
    if (stacked || embedded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role=tab], [role=separator], [role=menu], [role=listbox], [role=tree], [role=radiogroup]"))) return;
      e.preventDefault();
      cycle(e.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const label = (r: Row) => `${t(KIND_KEY[r.kind])} ${relPath(r.path, rootCwd)}${r.stats ? `, +${r.stats.added} -${r.stats.removed}` : ""}`;
  const treeRow = "flex min-h-11 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:min-h-7";
  const pad = (depth: number) => `${depth * 16 + 8}px`;
  const body = $derived(detail ? detail.message.split("\n").slice(1).join("\n").trim() : "");
  const date = (d: { time: number }) => dateFormat(DATETIME).format(new Date(d.time * 1000));
</script>

{#snippet rowIcon(r: Row)}
  {#if r.submodule}<ArchiveIcon class="size-4 shrink-0" aria-hidden="true" />{:else}<FileIcon path={r.path} class="size-4 shrink-0" />{/if}
{/snippet}

{#snippet fileItem(r: Row, depth: number, start: number)}
  <li class="absolute top-0 left-0 h-7 w-full" style:transform="translateY({start}px)">
    <button
      class={cn(treeRow, r === active && "bg-secondary text-foreground")}
      style:padding-left={pad(depth)}
      aria-current={r === active}
      title={r.path}
      aria-label={label(r)}
      onclick={() => (selected = r.path)}
      ondblclick={() => onOpen(r.path)}
      data-testid="commit-file-row"
      data-path={r.path}
    >
      {@render rowIcon(r)}
      <span class="min-w-0 flex-1 truncate">
        {#if flat && filePath(r.path, rootCwd).dir}<span class="text-faint">{#key r.path}{slashed(filePath(r.path, rootCwd).dir.replace(/[\\/]$/, ""))}{/key}/</span>{/if}{filePath(r.path, rootCwd).name}
      </span>
      {#if r.kind !== "M"}<KindBadge kind={r.kind} untracked={r.untracked} />{/if}
      {#if r.stats}<StatsText stats={r.stats} />{/if}
    </button>
  </li>
{/snippet}

{#snippet folderLine(d: Folder, depth: number, start: number)}
  <li class="absolute top-0 left-0 h-7 w-full" style:transform="translateY({start}px)">
    <button class={treeRow} style:padding-left={pad(depth)} aria-expanded={!closed[d.path]} onclick={() => (closed = { ...closed, [d.path]: !closed[d.path] })} data-testid="commit-folder">
      {#if closed[d.path]}<ChevronRightIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />{:else}<ChevronDownIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />{/if}
      <span class="min-w-0 flex-1 truncate">{d.name}</span>
    </button>
  </li>
{/snippet}

{#snippet wideLine(i: number, start: number)}
  {@const it = wideItems[i]}
  {#if it?.kind === "folder"}
    {@render folderLine(it.folder, it.depth, start)}
  {:else if it}
    {@render fileItem(it.row, it.depth, start)}
  {/if}
{/snippet}

{#snippet narrowLine(i: number, start: number, measure: (node: Element) => { destroy(): void })}
  {@const r = shown[i]}
  {#if r}
    {@const path = r.path}
    {@const fp = filePath(path, rootCwd)}
    {@const open = !!expanded[path]}
    <li class="absolute top-0 left-0 w-full border-b" style:transform="translateY({start}px)" data-index={i} use:measure>
      <div class="flex items-center">
        <button
          class="flex min-h-11 w-full cursor-pointer items-center gap-2 px-3 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          aria-expanded={open}
          title={path}
          aria-label={label(r)}
          onclick={() => {
            selected = path;
            expanded = { ...expanded, [path]: !expanded[path] };
          }}
          ondblclick={() => onOpen(path)}
          data-testid="commit-file-row"
          data-path={path}
        >
          {@render rowIcon(r)}
          <span class="min-w-0 flex-1 truncate">
            {#if fp.dir}<span class="text-muted-foreground">{#key r.path}{slashed(fp.dir.replace(/[\\/]$/, ""))}{/key}/</span>{/if}{fp.name}
          </span>
          {#if r.kind !== "M"}<span class={cn("shrink-0 text-xs", KIND_COLOR[r.kind])}>{t(KIND_KEY[r.kind])}</span>{/if}
          {#if r.stats}<StatsText stats={r.stats} />{/if}
          {#if open}<ChevronDownIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />{:else}<ChevronRightIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />{/if}
        </button>
      </div>
      {#if open}
        <FileDiff row={r} cwd={rootCwd} {style} {onOpen} inline git {onShowRepo} {onSend} />
      {/if}
    </li>
  {/if}
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="commit-detail">
  {#if error}
    <p role="alert" class="p-3 text-destructive" data-testid="commit-error">{error}</p>
  {:else if loading && !detail}
    <p class="p-3 text-muted-foreground" data-testid="commit-loading">{t("files.graph.loading")}</p>
  {:else if detail}
    {#if !embedded}
      <div class="shrink-0 border-b px-3 py-2 text-sm" data-testid="commit-meta">
        <p class="font-medium">{detail.subject}</p>
        {#if body}<p class="whitespace-pre-wrap text-muted-foreground">{body}</p>{/if}
        <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground text-xs">
          <span>{detail.author}</span>
          <span class="select-all break-all font-mono">{detail.hash}</span>
          <span>{date(detail)}</span>
        </div>
      </div>
    {/if}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5" data-testid="commit-files-header">
      {#if onBack}
        <Button size="icon-sm" variant="ghost" onclick={onBack} title={t("files.changes.showCurrent")} aria-label={t("files.changes.showCurrent")} data-testid="commit-back">
          <ArrowLeftIcon />
        </Button>
      {/if}
      <span class="font-medium text-sm">{t("files.graph.filesChanged", { count: detail.files.length })}</span>
      {#if rows.some((r) => r.stats)}<StatsText stats={total} />{/if}
      {#if !embedded && shown.length > 0}
        <span class="font-mono text-muted-foreground text-xs" data-testid="commit-file-position">{index + 1}/{shown.length}</span>
        <Button size="icon-sm" variant="ghost" disabled={!shown.length} onclick={() => cycle(-1)} title={t("files.changes.prevTitle")} aria-label={t("files.changes.prev")} data-testid="commit-prev">
          <ArrowLeftIcon />
        </Button>
        <Button size="icon-sm" variant="ghost" disabled={!shown.length} onclick={() => cycle(1)} title={t("files.changes.nextTitle")} aria-label={t("files.changes.next")} data-testid="commit-next">
          <ArrowRightIcon />
        </Button>
      {/if}
      {#if !embedded && stacked && shown.length > 0}
        <Button size="sm" variant="outline" class="h-11" onclick={() => (expanded = allExpanded ? {} : Object.fromEntries(shown.map((r) => [r.path, true])))} data-testid="commit-expand-all">
          {#if allExpanded}<ChevronsDownUpIcon />{:else}<ChevronsUpDownIcon />{/if} {allExpanded ? t("files.changes.collapseAll") : t("files.changes.expandAll")}
        </Button>
      {/if}
      <div class={cn("ml-auto flex min-w-0 items-center gap-1", stacked && "flex-1 justify-end")}>
        {#if stacked}
          <ChangesFilter
            bind:value={filter}
            label={t("files.changes.filter")}
            testId="commit-filter"
            toggleTestId="commit-filter-toggle"
            wrapperClass="min-w-20 flex-1"
            buttonClass="size-9 max-md:size-11"
            inputClass="h-9 w-full max-md:h-11"
          />
        {/if}
        {#if !embedded}
          <div class="flex rounded-md bg-secondary p-0.5" role="group" aria-label={t("files.diffView")}>
            {#each STYLES as s (s)}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-pressed={style === s}
                aria-label={s === "unified" ? t("files.diffUnified") : t("files.diffSplit")}
                title={s === "unified" ? t("files.diffUnified") : t("files.diffSplit")}
                class={cn(style === s && "bg-card shadow-xs hover:bg-card")}
                onclick={() => choose(s)}
                data-testid={`commit-diff-${s}`}
              >
                {#if s === "unified"}<Rows2Icon />{:else}<Columns2Icon />{/if}
              </Button>
            {/each}
          </div>
        {/if}
        {#if onPopOut}
          <Button size="icon-sm" variant="ghost" onclick={() => onPopOut(detail!.hash)} title={t("files.changes.popup")} aria-label={t("files.changes.popupLong")} data-testid="commit-maximize">
            <Maximize2Icon />
          </Button>
        {/if}
      </div>
    </div>
    {#if !shown.length}
      <p class="p-3 text-muted-foreground" data-testid="commit-empty">{q ? t("files.changes.noMatch") : t("files.changes.noContent")}</p>
    {:else if stacked}
      <div bind:this={accordionScroll} class="min-h-0 flex-1 overflow-auto p-3">
        <div class="overflow-hidden rounded-lg border [&>ul]:-mb-px">
          <ChangesRows
            bind:this={narrowRows}
            scroller={() => accordionScroll ?? undefined}
            count={shown.length}
            size={44}
            dynamic
            keyOf={(i) => shown[i]?.path ?? String(i)}
            line={narrowLine}
            label={t("files.changes.changedFiles")}
            onWindow={(first, last) => (narrowWindow = [first, last])}
          />
        </div>
        {#if detail.truncated}<p class="p-2 text-muted-foreground text-xs">{t("files.changes.listCut")}</p>{/if}
      </div>
    {:else}
      <div class="@container flex min-h-0 flex-1">
        <div bind:this={listEl} class={cn("flex shrink-0 flex-col border-r", !listWidth && "w-50 @2xl:w-60")} style={listWidth ? `width: min(${listWidth}px, calc(100% - 240px))` : undefined}>
          <div class="flex items-center gap-1 px-2 pt-2 pb-1">
            <div class="flex min-w-0 flex-1 items-center">
              <ChangesFilter
                bind:value={filter}
                label={t("files.changes.filter")}
                testId="commit-filter"
                toggleTestId="commit-filter-toggle"
                wrapperClass="min-w-0 flex-1"
                buttonClass="size-8"
                inputClass="h-8 w-full"
              />
            </div>
            <Button
              size="icon-sm"
              variant="ghost"
              class="ml-1 shrink-0"
              aria-pressed={listView === "list"}
              title={listView === "list" ? t("files.changes.viewTree") : t("files.changes.viewList")}
              aria-label={listView === "list" ? t("files.changes.viewTree") : t("files.changes.viewList")}
              onclick={() => {
                const v = listView === "list" ? "tree" : "list";
                listView = v;
                saveListView(v);
              }}
              data-testid="commit-list-view"
            >
              {#if listView === "list"}<ListTreeIcon />{:else}<ListIcon />{/if}
            </Button>
          </div>
          {#if !shown.length}<p class="px-3 py-2 text-muted-foreground">{t("files.changes.noMatch")}</p>{/if}
          <div bind:this={listScroll} class="min-h-0 flex-1 overflow-auto p-1">
            <ChangesRows
              bind:this={wideRows}
              scroller={() => listScroll ?? undefined}
              count={wideItems.length}
              size={30}
              keyOf={(i) => (wideItems[i]?.kind === "folder" ? `d:${wideItems[i].folder.path}` : `f:${wideItems[i]?.row.path ?? i}`)}
              line={wideLine}
              label={t("files.changes.changedFiles")}
            />
          </div>
          {#if detail.truncated}<p class="border-t p-2 text-muted-foreground text-xs">{t("files.changes.listCut")}</p>{/if}
        </div>
        <ListResizer bind:list={listEl} width={listWidth} onResize={(w) => (listWidth = w)} testId="commit-list-resizer" />
        {#if active}
          {#key active.path}
            <FileDiff row={active} cwd={rootCwd} {style} {onOpen} git {onShowRepo} {onSend} />
          {/key}
        {/if}
      </div>
    {/if}
  {/if}
</div>
