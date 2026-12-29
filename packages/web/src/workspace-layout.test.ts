// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import { NEW_TAB, saveTabs } from "./tabs.ts";
import { type WorkspaceEffect, type WorkspaceHost, type WorkspaceIntent, type WorkspaceState, createWorkspaceLayout, loadWorkspace, persistToStorage, step } from "./workspace-layout.ts";

// Session ids are uuids: the docked map and the split only take those.
const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const D = "dddddddd-dddd-dddd-dddd-dddddddddddd";

const host = (live: string[] = []): WorkspaceHost => {
  let n = 0;
  return { splitFits: () => true, exists: () => true, live: (o) => live.includes(o), newKey: () => `k${++n}`, perform: vi.fn() };
};
const ws = (p: Partial<WorkspaceState> = {}): WorkspaceState => ({ tabs: [], active: undefined, run: undefined, split: undefined, docked: {}, dockSel: {}, dockRun: {}, tabKeys: {}, heirOf: {}, closed: [], wide: true, ...p });
const run = (s: WorkspaceState, i: WorkspaceIntent, h = host()) => step(s, i, h);
const has = (effects: WorkspaceEffect[], e: WorkspaceEffect) => expect(effects).toContainEqual(e);

it("/clear in the active split keeps its place, split slot and key", () => {
  const split = { dir: "row" as const, ids: [A, B], at: 0, ratio: 0.5 };
  const r = run(ws({ tabs: [A, B, C], active: A, split }), { type: "heir", from: A, to: D });
  expect(r.state.tabs).toEqual([D, B, C]);
  expect(r.state.split).toMatchObject({ ids: [D, B], at: 0 });
  expect(r.state.active).toBe(D);
  expect(r.state.tabKeys).toEqual({ [D]: A, [A]: "k1" });
  expect(r.state.heirOf).toEqual({ [D]: A });
  has(r.effects, { type: "url", hash: `#${D}` });
  has(r.effects, { type: "show", id: D, explicit: true });
});

it("/clear on a docked tab keeps it docked and selected while the split and the active tab stay", () => {
  const split = { dir: "row" as const, ids: [B, C], at: 0, ratio: 0.5 };
  const r = run(ws({ tabs: [A, B, C], active: B, split, docked: { [A]: "side" }, dockSel: { side: A }, dockRun: { [A]: "run1" } }), { type: "heir", from: A, to: D });
  expect(r.state.docked).toEqual({ [D]: "side" });
  expect(r.state.dockSel).toEqual({ side: D });
  expect(r.state.dockRun).toEqual({ [D]: "run1" });
  expect(r.state.tabs).toEqual([D, B, C]);
  expect(r.state.split).toMatchObject({ ids: [B, C] });
  expect(r.state.active).toBe(B);
  expect(r.effects.some((e) => e.type === "url")).toBe(false);
});

it("opening a session appends its tab at the end and keeps the stored manual order", () => {
  const r = run(ws({ tabs: [B, A], active: A }), { type: "open", id: C });
  expect(r.state.tabs).toEqual([B, A, C]);
  expect(r.state.active).toBe(C);
  has(r.effects, { type: "url", hash: `#${C}` });
  has(r.effects, { type: "show", id: C, explicit: true });
});

it("move reorders tabs freely in manual order", () => {
  const r = run(ws({ tabs: [A, B, C] }), { type: "move", from: A, to: C });
  expect(r.state.tabs).toEqual([B, C, A]);
});

it("openPane appends a standalone file tab and never opens fixed panes or removed item tabs", () => {
  const standalone = "file:@local:/x/a.ts";
  expect(run(ws({ tabs: [B, A, C] }), { type: "openPane", ref: standalone }).state).toMatchObject({ tabs: [B, A, C, standalone], active: standalone });
  expect(run(ws({ tabs: [B] }), { type: "openPane", ref: standalone }).state).toMatchObject({ tabs: [B, standalone], active: standalone });
  for (const ref of [`file:${A}:/p/a.ts`, `artifact:${A}:p1`, `plan:${A}`, `files:${A}`, `graph:${A}`, `terminal:${A}`, `tickets:${A}`, `artifacts:${A}`, `addon:example:stats:${A}`]) {
    const r = run(ws({ tabs: [B, A] }), { type: "openPane", ref });
    expect(r.state.tabs, ref).toEqual([B, A]);
    expect(r.state.active, ref).toBeUndefined();
    expect(r.effects, ref).toEqual([]);
  }
});

it("old pane-main and removed item hashes and opens degrade to the owner Session; stored fixed pane tabs are dropped on load", () => {
  const fromHash = loadWorkspace(`#files:${A}`, true);
  expect(fromHash.active).toBe(A);
  expect(fromHash.tabs).toEqual([A]);
  expect(loadWorkspace(`#plan:${A}`, true)).toMatchObject({ active: A, tabs: [A] });
  expect(loadWorkspace(`#addon:example:stats:${A}`, true)).toMatchObject({ active: A, tabs: [A] });
  for (const legacy of [`file:${A}:/p/a.ts`, `file:${A}:C:\\p\\a.ts`, `artifact:${A}:p1`]) {
    expect(loadWorkspace(`#${encodeURIComponent(legacy)}`, true), legacy).toMatchObject({ active: A, tabs: [A] });
    const opened = run(ws({ tabs: [A] }), { type: "open", id: legacy });
    expect(opened.state.active, legacy).toBe(A);
    expect(opened.state.tabs, legacy).toEqual([A]);
    expect(opened.effects.some((e) => e.type === "show" && e.id === legacy), legacy).toBe(false);
    expect(opened.effects, legacy).toContainEqual({ type: "show", id: A, explicit: true });
  }
  const opened = run(ws({ tabs: [A] }), { type: "open", id: `files:${A}` });
  expect(opened.state.active).toBe(A);
  expect(opened.state.tabs).toEqual([A]);
  expect(opened.effects.some((e) => e.type === "show" && e.id === `files:${A}`)).toBe(false);
});

it.each([
  ["a live session goes on in the background", [B], { type: "background", id: B }],
  ["a session that is not live is dropped", [], { type: "drop", id: B }],
] as [string, string[], WorkspaceEffect][])("Undo of a background tab close puts it back in place without showing it: %s", (_, live, release) => {
  const closed = run(ws({ tabs: [A, B, C], active: A }), { type: "close", id: B }, host(live));
  expect(closed.state).toMatchObject({ tabs: [A, C], active: A, closed: [{ id: B, at: 1 }] });
  expect(closed.effects).toEqual([release]);
  const back = run(closed.state, { type: "restore", id: B, show: false });
  expect(back.state).toMatchObject({ tabs: [A, B, C], active: A, closed: [] });
  expect(back.effects).toEqual([{ type: "show", id: B }]);
});

it("closing many tabs puts them on the stack in strip order and activates the first tab after them", () => {
  const closed = run(ws({ tabs: [A, B, C, D], active: B, docked: { [D]: "bottom" } }), { type: "closeMany", ids: [A, B] }, host([A]));
  expect(closed.state).toMatchObject({ tabs: [C, D], active: C, closed: [{ id: A, at: 0 }, { id: B, at: 1 }], docked: { [D]: "bottom" } });
  expect(closed.effects.filter((e) => e.type === "background" || e.type === "drop")).toEqual([{ type: "background", id: A }, { type: "drop", id: B }]);
  has(closed.effects, { type: "show", id: C, explicit: true });
  has(closed.effects, { type: "url", hash: `#${C}` });
  expect(closed.result.closed).toEqual([{ id: A, at: 0 }, { id: B, at: 1 }]);

  // Undo: the tabs come back in order, the one that was shown is shown again, the other is held.
  const back = run(closed.state, { type: "undoClose", parts: [{ entries: closed.result.closed!, wasActive: B }] });
  expect(back.state).toMatchObject({ tabs: [A, B, C, D], active: B, closed: [] });
  expect(back.result.restored).toEqual([A, B]);
  has(back.effects, { type: "show", id: A });
  expect(back.effects).not.toContainEqual({ type: "show", id: B });
  has(back.effects, { type: "url", hash: `#${B}` });
});

it("closing every strip tab with a docked session left shows the New session tab", () => {
  const r = run(ws({ tabs: [A, B, C], active: A, docked: { [C]: "side" } }), { type: "closeMany", ids: [A, B] });
  expect(r.state.active).toBe(NEW_TAB);
  expect(r.state.tabs).toEqual([C, NEW_TAB]);
});

it.each([
  ["wide: it shows in its dock, the main tab stays", ws({ tabs: [A, B], active: B, docked: { [A]: "side" } }), { type: "open", id: A } as WorkspaceIntent, { active: B, dockSel: { side: A } }, [{ type: "revealDock", area: "side" }]],
  ["a window widened over a docked active tab: the dock shows it, the strip neighbour takes over", ws({ tabs: [A, B], active: A, docked: { [A]: "side" }, wide: false }), { type: "wide", on: true } as WorkspaceIntent, { active: B, dockSel: { side: A } }, [{ type: "revealDock", area: "side" }, { type: "url", hash: `#${B}` }]],
  ["narrow: the map is ignored", ws({ tabs: [A, B], active: B, docked: { [A]: "side" }, wide: false }), { type: "open", id: A } as WorkspaceIntent, { active: A, dockSel: {} }, [{ type: "url", hash: `#${A}` }]],
] as [string, WorkspaceState, WorkspaceIntent, Partial<WorkspaceState>, WorkspaceEffect[]][])("a Docked session never becomes the current tab: %s", (_, s, i, state, effects) => {
  const r = run(s, i);
  expect(r.state).toMatchObject(state);
  for (const e of effects) has(r.effects, e);
});

it("docking a split tab ends the split and the main area shows its strip neighbour", () => {
  const r = run(ws({ tabs: [A, B, C], active: B, split: { dir: "row", ids: [A, B], at: 1, ratio: 0.5 } }), { type: "dock", id: B, area: "side" });
  expect(r.state).toMatchObject({ split: undefined, active: C, docked: { [B]: "side" }, dockSel: { side: B } });
  has(r.effects, { type: "revealDock", area: "side" });
});

it("docking the active split tab next to the other split tab keeps that tab's subagent view and ends the split", () => {
  const split = { dir: "row" as const, ids: [A, B], at: 1, ratio: 0.5, runs: { [A]: "r1" } };
  const r = run(ws({ tabs: [A, B], active: B, split }), { type: "dock", id: B, area: "side" });
  expect(r.state).toMatchObject({ split: undefined, active: A, run: "r1", docked: { [B]: "side" } });
  has(r.effects, { type: "url", hash: `#${A}/agent/r1` });
});

describe("Quick compact beside a source with a background task", { tags: ["regression"] }, () => {
  // N: the new session; S: the source.
  const N = D;
  const S = B;
  const beside = (s: WorkspaceState) => run(s, { type: "openBeside", id: N, source: S });
  const row = (ids: string[], at = 0) => ({ dir: "row" as const, ids, at, ratio: 0.5 });
  it.each([
    ["the only tab", ws({ tabs: [S], active: S })],
    ["tabs around the source", ws({ tabs: [A, S, C], active: S })],
    ["a split [A, source]", ws({ tabs: [A, S, C], active: S, split: row([A, S], 1) })],
    ["the source in the other slot of a split", ws({ tabs: [S, A, C], active: A, split: row([S, A], 1) })],
    ["a split without the source", ws({ tabs: [A, C, S], active: A, split: row([A, C]) })],
  ])("from %s: the split shows the new session and the source, the new session active", (_, s) => {
    const r = beside(s);
    expect(r.result.applied).toBe(true);
    expect(r.state.split?.ids).toEqual([N, S]);
    expect(r.state.active).toBe(N);
    has(r.effects, { type: "url", hash: `#${N}` });
  });
  it("a docked source: no split, the dock shows the source beside the new session", () => {
    const r = beside(ws({ tabs: [A, S], active: A, docked: { [S]: "side" } }));
    expect(r.result.applied).toBeUndefined();
    expect(r.state.split).toBeUndefined();
    expect(r.state.active).toBe(N);
    expect(r.state.dockSel).toEqual({ side: S });
    has(r.effects, { type: "revealDock", area: "side" });
  });
  it("a non-session target or source opens no split", () => {
    const FILE = "file:@local:/x/a.ts";
    const target = run(ws({ tabs: [S], active: S }), { type: "openBeside", id: FILE, source: S });
    expect(target.result.applied).toBeUndefined();
    expect(target.state.split).toBeUndefined();
    const source = run(ws({ tabs: [S, FILE], active: S }), { type: "openBeside", id: N, source: FILE });
    expect(source.result.applied).toBeUndefined();
    expect(source.state.split).toBeUndefined();
  });
});

it("a subagent run view in a split follows the active split and its URL; switching splits keeps the other run", () => {
  const split = { dir: "row" as const, ids: [A, B], at: 0, ratio: 0.5, runs: { [B]: "rb" } };
  const shown = run(ws({ tabs: [A, B], active: A, split }), { type: "showRun", session: A, run: "ra" });
  expect(shown.state).toMatchObject({ run: "ra", split: { ids: [A, B], at: 0, runs: { [B]: "rb" } } });
  has(shown.effects, { type: "url", hash: `#${A}/agent/ra`, push: true });
  const switched = run(shown.state, { type: "focusSplit", id: B });
  expect(switched.state.active).toBe(B);
  expect(switched.state.run).toBe("rb");
  expect(switched.state.split?.runs).toEqual({ [A]: "ra" });
  has(switched.effects, { type: "url", hash: `#${B}/agent/rb` });
  const back = run(switched.state, { type: "focusSplit", id: A });
  expect(back.state.run).toBe("ra");
  expect(back.state.split?.runs).toEqual({ [B]: "rb" });
  has(back.effects, { type: "url", hash: `#${A}/agent/ra` });
});

it("a legacy stored split with a non-session tab reads as no split; a two-Session split loads", () => {
  const store = new Map<string, string>([
    ["agent-deck.tabs", JSON.stringify([A, B])],
    ["agent-deck.split", JSON.stringify({ dir: "row", ids: [A, `file:${A}:/p/a.ts`], at: 0, ratio: 0.5 })],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  try {
    expect(loadWorkspace(`#${A}`, true).split).toBeUndefined();
    store.set("agent-deck.split", JSON.stringify({ dir: "col", ids: [A, B], at: 1, ratio: 0.3 }));
    expect(loadWorkspace(`#${B}`, true).split).toEqual({ dir: "col", ids: [A, B], at: 1, ratio: 0.3 });
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("standalone pages and file tabs (ADR 0015)", () => {
  const FS = "filesystem:@local";
  const HT = "home-terminal:@local";
  const FILE = "file:@local:/x/a.ts";

  it("opening a standalone tab from a session clears the session hash instead of writing a standalone hash", () => {
    const r = run(ws({ tabs: [A] }), { type: "open", id: FS });
    expect(r.state.active).toBe(FS);
    expect(r.state.tabs).toEqual([A, FS]);
    expect(r.effects.some((e) => e.type === "url")).toBe(false);
    expect(r.effects).toContainEqual({ type: "tabOpened" });
    for (const id of [HT, FILE]) {
      const next = run(ws({ tabs: [A, id], active: A }), { type: "open", id });
      // Never a shareable standalone hash; the session hash is cleared so a refresh restores the stored standalone page.
      expect(next.effects.filter((e) => e.type === "url")).toEqual([{ type: "url", hash: undefined }]);
    }
    const focused = run(ws({ tabs: [A, FS], active: A, split: { dir: "row" as const, ids: [A, FS], at: 0, ratio: 0.5 } }), { type: "focusSplit", id: FS });
    expect(focused.state.active).toBe(A);
    expect(focused.state.split).toBeUndefined();
    expect(focused.effects.filter((e) => e.type === "url")).toEqual([]);
    // Switching between two standalone tabs writes no URL at all (it is already empty).
    const sw = run(ws({ tabs: [FS, HT], active: FS }), { type: "open", id: HT });
    expect(sw.effects.some((e) => e.type === "url")).toBe(false);
  });

  it("closing a standalone page does not drop a session and only closes the tab", () => {
    const r = run(ws({ tabs: [A, FS], active: FS }), { type: "close", id: FS }, host([A]));
    expect(r.state.tabs).toEqual([A]);
    expect(r.state.active).toBe(A);
    expect(r.effects.filter((e) => e.type === "drop" || e.type === "background")).toEqual([]);
    has(r.effects, { type: "show", id: A, explicit: true });
    has(r.effects, { type: "url", hash: `#${A}` });
    // Closing a standalone tab that is not shown leaves the active tab alone: no effect at all.
    const idle = run(ws({ tabs: [A, FS], active: A }), { type: "close", id: FS }, host([A]));
    expect(idle.state).toMatchObject({ tabs: [A], active: A });
    expect(idle.effects).toEqual([]);
  });

  it("only Sessions split: standalone pages, file/artifact tabs and panes cannot be split targets or partners", () => {
    for (const target of [FS, HT, FILE, `plan:${A}`, `files:${A}`, `artifact:${A}:p1`]) {
      const r = run(ws({ tabs: [A, target], active: A }), { type: "split", id: target, dir: "row" });
      expect(r.result.applied, target).toBeUndefined();
      expect(r.state.split, target).toBeUndefined();
    }
    // A session needs another session as partner; non-session tabs are skipped.
    expect(run(ws({ tabs: [A, FS], active: A }), { type: "split", id: A, dir: "row" }).state.split).toBeUndefined();
    const ok = run(ws({ tabs: [A, FS, B], active: A }), { type: "split", id: A, dir: "row", before: true });
    expect(ok.result.applied).toBe(true);
    expect(ok.state.split?.ids).toEqual([A, B]);
    // placeInSplit refuses a non-session and keeps the split's two sessions.
    const split = { dir: "row" as const, ids: [A, B], at: 0, ratio: 0.5 };
    const placed = run(ws({ tabs: [A, B, FS], active: A, split }), { type: "placeInSplit", id: FS, at: 1 });
    expect(placed.result.applied).toBeUndefined();
    expect(placed.state.split?.ids).toEqual([A, B]);
    expect(placed.state.active).toBe(A);
  });

  it("remembers the active standalone page locally; a session hash wins and leaving it clears the stored page", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      persistToStorage(ws({ active: A }), ws({ active: FS }));
      expect(store.get("agent-deck.standalone-active")).toBe(FS);
      saveTabs([A, FS]);
      expect(loadWorkspace("", true)).toMatchObject({ active: FS, tabs: [A, FS] });
      expect(loadWorkspace(`#${A}`, true)).toMatchObject({ active: A, tabs: [A, FS] });
      persistToStorage(ws({ active: FS }), ws({ active: A }));
      expect(store.has("agent-deck.standalone-active")).toBe(false);
      expect(loadWorkspace("", true).active).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("forget and dropOwners never remove standalone pages; removed item tabs go with their owner", () => {
    const forgotten = run(ws({ tabs: [A, `file:${A}:/p/a.ts`, `artifact:${A}:p1`, FS, FILE], active: FS }), { type: "forget", id: A, deleted: true });
    expect(forgotten.state.tabs).toEqual([FS, FILE]);
    expect(forgotten.state.active).toBe(FS);
    const dropped = run(ws({ tabs: [A, `file:${A}:/p/a.ts`, `artifact:${A}:p1`, FS, HT], active: HT }), { type: "dropOwners", owners: [A] });
    expect(dropped.state.tabs).toEqual([FS, HT]);
    expect(dropped.state.active).toBe(HT);
  });

  it("removes old pin / grouping / compact / collapsed and layout keys on load; drops old pane, session file and artifact tabs", () => {
    const store = new Map<string, string>([
      ["agent-deck.tabs", JSON.stringify([B, NEW_TAB, A, `files:${A}`, `plan:${B}`, `addon:example:stats:${A}`, `file:${A}:/p/a.ts`, `artifact:${A}:p1`, "file:@local:/x/a.ts"])],
      ["agent-deck.closed-tabs", JSON.stringify([{ id: A, at: 0 }, { id: `file:${A}:/p/a.ts`, at: 1 }, { id: `artifact:${A}:p1`, at: 2 }])],
      ["agent-deck.pinned-tabs", JSON.stringify([A])],
      ["agent-deck.tabGrouping", "worktree"],
      ["agent-deck.tabCompact", "1"],
      ["agent-deck.tab-groups-collapsed", JSON.stringify(["/a"])],
      ["agent-deck.tab-groups-collapsed.worktree", JSON.stringify(["/a/wt"])],
      ["agent-deck.layout", JSON.stringify({ side: "left", areas: { side: [], bottom: [], main: ["files", "terminal"] } })],
      ["agent-deck.terminalDock", "side"],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      const s = loadWorkspace("", true);
      expect(s.tabs).toEqual([B, NEW_TAB, A, "file:@local:/x/a.ts"]);
      expect(s.closed).toEqual([{ id: A, at: 0 }]);
      expect(s.active).toBeUndefined();
      expect(Object.hasOwn(s, "pinned")).toBe(false);
      for (const k of ["agent-deck.pinned-tabs", "agent-deck.tabGrouping", "agent-deck.tabCompact", "agent-deck.tab-groups-collapsed", "agent-deck.tab-groups-collapsed.worktree", "agent-deck.layout", "agent-deck.terminalDock"]) expect(store.has(k), k).toBe(false);
      // Mounting the workspace writes the cleaned tab list and closed stack back.
      createWorkspaceLayout(host(), s);
      expect(JSON.parse(store.get("agent-deck.tabs")!)).toEqual([B, NEW_TAB, A, "file:@local:/x/a.ts"]);
      expect(JSON.parse(store.get("agent-deck.closed-tabs")!)).toEqual([{ id: A, at: 0 }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("old storage cleanup tolerates blocked storage", () => {
    const store = new Map<string, string>([["agent-deck.tabs", JSON.stringify([A])]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: () => {},
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    try {
      expect(() => loadWorkspace("", true)).not.toThrow();
      expect(loadWorkspace("", true).tabs).toEqual([A]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("persists and restores the single Databases page like another standalone page", () => {
    const DB = "databases";
    const opened = run(ws({ tabs: [A], active: A }), { type: "open", id: DB });
    expect(opened.state).toMatchObject({ tabs: [A, DB], active: DB });
    expect(opened.effects.filter((e) => e.type === "url")).toEqual([{ type: "url", hash: undefined }]);
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      saveTabs([DB]);
      persistToStorage(ws({ active: A }), ws({ active: DB }));
      expect(loadWorkspace("", true)).toMatchObject({ active: DB, tabs: [DB] });
      const closed = run(ws({ tabs: [A, DB], active: DB }), { type: "close", id: DB }, host([A]));
      expect(closed.state.tabs).toEqual([A]);
      expect(closed.effects.filter((e) => e.type === "drop" || e.type === "background")).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
