// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { SessionListItem } from "@claude-ui/protocol";
import { linkTuiTranscripts, markExternalTui } from "../../src/tui-session/list-link.ts";
import { createTranscriptKinds } from "../../src/tui-session/transcript-kind.ts";
import type { TuiSessionRow } from "../../src/tui-session/manager.ts";

const sdk = (id: string): SessionListItem => ({ id, cwd: "/p", state: "idle", model: "default", permissionMode: "default", effort: "default", mode: "sdk", permissionModes: [], title: id, lastActivity: 0, archived: false, transcript: true });
const tui = (id: string, claudeSessionId: string): TuiSessionRow => ({ ...sdk(id), mode: "tui", terminalId: `tui:${id}`, claudeSessionId, tuiState: "running" });

describe("session.list's TUI merge", () => {
  it("links the SDK catalogue row of a TUI Session's transcript to the TUI row that owns it", () => {
    const owner = tui("t", "c");
    const items = [sdk("c"), sdk("other"), owner];
    linkTuiTranscripts(items, [owner]);
    expect(items[0]!.linkedSessionId).toBe("t");
    expect(items[1]!.linkedSessionId).toBeUndefined();
    // The owner is never a linked row of itself.
    expect(items[2]!.linkedSessionId).toBeUndefined();
  });

  it("an exited TUI row hides its transcript's SDK row: one conversation, one row", { tags: ["regression"] }, () => {
    const owner = { ...tui("t", "c"), tuiState: "exited" as const };
    const items = [sdk("c"), owner];
    linkTuiTranscripts(items, [owner]);
    expect(items[0]!.linkedSessionId).toBe("t");
  });

it("an exited TUI row does not hide a row a live CLI now holds (that CLI's row is the truth)", { tags: ["regression"] }, () => {
    const owner = { ...tui("t", "c"), tuiState: "exited" as const };
    const items = [sdk("c")];
    linkTuiTranscripts(items, [owner], new Map([["c", { sdk: false }]]));
    expect(items[0]!.linkedSessionId).toBeUndefined();
    // An SDK CLI holding it keeps its composer row too.
    const sdkHeld = [sdk("c")];
    linkTuiTranscripts(sdkHeld, [owner], new Map([["c", { sdk: true }]]));
    expect(sdkHeld[0]!.linkedSessionId).toBeUndefined();
  });

it("a running TUI row still links although its own pane is the live holder", () => {
    const owner = tui("t", "c");
    const items = [sdk("c")];
    linkTuiTranscripts(items, [owner], new Map([["c", { sdk: false }]]));
    expect(items[0]!.linkedSessionId).toBe("t");
  });

  it("leaves the transcript row alone while no TUI row owns it", () => {
    const items = [sdk("c")];
    linkTuiTranscripts(items, []);
    expect(items[0]!.linkedSessionId).toBeUndefined();
  });
});

const terminal = (status?: string) => ({ sdk: false, ...(status !== undefined && { status }) });
const sdkHolder = { sdk: true };

describe("external TUI rows", () => {
  it("marks a transcript a live terminal TUI holds as an external TUI row", () => {
    const row = sdk("c");
    markExternalTui([row], new Map([["c", terminal("busy")]]), new Set());
    expect(row).toMatchObject({ mode: "tui", externalTui: true, terminalId: "tui:c", state: "running", tuiState: "running", permissionModes: [] });
    expect(row.live).toBeUndefined();
  });

  it("maps waiting to needs_input and no status to idle", () => {
    const waiting = sdk("w");
    const idle = sdk("i");
    markExternalTui([waiting, idle], new Map([["w", terminal("waiting")], ["i", terminal()]]), new Set());
    expect(waiting).toMatchObject({ tuiState: "needs_input", state: "needs_input" });
    expect(idle).toMatchObject({ tuiState: "idle", state: "idle" });
  });

  it("keeps a known terminal conversation as an exited TUI row after its CLI exits", () => {
    const row = sdk("c");
    markExternalTui([row], new Map(), new Set(), new Set(["c"]));
    expect(row).toMatchObject({ mode: "tui", externalTui: true, terminalId: "tui:c", state: "idle", tuiState: "exited", permissionModes: [] });
    expect(row.live).toBeUndefined();
  });

  it("does not turn a known terminal transcript into a TUI row while an SDK CLI is live in it", () => {
    const row = sdk("c");
    markExternalTui([row], new Map([["c", sdkHolder]]), new Set(), new Set(["c"]));
    expect(row.mode).toBe("sdk");
    expect(row.externalTui).toBeUndefined();
  });

  it("leaves a claude-ui TUI-owned transcript and an existing TUI row alone", () => {
    const owned = sdk("o");
    const tuiRow = { ...tui("t", "t"), state: "running" as const };
    markExternalTui([owned, tuiRow], new Map([["o", terminal("busy")], ["t", terminal("busy")]]), new Set(["o"]), new Set(["o", "t"]));
    expect(owned.mode).toBe("sdk");
    expect(owned.externalTui).toBeUndefined();
    expect(tuiRow.externalTui).toBeUndefined();
  });

  it("an adopted external conversation lists as an SDK row, not a read-only TUI one (GH-22)", { tags: ["regression"] }, () => {
    const kinds = createTranscriptKinds();
    kinds.remember("c", "tui");
    // While it is a terminal conversation (and its terminal exited) the row is read-only TUI.
    const before = sdk("c");
    markExternalTui([before], new Map(), new Set(), kinds.tuiIds());
    expect(before).toMatchObject({ mode: "tui", externalTui: true, tuiState: "exited" });
    // The handoff flips the persisted kind; the same conversation now belongs to the SDK list.
    kinds.force("c", "sdk");
    const after = sdk("c");
    markExternalTui([after], new Map(), new Set(), kinds.tuiIds());
    expect(after.mode).toBe("sdk");
    expect(after.externalTui).toBeUndefined();
    expect(after.terminalId).toBeUndefined();
  });
});
