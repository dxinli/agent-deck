// The TUI Session lifecycle phase (ADR-0051 §2, ADR-0054 D1): one explicit pure state machine for the phases a record
// moves through, the fixed outward `state` mapping (`tui.state` and `session.list` rows only ever expose
// `"running"` | `"exited"`) and the one attach decision shared by list/state frames and attach.
//
// Mapping (locked by lifecycle.test.ts):
//   starting    -> outward "running", attach "live"     (created/restored record before its runtime has started)
//   running     -> outward "running", attach "live"     (runtime started)
//   exitPending -> outward "exited",  attach "snapshot" (a real SessionEnd announced the exit; the runtime stays at
//                                                       most 5 s for pane_dead_status: the existing exit grace)
//   exited      -> outward "exited",  attach "reject"   (runtime cleaned up)
//   removing    -> outward "exited",  attach "reject"   (delete/close cleanup in progress)
//
// `exitPending` keeps the existing <=5 s user-visible grace: list/tui.state already read `"exited"`, and an attach may
// still fetch one final screen snapshot (never session_not_found during the grace), but it never registers a persistent
// live listener. That is the single phase decision list and attach share; no phase maps to two different states.
export type LifecyclePhase = "starting" | "running" | "exitPending" | "exited" | "removing";
export type LifecycleState = "running" | "exited";
export type LifecycleAttachMode = "live" | "snapshot" | "reject";

/** One phase decision: the outward state (list/tui.state) and how a new attach is served. */
export type LifecycleInfo = { state: LifecycleState; attach: LifecycleAttachMode };

/** Events the manager applies to a record's lifecycle phase. */
export type LifecycleEvent =
  | { type: "runtimeStarted" }
  | { type: "hookExit" }
  | { type: "finalizeExit" }
  | { type: "restart" }
  | { type: "remove" };

/** The one shared phase decision for list/state frames (`state`) and attach (`attach`). */
export const lifecycleOf = (phase: LifecyclePhase): LifecycleInfo => {
  switch (phase) {
    case "starting":
    case "running":
      return { state: "running", attach: "live" };
    case "exitPending":
      return { state: "exited", attach: "snapshot" };
    case "exited":
    case "removing":
      return { state: "exited", attach: "reject" };
  }
};

/** The outward `state` (`tui.state` / list row): starting/running -> running; exitPending/exited/removing -> exited. */
export const outwardStateOf = (phase: LifecyclePhase): LifecycleState => lifecycleOf(phase).state;
/** How a new attach is served in this phase: live subscription, one final snapshot, or rejected. */
export const attachModeOf = (phase: LifecyclePhase): LifecycleAttachMode => lifecycleOf(phase).attach;

/** The phase a persisted row restores into: a persisted running row is starting until its runtime is rebuilt. */
export const phaseFromPersistedState = (state: LifecycleState): LifecyclePhase => (state === "running" ? "starting" : "exited");

/** Pure transition; an event illegal in the current phase returns the phase unchanged (no side effects). */
export const transitionLifecycle = (phase: LifecyclePhase, event: LifecycleEvent): LifecyclePhase => {
  switch (event.type) {
    case "runtimeStarted":
      // starting -> running; running is idempotent; an exited/exitPending/removing record never starts again.
      return phase === "starting" ? "running" : phase;
    case "hookExit":
      // A real SessionEnd while the runtime may still be open enters the exit grace; already-exited/removing stay put.
      return phase === "starting" || phase === "running" ? "exitPending" : phase;
    case "finalizeExit":
      // The one exit path: runtime cleaned up; any non-exited phase becomes exited (exited is idempotent).
      return phase === "exited" ? phase : "exited";
    case "restart":
      // Only an exited/exitPending (outward exited) record restarts; a live/removing one is unchanged.
      return phase === "exited" || phase === "exitPending" || phase === "starting" ? "starting" : phase;
    case "remove":
      // Delete/close cleanup: every phase except removing enters removing.
      return phase === "removing" ? phase : "removing";
  }
};
