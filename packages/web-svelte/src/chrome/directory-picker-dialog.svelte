<script lang="ts">
  // Shared directory picker dialog: resume a Missing-cwd Session into one opened Project or one of its worktrees.
  // Ticket #154 reuses the same dialog for a Missing-cwd External terminal conversation.
  import { Dialog } from "@/components/ui/dialog";
  import Body from "./directory-picker-dialog-body.svelte";
  import type { DirectoryPickerOption } from "./directory-picker-dialog.types.ts";

  type Props = {
    open: boolean;
    title: string;
    description?: string;
    /** Target directory prefilled (the original Project root when it is a candidate). */
    initial?: string;
    /** Opened Projects and their existing worktrees (Missing worktree rows excluded). */
    options: readonly DirectoryPickerOption[];
    confirmLabel?: string;
    onConfirm: (cwd: string) => void;
    onClose: () => void;
  };
  let { open, title, description, initial, options, confirmLabel, onConfirm, onClose }: Props = $props();
</script>

<Dialog bind:open={() => open, (o) => !o && onClose()}>
  {#if open}
    <Body {title} {description} {initial} {options} {confirmLabel} {onConfirm} {onClose} />
  {/if}
</Dialog>
