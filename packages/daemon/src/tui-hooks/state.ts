// The hook→state reducer (GH-7 plan §2.3): pure, idempotent and out-of-order safe. It derives the runtime base state
// (`running` / `needs_input` / `idle`) and at most one display-only permission card. It never holds `attached` (that is the
// manager's overlay) and never publishes `exited` itself: a real SessionEnd is reported as an effect for the manager's one
// exit path, so `SessionEnd reason=clear|resume` cannot exit the pane.
import type { PermissionCard } from "@agent-deck/protocol";
import type { CliHookEffect, CliHookLive, CliHookReduceContext, CliHookReduceResult, CliHookState } from "../cli/adapter.ts";
import { closeOpenCard, cwdBasename, hookResult, initialHookState, sameHookState } from "../cli/hook-core.ts";
import { isExitReason, type TuiHookEvent } from "./events.ts";

export type HookLive = CliHookLive;
export type HookLiveState = CliHookState;
export type HookEffect = CliHookEffect;
export type ReduceResult = CliHookReduceResult;
export type ReduceContext = CliHookReduceContext;

export { initialHookState };

// The live/turn/card invariant (ADR-0051 §2): every state this reducer produces has `live === "idle"` iff no parent
// turn is open and no permission card is displayed, and a card only exists with `live === "needs_input"`. The two
// helpers below are the single derived predicate the manager's prompt gate and idle settlement read, so they can never
// draw opposite conclusions from different fields (the old SubagentStop bug left live idle with turn true).

/** Whether a parent Turn is unsettled: the turn flag is set or a permission card is open. */
export const hookTurnActive = (s: HookLiveState): boolean => s.turn === true || s.card !== undefined;

/** The derived turn phase shared by prompt gating and idle settlement. */
export type HookTurnPhase = "at_prompt" | "idle_fallback" | "turn_running" | "other";

/** The single derived predicate the manager's prompt gate (`at_prompt`) and both idle settlements (`idle_fallback`,
 *  `turn_running`) read, so they can never draw opposite conclusions from different fields. */
export const hookTurnPhase = (s: HookLiveState): HookTurnPhase =>
  s.live === "idle" && !hookTurnActive(s) ? "at_prompt" : s.live === "running" ? (hookTurnActive(s) ? "turn_running" : "idle_fallback") : "other";

/** Whether the Session is idle at its prompt (derived from `hookTurnPhase`). */
export const hookIdleAtPrompt = (s: HookLiveState): boolean => hookTurnPhase(s) === "at_prompt";

/** Whether a CLI-turn is in flight (derived from `hookTurnPhase`): the CLI's own idle status may settle it. */
export const hookTurnRunning = (s: HookLiveState): boolean => hookTurnPhase(s) === "turn_running";

/** Whether a running pane never established a turn (derived from `hookTurnPhase`): the idle timer may drop it to idle at its prompt. */
export const hookIdleFallback = (s: HookLiveState): boolean => hookTurnPhase(s) === "idle_fallback";

/** The settled idle state of a finished or abandoned turn, keeping the stopped prompt guard when requested. */
export const hookSettleIdle = (s: HookLiveState, rememberPrompt = false): HookLiveState => ({
  ...s,
  live: "idle",
  turn: false,
  activity: undefined,
  ...(rememberPrompt && s.promptId !== undefined ? { stoppedPromptId: s.promptId } : {}),
});

/** A live state after the event, with its open card closed as `decision` first. */
const transition = (prev: HookLiveState, decision: "allow" | "deny" | "timeout", patch: Omit<CliHookState, "card">, effect: CliHookEffect = {}): ReduceResult => {
  const { state, resolved } = closeOpenCard(prev, decision);
  return hookResult({ ...state, ...patch }, resolved, effect);
};

/** Reduce one accepted hook event. `{ next: prev}` is a no-op (a late or idempotent event). */
export function reduce(prev: HookLiveState, ev: TuiHookEvent, ctx: ReduceContext): ReduceResult {
  switch (ev.kind) {
    case "SessionStart": {
      const cleared = ev.source === "clear";
      // A started/resumed CLI sits at its prompt: idle, not running (only a turn is running). SessionStart is an async
      // command hook and may arrive after a turn began, so it must not hide one: `turn` keeps running then.
      const live: HookLive = prev.turn ? "running" : "idle";
      const effect: CliHookEffect = {};
      if (ev.sessionId) effect.adopt = { cliSessionId: ev.sessionId, ...(ev.transcriptPath !== undefined && { transcriptPath: ev.transcriptPath }) };
      if (cleared) {
        const title = cwdBasename(ev.cwd);
        if (title) effect.titleReset = title;
        effect.transcriptChanged = true;
      }
      const res = transition(prev, "timeout", { live, activity: cleared ? "cleared" : "started" }, effect);
      return { ...res};
    }

    case "UserPromptSubmit": {
      const res = transition(prev, "timeout", { live: "running", turn: true, activity: "prompt", ...(ev.promptId !== undefined && { promptId: ev.promptId }) });
      return { ...res};
    }

    case "PreToolUse": {
      // The async command hook can arrive after Stop (R5): a tool of the stopped prompt is stale, not a new turn.
      if (ev.promptId !== undefined && prev.stoppedPromptId !== undefined && ev.promptId === prev.stoppedPromptId) return { next: prev, effect: {} };
      // Observed on the real CLI (A2): PreToolUse can arrive AFTER PermissionRequest while the TUI's dialog is still
      // open. The dialog owns the answer, so the base state stays needs_input (the card and its TTL do not change).
      if (prev.card) return { next: prev, effect: {} };
      const next: HookLiveState = { ...prev, live: "running", turn: true, activity: ev.summary ?? ev.toolName ?? "tool" };
      return { next, effect: {} };
    }

    case "PermissionRequest": {
      const { state, resolved } = closeOpenCard(prev, "timeout");
      const card: PermissionCard = {
        cardId: ctx.newId(),
        tool: ev.toolName ?? "tool",
        summary: ev.summary ?? ev.toolName ?? "tool",
        requestedAt: ctx.now,
        ...(ev.toolInput !== undefined && { input: ev.toolInput }),
      };
      const activity = ev.toolName ? `${ev.toolName} needs input` : "needs input";
      return hookResult({ ...state, live: "needs_input", turn: true, activity, card }, resolved, { openCard: card });
    }

    case "PermissionDenied": {
      // The CLI's own answer: the tool was denied (the TUI dialog or a rule). It resolves the display-only card as
      // `deny` and returns the sidebar to running. PostToolUseFailure is a tool run that failed, never a denial: it is
      // deliberately not mapped here. If an older CLI never emits PermissionDenied, the card TTL closes it as `timeout`.
      const res = transition(prev, "deny", { live: "running", turn: true, activity: `${ev.summary ?? ev.toolName ?? "tool"} denied` });
      return { ...res};
    }

    case "PostToolUse":
    case "PostToolUseFailure": {
      // A background/subagent PostToolUse for another tool must not close this session's card. The hook summary is built
      // from the same tool input as the card, so a differing summary is a different call (parallel calls of one tool).
      const card = prev.card;
      if (card && ev.toolName !== undefined && (card.tool !== ev.toolName || (ev.summary !== undefined && card.summary !== ev.summary))) return { next: prev, effect: {} };
      const activity = `${ev.summary ?? ev.toolName ?? "tool"} ${ev.kind === "PostToolUse" ? "done" : "failed"}`;
      const res = transition(prev, "allow", { live: "running", turn: true, activity });
      return { ...res};
    }

    case "Stop": {
      const res = transition(prev, "timeout", { live: "idle", turn: false, activity: undefined, ...(ev.promptId !== undefined && { stoppedPromptId: ev.promptId }) });
      // A Stop from an already idle pane changes no display, but it still records the stopped prompt (the late-hook guard).
      const same = sameHookState(prev, res.next) && !res.effect.resolveCard && (ev.promptId === undefined || ev.promptId === prev.stoppedPromptId);
      return { ...res, next: same ? prev : res.next };
    }

    case "SubagentStop": {
      // A subagent finishing does not end the parent turn: while a turn or card is open the session's live state stays
      // running/needs_input (only the activity summary updates); it never becomes idle while `turn` is still set.
      if (hookTurnActive(prev)) {
        if (prev.live !== "running") return { next: prev, effect: {} };
        return { next: { ...prev, activity: "subagent done" }, effect: {} };
      }
      // At rest (no parent turn): idle with the turn flag cleared, so prompt gating and idle settlement agree.
      return { next: { ...prev, live: "idle", turn: false, activity: "subagent done" }, effect: {} };
    }

    case "Notification": {
      // `idle_prompt`: the CLI finished and waits for the user's next input. It is the only signal a TUI session that never
      // ran a turn has of its own idleness (Stop only comes after a turn), and the reason a fresh session used to spin.
      if (ev.notificationType !== "idle_prompt") return { next: prev, effect: {} };
      // An open permission card means the CLI is waiting on the dialog, not idle at its prompt: never drop needs_input
      // while a card remains (the card/live invariant).
      if (prev.card) return { next: prev, effect: {} };
      if (prev.live === "idle" && prev.activity === undefined) return { next: prev, effect: {} };
      return { next: { ...prev, live: "idle", turn: false, activity: undefined }, effect: {} };
    }

    case "PreCompact":
      // Compaction reports running while active and settles cleanly back to idle at PostCompact (live/turn invariant).
      return transition(prev, "timeout", { live: "running", turn: true, activity: "compacting" });

    case "PostCompact":
      return transition(prev, "timeout", { live: "idle", turn: false, activity: "compacted" });

    case "SessionEnd": {
      if (!isExitReason(ev.reason)) return { next: prev, effect: {} };
      const { state, resolved } = closeOpenCard(prev, "timeout");
      return hookResult(state, resolved, { exited: true });
    }

    default:
      // Kinds outside Claude's hook set (Interrupt, SubagentStart) are not Claude events.
      return { next: prev, effect: {} };
  }
}

/** The 5 s card TTL (matches the CLI's PermissionRequest HTTP timeout): close the card as timeout, keep needs_input. */
export function expireCard(prev: HookLiveState): ReduceResult {
  const { state, resolved } = closeOpenCard(prev, "timeout");
  return hookResult(state, resolved);
}
