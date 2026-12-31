<script lang="ts">
  // Full-size Work relation graph modal: Spec parent nodes and Ticket child nodes laid out by the pure `workGraphLayout`
  // helper, with solid Spec→Ticket parent lines and dashed Ticket→Ticket blocker arrows behind the nodes.
  // Shares the Work pane's Open | Closed filter and opens the existing detail dialog when a node is picked.
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import XIcon from "@lucide/svelte/icons/x";
  import type { WorkFilter, WorkListResult } from "@agent-deck/protocol";
  import { trapTab } from "@web/focus-trap.ts";
  import { workGraphLayout, type WorkGraphEdge, type WorkGraphNode, type WorkGraphStatus } from "@web/work-graph.ts";
  import { Button } from "@/components/ui/button";
  import { Dialog, DialogBackdrop, DialogPopup, DialogPortal, DialogTitle } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";

  interface Props {
    open: boolean;
    filter: WorkFilter;
    result?: WorkListResult;
    loading?: boolean;
    error?: string;
    /** The element focused when the dialog opened; focus returns to it on close unless a node pick opens a detail dialog. */
    opener?: HTMLElement | null;
    /** False while closing to open a detail dialog: the detail dialog handles the focus return. */
    restoreFocus?: boolean;
    onFilter: (filter: WorkFilter) => void;
    onPick: (node: WorkGraphNode) => void;
    onClose: () => void;
  }

  let { open, filter, result, loading = false, error = "", opener, restoreFocus = true, onFilter, onPick, onClose }: Props = $props();

  let lastOpener: HTMLElement | null | undefined;

  $effect.pre(() => {
    if (open) lastOpener = opener;
  });

  const layout = $derived(workGraphLayout(result ?? { specs: [], tickets: [] }));
  const nodeByKey = $derived(new Map(layout.nodes.map((n) => [n.key, n])));
  const statusClass: Record<WorkGraphStatus, string> = {
    open: "border-primary/70 bg-card hover:bg-muted/40",
    claimed: "border-sky-500/70 bg-sky-500/10 hover:bg-sky-500/15",
    blocked: "border-destructive/70 bg-destructive/10 hover:bg-destructive/15",
    closed: "border-border bg-muted/70 text-muted-foreground hover:bg-muted",
  };
  // SVG enum / marker URLs (not user-visible text): kept as script constants so the i18n template guard sees no English there.
  const ARROW_ORIENT = "auto-start-reverse";
  const ARROW_MARKER = "url(#work-graph-arrow-blocker)";
  const nodeBase =
    "absolute flex flex-col justify-center gap-0.5 rounded-lg border px-2.5 py-1.5 text-left text-foreground shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  const nodeKindLabel = (node: WorkGraphNode) =>
    t(node.kind === "ticket" ? "app.work.graph.node.ticket" : node.map ? "app.work.graph.node.map" : "app.work.graph.node.spec");
  const nodeIdText = (node: WorkGraphNode) => (node.source === "github" ? `#${node.id}` : node.id);
  const nodeStatusLabel = (node: WorkGraphNode) =>
    node.status === "blocked"
      ? t("app.work.tickets.blocked")
      : node.status === "claimed"
        ? t("app.work.tickets.claimed")
        : node.status === "closed"
          ? t("app.work.status.closed")
          : node.kind === "ticket" && node.frontier
            ? t("app.work.tickets.frontier")
            : t("app.work.status.open");
  const nodeLabel = (node: WorkGraphNode) => `${nodeKindLabel(node)} ${nodeIdText(node)}: ${node.title}, ${nodeStatusLabel(node)}`;

  function edgeLabel(edge: WorkGraphEdge): string {
    const from = nodeByKey.get(edge.from)?.title ?? edge.from;
    const to = nodeByKey.get(edge.to)?.title ?? edge.to;
    return t(edge.kind === "parent" ? "app.work.graph.edge.parent" : "app.work.graph.edge.blocker", { from, to });
  }
</script>

<Dialog open={open} onOpenChange={(o) => !o && onClose()}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" data-testid="work-graph-backdrop" />
    <DialogPopup
      finalFocus={() => (restoreFocus && lastOpener?.isConnected ? lastOpener : false)}
      onkeydown={(e: KeyboardEvent) => trapTab(e as never)}
      aria-modal="true"
      aria-label={t("app.work.graph.title")}
      data-testid="work-graph-dialog"
      class="fixed inset-0 z-50 m-auto flex h-[min(94dvh,1200px)] w-[min(96vw,1600px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:h-dvh max-sm:w-full max-sm:rounded-none"
    >
      <div class="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b py-1 pr-2 pl-4">
        <DialogTitle class="min-w-0 flex-1 truncate font-medium text-[15px] tracking-[-0.13px]" data-testid="work-graph-title">{t("app.work.graph.title")}</DialogTitle>
        <div class="flex items-center gap-0.5 rounded-md bg-secondary p-0.5" role="group" aria-label={t("app.work.filter.label")} data-testid="work-graph-filter">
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
              onclick={() => onFilter(f)}
              data-testid={`work-graph-filter-${f}`}
            ><Icon class="size-3.5" /></button>
          {/each}
        </div>
        <Button variant="ghost" size="icon-sm" aria-label={t("app.work.graph.close")} title={t("app.work.graph.close")} data-testid="work-graph-close" onclick={onClose}>
          <XIcon class="size-4" />
        </Button>
      </div>
      {#if error}
        <p role="alert" class="shrink-0 border-b px-3 py-1.5 text-destructive text-xs" data-testid="work-graph-error">{error}</p>
      {/if}
      {#if !result}
        {#if loading}
          <p aria-live="polite" class="p-3 text-muted-foreground text-xs" data-testid="work-graph-loading">{t("app.work.list.loading")}</p>
        {/if}
      {:else if layout.nodes.length === 0}
        <p class="p-3 text-muted-foreground text-xs" data-testid="work-graph-empty">{t("app.work.list.empty")}</p>
      {:else}
        <div class="min-h-0 flex-1 overflow-auto bg-muted/20" data-testid="work-graph-scroll">
          <div class="relative" data-testid="work-graph-canvas" style={`width:${layout.width}px;height:${layout.height}px`}>
            <svg
              data-testid="work-graph-edges"
              class="pointer-events-none absolute top-0 left-0 text-muted-foreground"
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
            >
              <defs>
                <marker id="work-graph-arrow-blocker" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient={ARROW_ORIENT}>
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" class="text-destructive" />
                </marker>
              </defs>
              {#each layout.edges as edge (`${edge.kind}:${edge.from}->${edge.to}`)}
                <g
                  data-testid="work-graph-edge"
                  data-edge-kind={edge.kind}
                  data-from={edge.from}
                  data-to={edge.to}
                  role="img"
                  aria-label={edgeLabel(edge)}
                >
                  <title>{edgeLabel(edge)}</title>
                  <path
                    d={edge.path}
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    class={edge.kind === "blocker" ? "text-destructive" : "text-muted-foreground"}
                    stroke-dasharray={edge.kind === "blocker" ? "4 3" : undefined}
                    marker-end={edge.kind === "blocker" ? ARROW_MARKER : undefined}
                  />
                </g>
              {/each}
            </svg>
            {#each layout.nodes as node (node.key)}
              <button
                type="button"
                class={`${nodeBase} ${statusClass[node.status]}`}
                style={`left:${node.x}px;top:${node.y}px;width:${node.width}px;height:${node.height}px`}
                aria-label={nodeLabel(node)}
                onclick={() => onPick(node)}
                data-testid="work-graph-node"
                data-node-kind={node.kind}
                data-node-key={node.key}
                data-node-map={node.map ? "true" : undefined}
                data-status={node.status}
                data-frontier={node.kind === "ticket" ? String(node.frontier) : undefined}
              >
                <span class="min-w-0 truncate text-xs font-medium">{node.title}</span>
                <span class="min-w-0 truncate text-[11px] text-muted-foreground">{nodeKindLabel(node)} {nodeIdText(node)} · {nodeStatusLabel(node)}</span>
              </button>
            {/each}
          </div>
        </div>
      {/if}
    </DialogPopup>
  </DialogPortal>
</Dialog>
