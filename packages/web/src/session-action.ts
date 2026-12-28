// Pure session action types and menu classes (no React); session-actions.tsx re-exports them.

/** Actions of a TUI Session row or an external terminal conversation: no SDK or worker actions. */
export type SessionAction = "rename" | "rename-inline" | "restart" | "close" | "delete" | "copy-id";

/**
 * What a session menu offers. An owned TUI Session can be renamed, closed while its terminal runs, resumed once it exited and
 * deleted (Delete closes/kills tmux and hides the conversation, so it is offered while running too). An external terminal
 * conversation stays read-only while its terminal holds it; once exited it resumes like a TUI Session and can be deleted
 * (hidden from the list until the CLI's own cleanup removes its transcript). `copyId` offers Copy session ID.
 */
export type ActionTarget = { title: string; exited?: boolean; external?: boolean; copyId?: boolean; /** The CLI's capability table allows adopting an external conversation (absent = yes, older daemons). */ canContinue?: boolean };

export const POPUP =
  "z-50 min-w-40 max-h-(--available-height) overflow-y-auto overscroll-contain rounded-2xl border bg-popover p-1 text-popover-foreground text-sm shadow-floating outline-none origin-(--transform-origin) transition-[scale,opacity] duration-100 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0 motion-reduce:transition-none";
export const ITEM =
  "flex h-8 cursor-pointer select-none items-center rounded-md px-2 outline-none data-disabled:cursor-not-allowed data-disabled:text-muted-foreground data-highlighted:bg-secondary max-md:h-11";