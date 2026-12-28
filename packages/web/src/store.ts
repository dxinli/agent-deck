// Per-session client store keyed by part id; events apply idempotently by seq.
import { type Event, type Part, type PosPart, type SessionState } from "@agent-deck/protocol";
import { CONTEXT_TOOLS } from "./tools.ts";

export type ToolCall = Extract<Part, { type: "tool_call" }>;
export type PermissionRequest = Extract<Part, { type: "permission_request" }>;
export type QuestionRequest = Extract<Part, { type: "question" }>;
export type TimelineItem = { kind: "part"; part: Part } | { kind: "context"; id: string; calls: ToolCall[] };

export type SessionView = {
  /** Daemon run the seqs belong to. */
  logEpoch?: string;
  lastSeq: number;
  state: SessionState;
  /** Seq of the last "needs input" or "finished" (idle or error after work): what makes a session unread. 0 = none. */
  attentionSeq: number;
  /** A terminal CLI turn runs in this session (external_turn): the prompt box sends nothing until it ends. */
  externalTurn?: boolean;
  /** Idle, but a background task of the session's own query still runs (session_state `working`). */
  working?: boolean;
  order: string[];
  parts: Map<string, Part>;
  /** Parts of the not loaded region that whole-session features need (subagent runs, turn results, running background shells), in pos order. */
  aux: PosPart[];
  /** The folders the session's CLI keeps plan files in (subscribe reply), to find an ExitPlanMode plan written there. */
  planDirs?: string[];
};

export const emptySession = (): SessionView => ({ lastSeq: 0, state: "idle", attentionSeq: 0, order: [], parts: new Map(), aux: [] });

/** The state tabs, sidebar and header show: an idle session in which a terminal CLI turn or background work runs shows running. */
export const shownState = (s: SessionView | undefined) => ((s?.externalTurn || s?.working) && s.state === "idle" ? "running" : s?.state);

const lineage = new WeakMap<string[], object>();
const extended = new WeakSet<string[]>();
/** Token shared by an `order` and the orders made from it by appending only (applyEvent); any other order has its own. Lets a memo over `order` extend instead of rebuild. */
export function orderLineage(order: string[]): object {
  let t = lineage.get(order);
  if (!t) lineage.set(order, (t = {}));
  return t;
}

/** Appends a new part id to an order; only the first append from an order continues its lineage token. */
function appendPart(order: string[], id: string): string[] {
  const next = [...order, id];
  if (!extended.has(order)) {
    extended.add(order);
    lineage.set(next, orderLineage(order));
  }
  return next;
}

export function applyEvent(s: SessionView, e: Event): SessionView {
  if (e.seq <= s.lastSeq) return s;
  const { part } = e;
  if (part.type === "session_state") {
    const attention = (part.state === "needs_input" || ((s.state === "running" || s.state === "needs_input") && part.state === "idle" && !part.working)) && !part.keepWarm;
    return { ...s, lastSeq: e.seq, state: part.state, working: !!part.working, attentionSeq: attention ? e.seq : s.attentionSeq };
  }
  if (part.type === "external_turn") return { ...s, lastSeq: e.seq, externalTurn: part.running };
  if (part.type === "rewind") {
    const at = s.order.indexOf(part.userMessageId);
    if (at < 0) return { ...s, lastSeq: e.seq };
    const parts = new Map(s.parts);
    for (const id of s.order.slice(at)) parts.delete(id);
    return { ...s, lastSeq: e.seq, order: s.order.slice(0, at), parts };
  }
  if (part.type === "retract") {
    const gone = new Set(part.partIds);
    const parts = new Map(s.parts);
    gone.forEach((id) => parts.delete(id));
    return { ...s, lastSeq: e.seq, order: s.order.filter((id) => !gone.has(id)), parts, aux: s.aux.filter((a) => !gone.has(a.part.id)) };
  }
  if (part.type === "session_cleared" || part.type === "commands" || part.type === "context_usage" || part.type === "todo_update") return { ...s, lastSeq: e.seq };
  const parts = new Map(s.parts).set(part.id, part);
  const order = s.parts.has(part.id) ? s.order : appendPart(s.order, part.id);
  return { ...s, lastSeq: e.seq, order, parts };
}

/** A part by id: loaded, else from the not loaded region's aux. */
export const partOf = (s: SessionView, id: string): Part | undefined => s.parts.get(id) ?? s.aux.find((a) => a.part.id === id)?.part;

/** Every part a whole-session feature (agents, totals, background shells, changes) reads: aux (older) then the loaded parts in order. */
export function wholeParts(s: SessionView): Part[] {
  const loaded = s.order.map((id) => s.parts.get(id)!);
  if (!s.aux.length) return loaded;
  // Once each: a part the pages loaded wins over its aux copy, and a trim/load cycle never double-counts.
  const seen = new Set<string>();
  const older: Part[] = [];
  for (const a of s.aux) {
    const id = a.part.id;
    if (s.parts.has(id) || seen.has(id)) continue;
    seen.add(id);
    older.push(a.part);
  }
  return older.length ? [...older, ...loaded] : loaded;
}

const HIDDEN = new Set<Part["type"]>(["tool_result", "thinking", "permission_request"]);

const isContextCall = (p: Part): p is ToolCall => p.type === "tool_call" && CONTEXT_TOOLS.has(p.tool);

/**
 * Render order: tool_result parts fold into their tool card; thinking and permission_request parts are not shown; consecutive read/search calls form one context group.
 * Top level by default; with `parentId`, the child parts of that subagent.
 */
export function timeline(s: SessionView, parentId?: string): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (const id of s.order) {
    const part = s.parts.get(id)!;
    // Results fold into their card; reasoning is hidden; a permission request is marked by its tool card.
    if (HIDDEN.has(part.type) || part.parentId !== parentId) continue;
    const prev = items.at(-1);
    if (isContextCall(part) && prev?.kind === "context") prev.calls.push(part);
    else if (isContextCall(part) && prev?.kind === "part" && isContextCall(prev.part))
      items[items.length - 1] = { kind: "context", id: prev.part.id, calls: [prev.part, part] };
    else items.push({ kind: "part", part });
  }
  return items;
}
