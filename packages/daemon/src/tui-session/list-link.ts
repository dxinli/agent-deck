// session.list merges TUI rows and SDK rows (R15). The SDK catalogue also lists a TUI Session's transcript under its Claude
// Session ID, so the same conversation would show as two rows (one TUI, one composer). Link the SDK row to the TUI Session
// that owns the transcript; the client hides it from the lists and opens the owner instead. Pure, so the merge is testable
// without a daemon.
import type { SessionListItem } from "@claude-ui/protocol";
import { tuiTerminalId } from "@claude-ui/protocol";
import type { TuiSessionRow } from "./manager.ts";

/** Marks every SDK row that is a TUI Session's transcript with the `linkedSessionId` of the TUI row that owns it.
 *  An exited TUI row links too (GH-17): an exited terminal conversation is one row, not a duplicate SDK one, until a
 *  handoff flips its kind. The holder re-check keeps a live terminal's or SDK CLI's own row safe: if another CLI now
 *  holds the transcript, its row is the truth and this exited record must not hide it. A running TUI row is itself the
 *  live holder (its pane), so it always links. */
export function linkTuiTranscripts(items: Iterable<SessionListItem>, tuiRows: readonly TuiSessionRow[], holders: ReadonlyMap<string, LiveHolder> = new Map()): void {
  const owner = new Map<string, string>();
  for (const r of tuiRows) {
    if (!r.claudeSessionId || r.claudeSessionId === r.id) continue;
    if (r.tuiState === "exited" && holders.has(r.claudeSessionId)) continue;
    owner.set(r.claudeSessionId, r.id);
  }
  if (!owner.size) return;
  for (const s of items) {
    // A TUI row is the owner, never a linked copy (its own id is not a transcript id, but keep the rule explicit).
    if (s.mode === "tui") continue;
    const to = owner.get(s.id);
    if (to) s.linkedSessionId = to;
  }
}

export type LiveHolder = { sdk: boolean; status?: string };

/** A conversation a terminal TUI holds is a TUI conversation, not a composer one: list it as an external TUI row
 *  (`mode: "tui"`, `externalTui`). The web UI shows its transcript read-only and never attaches (the terminal owns the
 *  PTY). A claude-ui TUI Session that owns the transcript keeps its own row.
 *
 *  `knownTui` is the remembered set of transcripts that were terminal conversations (transcript-kind.ts). A terminal
 *  CLI deletes its holder when it exits, so without the set the row would fall back to the SDK catalogue's composer row.
 *  It stays a TUI row, `exited` (read-only; Continue in TUI can resume it). An SDK CLI holding the conversation right
 *  now keeps its composer row: it is live there, not in a terminal. A handoff flips the remembered kind to `sdk`, which
 *  removes it from `knownTui`: the next list is the SDK row, no longer marked external (GH-22). */
export function markExternalTui(items: Iterable<SessionListItem>, holders: ReadonlyMap<string, LiveHolder>, ownedByTui: ReadonlySet<string>, knownTui: ReadonlySet<string> = new Set()): void {
  for (const s of items) {
    if (s.mode === "tui" || ownedByTui.has(s.id)) continue;
    const holder = holders.get(s.id);
    if (holder?.sdk) continue;
    // A remembered conversation needs its transcript to show read-only; a live holder always has one.
    if (!holder && (s.transcript !== true || !knownTui.has(s.id))) continue;
    s.mode = "tui";
    s.externalTui = true;
    s.terminalId = tuiTerminalId(s.id);
    s.tuiState = !holder ? "exited" : holder.status === "busy" ? "running" : holder.status === "waiting" ? "needs_input" : "idle";
    // The row state has no `exited`; the TUI channel carries it (an exited row maps to idle, as the manager's rows do).
    s.state = s.tuiState === "exited" ? "idle" : s.tuiState;
    s.permissionModes = [];
    s.live = undefined;
  }
}
