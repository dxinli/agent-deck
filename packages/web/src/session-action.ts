// Pure session action types and menu classes (no React); session-actions.tsx re-exports them.
import type { QuickCompactGate } from "./store.ts";

export type SessionAction = "rename" | "rename-inline" | "quick-compact" | "archive" | "unarchive" | "restart" | "close" | "handoff-sdk" | "delete" | "copy-id" | "open-tui" | "close-worker" | "remove-worker" | "close-finished" | "remove-closed" | "cleanup-workers";

const CLAUDE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a session row can be resumed into a TUI Session (Continue in TUI): a Claude SDK row with a transcript, and an
 *  external TUI row whose terminal has exited (the conversation is free; a live terminal owns it and the daemon refuses). */
export const canOpenInTui = (s: { id: string; mode?: string; transcript?: boolean; engine?: string; externalTui?: boolean; tuiState?: string }) =>
  (s.mode !== "tui" || (s.externalTui === true && s.tuiState === "exited")) && s.transcript === true && (s.engine ?? "claude") === "claude" && CLAUDE_ID.test(s.id);

/**
 * `busy`: running or needs input; it must be stopped before it can be deleted. `transcript`: false before the first prompt, nothing to rename or archive.
 * `compactGate`: "turn" and "task" disable Quick compact with their reason on a second line; "background" only matters to the confirm the caller shows. `copyId`: offers Copy session ID. `worker`: a worker row (Close worker / Remove worker… instead of Delete…); `closed`: it has no CLI process.
 * `coordinator`: a session with listed workers; counts of the bulk actions. `tui`: a TUI Session row (R15): no Archive/Quick compact
 * (they are SDK operations); Resume when `exited`; Close session while running (A1: the record stays as exited and restartable);
 * Delete kills tmux even while running and removes the record, so it is never disabled by `busy`.
 */
export type ActionTarget = { title: string; archived: boolean; busy: boolean; transcript: boolean; compactGate?: QuickCompactGate; copyId?: boolean; worker?: { closed: boolean }; coordinator?: { finished: number; closed: number; cleanUp?: boolean }; tui?: { exited: boolean; external?: boolean }; /** A Claude transcript that can be resumed as a TUI Session (Continue in TUI). */ resumable?: boolean; /** GH-17: an owned TUI conversation can continue in the SDK once its terminal exited (`disabled` with a reason while running). External terminal rows are ticket 22. */ handoffSdk?: { disabled: boolean; reason?: string } };

export const POPUP =
  "z-50 min-w-40 max-h-(--available-height) overflow-y-auto overscroll-contain rounded-2xl border bg-popover p-1 text-popover-foreground text-sm shadow-floating outline-none origin-(--transform-origin) transition-[scale,opacity] duration-100 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0 motion-reduce:transition-none";
export const ITEM =
  "flex h-8 cursor-pointer select-none items-center rounded-md px-2 outline-none data-disabled:cursor-not-allowed data-disabled:text-muted-foreground data-highlighted:bg-secondary max-md:h-11";
