<script lang="ts">
  // Grill modal of the Work pane header: asks for a non-empty topic and starts a targetless Grilling Workflow run.
  import { trapTab } from "@web/focus-trap.ts";
  import { Button } from "@/components/ui/button";
  import { Dialog, DialogBackdrop, DialogPopup, DialogPortal, DialogTitle } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";

  interface Props {
    open: boolean;
    busy?: boolean;
    error?: string;
    /** The element focused when the dialog opened; focus returns to it on close. */
    opener?: HTMLElement | null;
    onClose: () => void;
    onSubmit: (topic: string) => void;
  }

  let { open, busy = false, error = "", opener, onClose, onSubmit }: Props = $props();

  let topic = $state("");
  let localError = $state("");
  let inputEl = $state<HTMLInputElement | null>(null);
  let lastOpen = false;

  $effect(() => {
    if (open && !lastOpen) {
      topic = "";
      localError = "";
    }
    lastOpen = open;
  });
  $effect(() => {
    if (open && inputEl) inputEl.focus();
  });

  function submit(e?: SubmitEvent) {
    e?.preventDefault();
    if (busy) return;
    const value = topic.trim();
    if (!value) {
      localError = t("app.work.grill.required");
      return;
    }
    localError = "";
    onSubmit(value);
  }
</script>

<Dialog open={open} onOpenChange={(o) => !o && onClose()}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" data-testid="work-grill-backdrop" />
    <DialogPopup
      finalFocus={() => (opener?.isConnected ? opener : true)}
      onkeydown={(e: KeyboardEvent) => trapTab(e as never)}
      aria-modal="true"
      data-testid="work-grill-dialog"
      class="fixed inset-0 z-50 m-auto flex h-fit w-[min(100vw-32px,440px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:w-full max-sm:rounded-none"
    >
      <form onsubmit={submit} class="flex flex-col gap-3 p-4" data-testid="work-grill-form">
        <DialogTitle class="font-medium text-[15px] tracking-[-0.13px]">{t("app.work.grill.title")}</DialogTitle>
        <label class="flex flex-col gap-1 text-xs">
          <span class="text-muted-foreground">{t("app.work.grill.topic")}</span>
          <input
            bind:this={inputEl}
            bind:value={topic}
            type="text"
            maxlength="1000"
            aria-label={t("app.work.grill.topic")}
            placeholder={t("app.work.grill.topicPlaceholder")}
            class="h-8 rounded-md border bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            data-testid="work-grill-topic"
          />
        </label>
        {#if localError || error}
          <p role="alert" class="text-destructive text-xs" data-testid="work-grill-error">{localError || error}</p>
        {/if}
        <div class="flex justify-end gap-1.5">
          <Button size="sm" variant="ghost" class="max-md:h-11 pointer-coarse:h-11" onclick={onClose} data-testid="work-grill-cancel">{t("app.work.grill.cancel")}</Button>
          <Button type="submit" size="sm" class="max-md:h-11 pointer-coarse:h-11" disabled={busy} data-testid="work-grill-submit">{t("app.work.grill.start")}</Button>
        </div>
      </form>
    </DialogPopup>
  </DialogPortal>
</Dialog>
