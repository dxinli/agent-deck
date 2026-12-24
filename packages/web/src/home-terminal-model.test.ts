// @module-tag user-visible
// @module-tag regression
// @module-tag contract

import { describe, expect, it } from "vitest";
import type { MachineInfoResult, SideInfo, TerminalInfo } from "@agent-deck/protocol";
import {
  activeHomeTerminal,
  canCreateHomeTerminal,
  createHomeTerminalState,
  findHomeTerminal,
  homeGroupTerminals,
  homeTerminalAttachments,
  homeTerminalAvailability,
  homeTerminalEmptyState,
  homeTerminalRetryPlan,
  homeTerminalTabTitle,
  homeTerminalUnavailableReason,
  isRetryableHomeTerminalError,
  reduceHomeTerminal,
  sidePresence,
  type HomeTerminalGroupState,
  type HomeTerminalSidePresence,
} from "./home-terminal-model.ts";

const info = (over: Partial<MachineInfoResult> = {}): MachineInfoResult => ({
  side: "local",
  platform: "linux",
  home: "/home/tester",
  roots: [],
  wholeMachine: true,
  homeUsable: true,
  terminalUsable: true,
  syntheticRoots: false,
  ...over,
});

const terminal = (id: string, title = `Terminal ${id}`): TerminalInfo => ({ id, title });

const initial = (
  over: Partial<MachineInfoResult> = {},
  sideState: HomeTerminalSidePresence = "ready",
): HomeTerminalGroupState => createHomeTerminalState("local", info(over), sideState);

const open = (state: HomeTerminalGroupState, viewer: string, active = true) =>
  reduceHomeTerminal(state, { type: "viewer-opened", viewer, active });

const attachedState = (viewers: readonly string[] = ["v1"], terminals: readonly TerminalInfo[] = [terminal("t1")]) => {
  let state = initial();
  for (const viewer of viewers) state = open(state, viewer).state;
  state = reduceHomeTerminal(state, { type: "listed", terminals: [...terminals] }).state;
  for (const viewer of viewers) {
    state = reduceHomeTerminal(state, { type: "attached", viewer, terminalId: terminals[0]!.id }).state;
  }
  return state;
};

describe("HOME availability, reasons, Side presence and retry eligibility", () => {
  it("maps a usable HOME and every unavailable reason", () => {
    expect(homeTerminalAvailability(info())).toEqual({ usable: true, home: "/home/tester" });
    expect(homeTerminalUnavailableReason(info())).toBeUndefined();

    expect(homeTerminalAvailability(info({ terminalUsable: false, home: undefined, reason: "no_home" }))).toEqual({
      usable: false,
      reason: "no_home",
    });
    expect(
      homeTerminalAvailability(
        info({
          wholeMachine: false,
          roots: ["/srv"],
          home: "/home/tester",
          terminalUsable: false,
          reason: "home_outside_roots",
        }),
      ),
    ).toEqual({ usable: false, reason: "home_outside_roots" });
    expect(
      homeTerminalAvailability(
        info({ platform: "win32", home: undefined, terminalUsable: false, reason: "windows_unsupported" }),
      ),
    ).toEqual({ usable: false, reason: "windows_unsupported" });
    expect(
      homeTerminalAvailability(
        info({
          wholeMachine: false,
          roots: ["/srv"],
          home: "/home/tester",
          terminalUsable: false,
          reason: undefined,
        }),
      ),
    ).toEqual({ usable: false, reason: "home_outside_roots" });
    expect(
      homeTerminalAvailability(
        info({
          wholeMachine: false,
          roots: ["/srv/home"],
          home: "/srv/home",
          terminalUsable: false,
          reason: undefined,
        }),
      ),
    ).toEqual({ usable: false, reason: "read_only" });
    expect(homeTerminalUnavailableReason(info({ terminalUsable: false, reason: "no_home", home: undefined }))).toBe(
      "no_home",
    );
  });

  it("treats only a missing Side as removed and retains temporary Side states", () => {
    expect(sidePresence(undefined)).toBe("removed");
    for (const state of ["off", "starting", "reconnecting", "error", "ready"] as const) {
      expect(sidePresence({ state } as Pick<SideInfo, "state">)).toBe(state);
    }
  });

  it("classifies transient terminal errors as retryable, case-insensitively", () => {
    for (const code of [
      "spawn_failed",
      "SPAWN_FAILED",
      "unknown_terminal",
      "connection_lost",
      "disconnected",
      "timeout",
      "busy",
      "fs_error",
      "side_unavailable",
      "not_ready",
    ]) {
      expect(isRetryableHomeTerminalError(code)).toBe(true);
    }
    for (const code of ["", "bad_request", "no_home", "home_outside_roots", "windows_unsupported", "not_found"]) {
      expect(isRetryableHomeTerminalError(code)).toBe(false);
    }
  });
});

describe("idle/loading/attached/error/exited lifecycle", () => {
  it("starts idle, lists once on active open, and does not duplicate a pending list", () => {
    const state = initial();
    expect(state).toMatchObject({ side: "local", sideState: "ready", listed: false, creating: false, removed: false });
    expect(homeTerminalEmptyState(state)).toBe("empty");

    const first = open(state, "v1");
    expect(first.state.viewers.v1).toMatchObject({ active: true, phase: "loading", pending: "list" });
    expect(first.effects).toEqual([{ type: "list" }]);
    expect(homeTerminalEmptyState(first.state, "v1")).toBe("loading");

    const second = open(first.state, "v2");
    expect(second.effects).toEqual([]);
    expect(second.state.viewers.v2).toMatchObject({ active: true, phase: "loading", pending: "list" });

    const duplicateList = reduceHomeTerminal(second.state, { type: "list-requested", viewer: "v1" });
    expect(duplicateList.effects).toEqual([]);
    expect(duplicateList.state.viewers.v1).toMatchObject({ phase: "loading", pending: "list" });
  });

  it("creates only the first shell for an empty listed group, then attaches every active viewer", () => {
    let state = initial();
    state = open(state, "v1").state;
    state = open(state, "v2").state;

    const listed = reduceHomeTerminal(state, { type: "listed", terminals: [] });
    expect(listed.effects).toEqual([{ type: "create", viewerId: "v1" }]);
    expect(listed.state.creating).toBe(true);
    expect(listed.state.hadTerminal).toBe(false);
    expect(listed.state.viewers.v1).toMatchObject({ phase: "loading", pending: "create" });
    expect(listed.state.viewers.v2).toMatchObject({ phase: "idle", pending: undefined });

    const created = reduceHomeTerminal(listed.state, {
      type: "created",
      viewer: "v1",
      terminal: terminal("t1"),
    });
    expect(created.state.creating).toBe(false);
    expect(created.state.hadTerminal).toBe(true);
    expect(created.state.terminals).toEqual([terminal("t1")]);
    expect(created.effects).toEqual([
      { type: "attach", viewerId: "v1", terminalId: "t1" },
      { type: "attach", viewerId: "v2", terminalId: "t1" },
    ]);
    expect(created.state.attachments).toEqual({ t1: ["v1", "v2"] });
    expect(created.state.viewers.v1).toMatchObject({ phase: "loading", pending: "attach", activeTerminalId: "t1" });
    expect(created.state.viewers.v2).toMatchObject({ phase: "loading", pending: "attach", activeTerminalId: "t1" });

    let attached = reduceHomeTerminal(created.state, { type: "attached", viewer: "v1", terminalId: "t1" }).state;
    attached = reduceHomeTerminal(attached, { type: "attached", viewer: "v2", terminalId: "t1" }).state;
    expect(attached.viewers.v1).toMatchObject({ phase: "attached", pending: undefined });
    expect(attached.viewers.v2).toMatchObject({ phase: "attached", pending: undefined });
    expect(homeTerminalEmptyState(attached, "v1")).toBe("terminal");
    expect(homeTerminalAttachments(attached, "t1")).toEqual(["v1", "v2"]);
  });

  it("attaches an existing listed shell, and repeated active opens do not duplicate attach", () => {
    let state = initial();
    const opened = open(state, "v1");
    state = reduceHomeTerminal(opened.state, { type: "listed", terminals: [terminal("t1")] }).state;
    expect(state.viewers.v1).toMatchObject({ phase: "loading", pending: "attach", activeTerminalId: "t1" });
    expect(state.attachments).toEqual({ t1: ["v1"] });

    state = reduceHomeTerminal(state, { type: "attached", viewer: "v1", terminalId: "t1" }).state;
    const again = open(state, "v1");
    expect(again.effects).toEqual([]);
    expect(again.state.viewers.v1.phase).toBe("attached");

    const secondViewer = open(state, "v2");
    expect(secondViewer.effects).toEqual([{ type: "attach", viewerId: "v2", terminalId: "t1" }]);
    expect(secondViewer.state.viewers.v2).toMatchObject({ phase: "loading", pending: "attach" });
  });

  it("preserves an inactive viewer's activity when list is explicitly requested", () => {
    let state = open(initial(), "v1", false).state;
    expect(state.viewers.v1.active).toBe(false);
    const listed = reduceHomeTerminal(state, { type: "list-requested", viewer: "v1" });
    expect(listed.state.viewers.v1.active).toBe(false);
    expect(listed.effects).toEqual([{ type: "list", viewerId: "v1" }]);
  });

  it("records spawn/connection/unknown-terminal failures and exposes retry actions", () => {
    const spawnBase = reduceHomeTerminal(open(initial(), "v1").state, { type: "listed", terminals: [] }).state;
    const spawnFailed = reduceHomeTerminal(spawnBase, {
      type: "failed",
      viewer: "v1",
      error: "SPAWN_FAILED",
    });
    expect(spawnFailed.state.creating).toBe(false);
    expect(spawnFailed.state.viewers.v1).toMatchObject({ phase: "error", error: "SPAWN_FAILED", pending: undefined });
    expect(homeTerminalEmptyState(spawnFailed.state, "v1")).toBe("error");
    expect(homeTerminalRetryPlan(spawnFailed.state, "v1")).toEqual({ allowed: true, action: "create" });

    const connected = attachedState(["v1"]);
    const connectionLost = reduceHomeTerminal(connected, {
      type: "failed",
      viewer: "v1",
      error: "connection_lost",
    });
    expect(connectionLost.state.viewers.v1).toMatchObject({
      phase: "error",
      error: "connection_lost",
      activeTerminalId: "t1",
    });
    expect(homeTerminalRetryPlan(connectionLost.state, "v1")).toEqual({ allowed: true, action: "attach" });

    const detached = reduceHomeTerminal(connected, { type: "detach-requested", viewer: "v1" }).state;
    const lostWithoutSelection = reduceHomeTerminal(detached, {
      type: "failed",
      viewer: "v1",
      error: "timeout",
    });
    expect(homeTerminalRetryPlan(lostWithoutSelection.state, "v1")).toEqual({ allowed: true, action: "list" });

    const nonRetryable = reduceHomeTerminal(connected, {
      type: "failed",
      viewer: "v1",
      error: "bad_request",
    });
    expect(homeTerminalRetryPlan(nonRetryable.state, "v1")).toEqual({ allowed: false, reason: "not-retryable" });

    const unknown = reduceHomeTerminal(initial(), {
      type: "attach-requested",
      viewer: "v1",
      terminalId: "missing",
    });
    expect(unknown.effects).toEqual([]);
    expect(unknown.state.viewers.v1).toMatchObject({
      phase: "error",
      error: "unknown_terminal",
      activeTerminalId: undefined,
    });

    const unknownResponse = reduceHomeTerminal(
      reduceHomeTerminal(open(initial(), "v2").state, { type: "listed", terminals: [terminal("t1")] }).state,
      { type: "attached", viewer: "v2", terminalId: "t1" },
    );
    expect(unknownResponse.state.viewers.v2.phase).toBe("attached");
  });
});

describe("shared multi-browser detach and explicit close semantics", () => {
  it("shares one shell across browsers and detaches only the closed browser without closing the shell", () => {
    const state = attachedState(["v1", "v2"]);
    expect(homeTerminalAttachments(state, "t1")).toEqual(["v1", "v2"]);

    const closed = reduceHomeTerminal(state, { type: "viewer-closed", viewer: "v1" });
    expect(closed.effects).toEqual([{ type: "detach", viewerId: "v1", terminalId: "t1" }]);
    expect(closed.effects.some((effect) => effect.type === "close")).toBe(false);
    expect(closed.state.terminals).toEqual([terminal("t1")]);
    expect(closed.state.viewers.v1).toBeUndefined();
    expect(homeTerminalAttachments(closed.state, "t1")).toEqual(["v2"]);

    const detached = reduceHomeTerminal(closed.state, { type: "detach-requested", viewer: "v2" });
    expect(detached.effects).toEqual([{ type: "detach", viewerId: "v2", terminalId: "t1" }]);
    expect(detached.effects.some((effect) => effect.type === "close")).toBe(false);
    expect(detached.state.terminals).toEqual([terminal("t1")]);
    expect(homeTerminalAttachments(detached.state, "t1")).toEqual([]);
  });

  it("only explicit close emits close, and shell-closed/exited eventually removes the shell and attachments", () => {
    const state = attachedState(["v1", "v2"]);
    const closing = reduceHomeTerminal(state, { type: "close-requested", terminalId: "t1" });
    expect(closing.effects).toEqual([{ type: "close", terminalId: "t1" }]);
    expect(closing.state.closing).toEqual(["t1"]);
    expect(closing.state.terminals).toEqual([terminal("t1")]);
    expect(reduceHomeTerminal(closing.state, { type: "close-requested", terminalId: "t1" }).effects).toEqual([]);

    const closed = reduceHomeTerminal(closing.state, { type: "shell-closed", terminalId: "t1" });
    expect(closed.effects).toEqual([]);
    expect(closed.state.terminals).toEqual([]);
    expect(closed.state.attachments).toEqual({});
    expect(closed.state.closing).toEqual([]);
    expect(closed.state.lastExit).toBeUndefined();
    expect(closed.state.viewers.v1.phase).toBe("exited");
    expect(closed.state.viewers.v2.phase).toBe("exited");
    expect(homeTerminalEmptyState(closed.state, "v1")).toBe("empty");
  });

  it("retains an empty state after the last shell exits and lets New terminal create the next shell", () => {
    const state = attachedState(["v1", "v2"]);
    const exited = reduceHomeTerminal(state, { type: "exited", terminalId: "t1", exitCode: 7 });
    expect(exited.state.terminals).toEqual([]);
    expect(exited.state.attachments).toEqual({});
    expect(exited.state.lastExit).toEqual({ terminalId: "t1", exitCode: 7 });
    expect(exited.state.viewers.v1.phase).toBe("exited");
    expect(exited.state.viewers.v2.phase).toBe("exited");
    expect(homeTerminalEmptyState(exited.state, "v1")).toBe("empty");
    expect(canCreateHomeTerminal(exited.state, "v1")).toBe(true);

    const create = reduceHomeTerminal(exited.state, { type: "create-requested", viewer: "v1" });
    expect(create.effects).toEqual([{ type: "create", viewerId: "v1" }]);
    expect(create.state.creating).toBe(true);
    expect(create.state.viewers.v1).toMatchObject({ phase: "loading", pending: "create" });

    const created = reduceHomeTerminal(create.state, {
      type: "created",
      viewer: "v1",
      terminal: terminal("t2"),
    });
    expect(created.state.terminals).toEqual([terminal("t2")]);
    expect(created.state.lastExit).toBeUndefined();
    expect(created.effects).toEqual([
      { type: "attach", viewerId: "v1", terminalId: "t2" },
      { type: "attach", viewerId: "v2", terminalId: "t2" },
    ]);
  });

  it("switches terminals for one viewer, detaching the old shell and attaching the new one", () => {
    let state = open(initial(), "v1").state;
    state = reduceHomeTerminal(state, {
      type: "listed",
      terminals: [terminal("t1"), terminal("t2")],
    }).state;
    state = reduceHomeTerminal(state, { type: "attached", viewer: "v1", terminalId: "t1" }).state;

    const switched = reduceHomeTerminal(state, { type: "attach-requested", viewer: "v1", terminalId: "t2" });
    expect(switched.effects).toEqual([
      { type: "detach", viewerId: "v1", terminalId: "t1" },
      { type: "attach", viewerId: "v1", terminalId: "t2" },
    ]);
    expect(switched.state.attachments).toEqual({ t2: ["v1"] });
    expect(switched.state.viewers.v1).toMatchObject({
      phase: "loading",
      pending: "attach",
      activeTerminalId: "t2",
    });
  });

  it("attaches a viewer to a remaining shell when the selected shell exits", () => {
    const state = attachedState(["v1"], [terminal("t1"), terminal("t2")]);
    const gone = reduceHomeTerminal(state, { type: "shell-closed", terminalId: "t1" });
    expect(gone.state.terminals).toEqual([terminal("t2")]);
    expect(gone.state.attachments).toEqual({ t2: ["v1"] });
    expect(gone.state.viewers.v1).toMatchObject({ activeTerminalId: "t2", pending: "attach" });
    expect(gone.effects).toEqual([{ type: "attach", viewerId: "v1", terminalId: "t2" }]);
  });
});

describe("Side lifecycle, availability changes and daemon restart", () => {
  it("keeps the page and shells through temporary Side states, then disposes only when removed", () => {
    const state = attachedState(["v1"]);
    for (const sideState of ["off", "starting", "reconnecting", "error"] as const) {
      const changed = reduceHomeTerminal(state, { type: "side-state", state: sideState });
      expect(changed.state.sideState).toBe(sideState);
      expect(changed.state.terminals).toEqual([terminal("t1")]);
      expect(changed.state.attachments).toEqual({ t1: ["v1"] });
      expect(homeTerminalEmptyState(changed.state, "v1")).toBe("side-unavailable");
      expect(homeTerminalRetryPlan(changed.state, "v1")).toEqual({
        allowed: true,
        action: "refresh",
        reason: "side-unavailable",
      });

      const reopened = open(changed.state, "v2");
      expect(reopened.effects).toEqual([]);
      expect(reopened.state.terminals).toEqual([terminal("t1")]);
      expect(reopened.state.attachments).toEqual({ t1: ["v1"] });
    }

    const removed = reduceHomeTerminal(state, { type: "side-removed" });
    expect(removed.effects).toEqual([]);
    expect(removed.state).toMatchObject({
      sideState: "removed",
      removed: true,
      terminals: [],
      attachments: {},
      viewers: {},
    });
    expect(homeTerminalEmptyState(removed.state)).toBe("removed");
    expect(canCreateHomeTerminal(removed.state)).toBe(false);
    expect(homeTerminalRetryPlan(removed.state, "v1")).toEqual({ allowed: false, reason: "side-removed" });
    const ignored = open(removed.state, "v3");
    expect(ignored.effects).toEqual([]);
    expect(ignored.state).toBe(removed.state);

    const removedByState = reduceHomeTerminal(state, { type: "side-state", state: "removed" });
    expect(removedByState.state.removed).toBe(true);
    expect(removedByState.state.terminals).toEqual([]);
  });

  it("maps machine-info changes to unavailable empty state without discarding retained shells", () => {
    const state = attachedState(["v1"]);
    const unavailable = reduceHomeTerminal(state, {
      type: "machine-info",
      info: info({ terminalUsable: false, home: undefined, reason: "no_home" }),
    });
    expect(unavailable.state.terminals).toEqual([terminal("t1")]);
    expect(unavailable.state.attachments).toEqual({ t1: ["v1"] });
    expect(unavailable.state.availability).toEqual({ usable: false, reason: "no_home" });
    expect(homeTerminalEmptyState(unavailable.state, "v1")).toBe("unavailable");
    expect(canCreateHomeTerminal(unavailable.state, "v1")).toBe(false);
    expect(homeTerminalRetryPlan(unavailable.state, "v1")).toEqual({ allowed: false, reason: "no_home" });

    const create = reduceHomeTerminal(unavailable.state, { type: "create-requested", viewer: "v1" });
    expect(create.effects).toEqual([]);
    expect(create.state.viewers.v1).toMatchObject({ phase: "error", error: "no_home" });
  });

  it("clears shells and attachments on daemon restart and never restores old terminal IDs", () => {
    const state = attachedState(["v1"]);
    const restarted = reduceHomeTerminal(state, { type: "daemon-restarted" });
    expect(restarted.effects).toEqual([]);
    expect(restarted.state.terminals).toEqual([]);
    expect(restarted.state.attachments).toEqual({});
    expect(restarted.state.listed).toBe(false);
    expect(restarted.state.creating).toBe(false);
    expect(restarted.state.hadTerminal).toBe(true);
    expect(restarted.state.viewers.v1).toMatchObject({
      phase: "exited",
      activeTerminalId: undefined,
      pending: undefined,
    });
    expect(findHomeTerminal(restarted.state, "t1")).toBeUndefined();

    const oldAttach = reduceHomeTerminal(restarted.state, {
      type: "attach-requested",
      viewer: "v1",
      terminalId: "t1",
    });
    expect(oldAttach.state.viewers.v1).toMatchObject({ phase: "error", error: "unknown_terminal" });

    const reopened = open(restarted.state, "v1");
    expect(reopened.effects).toEqual([{ type: "list" }]);
    const emptyList = reduceHomeTerminal(reopened.state, { type: "listed", terminals: [] });
    expect(emptyList.effects).toEqual([]);
    expect(emptyList.state.viewers.v1.phase).toBe("exited");
    expect(emptyList.state.terminals).toEqual([]);
  });
});

describe("empty states, helpers and retry plans", () => {
  it("selects the empty-state branch in priority order", () => {
    expect(homeTerminalEmptyState(initial())).toBe("empty");
    expect(homeTerminalEmptyState(initial({ terminalUsable: false, reason: "no_home", home: undefined }))).toBe(
      "unavailable",
    );
    expect(homeTerminalEmptyState(initial({}, "off"))).toBe("side-unavailable");
    expect(homeTerminalEmptyState(createHomeTerminalState("local", info(), "removed"))).toBe("removed");

    const loading = open(initial(), "v1").state;
    expect(homeTerminalEmptyState(loading, "v1")).toBe("loading");
    const failed = reduceHomeTerminal(loading, { type: "failed", viewer: "v1", error: "connection_lost" }).state;
    expect(homeTerminalEmptyState(failed, "v1")).toBe("error");
    expect(homeTerminalEmptyState(attachedState(["v1"]), "v1")).toBe("terminal");
  });

  it("reports busy/not-error retry plans and refuses retry when unavailable or removed", () => {
    const idle = initial();
    expect(homeTerminalRetryPlan(idle, "v1")).toEqual({ allowed: false, reason: "not-error" });
    const pending = open(idle, "v1").state;
    expect(homeTerminalRetryPlan(pending, "v1")).toEqual({ allowed: false, reason: "busy" });

    const unavailable = initial({ terminalUsable: false, home: undefined, reason: "no_home" });
    expect(homeTerminalRetryPlan(unavailable, "v1")).toEqual({ allowed: false, reason: "no_home" });
    const removed = reduceHomeTerminal(attachedState(["v1"]), { type: "side-removed" }).state;
    expect(homeTerminalRetryPlan(removed, "v1")).toEqual({ allowed: false, reason: "side-removed" });
  });

  it("exposes the shared group, attachments, active selection and tab title", () => {
    const state = attachedState(["v1", "v2"]);
    expect(homeGroupTerminals(state)).toEqual([terminal("t1")]);
    expect(findHomeTerminal(state, "t1")).toEqual(terminal("t1"));
    expect(findHomeTerminal(state, "missing")).toBeUndefined();
    expect(homeTerminalAttachments(state, "t1")).toEqual(["v1", "v2"]);
    expect(homeTerminalAttachments(state, "missing")).toEqual([]);
    expect(activeHomeTerminal(state, "v1")).toEqual(terminal("t1"));
    expect(activeHomeTerminal(state, "missing")).toBeUndefined();
    expect(homeTerminalTabTitle("ssh:prod")).toBe("Terminal · ssh:prod");
  });
});
