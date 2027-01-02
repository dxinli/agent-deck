// Per-key latest-request guard: only the newest request for a key may write its result or error back.
// Each `begin(key)` bumps that key's sequence and aborts the previous local AbortSignal; older handles become stale.

import { finishTiming, markTiming } from "./user-timing.ts";
const TIMING_BEGIN = "agent-deck:latest-request:begin";
const TIMING_BEGIN_START = "agent-deck:latest-request:begin-start";
const TIMING_BEGIN_END = "agent-deck:latest-request:begin-end";

export type LatestRequestHandle = {
  /** The monotonic sequence of this request within its key. */
  readonly seq: number;
  /** Aborted when a newer request for the same key starts (or the guard resets). */
  readonly signal: AbortSignal;
  /** True while this request is still the newest one for its key. */
  isCurrent(): boolean;
};

export class LatestRequest {
  private seqs = new Map<string, number>();
  private controllers = new Map<string, AbortController>();

  /** Starts a new request for `key`: aborts the previous signal and invalidates every earlier handle for it. */
  begin(key: string): LatestRequestHandle {
    markTiming(TIMING_BEGIN_START);
    this.controllers.get(key)?.abort();
    const seq = (this.seqs.get(key) ?? 0) + 1;
    this.seqs.set(key, seq);
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const handle: LatestRequestHandle = {
      seq,
      signal: controller.signal,
      isCurrent: () => this.isLatest(key, seq),
    };
    finishTiming(TIMING_BEGIN, TIMING_BEGIN_START, TIMING_BEGIN_END);
    return handle;
  }

  /** True while `seq` is still the newest sequence started for `key`. */
  isLatest(key: string, seq: number): boolean {
    return this.seqs.get(key) === seq;
  }

  /** The newest sequence started for `key`, or undefined when none has started. */
  current(key: string): number | undefined {
    return this.seqs.get(key);
  }

  /** Aborts an in-flight request for `key` and invalidates its handle without starting a new one. */
  cancel(key: string): void {
    this.controllers.get(key)?.abort();
    this.controllers.delete(key);
    this.seqs.delete(key);
  }

  /** Invalidates every key (e.g. the transport changed): all earlier handles become stale and their signals abort. */
  reset(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.seqs.clear();
  }
}

/** Shortcut for one guard instance: the public module API as plain functions or a class instance. */
export const createLatestRequest = () => new LatestRequest();
