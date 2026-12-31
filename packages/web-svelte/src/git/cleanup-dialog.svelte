<script lang="ts">
  // Clean up dialog (GH-377): bulk removal of worktrees and workers with daemon-computed safety badges.
  import type { SessionListItem, SessionState, Worktree } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import type { CleanupResult, CleanupScope } from "@web/cleanup.ts";
  import { Dialog } from "@/components/ui/dialog";
  import Body from "./cleanup-dialog-body.svelte";

  type Props = {
    scope?: CleanupScope;
    /** The Side owning the scope (ADR 0046): its worktree requests name it explicitly. */
    side?: string;
    list: SessionListItem[];
    worktrees: Record<string, Worktree[]>;
    state: (s: SessionListItem) => SessionState;
    request: <T>(m: Request) => Promise<T>;
    onClose: () => void;
    /** After a run (also when the dialog was closed meanwhile): the app refreshes its list and reports the result. */
    onDone: (result: CleanupResult) => void;
    /** A worktree's removal starts / ends: the sidebar shows its row as Removing…. */
    onRemoving: (path: string, on: boolean) => void;
  };
  let { scope, side, list, worktrees, state, request, onClose, onDone, onRemoving }: Props = $props();
</script>

<!-- Esc and an outside press close it like Cancel, also during a run: the run goes on and the app reports the result. -->
<Dialog bind:open={() => scope !== undefined, (open) => !open && onClose()}>
  {#if scope}
    <Body {scope} {side} {list} {worktrees} {state} {request} {onClose} {onDone} {onRemoving} />
  {/if}
</Dialog>
