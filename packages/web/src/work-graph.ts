// Pure layout of the Work relation graph: Spec parents and Ticket children laid out deterministically, with
// Spec→Ticket parent edges and Ticket→Ticket blocker dependency arrows. Shared by the Work pane and unit tests.
import type { WorkSpecSummary, WorkTicketSummary } from "@agent-deck/protocol";
import { workSpecKey } from "./work-keys.ts";

export type WorkGraphStatus = "open" | "claimed" | "blocked" | "closed";

export type WorkGraphNode = {
  kind: "spec" | "ticket";
  /** Unique node key: `github:<id>` / `scratch:<slug>` for Specs, `ticket:<ticket id>` for Tickets. */
  key: string;
  id: string;
  title: string;
  status: WorkGraphStatus;
  source: "scratch" | "github";
  /** Tickets: open, unblocked and unclaimed. */
  frontier?: boolean;
  /** Spec nodes: a GitHub wayfinder map parent group (not a Spec for `spec.list`/`spec.read`). */
  map?: true;
  /** Tickets: the explicit parent Spec key, when any. */
  parentKey?: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type WorkGraphEdge = {
  kind: "parent" | "blocker";
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** SVG path data of the edge. */
  path: string;
};

export type WorkGraphInput = {
  specs: WorkSpecSummary[];
  tickets: WorkTicketSummary[];
};

export type WorkGraphLayout = {
  nodes: WorkGraphNode[];
  edges: WorkGraphEdge[];
  width: number;
  height: number;
};

export const PAD = 24;
export const NODE_W = 260;
export const NODE_H = 46;
const COL_GAP = 88;
const ROW_GAP = 14;
const GROUP_GAP = 28;
const MIN_W = 480;
const MIN_H = 240;

/** The identity of a Spec in work lists and parent relations; shared with the Work pane and dialogs. */
export const specNodeKey = workSpecKey;

export const ticketNodeKey = (id: string): string => `ticket:${id}`;

/** Style class of a Ticket node: closed wins over claimed, claimed over blocked, else open (frontier or not). */
export function ticketGraphStatus(ticket: Pick<WorkTicketSummary, "completed" | "claimed" | "blocked">): WorkGraphStatus {
  if (ticket.completed) return "closed";
  if (ticket.claimed) return "claimed";
  if (ticket.blocked) return "blocked";
  return "open";
}

function specNode(spec: WorkSpecSummary, y: number): WorkGraphNode {
  return {
    kind: "spec",
    key: specNodeKey(spec),
    id: spec.source === "github" ? spec.id : spec.slug,
    title: spec.title,
    status: spec.status,
    source: spec.source,
    ...(spec.source === "github" && spec.map ? { map: true as const } : {}),
    x: PAD,
    y,
    width: NODE_W,
    height: NODE_H,
  };
}

function ticketNode(ticket: WorkTicketSummary, x: number, y: number): WorkGraphNode {
  return {
    kind: "ticket",
    key: ticketNodeKey(ticket.id),
    id: ticket.id,
    title: ticket.title,
    status: ticketGraphStatus(ticket),
    source: ticket.source,
    frontier: ticket.frontier,
    ...(ticket.parentKey ? { parentKey: ticket.parentKey } : {}),
    x,
    y,
    width: NODE_W,
    height: NODE_H,
  };
}

/** Resolves one blocker reference of `source` to a Ticket in the same list. */
function resolveBlocker(ref: string, source: WorkTicketSummary, tickets: WorkTicketSummary[]): WorkTicketSummary | undefined {
  const b = ref.trim();
  if (!b || b === "?") return undefined;
  const direct = tickets.find((t) => t.id === b);
  if (direct) return direct;
  if (source.source === "scratch" && source.feature) {
    const sameFeature = tickets.find((t) => t.source === "scratch" && t.feature === source.feature && (t.id === `${source.feature}/${b}` || t.id.split("/").at(-1) === b));
    if (sameFeature) return sameFeature;
  }
  const bare = b.replace(/^#/, "");
  if (bare !== b) return tickets.find((t) => t.source === "github" && t.id === bare);
  return undefined;
}

function parentEdge(from: WorkGraphNode, to: WorkGraphNode): WorkGraphEdge {
  const x1 = from.x + from.width;
  const y1 = from.y + from.height / 2;
  const x2 = to.x;
  const y2 = to.y + to.height / 2;
  const bend = Math.max(16, Math.abs(x2 - x1) / 2);
  return { kind: "parent", from: from.key, to: to.key, x1, y1, x2, y2, path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}` };
}

function blockerEdge(from: WorkGraphNode, to: WorkGraphNode): WorkGraphEdge {
  const fromCx = from.x + from.width / 2;
  const fromCy = from.y + from.height / 2;
  const toCx = to.x + to.width / 2;
  const toCy = to.y + to.height / 2;
  const horizontal = Math.abs(toCx - fromCx) >= Math.abs(toCy - fromCy);
  let x1: number;
  let y1: number;
  let x2: number;
  let y2: number;
  let path: string;
  if (horizontal) {
    const right = toCx >= fromCx;
    x1 = right ? from.x + from.width : from.x;
    y1 = fromCy;
    x2 = right ? to.x : to.x + to.width;
    y2 = toCy;
    const bend = Math.max(16, Math.abs(x2 - x1) / 2) * (right ? 1 : -1);
    path = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
  } else {
    const down = toCy >= fromCy;
    x1 = fromCx;
    y1 = down ? from.y + from.height : from.y;
    x2 = toCx;
    y2 = down ? to.y : to.y + to.height;
    const bend = Math.max(16, Math.abs(y2 - y1) / 2) * (down ? 1 : -1);
    path = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
  }
  return { kind: "blocker", from: from.key, to: to.key, x1, y1, x2, y2, path };
}

/** Deterministic canvas layout: one lane per Spec (Spec left, children stacked right) and unlinked Tickets at the bottom. */
export function workGraphLayout({ specs, tickets }: WorkGraphInput): WorkGraphLayout {
  const nodes: WorkGraphNode[] = [];
  const specNodes = new Map<string, WorkGraphNode>();
  const ticketNodes = new Map<string, WorkGraphNode>();
  const placed = new Set<WorkTicketSummary>();
  const ticketX = PAD + NODE_W + COL_GAP;
  let cursorY = PAD;
  let maxRight = PAD;
  let lastLaneBottom = PAD;

  for (const spec of specs) {
    const key = specNodeKey(spec);
    const children = tickets.filter((t) => t.parentKey === key);
    const laneHeight = Math.max(NODE_H, children.length * (NODE_H + ROW_GAP) - ROW_GAP);
    const specY = cursorY + (laneHeight - NODE_H) / 2;
    const sn = specNode(spec, specY);
    nodes.push(sn);
    specNodes.set(sn.key, sn);
    lastLaneBottom = cursorY + laneHeight;
    let childY = cursorY;
    for (const child of children) {
      const tn = ticketNode(child, ticketX, childY);
      nodes.push(tn);
      ticketNodes.set(tn.key, tn);
      placed.add(child);
      childY += NODE_H + ROW_GAP;
    }
    maxRight = Math.max(maxRight, (children.length ? ticketX : PAD) + NODE_W);
    cursorY += laneHeight + GROUP_GAP;
  }

  const unlinkedX = specs.length ? ticketX : PAD;
  for (const ticket of tickets) {
    if (placed.has(ticket)) continue;
    const tn = ticketNode(ticket, unlinkedX, cursorY);
    nodes.push(tn);
    ticketNodes.set(tn.key, tn);
    lastLaneBottom = cursorY + NODE_H;
    maxRight = Math.max(maxRight, unlinkedX + NODE_W);
    cursorY += NODE_H + GROUP_GAP;
  }

  const edges: WorkGraphEdge[] = [];
  for (const ticket of tickets) {
    const tn = ticketNodes.get(ticketNodeKey(ticket.id));
    if (!tn) continue;
    const parent = ticket.parentKey ? specNodes.get(ticket.parentKey) : undefined;
    if (parent) edges.push(parentEdge(parent, tn));
  }
  const seenBlockers = new Set<string>();
  for (const ticket of tickets) {
    const tn = ticketNodes.get(ticketNodeKey(ticket.id));
    if (!tn) continue;
    for (const ref of ticket.blockers) {
      const targetTicket = resolveBlocker(ref, ticket, tickets);
      if (!targetTicket) continue;
      const tn2 = ticketNodes.get(ticketNodeKey(targetTicket.id));
      if (!tn2 || tn2.key === tn.key) continue;
      const id = `${tn.key}\0${tn2.key}`;
      if (seenBlockers.has(id)) continue;
      seenBlockers.add(id);
      edges.push(blockerEdge(tn, tn2));
    }
  }

  return {
    nodes,
    edges,
    width: Math.max(MIN_W, maxRight + PAD),
    height: Math.max(MIN_H, lastLaneBottom + PAD),
  };
}
