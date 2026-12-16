<script lang="ts">
  import { t } from "@/lib/runes/i18n.svelte";
  import ConfirmDialog from "./session-actions-confirm-dialog.svelte";

  // TUI-only: its delete kills tmux and removes its record; the Claude Code transcript is kept (C5).
  let { title, onConfirm, onCancel }: { title?: string; /** Kept accepted for callers still passing it; every session is a TUI Session. */ tui?: boolean; onConfirm: () => void; onCancel: () => void } = $props();
</script>

<ConfirmDialog
  open={title !== undefined}
  title={t("sidebar.deleteSession.tuiTitle")}
  description={t("sidebar.deleteSession.tuiBody", { title: title ?? "" })}
  confirm={t("sidebar.delete")}
  destructive
  {onConfirm}
  {onCancel}
  testId="delete"
/>
