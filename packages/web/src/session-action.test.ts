// @module-tag regression
import { describe, expect, it } from "vitest";
import { canOpenInTui } from "./session-action.ts";

const ID = "11111111-2222-3333-4444-555555555555";

describe("Continue in TUI", () => {
  it("offers an SDK row and an exited external TUI row, but never a live or claude-ui TUI row", () => {
    expect(canOpenInTui({ id: ID, transcript: true })).toBe(true);
    // A terminal conversation that exited is free to resume: its row is still a TUI row, read-only.
    expect(canOpenInTui({ id: ID, mode: "tui", externalTui: true, tuiState: "exited", transcript: true })).toBe(true);
    expect(canOpenInTui({ id: ID, mode: "tui", externalTui: true, tuiState: "running", transcript: true })).toBe(false);
    expect(canOpenInTui({ id: ID, mode: "tui", tuiState: "exited", transcript: true })).toBe(false);
    expect(canOpenInTui({ id: ID, transcript: true, engine: "opencode" })).toBe(false);
    expect(canOpenInTui({ id: "not-a-uuid", transcript: true })).toBe(false);
  });
});
