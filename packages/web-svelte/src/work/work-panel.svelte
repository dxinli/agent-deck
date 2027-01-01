<script lang="ts">
  // Work pane: Spec + Ticket grouped list (local `.scratch` by feature slug, GitHub by explicit parent relations)
  // and Artifacts as a second view. Lists come from the aggregate `work.list` request with a short daemon cache and
  // stale-while-revalidate; details open in the shared WorkDetailDialog.
  import BanIcon from "@lucide/svelte/icons/ban";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import ImagesIcon from "@lucide/svelte/icons/images";
  import NetworkIcon from "@lucide/svelte/icons/network";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import {
    availableWorkflowActions,
    availableWorkflowRunActions,
    LOCAL_SIDE,
    workListKey,
    workListKeyCwd,
    type ArtifactListResult,
    type ScratchArtifact,
    type WorkFilter,
    type WorkListResult,
    type WorkSpecSummary,
    type WorkTicketSummary,
    type WorkflowActionDef,
    type WorkflowActionResult,
    type WorkflowInvokeActionId,
    type WorkflowRunSummary,
    type WorkflowTarget,
    type SessionInfo,
  } from "@agent-deck/protocol";
  import { sessionArtifacts } from "@web/artifacts.ts";
  import type { RequestError } from "@web/client.ts";
  import type { SessionView } from "@web/store.ts";
  import { dirName, joinPath } from "@web/paths.ts";
  import type { WorkGraphNode } from "@web/work-graph.ts";
  import { withSide } from "@web/side-client.ts";
  import { loadWorkFilter, loadWorkView, saveWorkFilter, saveWorkView, type WorkView } from "@web/work-state.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import WorkArtifactDialog, { type ArtifactSelection } from "./work-artifact-dialog.svelte";
  import WorkGrillDialog from "./work-grill-dialog.svelte";
  import WorkGraphModal from "./work-graph-modal.svelte";
  import WorkSpecDialog from "./work-spec-dialog.svelte";
  import WorkTicketDialog from "./work-ticket-dialog.svelte";
  import { cacheDropCwd, cacheGet, cacheSet } from "./work-list-cache.ts";
  import { isScratchPath, ticketBadge, trackerText, workErrorText, workSpecKey } from "./work-display.ts";

  let { client: rawClient, cwd, side = LOCAL_SIDE, sessionView, visible = true, onOpenSession }: { client: Client; cwd: string; side?: string; sessionView?: SessionView; visible?: boolean; onOpenSession?: (sessionId: string, session?: SessionInfo) => void } = $props();
  /** Every Work request names its Side explicitly (ADR 0048); the Hub-local pane keeps the plain client. */
  const client = $derived(withSide(rawClient, side));
  /** Workflow actions run on the Hub only (ADR-0046); a Side Work pane keeps reading Specs / Tickets / Artifacts. */
  const localPane = $derived(side === LOCAL_SIDE);

  let filter = $state<WorkFilter>(loadWorkFilter());
  let viewMode = $state<WorkView>(loadWorkView());
  let result = $state.raw<WorkListResult>();
  let artifacts = $state.raw<ScratchArtifact[]>();
  let runs = $state.raw<WorkflowRunSummary[]>([]);
  let menuSpecKey = $state<string>();
  let menuTicketId = $state<string>();
  let actionBusy = $state(false);
  let actionError = $state("");
  let grillOpen = $state(false);
  let grillBusy = $state(false);
  let grillError = $state("");
  let grillButton = $state<HTMLButtonElement | null>(null);
  let listError = $state("");
  let loading = $state(false);
  let detailSeq = $state(0);
  let loadedKey: string | undefined;
  let revalidatedKey: string | undefined;
  let reqSeq = 0;
  let artSeq = 0;

  let expanded = $state<Record<string, boolean>>({});
  let activeSpecKey = $state<string>();
  let specOpener = $state<HTMLElement | null>(null);
  let activeTicketId = $state<string>();
  let ticketOpener = $state<HTMLElement | null>(null);
  let activeSelection = $state<ArtifactSelection>();
  let artifactOpener = $state<HTMLElement | null>(null);
  let graphOpen = $state(false);
  /** True while the graph closes to open a detail dialog: the detail dialog takes over focus restoration. */
  let graphPick = $state(false);
  let graphOpener = $state<HTMLButtonElement | null>(null);
  let pendingGraphNode = $state<WorkGraphNode>();

  type GithubSpec = Extract<WorkSpecSummary, { source: "github" }>;
  const isGithubMap = (s: WorkSpecSummary): s is GithubSpec & { map: true } => s.source === "github" && s.map === true;
  const mapTicketSummary = (s: GithubSpec): WorkTicketSummary => ({
    id: s.id,
    title: s.title,
    source: "github",
    status: s.status,
    labels: [],
    blockers: [],
    blocked: false,
    claimed: false,
    completed: s.status === "closed",
    frontier: false,
  });
  const keyNow = () => (cwd ? workListKey(cwd, filter) : undefined);
  const activeSpec = $derived(result?.specs.find((s) => !isGithubMap(s) && workSpecKey(s) === activeSpecKey));
  const mapTicketFor = (id: string | undefined) => {
    if (!id) return undefined;
    const spec = result?.specs.find((s) => isGithubMap(s) && s.id === id);
    return spec && isGithubMap(spec) ? mapTicketSummary(spec) : undefined;
  };
  const activeTicket = $derived(result?.tickets.find((x) => x.id === activeTicketId) ?? mapTicketFor(activeTicketId));
  const activeTicketIsMap = $derived(!!activeTicketId && (result?.specs.some((s) => isGithubMap(s) && s.id === activeTicketId) ?? false));

  function runStatusLabel(run: Pick<WorkflowRunSummary, "status" | "action" | "expected">): string {
    switch (run.status) {
      case "running":
        return t("app.work.run.status.running");
      case "waiting":
        return t("app.work.run.status.waiting");
      case "complete":
        return run.expected === "grilling-artifact" ? t("app.work.run.status.published") : t("app.work.run.status.complete");
      case "exited":
        return t("app.work.run.status.exited");
    }
  }
  const specActions = (spec: WorkSpecSummary): WorkflowActionDef[] =>
    localPane
      ? availableWorkflowActions({
          kind: "spec",
          open: spec.status === "open",
          map: isGithubMap(spec),
          hasTickets: (spec.progress?.total ?? 0) > 0 || (result?.tickets.some((x) => x.parentKey === workSpecKey(spec)) ?? false),
        })
      : [];
  const ticketActions = (ticket: WorkTicketSummary): WorkflowActionDef[] => (localPane ? availableWorkflowActions({ kind: "ticket", open: !ticket.completed }) : []);
  /** Same-session follow-up actions of a run, derived from the shared pure availability model. */
  const runActions = (run: WorkflowRunSummary): WorkflowInvokeActionId[] => availableWorkflowRunActions(run);
  const runsForSpec = (key: string) => runs.filter((run) => (run.target ? run.target.kind === "spec" && run.target.key === key : run.targetKey === key));
  const runsForTicket = (id: string) => runs.filter((run) => (run.target ? run.target.kind === "ticket" && run.target.id === id : run.targetKey === id));
  const activeSpecActions = $derived(activeSpec ? specActions(activeSpec) : []);
  const activeTicketActions = $derived(activeTicket && !activeTicketIsMap ? ticketActions(activeTicket) : []);
  const scratchPath = (sel: ArtifactSelection | undefined) => (sel?.kind === "scratch" ? sel.path : undefined);
  const activeArtifact = $derived((() => {
    const path = scratchPath(activeSelection);
    return path ? artifacts?.find((a) => a.path === path) : undefined;
  })());
  const grouped = $derived.by(() => {
    const r = result;
    const groups: { key: string; spec: WorkSpecSummary; tickets: WorkTicketSummary[] }[] = [];
    const unlinked: WorkTicketSummary[] = [];
    if (r) {
      const byKey = new Map<string, { key: string; spec: WorkSpecSummary; tickets: WorkTicketSummary[] }>();
      for (const spec of r.specs) {
        const key = workSpecKey(spec);
        const g = { key, spec, tickets: [] as WorkTicketSummary[] };
        byKey.set(key, g);
        groups.push(g);
      }
      for (const ticket of r.tickets) {
        const g = ticket.parentKey ? byKey.get(ticket.parentKey) : undefined;
        if (g) g.tickets.push(ticket);
        else unlinked.push(ticket);
      }
    }
    return { groups, unlinked };
  });
  const artifactGroups = $derived.by(() => {
    const map = new Map<string, ScratchArtifact[]>();
    for (const a of artifacts ?? []) {
      const feature = a.feature || "";
      const rows = map.get(feature);
      if (rows) rows.push(a);
      else map.set(feature, [a]);
    }
    return [...map.entries()].map(([feature, rows]) => ({ feature, rows }));
  });
  const sessionRows = $derived(sessionView ? sessionArtifacts(sessionView) : []);
  const grillingRuns = $derived(runs.filter((run) => run.action === "grill-with-docs"));
  const trackerNotice = $derived(result ? trackerText(result.tracker) : undefined);

  const expandedOf = (key: string, openByDefault: boolean) => (key in expanded ? expanded[key]! : openByDefault);
  function toggleGroup(key: string, openByDefault: boolean) {
    expanded = { ...expanded, [key]: !expandedOf(key, openByDefault) };
  }

  function pruneDialogs(r: WorkListResult) {
    if (activeSpecKey && !r.specs.some((s) => !isGithubMap(s) && workSpecKey(s) === activeSpecKey)) activeSpecKey = undefined;
    if (activeTicketId && !r.tickets.some((x) => x.id === activeTicketId) && !r.specs.some((s) => isGithubMap(s) && s.id === activeTicketId)) activeTicketId = undefined;
    const sel = activeSelection;
    if (sel?.kind === "scratch" && !r.artifacts.some((a) => a.path === sel.path)) activeSelection = undefined;
  }

  function requestList(c: Client, cwdAt: string, filterAt: WorkFilter, key: string, fresh: boolean) {
    const seq = ++reqSeq;
    listError = "";
    const cached = cacheGet(c, key);
    if (!cached && (!result || loadedKey !== key)) loading = true;
    c.request<WorkListResult>({ type: "work.list", cwd: cwdAt, filter: filterAt, ...(fresh ? { fresh: true } : {}) }).then(
      (r) => {
        cacheSet(c, key, r);
        if (seq !== reqSeq) return;
        if (keyNow() !== key) return;
        result = r;
        artifacts = r.artifacts;
        runs = r.runs ?? [];
        loading = false;
        listError = "";
        revalidatedKey = key;
        pruneDialogs(r);
      },
      (e: Error) => {
        if (seq !== reqSeq) return;
        if (keyNow() !== key) return;
        loading = false;
        listError = workErrorText(e as RequestError, "app.work.list.listFailed");
      },
    );
  }

  let lastWorkClient: Client | undefined;
  watch(
    () => [client, cwd, visible, filter],
    () => {
      const c = client;
      const cwdAt = cwd;
      if (lastWorkClient !== c) {
        lastWorkClient = c;
        loadedKey = undefined;
        revalidatedKey = undefined;
        result = undefined;
        artifacts = undefined;
        loading = false;
        listError = "";
        expanded = {};
        activeSpecKey = undefined;
        activeTicketId = undefined;
        activeSelection = undefined;
        reqSeq += 1;
        artSeq += 1;
      }
      if (!cwdAt || !visible) return;
      const key = workListKey(cwdAt, filter);
      if (loadedKey !== key) {
        const prevCwd = loadedKey ? workListKeyCwd(loadedKey) : undefined;
        loadedKey = key;
        revalidatedKey = undefined;
        reqSeq += 1;
        const cached = c ? cacheGet(c, key) : undefined;
        if (cached) {
          result = cached;
          artifacts = cached.artifacts;
          runs = cached.runs ?? [];
          loading = false;
        } else {
          result = undefined;
          artifacts = undefined;
          runs = [];
          loading = true;
        }
        listError = "";
        if (prevCwd && prevCwd !== cwdAt) {
          expanded = {};
          activeSpecKey = undefined;
          activeTicketId = undefined;
          activeSelection = undefined;
        }
      }
      if (revalidatedKey !== key && c) requestList(c, cwdAt, filter, key, false);
    },
  );

  async function refreshArtifacts() {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt) return;
    const seq = ++artSeq;
    try {
      const r = await c.request<ArtifactListResult>({ type: "artifact.list", cwd: cwdAt });
      if (seq !== artSeq || cwd !== cwdAt) return;
      artifacts = r.artifacts;
      listError = "";
      const key = workListKey(cwdAt, filter);
      if (result) {
        const merged = { ...result, artifacts: r.artifacts };
        result = merged;
        if (cacheGet(c, key)) cacheSet(c, key, merged);
      }
      const sel = activeSelection;
      if (sel?.kind === "scratch" && !r.artifacts.some((a) => a.path === sel.path)) activeSelection = undefined;
    } catch (e) {
      if (seq !== artSeq || cwd !== cwdAt) return;
      listError = workErrorText(e as RequestError, "app.work.list.listFailed");
    }
  }

  // Workflow run broadcasts replace the Project's run rows; a newly completed run revalidates the list so new Tickets appear.
  watch(
    () => [client, cwd],
    () => {
      const c = client;
      const cwdAt = cwd;
      if (!c || !cwdAt) return;
      return c.onWorkflowRuns?.((m) => {
        if (m.cwd !== cwdAt) return;
        const prev = runs;
        setRuns(m.runs, c);
        const becameComplete = m.runs.some((run) => run.status === "complete" && prev.find((p) => p.sessionId === run.sessionId)?.status !== "complete");
        const grillingChanged = m.runs.some((run) => run.action === "grill-with-docs" && prev.find((p) => p.sessionId === run.sessionId)?.status !== run.status);
        if (becameComplete || grillingChanged) {
          cacheDropCwd(c, cwdAt);
          revalidatedKey = undefined;
          if (activeSelection?.kind === "scratch") detailSeq += 1;
          if (visible) {
            if (viewMode === "artifacts") {
              void refreshArtifacts();
            } else {
              const key = workListKey(cwdAt, filter);
              if (loadedKey === key) requestList(c, cwdAt, filter, key, false);
            }
          }
        }
      });
    },
  );

  /** Local `.scratch` paths/dirs to watch so agent edits, new Tickets and Grilling artifacts arrive through the existing fs.changed path. */
  function scratchWatchPaths(cwdAt: string, r: WorkListResult, runList: readonly WorkflowRunSummary[]): string[] {
    const paths = new Set<string>();
    const add = (p?: string) => {
      if (p && paths.size < 64) paths.add(p);
    };
    // The Project cwd is the existing ancestor of `.scratch`: watching it lets a fresh project report `.scratch` creation.
    add(cwdAt);
    const scratchDir = joinPath(cwdAt, ".scratch");
    add(scratchDir);
    for (const s of r.specs) if (s.source === "scratch") (add(s.path), add(dirName(s.path)));
    for (const t of r.tickets) if (t.source === "scratch" && t.path) (add(t.path), add(dirName(t.path)));
    for (const a of r.artifacts) (add(a.path), add(dirName(a.path)));
    for (const run of runList) {
      if (run.action !== "grill-with-docs" || !run.slug) continue;
      const dir = joinPath(scratchDir, run.slug);
      add(dir);
      add(joinPath(dir, "grilling.html"));
    }
    return [...paths];
  }

  // Re-submitting on list/run updates lets the daemon arm paths that appeared after the first watch (e.g. `.scratch/<slug>`).
  watch(
    () => [client, cwd, visible, result, runs],
    () => {
      const c = client;
      const cwdAt = cwd;
      if (!c || !cwdAt || !visible || !result) return;
      const paths = scratchWatchPaths(cwdAt, result, runs);
      void c.request({ type: "fs.watch", paths }).catch(() => {});
    },
  );

  const openRunSession = (sessionId: string) => {
    menuSpecKey = undefined;
    menuTicketId = undefined;
    onOpenSession?.(sessionId);
  };
  const toggleSpecMenu = (key: string) => {
    menuTicketId = undefined;
    menuSpecKey = menuSpecKey === key ? undefined : key;
  };
  function setRuns(nextRuns: WorkflowRunSummary[], c?: Client) {
    runs = nextRuns;
    if (result) result = { ...result, runs: nextRuns };
    if (!c) return;
    const key = keyNow();
    const cached = key ? cacheGet(c, key) : undefined;
    if (key && cached) cacheSet(c, key, { ...cached, runs: nextRuns });
  }

  function applyRuns(run: WorkflowRunSummary, c: Client | undefined = client) {
    const nextRuns = runs.some((r) => r.sessionId === run.sessionId) ? runs.map((r) => (r.sessionId === run.sessionId ? run : r)) : [run, ...runs];
    setRuns(nextRuns, c);
  }

  type WorkflowRequestBody = { action: WorkflowInvokeActionId; target?: WorkflowTarget; topic?: string };
  /** Sends one workflow.action request, collapsing the repeated cwd-guard/error handling; a stale response returns {}. */
  async function postWorkflow(c: Client, cwdAt: string, body: WorkflowRequestBody): Promise<{ res?: WorkflowActionResult; error?: RequestError }> {
    try {
      const res = await c.request<WorkflowActionResult>({ type: "workflow.action", cwd: cwdAt, ...body });
      return cwd === cwdAt ? { res } : {};
    } catch (e) {
      return cwd === cwdAt ? { error: e as RequestError } : {};
    }
  }

  async function invokeRunAction(run: WorkflowRunSummary, action: "to-spec" | "to-tickets" | "publish-notes") {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt || actionBusy) return;
    actionBusy = true;
    actionError = "";
    try {
      const errorKey = action === "to-spec" ? "app.work.error.toSpecFailed" : action === "to-tickets" ? "app.work.error.toTicketsFailed" : "app.work.error.publishFailed";
      const { res, error } = await postWorkflow(c, cwdAt, { action, target: { kind: "grilling", sessionId: run.sessionId } });
      if (error) actionError = workErrorText(error, errorKey);
      else if (res) applyRuns(res.run, c);
    } finally {
      actionBusy = false;
    }
  }

  /** Restarts an exited run's Session via `tui.restart`, then opens it; failures stay inline with the reason. */
  async function restartRun(run: WorkflowRunSummary) {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt || actionBusy) return;
    actionBusy = true;
    actionError = "";
    try {
      const res = await c.request<{ session?: SessionInfo }>({ type: "tui.restart", sessionId: run.sessionId });
      if (cwd !== cwdAt) return;
      onOpenSession?.(run.sessionId, res?.session);
      listChanged();
    } catch (e) {
      if (cwd !== cwdAt) return;
      actionError = workErrorText(e as RequestError, "app.work.error.restartFailed");
    } finally {
      actionBusy = false;
    }
  }

  const openGrill = () => {
    grillError = "";
    grillOpen = true;
  };

  async function submitGrill(topic: string) {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt || grillBusy) return;
    grillBusy = true;
    grillError = "";
    try {
      const { res, error } = await postWorkflow(c, cwdAt, { action: "grill-with-docs", topic });
      if (error) {
        grillError = workErrorText(error, "app.work.grill.failed");
        return;
      }
      if (!res) return;
      grillOpen = false;
      applyRuns(res.run, c);
      onOpenSession?.(res.session.id, res.session);
    } finally {
      grillBusy = false;
    }
  }

  const toggleTicketMenu = (id: string) => {
    menuSpecKey = undefined;
    menuTicketId = menuTicketId === id ? undefined : id;
  };
  async function runWorkflowAction(action: WorkflowActionDef, target: WorkflowTarget) {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt || actionBusy) return;
    actionBusy = true;
    actionError = "";
    menuSpecKey = undefined;
    menuTicketId = undefined;
    try {
      const { res, error } = await postWorkflow(c, cwdAt, { action: action.id, target });
      if (error) {
        actionError = workErrorText(error, "app.work.error.actionFailed");
        return;
      }
      if (!res) return;
      applyRuns(res.run, c);
      if (activeSpecKey || activeTicketId) {
        closeSpec();
        closeTicket();
      }
      onOpenSession?.(res.session.id, res.session);
      listChanged();
    } finally {
      actionBusy = false;
    }
  }

  const refreshNow = () => {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt) return;
    detailSeq += 1;
    if (viewMode === "artifacts") return void refreshArtifacts();
    const key = workListKey(cwdAt, filter);
    requestList(c, cwdAt, filter, key, true);
  };

  watch(
    () => [client, cwd],
    () => {
      const c = client;
      const cwdAt = cwd;
      if (!c || !cwdAt) return;
      return c.onFsChanged((m) => {
        if (!isScratchPath(cwdAt, m.path) && m.path !== cwdAt) return;
        cacheDropCwd(c, cwdAt);
        revalidatedKey = undefined;
        if (activeSpec?.source === "scratch" && activeSpec.path === m.path) detailSeq += 1;
        if (activeTicket?.source === "scratch" && activeTicket.path === m.path) detailSeq += 1;
        const sel = activeSelection;
        const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
        if (sel?.kind === "scratch" && (norm(sel.path) === norm(m.path) || norm(sel.path).startsWith(`${norm(m.path)}/`))) detailSeq += 1;
        if (visible && cwd === cwdAt) {
          const key = workListKey(cwdAt, filter);
          if (loadedKey === key) requestList(c, cwdAt, filter, key, false);
        }
      });
    },
  );

  const setFilter = (f: WorkFilter) => {
    if (filter === f) return;
    filter = f;
    saveWorkFilter(f);
  };
  const setView = (v: WorkView) => {
    if (viewMode === v) return;
    viewMode = v;
    saveWorkView(v);
  };
  const openSpec = (key: string, el: HTMLElement | null) => {
    actionError = "";
    const spec = result?.specs.find((s) => workSpecKey(s) === key);
    if (spec && isGithubMap(spec)) {
      activeTicketId = spec.id;
      ticketOpener = el;
      return;
    }
    activeSpecKey = key;
    specOpener = el;
  };
  const openTicket = (id: string, el: HTMLElement | null) => {
    actionError = "";
    activeTicketId = id;
    ticketOpener = el;
  };
  const openArtifact = (selection: ArtifactSelection, el: HTMLElement | null) => {
    activeSelection = selection;
    artifactOpener = el;
  };
  const closeSpec = () => {
    activeSpecKey = undefined;
    specOpener = null;
  };
  const closeTicket = () => {
    activeTicketId = undefined;
    ticketOpener = null;
  };
  const closeArtifact = () => {
    activeSelection = undefined;
    artifactOpener = null;
  };
  const openGraph = () => {
    graphPick = false;
    graphOpen = true;
  };
  const closeGraph = () => {
    graphOpen = false;
    graphPick = false;
  };
  const pickGraphNode = (node: WorkGraphNode) => {
    graphPick = true;
    graphOpen = false;
    pendingGraphNode = node;
  };
  // Open the detail dialog only after the graph modal has closed, with the graph button as its focus opener.
  $effect(() => {
    if (graphOpen || !pendingGraphNode) return;
    const node = pendingGraphNode;
    pendingGraphNode = undefined;
    if (node.kind === "spec" && node.map) {
      activeTicketId = node.id;
      ticketOpener = graphOpener;
    } else if (node.kind === "spec") {
      activeSpecKey = node.key;
      specOpener = graphOpener;
    } else {
      activeTicketId = node.id;
      ticketOpener = graphOpener;
    }
  });
  // Called by a dialog after a write: the daemon cache is already invalidated; revalidate the list.
  const listChanged = () => {
    const c = client;
    const cwdAt = cwd;
    if (!c || !cwdAt) return;
    const key = workListKey(cwdAt, filter);
    cacheDropCwd(c, cwdAt);
    revalidatedKey = undefined;
    requestList(c, cwdAt, filter, key, false);
  };
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="work-panel">
  <div class="flex shrink-0 items-center gap-1 border-b px-2 py-1" data-testid="work-header">
    {#if viewMode === "specs"}
      <div class="flex items-center gap-0.5 rounded-md bg-secondary p-0.5" role="group" aria-label={t("app.work.filter.label")} data-testid="work-filter">
        {#each [
          ["open", CircleDotIcon, t("app.work.filter.open")],
          ["closed", CircleCheckIcon, t("app.work.filter.closed")],
        ] as const as [f, Icon, label] (f)}
          <button
            type="button"
            aria-pressed={filter === f}
            aria-label={label}
            title={label}
            class={`flex size-6 items-center justify-center rounded transition-colors ${filter === f ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
            onclick={() => setFilter(f)}
            data-testid={`work-filter-${f}`}
          ><Icon class="size-3.5" /></button>
        {/each}
      </div>
    {/if}
    {#if localPane}
      <Button
        size="xs"
        variant="outline"
        class="max-md:h-11 pointer-coarse:h-11"
        bind:ref={grillButton}
        onclick={openGrill}
        data-testid="work-grill-open"
      >{t("app.work.grill.open")}</Button>
    {/if}
    <span class="flex-1"></span>
    <Button
      size="icon-sm"
      variant="ghost"
      aria-pressed={viewMode === "artifacts"}
      aria-label={t("app.work.view.artifacts")}
      title={t("app.work.view.artifacts")}
      class={viewMode === "artifacts" ? "bg-muted text-foreground" : ""}
      onclick={() => setView(viewMode === "artifacts" ? "specs" : "artifacts")}
      data-testid="work-view-artifacts"
    >
      <ImagesIcon />
    </Button>
    {#if viewMode === "specs"}
      <Button
        size="icon-sm"
        variant="ghost"
        bind:ref={graphOpener}
        onclick={openGraph}
        aria-label={t("app.work.graph.open")}
        title={t("app.work.graph.open")}
        data-testid="work-graph-open"
      >
        <NetworkIcon />
      </Button>
    {/if}
    <Button size="icon-sm" variant="ghost" onclick={refreshNow} title={t("app.dock.refresh")} aria-label={t("app.dock.refresh")} data-testid="work-refresh">
      <RefreshCwIcon />
    </Button>
  </div>

  {#if grillingRuns.length > 0}
    <section class="shrink-0 border-b px-1 py-1" aria-label={t("app.work.grill.active")} data-testid="work-grilling-runs">
      <span class="block px-2 py-0.5 font-medium text-muted-foreground text-xs">{t("app.work.grill.active")}</span>
      {#each grillingRuns as run (run.sessionId)}
        {@render grillingRow(run)}
      {/each}
    </section>
  {/if}

  {#if result && (trackerNotice || result.fallback)}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-muted-foreground text-xs" data-testid="work-tracker">
      {#if trackerNotice}<span>{trackerNotice}</span>{/if}
      {#if result.fallback}<span role="status">{t("app.work.fallback")}</span>{/if}
    </div>
  {/if}
  {#if listError}
    <p role="alert" class="shrink-0 border-b px-3 py-1.5 text-destructive text-xs" data-testid="work-list-error">{listError}</p>
  {/if}
  {#if actionError && !activeSpecKey && !activeTicketId}
    <p role="alert" class="shrink-0 border-b px-3 py-1.5 text-destructive text-xs" data-testid="workflow-action-error">{actionError}</p>
  {/if}

  {#if viewMode === "specs"}
    <nav class="flex min-h-0 flex-1 flex-col overflow-auto p-1" aria-label={t("app.work.title")} data-testid="work-spec-list">
      {#if !result}
        {#if loading}
          <p aria-live="polite" class="p-2 text-muted-foreground text-xs" data-testid="work-loading">{t("app.work.list.loading")}</p>
        {/if}
      {:else if result.specs.length === 0 && result.tickets.length === 0}
        <p class="p-2 text-muted-foreground text-xs" data-testid="work-empty">{t("app.work.list.empty")}</p>
      {:else}
        {#each grouped.groups as g (g.key)}
          {@const openDefault = g.spec.status === "open"}
          {@const isOpen = expandedOf(g.key, openDefault)}
          {@const progress = g.spec.progress ?? { done: g.tickets.filter((x) => x.completed).length, total: g.tickets.length }}
          {@const specActs = specActions(g.spec)}
          <div data-testid="work-spec-group" data-spec-key={g.key} data-spec-status={g.spec.status} data-spec-map={g.spec.source === "github" && g.spec.map ? "true" : undefined}>
            <div class="flex items-center">
              <button
                type="button"
                class="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted/50"
                aria-expanded={isOpen}
                aria-label={isOpen ? t("app.work.spec.collapse") : t("app.work.spec.expand")}
                onclick={() => toggleGroup(g.key, openDefault)}
                data-testid="work-spec-toggle"
              >
                {#if isOpen}<ChevronDownIcon class="size-3.5" />{:else}<ChevronRightIcon class="size-3.5" />{/if}
              </button>
              <button
                type="button"
                class={`flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left hover:bg-muted/50 ${activeSpecKey === g.key ? "bg-muted" : ""}`}
                aria-pressed={activeSpecKey === g.key}
                onclick={(e) => openSpec(g.key, e.currentTarget)}
                data-testid="spec-row"
                data-spec-key={g.key}
                data-spec-source={g.spec.source}
                data-spec-path={g.spec.source === "scratch" ? g.spec.path : undefined}
                data-spec-id={g.spec.source === "github" ? g.spec.id : undefined}
                data-spec-map={g.spec.source === "github" && g.spec.map ? "true" : undefined}
              >
                <span
                  class={`size-2 shrink-0 rounded-full ${g.spec.status === "open" ? "bg-primary" : "bg-muted-foreground/50"}`}
                  role="img"
                  aria-label={g.spec.status === "open" ? t("app.work.status.open") : t("app.work.status.closed")}
                  data-testid="work-spec-status-dot"
                  data-status={g.spec.status}
                ></span>
                <span class="min-w-0 flex-1 truncate text-sm">{g.spec.title}</span>
                {#if progress.total > 0}
                  <span class="shrink-0 text-muted-foreground text-xs" data-testid="work-spec-progress">{progress.done}/{progress.total}</span>
                {/if}
              </button>
              {#if specActs.length > 0}
                <div class="relative shrink-0">
                  <button
                    type="button"
                    class="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted/50"
                    aria-label={t("app.work.run.menu")}
                    aria-haspopup="menu"
                    aria-expanded={menuSpecKey === g.key}
                    onclick={(e) => {
                      e.stopPropagation();
                      toggleSpecMenu(g.key);
                    }}
                    data-testid="work-spec-menu"
                  >⋯</button>
                  {#if menuSpecKey === g.key}
                    <div role="menu" class="absolute top-full right-0 z-20 mt-0.5 min-w-36 rounded-md border bg-popover p-1 shadow-md" data-testid="work-spec-menu-popup">
                      {#each specActs as action (action.id)}
                        <button
                          type="button"
                          role="menuitem"
                          class="flex w-full items-center rounded px-2 py-1 text-left text-xs hover:bg-muted disabled:opacity-50"
                          disabled={actionBusy}
                          onclick={(e) => {
                            e.stopPropagation();
                            void runWorkflowAction(action, { kind: "spec", key: g.key });
                          }}
                          data-testid={`work-menu-action-${action.id}`}
                        >{action.label}</button>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
            {#each runsForSpec(g.key) as run (run.sessionId)}
              {@render runRow(run)}
            {/each}
            {#if isOpen}
              {#each g.tickets as ticket (ticket.id)}
                {@render ticketRow(ticket)}
                {#each runsForTicket(ticket.id) as run (run.sessionId)}
                  {@render runRow(run)}
                {/each}
              {/each}
            {/if}
          </div>
        {/each}

        {#if grouped.unlinked.length > 0}
          {@const unlinkedOpen = expandedOf("__unlinked__", false)}
          <div data-testid="work-unlinked-group">
            <div class="mt-1 flex items-center">
              <button
                type="button"
                class="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted/50"
                aria-expanded={unlinkedOpen}
                aria-label={unlinkedOpen ? t("app.work.spec.collapse") : t("app.work.spec.expand")}
                onclick={() => toggleGroup("__unlinked__", false)}
                data-testid="work-unlinked-toggle"
              >
                {#if unlinkedOpen}<ChevronDownIcon class="size-3.5" />{:else}<ChevronRightIcon class="size-3.5" />{/if}
              </button>
              <span class="flex-1 px-1 py-1 font-medium text-muted-foreground text-xs">{t("app.work.unlinked")}</span>
              <span class="shrink-0 text-muted-foreground text-xs">{grouped.unlinked.length}</span>
            </div>
            {#if unlinkedOpen}
              {#each grouped.unlinked as ticket (ticket.id)}
                {@render ticketRow(ticket)}
                {#each runsForTicket(ticket.id) as run (run.sessionId)}
                  {@render runRow(run)}
                {/each}
              {/each}
            {/if}
          </div>
        {/if}
      {/if}
    </nav>
  {:else}
    <nav class="flex min-h-0 flex-1 flex-col overflow-auto p-1" aria-label={t("app.work.artifacts.title")} data-testid="work-artifact-list">
      <span class="px-2 py-1 font-medium text-muted-foreground text-xs">{t("app.work.artifacts.project")}</span>
      {#if !artifacts}
        {#if loading}<p aria-live="polite" class="p-2 text-muted-foreground text-xs" data-testid="work-loading">{t("app.work.artifacts.loading")}</p>{/if}
      {:else if artifacts.length === 0}
        <p class="p-2 text-muted-foreground text-xs">{t("app.work.artifacts.empty")}</p>
      {:else}
        {#each artifactGroups as group (group.feature)}
          {#if group.feature}
            <span class="px-3 pt-1 text-muted-foreground text-xs" data-testid="work-artifact-feature">{group.feature}</span>
          {/if}
          {#each group.rows as artifact (artifact.path)}
            <button
              type="button"
              class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${scratchPath(activeSelection) === artifact.path ? "bg-muted" : "hover:bg-muted/50"}`}
              aria-pressed={scratchPath(activeSelection) === artifact.path}
              onclick={(e) => openArtifact({ kind: "scratch", path: artifact.path }, e.currentTarget)}
              title={artifact.path}
              data-testid="scratch-artifact-row"
              data-artifact-path={artifact.path}
            >
              <span class="max-w-full truncate text-sm">{artifact.title}</span>
              <span class="max-w-full truncate text-muted-foreground text-xs">{artifact.feature}</span>
            </button>
          {/each}
        {/each}
      {/if}
      <span class="mt-2 px-2 py-1 font-medium text-muted-foreground text-xs">{t("app.work.artifacts.session")}</span>
      {#if !sessionView}
        <p class="p-2 text-muted-foreground text-xs">{t("app.work.artifacts.noSession")}</p>
      {:else if sessionRows.length === 0}
        <p class="p-2 text-muted-foreground text-xs">{t("files.artifacts.empty")}</p>
      {:else}
        {#each sessionRows as row (row.partId)}
          <button
            type="button"
            class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${activeSelection?.kind === "session" && activeSelection.partId === row.partId ? "bg-muted" : "hover:bg-muted/50"}`}
            aria-pressed={activeSelection?.kind === "session" && activeSelection.partId === row.partId}
            onclick={(e) => openArtifact({ kind: "session", partId: row.partId }, e.currentTarget)}
            data-testid="session-artifact-row"
            data-artifact-part={row.partId}
          >
            <span class="max-w-full truncate text-sm">{row.title || t("files.artifacts.untitled")}</span>
            {#if row.fileName}<span class="max-w-full truncate text-muted-foreground text-xs">{row.fileName}</span>{/if}
          </button>
        {/each}
      {/if}
    </nav>
  {/if}

  <WorkGraphModal
    open={graphOpen}
    {result}
    {loading}
    error={listError}
    opener={graphOpener}
    restoreFocus={!graphPick}
    onPick={pickGraphNode}
    onClose={closeGraph}
  />
  <WorkSpecDialog
    {client}
    {cwd}
    spec={activeSpec}
    opener={specOpener}
    refreshSeq={detailSeq}
    onClose={closeSpec}
    onChanged={listChanged}
    actions={activeSpecActions}
    {actionBusy}
    workflowError={actionError}
    onAction={(action) => activeSpec && void runWorkflowAction(action, { kind: "spec", key: workSpecKey(activeSpec) })}
  />
  <WorkTicketDialog
    {client}
    {cwd}
    ticket={activeTicket}
    opener={ticketOpener}
    refreshSeq={detailSeq}
    onClose={closeTicket}
    onChanged={listChanged}
    actions={activeTicketActions}
    {actionBusy}
    workflowError={actionError}
    onAction={(action) => activeTicket && void runWorkflowAction(action, { kind: "ticket", id: activeTicket.id })}
  />
  <WorkArtifactDialog {client} {cwd} view={sessionView} selection={activeSelection} artifact={activeArtifact} opener={artifactOpener} refreshSeq={detailSeq} onClose={closeArtifact} onChanged={listChanged} />
  <WorkGrillDialog
    open={grillOpen}
    busy={grillBusy}
    error={grillError}
    opener={grillButton}
    onClose={() => {
      grillOpen = false;
      grillError = "";
    }}
    onSubmit={(topic) => void submitGrill(topic)}
  />
</div>

{#snippet runBody(run: WorkflowRunSummary, title: string | undefined = undefined)}
  <span class="shrink-0 text-muted-foreground" data-testid="work-run-action">{run.action}</span>
  {#if title !== undefined}<span class="min-w-0 flex-1 truncate" data-testid="work-run-title">{title}</span>{/if}
  <span class="shrink-0" data-testid="work-run-status">{runStatusLabel(run)}</span>
  {#if title === undefined}<span class="flex-1"></span>{/if}
{/snippet}

{#snippet runButtons(run: WorkflowRunSummary, grilling: boolean)}
  {#if grilling}
    {#if runActions(run).includes("to-spec")}
      <Button
        size="xs"
        variant="outline"
        class="max-md:h-11 pointer-coarse:h-11"
        disabled={actionBusy}
        onclick={(e) => {
          e.stopPropagation();
          void invokeRunAction(run, "to-spec");
        }}
        data-testid="work-run-to-spec"
      >{t("app.work.run.toSpec")}</Button>
    {/if}
    {#if runActions(run).includes("to-tickets")}
      <Button
        size="xs"
        variant="outline"
        class="max-md:h-11 pointer-coarse:h-11"
        disabled={actionBusy}
        onclick={(e) => {
          e.stopPropagation();
          void invokeRunAction(run, "to-tickets");
        }}
        data-testid="work-run-to-tickets"
      >{t("app.work.run.toTickets")}</Button>
    {/if}
    {#if runActions(run).includes("publish-notes")}
      <Button
        size="xs"
        variant="outline"
        class="max-md:h-11 pointer-coarse:h-11"
        disabled={actionBusy}
        onclick={(e) => {
          e.stopPropagation();
          void invokeRunAction(run, "publish-notes");
        }}
        data-testid="work-run-publish-notes"
      >{t("app.work.run.publishNotes")}</Button>
    {/if}
  {/if}
  {#if run.status === "exited"}
    <Button
      size="xs"
      variant="outline"
      class="max-md:h-11 pointer-coarse:h-11"
      disabled={actionBusy}
      onclick={(e) => {
        e.stopPropagation();
        void restartRun(run);
      }}
      data-testid="work-run-restart"
    >{t("app.work.run.restart")}</Button>
  {/if}
  {#if grilling || run.status === "waiting" || run.status === "exited" || run.expected === "none"}
    <Button
      size="xs"
      variant="outline"
      class="max-md:h-11 pointer-coarse:h-11"
      onclick={(e) => {
        e.stopPropagation();
        openRunSession(run.sessionId);
      }}
      data-testid="work-run-open"
    >{t("app.work.run.openSession")}</Button>
  {/if}
{/snippet}

{#snippet runRow(run: WorkflowRunSummary)}
  <div
    class="flex cursor-pointer items-center gap-1.5 rounded py-0.5 pr-2 pl-7 text-xs hover:bg-muted/50"
    role="button"
    tabindex="0"
    aria-label={t("app.work.run.aria", { action: run.action, status: runStatusLabel(run) })}
    onclick={() => openRunSession(run.sessionId)}
    onkeydown={(e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openRunSession(run.sessionId);
      }
    }}
    data-testid="work-run-row"
    data-run-session={run.sessionId}
    data-run-action={run.action}
    data-run-target={run.targetKey}
    data-run-status={run.status}
  >
    {@render runBody(run)}
    {@render runButtons(run, false)}
  </div>
{/snippet}

{#snippet grillingRow(run: WorkflowRunSummary)}
  <div
    class="flex items-center gap-1.5 rounded py-0.5 pr-2 pl-2 text-xs hover:bg-muted/50"
    data-testid="work-grilling-run"
    data-run-session={run.sessionId}
    data-run-action={run.action}
    data-run-status={run.status}
    data-run-slug={run.slug}
  >
    <div
      class="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5"
      role="button"
      tabindex="0"
      aria-label={t("app.work.run.aria", { action: run.action, status: runStatusLabel(run) })}
      onclick={() => openRunSession(run.sessionId)}
      onkeydown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openRunSession(run.sessionId);
        }
      }}
      data-testid="work-run-row"
      data-run-session={run.sessionId}
      data-run-action={run.action}
      data-run-status={run.status}
    >
      {@render runBody(run, run.topic ?? run.title)}
    </div>
    {@render runButtons(run, true)}
  </div>
{/snippet}

{#snippet ticketRow(ticket: WorkTicketSummary)}
  {@const badge = ticketBadge(ticket)}
  {@const blockers = ticket.blockers.length > 0 ? ticket.blockers.join(", ") : "?"}
  {@const ticketActs = ticketActions(ticket)}
  <div class="flex items-center" data-testid="work-ticket-row">
    <button
      type="button"
      class={`flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 pr-2 pl-7 text-left hover:bg-muted/50 ${activeTicketId === ticket.id ? "bg-muted" : ""}`}
      aria-pressed={activeTicketId === ticket.id}
      onclick={(e) => openTicket(ticket.id, e.currentTarget)}
      data-testid="ticket-row"
      data-ticket-id={ticket.id}
      data-ticket-path={ticket.path}
      data-ticket-source={ticket.source}
    >
      <span class="shrink-0 text-muted-foreground text-xs">{ticket.source === "github" ? `#${ticket.id}` : ticket.id}</span>
      <span class="min-w-0 flex-1 truncate text-sm">{ticket.title}</span>
      <span class="shrink-0 rounded bg-secondary px-1 text-[11px] text-muted-foreground" data-testid="work-ticket-status" data-status={badge.key}>{badge.label}</span>
      {#if ticket.blockers.length > 0 || ticket.blocked}
        <span
          class="shrink-0 text-muted-foreground"
          data-testid="work-ticket-blocker"
          title={t("app.work.tickets.blockers", { ids: blockers })}
          aria-label={t("app.work.tickets.blockers", { ids: blockers })}
        ><BanIcon class="size-3" /></span>
      {/if}
    </button>
    {#if ticketActs.length > 0}
      <div class="relative shrink-0">
        <button
          type="button"
          class="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted/50"
          aria-label={t("app.work.run.menu")}
          aria-haspopup="menu"
          aria-expanded={menuTicketId === ticket.id}
          onclick={(e) => {
            e.stopPropagation();
            toggleTicketMenu(ticket.id);
          }}
          data-testid="work-ticket-menu"
        >⋯</button>
        {#if menuTicketId === ticket.id}
          <div role="menu" class="absolute top-full right-0 z-20 mt-0.5 min-w-36 rounded-md border bg-popover p-1 shadow-md" data-testid="work-ticket-menu-popup">
            {#each ticketActs as action (action.id)}
              <button
                type="button"
                role="menuitem"
                class="flex w-full items-center rounded px-2 py-1 text-left text-xs hover:bg-muted disabled:opacity-50"
                disabled={actionBusy}
                onclick={(e) => {
                  e.stopPropagation();
                  void runWorkflowAction(action, { kind: "ticket", id: ticket.id });
                }}
                data-testid={`work-ticket-menu-action-${action.id}`}
              >{action.label}</button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}
