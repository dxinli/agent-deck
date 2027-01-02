// @module-tag user-visible
import { describe, expect, it } from "vitest";
import { CLI_HOOK_EVENT_KINDS, type CliHookEventKind } from "../../src/cli/adapter.ts";
import type { TuiHookEvent } from "../../src/tui-hooks/events.ts";
import { expireCard, hookIdleAtPrompt, hookIdleFallback, hookSettleIdle, hookTurnPhase, hookTurnRunning, initialHookState, reduce, type HookLiveState } from "../../src/tui-hooks/state.ts";

// The hook→state reducer (GH-7 plan §2.3): pure, idempotent, out-of-order safe. It derives the runtime base state
// (`running` / `needs_input` / `idle`) plus one display-only permission card; `attached` is never part of it. It does
// not publish `exited` itself (the manager's one exit path does) but reports a real SessionEnd as an effect.

const now = 1_000;
const newId = () => "card-1";
const ctx = { now, newId };
const ev = (kind: TuiHookEvent["kind"], extra: Partial<TuiHookEvent> = {}): TuiHookEvent => ({ kind, promptId: "p1", ...extra });
const run = (prev: HookLiveState, e: TuiHookEvent) => reduce(prev, e, ctx);
const start = (extra: Partial<TuiHookEvent> = {}) => run(initialHookState(), ev("SessionStart", { source: "startup", ...extra }));

describe("SessionStart", () => {
  it("enters idle at the prompt, adopts the hook's session and transcript, and clears a stale card", () => {
    const prev: HookLiveState = { live: "needs_input", card: { cardId: "old", tool: "Bash", summary: "Bash: x" } };
    const { next, effect } = run(prev, ev("SessionStart", { source: "startup", sessionId: "s-new", transcriptPath: "/t.jsonl" }));
    expect(next.live).toBe("idle");
    expect(next.activity).toBe("started");
    expect(next.card).toBeUndefined();
    expect(effect.adopt).toEqual({ cliSessionId: "s-new", transcriptPath: "/t.jsonl" });
    expect(effect.resolveCard).toEqual({ cardId: "old", decision: "timeout" });
  });

  it("a /clear start resets the title and the transcript, and leaves the session idle at its prompt", () => {
    const { next, effect } = run(initialHookState(), ev("SessionStart", { source: "clear", sessionId: "s2", transcriptPath: "/t2.jsonl", cwd: "/repo/slug" }));
    expect(next.live).toBe("idle");
    expect(next.activity).toBe("cleared");
    expect(effect.adopt).toEqual({ cliSessionId: "s2", transcriptPath: "/t2.jsonl" });
    expect(effect.titleReset).toBe("slug");
    expect(effect.transcriptChanged).toBe(true);
  });
});

describe("turn events", () => {
  it("UserPromptSubmit runs the turn and closes an open card as timeout", () => {
    const prev: HookLiveState = { live: "needs_input", card: { cardId: "c", tool: "Bash", summary: "Bash: x" } };
    const { next, effect } = run(prev, ev("UserPromptSubmit"));
    expect(next.live).toBe("running");
    expect(next.activity).toBe("prompt");
    expect(next.card).toBeUndefined();
    expect(effect.resolveCard).toEqual({ cardId: "c", decision: "timeout" });
  });

  it("PreToolUse shows the tool's summary; a late one for a stopped prompt is ignored", () => {
    const { next } = run(initialHookState(), ev("PreToolUse", { toolName: "Bash", summary: "Bash: echo hi" }));
    expect(next.live).toBe("running");
    expect(next.activity).toBe("Bash: echo hi");

    const stopped = run(initialHookState(), ev("Stop", { promptId: "p1" })).next;
    const late = run(stopped, ev("PreToolUse", { promptId: "p1", toolName: "Bash", summary: "late" }));
    expect(late.next).toBe(stopped);
  });

  it("PreToolUse arriving after PermissionRequest keeps needs_input (the TUI dialog is still open)", () => {
    // A2 on the real CLI: the async PreToolUse command hook can land after the PermissionRequest HTTP hook.
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x" })).next;
    const pre = run(open, ev("PreToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(pre.next).toBe(open);
    expect(pre.next.live).toBe("needs_input");
    // The tool running ends the wait.
    const done = run(pre.next, ev("PostToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(done.next.live).toBe("running");
    expect(done.effect.resolveCard?.decision).toBe("allow");
  });
});

describe("PermissionRequest and the card", () => {
  it("opens one display-only card and needs_input; a second request closes the first as timeout", () => {
    const first = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x", toolInput: { command: "touch /tmp/x" } }));
    expect(first.next.live).toBe("needs_input");
    expect(first.next.card).toMatchObject({ cardId: "card-1", tool: "Bash", summary: "Bash: touch /tmp/x", requestedAt: now, input: { command: "touch /tmp/x" } });
    expect(first.effect.openCard).toEqual(first.next.card);

    const second = run(first.next, ev("PermissionRequest", { toolName: "Read", summary: "Read: /x" }));
    expect(second.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(second.next.card!.tool).toBe("Read");
  });

  it("PostToolUse allows the open card (the tool ran) and returns to running; PostToolUseFailure does too", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const done = run(open, ev("PostToolUse", { toolName: "Bash", summary: "Bash: x" }));
    expect(done.next.live).toBe("running");
    expect(done.next.card).toBeUndefined();
    expect(done.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
    expect(done.next.activity).toBe("Bash: x done");

    const failed = run(open, ev("PostToolUseFailure", { toolName: "Bash", summary: "Bash: x" }));
    expect(failed.next.live).toBe("running");
    expect(failed.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
    expect(failed.next.activity).toBe("Bash: x failed");
  });

  it("PermissionDenied resolves the open card as deny and returns to running (A6)", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: rm -rf /tmp/x" })).next;
    const denied = run(open, ev("PermissionDenied", { toolName: "Bash", summary: "Bash: rm -rf /tmp/x" }));
    expect(denied.next.live).toBe("running");
    expect(denied.next.card).toBeUndefined();
    expect(denied.effect.resolveCard).toEqual({ cardId: "card-1", decision: "deny" });
    expect(denied.next.activity).toBe("Bash: rm -rf /tmp/x denied");
    // PostToolUseFailure is never a denial.
    expect(run(open, ev("PostToolUseFailure", { toolName: "Bash", summary: "Bash: rm -rf /tmp/x" })).effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
  });

  it("a PostToolUse of another tool (or another call of the same tool) leaves the open card alone", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: touch /tmp/x" })).next;
    const other = run(open, ev("PostToolUse", { toolName: "Read", summary: "Read: /repo/a.ts" }));
    expect(other.next).toBe(open);
    expect(other.effect.resolveCard).toBeUndefined();
    // A parallel Bash call with a different input is not the card's call either.
    const parallel = run(open, ev("PostToolUse", { toolName: "Bash", summary: "Bash: echo other" }));
    expect(parallel.next).toBe(open);
    // The card's own call still resolves it.
    const mine = run(open, ev("PostToolUse", { toolName: "Bash", summary: "Bash: touch /tmp/x" }));
    expect(mine.effect.resolveCard).toEqual({ cardId: "card-1", decision: "allow" });
  });

  it("the 5 s TTL closes the card as timeout but keeps needs_input (the TUI dialog may still be open)", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const expired = expireCard(open);
    expect(expired.next.card).toBeUndefined();
    expect(expired.next.live).toBe("needs_input");
    expect(expired.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(expireCard(expired.next).effect.resolveCard).toBeUndefined();
  });
});

describe("Notification", () => {
  it("idle_prompt makes a session that never ran a turn idle (the fresh pane at its prompt)", () => {
    const started = run(initialHookState(), ev("SessionStart", { source: "startup" }));
    expect(started.next.live).toBe("idle");
    const { next, effect } = run(started.next, ev("Notification", { notificationType: "idle_prompt" }));
    expect(next.live).toBe("idle");
    expect(next.activity).toBeUndefined();
  });

  it("another notification type changes nothing, and a running turn stays running", () => {
    const running = run(run(initialHookState(), ev("UserPromptSubmit")).next, ev("Notification", { notificationType: "permission_prompt" }));
    expect(running.next.live).toBe("running");
  });
});

describe("Stop, SubagentStop and SessionEnd", () => {
  it("Stop is idle, clears activity and remembers the prompt for the late-hook guard", () => {
    const prev = run(initialHookState(), ev("PreToolUse", { summary: "Bash: x" })).next;
    const { next, effect } = run(prev, ev("Stop", { promptId: "p9" }));
    expect(next.live).toBe("idle");
    expect(next.activity).toBeUndefined();
    expect(next.stoppedPromptId).toBe("p9");
  });

  it("SubagentStop is idle with the subagent activity", () => {
    const { next } = run(initialHookState(), ev("SubagentStop"));
    expect(next.live).toBe("idle");
    expect(next.activity).toBe("subagent done");
  });

  it("SessionEnd reason clear/resume does not exit or change the state; a missing/unknown reason is not an exit either", () => {
    const prev = run(initialHookState(), ev("PreToolUse", { summary: "Bash: x" })).next;
    for (const reason of ["clear", "resume", undefined, "future"]) {
      const r = run(prev, ev("SessionEnd", { reason }));
      expect(r.next).toBe(prev);
    }
  });

  it("a real SessionEnd exits and closes a needs_input card as timeout", () => {
    const prev = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    const { next, effect } = run(prev, ev("SessionEnd", { reason: "other" }));
    expect(effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
    expect(next.card).toBeUndefined();
    expect(next.live).toBe("needs_input"); // the manager publishes exited; the reducer does not invent the base state
  });

  it("is idempotent: a repeated Stop or PermissionRequest is the same state and no change", () => {
    const stop = run(initialHookState(), ev("Stop", { promptId: "p1" }));
    const again = run(stop.next, ev("Stop", { promptId: "p1" }));
    expect(again.next).toBe(stop.next);

    const card = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" }));
    // A repeat with a fresh generated id is a new request; the one-card rule closes the old one explicitly.
    const repeat = run(card.next, ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" }));
    expect(repeat.effect.resolveCard).toEqual({ cardId: "card-1", decision: "timeout" });
  });
});

it("never carries an attached state (the overlay lives outside the reducer)", () => {
  const { next } = start();
  expect("attached" in next).toBe(false);
});

// The mapping table locks what every Hook Event kind does to a running parent turn (live/turn/card/activity/effect).
// Non-Claude kinds are no-ops in this reducer; the kind list is checked for completeness below.
type MappingRow = {
  live: HookLiveState["live"];
  turn: boolean;
  card: boolean;
  activity: string | undefined;
  exited: boolean;
};
const eventFor = (kind: CliHookEventKind): TuiHookEvent => {
  if (kind === "Notification") return ev("Notification", { notificationType: "idle_prompt" });
  if (kind === "SessionEnd") return ev("SessionEnd", { reason: "other" });
  if (kind === "SessionStart") return ev("SessionStart", { source: "startup" });
  return ev(kind, { toolName: "Bash", summary: "Bash: x", toolInput: { command: "x" } });
};
const running = () => run(initialHookState(), ev("UserPromptSubmit")).next;
const MAPPING_TABLE: Record<CliHookEventKind, MappingRow> = {
  SessionStart: { live: "running", turn: true, card: false, activity: "started", exited: false },
  UserPromptSubmit: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  PreToolUse: { live: "running", turn: true, card: false, activity: "Bash: x", exited: false },
  PermissionRequest: { live: "needs_input", turn: true, card: true, activity: "Bash needs input", exited: false },
  PermissionDenied: { live: "running", turn: true, card: false, activity: "Bash: x denied", exited: false },
  PostToolUse: { live: "running", turn: true, card: false, activity: "Bash: x done", exited: false },
  PostToolUseFailure: { live: "running", turn: true, card: false, activity: "Bash: x failed", exited: false },
  Stop: { live: "idle", turn: false, card: false, activity: undefined, exited: false },
  SubagentStop: { live: "running", turn: true, card: false, activity: "subagent done", exited: false },
  SessionEnd: { live: "running", turn: true, card: false, activity: "prompt", exited: true },
  Notification: { live: "idle", turn: false, card: false, activity: undefined, exited: false },
  Interrupt: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  SubagentStart: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  PreCompact: { live: "running", turn: true, card: false, activity: "compacting", exited: false },
  PostCompact: { live: "idle", turn: false, card: false, activity: "compacted", exited: false },
  UiPromptStart: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  UiPromptEnd: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  ContextUsage: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  TitleChanged: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  SessionTree: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
  AttachFailed: { live: "running", turn: true, card: false, activity: "prompt", exited: false },
};

describe("Hook Event mapping table", () => {
  it("covers every CLI Hook Event kind", () => {
    expect(Object.keys(MAPPING_TABLE).sort()).toEqual([...CLI_HOOK_EVENT_KINDS].sort());
  });

  it.each(Object.entries(MAPPING_TABLE) as [CliHookEventKind, MappingRow][])("%s from a running turn maps consistently", (kind, expected) => {
    const prev = running();
    expect(prev.live).toBe("running");
    expect(prev.turn).toBe(true);
    const { next, effect } = run(prev, eventFor(kind));
    expect(next.live).toBe(expected.live);
    expect(Boolean(next.turn)).toBe(expected.turn);
    expect(Boolean(next.card)).toBe(expected.card);
    expect(next.activity).toBe(expected.activity);
    expect(Boolean(effect.exited)).toBe(expected.exited);
  });
});

// The live/turn/card invariant: a session is idle at its prompt only when no parent turn is open and no card is shown;
// a card exists only in needs_input. Every Hook Event sequence from the initial state must keep it.
const expectInvariant = (s: HookLiveState) => {
  expect(s.card === undefined || s.live === "needs_input", `card requires needs_input: ${JSON.stringify({ live: s.live, turn: s.turn, card: !!s.card })}`).toBe(true);
  expect(s.live === "idle", `idle iff no turn and no card: ${JSON.stringify({ live: s.live, turn: s.turn, card: !!s.card })}`).toBe(!s.turn && s.card === undefined);
};

describe("derived idle settlement predicates", () => {
  it("classifies running/idle turns from the shared live/turn/card predicate and settles idle consistently", () => {
    const idle = initialHookState();
    expect(hookTurnPhase(idle)).toBe("at_prompt");
    expect(hookIdleAtPrompt(idle)).toBe(true);
    expect(hookTurnRunning(idle)).toBe(false);
    expect(hookIdleFallback(idle)).toBe(false);

    const running = run(idle, ev("UserPromptSubmit", { promptId: "p7" })).next;
    expect(hookTurnPhase(running)).toBe("turn_running");
    expect(hookIdleAtPrompt(running)).toBe(false);
    expect(hookTurnRunning(running)).toBe(true);
    expect(hookIdleFallback(running)).toBe(false);
    const settled = hookSettleIdle(running, true);
    expect(settled).toMatchObject({ live: "idle", turn: false, activity: undefined, stoppedPromptId: "p7" });
    expect(hookIdleAtPrompt(settled)).toBe(true);

    const card = run(idle, ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" })).next;
    expect(hookTurnPhase(card)).toBe("other");
    expect(hookIdleAtPrompt(card)).toBe(false);
    expect(hookTurnRunning(card)).toBe(false);
    expect(hookIdleFallback(card)).toBe(false);

    const fallback: HookLiveState = { live: "running", turn: false, activity: "started" };
    expect(hookTurnPhase(fallback)).toBe("idle_fallback");
    expect(hookIdleFallback(fallback)).toBe(true);
    expect(hookTurnRunning(fallback)).toBe(false);
    expect(hookSettleIdle(fallback)).toMatchObject({ live: "idle", turn: false, activity: undefined });
    expect(hookSettleIdle(fallback).stoppedPromptId).toBeUndefined();
  });
});

describe("live/turn/card invariant", { tags: ["regression"] }, () => {
  it("holds after every pair of Hook Events (a subagent stop cannot make an active turn look idle)", () => {
    const events = CLI_HOOK_EVENT_KINDS.map(eventFor);
    for (const first of events) {
      for (const second of events) {
        let state = initialHookState();
        expectInvariant(state);
        for (const event of [first, second]) {
          state = run(state, event).next;
          expectInvariant(state);
        }
      }
    }
  });

  it("manual /compact reports compacting then settles back to idle, and never delivers prompts mid-compaction", () => {
    const idle = initialHookState();
    const pre = run(idle, ev("PreCompact"));
    expect(pre.next).toMatchObject({ live: "running", turn: true, activity: "compacting" });
    expect(hookIdleAtPrompt(pre.next)).toBe(false);
    const post = run(pre.next, ev("PostCompact"));
    expect(post.next).toMatchObject({ live: "idle", turn: false, activity: "compacted" });
    expect(hookIdleAtPrompt(post.next)).toBe(true);
  });

  it("SubagentStop during a parent turn keeps running with the subagent activity; at rest it clears the turn flag", () => {
    const active = run(initialHookState(), ev("UserPromptSubmit"));
    const after = run(active.next, ev("SubagentStop"));
    expect(after.next).toMatchObject({ live: "running", turn: true, activity: "subagent done" });
    expect(after.next.card).toBeUndefined();

    const idle = run(initialHookState(), ev("SubagentStop"));
    expect(idle.next).toMatchObject({ live: "idle", turn: false, activity: "subagent done" });
  });

  it("idle_prompt while a permission card is open keeps needs_input and the card", () => {
    const open = run(initialHookState(), ev("PermissionRequest", { toolName: "Bash", summary: "Bash: x" }));
    expect(open.next.live).toBe("needs_input");
    const r = run(open.next, ev("Notification", { notificationType: "idle_prompt" }));
    expect(r.next).toMatchObject({ live: "needs_input", turn: true });
    expect(r.next.card).toEqual(open.next.card);
  });
});
