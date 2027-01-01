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

/** Marks `next` as continuing `prev`'s append-only lineage (used by the transcript window snapshot: an appended or
 *  prefix-truncated order keeps the memoized derived views/timeline entries of the unchanged prefix). */
export function inheritOrderLineage(next: string[], prev: string[]): void {
  lineage.set(next, orderLineage(prev));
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
 * Memoized along `orderLineage(s.order)` + parent: an append-only update reuses the unchanged TimelineItem references.
 */
type TimelineRange = { start: number; end: number };
type TimelineMemo = { order: string[]; refs: (Part | undefined)[]; items: TimelineItem[]; ranges: TimelineRange[] };
const timelineMemo = new WeakMap<object, Map<string, TimelineMemo>>();

export function timeline(s: SessionView, parentId?: string): TimelineItem[] {
  const order = s.order;
  const token = orderLineage(order);
  let byParent = timelineMemo.get(token);
  if (!byParent) timelineMemo.set(token, (byParent = new Map()));
  const parentKey = parentId === undefined ? "\0root" : `child:${parentId}`;
  const m = byParent.get(parentKey);
  let items: TimelineItem[] = [];
  let ranges: TimelineRange[] = [];
  let refs: (Part | undefined)[] = [];
  let startOrder = 0;
  if (m) {
    const minLen = Math.min(m.order.length, order.length);
    let prefix = 0;
    while (prefix < minLen) {
      if (order[prefix] !== m.order[prefix]) break;
      if (s.parts.get(order[prefix]!) !== m.refs[prefix]) break;
      prefix++;
    }
    if (prefix === order.length && prefix === m.order.length) return m.items;
    let fit = 0;
    while (fit < m.items.length && m.ranges[fit]!.end <= prefix) fit++;
    if (order.length < m.order.length && prefix === order.length && fit === m.items.length) {
      // Truncated only after all kept items: same derived items for the new prefix.
      const nextMemo: TimelineMemo = { order, refs: m.refs.slice(0, order.length), items: m.items, ranges: m.ranges };
      byParent.set(parentKey, nextMemo);
      return m.items;
    }
    items = m.items.slice(0, fit);
    ranges = m.ranges.slice(0, fit);
    startOrder = fit < m.items.length ? m.ranges[fit]!.start : prefix;
    if (startOrder > prefix) startOrder = prefix;
    if (items.length && items.at(-1)!.kind === "context" && (startOrder < order.length || fit < m.items.length)) {
      const last = ranges.pop()!;
      items.pop();
      startOrder = Math.min(startOrder, last.start);
    }
    refs = m.refs.slice(0, startOrder);
  }
  for (let i = startOrder; i < order.length; i++) {
    const part = s.parts.get(order[i]!);
    refs[i] = part;
    if (!part || HIDDEN.has(part.type) || part.parentId !== parentId) continue;
    const prev = items.at(-1);
    if (isContextCall(part) && prev?.kind === "context") {
      items[items.length - 1] = { kind: "context", id: prev.id, calls: [...prev.calls, part] };
      ranges[ranges.length - 1] = { start: ranges[ranges.length - 1]!.start, end: i + 1 };
    } else if (isContextCall(part) && prev?.kind === "part" && isContextCall(prev.part)) {
      items[items.length - 1] = { kind: "context", id: prev.part.id, calls: [prev.part, part] };
      ranges[ranges.length - 1] = { start: ranges[ranges.length - 1]!.start, end: i + 1 };
    } else {
      items.push({ kind: "part", part });
      ranges.push({ start: i, end: i + 1 });
    }
  }
  let result = items;
  if (m && items.length === m.items.length && items.every((item, i) => item === m.items[i])) result = m.items;
  byParent.set(parentKey, { order, refs, items: result, ranges });
  return result;
}
