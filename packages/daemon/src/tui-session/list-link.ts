// session.list merges TUI rows and SDK rows (R15). The SDK catalogue also lists a TUI Session's transcript under its Claude
// Session ID, so the same conversation would show as two rows (one TUI, one composer). Link the SDK row to the TUI Session
// that owns the transcript; the client hides it from the lists and opens the owner instead. Pure, so the merge is testable
// without a daemon.
import type { SessionListItem } from "@claude-ui/protocol";
import { tuiTerminalId } from "@claude-ui/protocol";
import type { TuiSessionRow } from "./manager.ts";

/** Marks every SDK row that is a TUI Session's transcript with the `linkedSessionId` of the TUI row that owns it.
 *  Only a live (not exited) TUI row links: an exited row's claim is not trusted to hide the transcript's own row, which
 *  may be the one a live terminal CLI is using. */
export function linkTuiTranscripts(items: Iterable<SessionListItem>, tuiRows: readonly TuiSessionRow[]): void {
  const owner = new Map<string, string>();
  for (const r of tuiRows) if (r.tuiState !== "exited" && r.claudeSessionId && r.claudeSessionId !== r.id) owner.set(r.claudeSessionId, r.id);
  if (!owner.size) return;
  for (const s of items) {
    // A TUI row is the owner, never a linked copy (its own id is not a transcript id, but keep the rule explicit).
    if (s.mode === "tui") continue;
    const to = owner.get(s.id);
    if (to) s.linkedSessionId = to;
  }
}

/** A conversation a live terminal TUI holds is a TUI conversation, not a composer one: list it as an external TUI row
 *  (`mode: "tui"`, `externalTui`). The web UI shows its transcript read-only and never attaches (the terminal owns the
 *  PTY). A claude-ui TUI Session that owns the transcript keeps its own row. */
export function markExternalTui(items: Iterable<SessionListItem>, held: ReadonlyMap<string, string | undefined>, ownedByTui: ReadonlySet<string>): void {
  for (const s of items) {
    if (s.mode === "tui" || ownedByTui.has(s.id) || !held.has(s.id)) continue;
    const status = held.get(s.id);
    s.mode = "tui";
    s.externalTui = true;
    s.terminalId = tuiTerminalId(s.id);
    s.tuiState = status === "busy" ? "running" : status === "waiting" ? "needs_input" : "idle";
    s.state = s.tuiState;
    s.permissionModes = [];
    s.live = undefined;
  }
}
