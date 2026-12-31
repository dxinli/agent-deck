<script lang="ts">
  // Shared detail dialog of the work panes (Spec, Tickets, Artifacts): a centered modal with a Preview/Edit toggle, Save,
  // Esc/backdrop/close with an unsaved-changes confirmation, focus trapped inside and returned to the opener on close.
  import XIcon from "@lucide/svelte/icons/x";
  import type { Snippet } from "svelte";
  import { trapTab } from "@web/focus-trap.ts";
  import { Button } from "@/components/ui/button";
  import { Dialog, DialogBackdrop, DialogPopup, DialogPortal, DialogTitle } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";

  type Mode = "preview" | "edit";

  interface Props {
    open: boolean;
    title: string;
    /** The element focused when the dialog opened; focus returns to it on close. */
    opener?: HTMLElement | null;
    /** Shows the Preview/Edit toggle and enables the edit snippet. */
    editable?: boolean;
    mode?: Mode;
    onModeChange?: (mode: Mode) => void;
    /** Unsaved edits: closing asks for confirmation and the preview shows a notice. */
    dirty?: boolean;
    canSave?: boolean;
    saving?: boolean;
    onSave?: () => void;
    /** Called when the dialog may close (clean, or after the user confirmed discarding). */
    onClose: () => void;
    /** Extra controls in the header before the close button. */
    headerActions?: Snippet;
    /** A bar under the header (conflict bar, error). */
    banner?: Snippet;
    preview?: Snippet;
    edit?: Snippet;
    /** Extra controls pinned to the bottom of the dialog (Workflow actions). */
    footer?: Snippet;
  }

  let { open, title, opener, editable = false, mode = "preview", onModeChange, dirty = false, canSave = false, saving = false, onSave, onClose, headerActions, banner, preview, edit, footer }: Props = $props();

  let confirm = $state(false);
  let lastOpener: HTMLElement | null | undefined;
  // Esc that CodeMirror's search panel already handled (it closes the panel) must not close the dialog.
  let escHandled = false;

  $effect.pre(() => {
    if (open) lastOpener = opener;
  });
  $effect(() => {
    if (!dirty) confirm = false;
  });
  $effect(() => {
    if (!open) confirm = false;
  });

  function requestClose() {
    if (dirty) {
      confirm = true;
      return;
    }
    onClose();
  }

  function discard() {
    confirm = false;
    onClose();
  }

  function onEscape(e: KeyboardEvent) {
    if (escHandled) {
      e.preventDefault();
      return;
    }
    if (dirty || confirm) {
      e.preventDefault();
      confirm = dirty ? !confirm : false;
    }
  }

  function onOutside(e: Event) {
    if (dirty) {
      e.preventDefault();
      confirm = true;
    }
  }

  const iconBtn = "max-md:size-11 pointer-coarse:size-11";
</script>

<Dialog open={open} onOpenChange={(o) => !o && onClose()}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" data-testid="work-dialog-backdrop" />
    <DialogPopup
      finalFocus={() => (lastOpener?.isConnected ? lastOpener : true)}
      onkeydown={(e: KeyboardEvent) => {
        if (e.key === "Escape") escHandled = e.defaultPrevented;
        trapTab(e as never);
      }}
      onEscapeKeydown={onEscape}
      onInteractOutside={onOutside}
      aria-modal="true"
      data-testid="work-detail-dialog"
      class="fixed inset-0 z-50 m-auto flex h-[min(100dvh-32px,90dvh)] w-[min(100vw-32px,1200px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:h-dvh max-sm:w-full max-sm:rounded-none"
    >
      <div class="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b py-1 pr-2 pl-4">
        <DialogTitle class="min-w-0 flex-1 truncate font-medium text-[15px] tracking-[-0.13px]">{title}</DialogTitle>
        {#if editable}
          <div class="flex rounded-md bg-secondary p-0.5" role="group" aria-label={t("app.work.dialog.mode")}>
            {#each ["preview", "edit"] as const as m (m)}
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={mode === m}
                class={`max-md:h-11 pointer-coarse:h-11 ${mode === m ? "bg-card shadow-xs hover:bg-card" : ""}`}
                onclick={() => onModeChange?.(m)}
                data-testid={`work-mode-${m}`}
              >
                {m === "preview" ? t("app.work.dialog.preview") : t("app.work.dialog.edit")}
              </Button>
            {/each}
          </div>
        {/if}
        {@render headerActions?.()}
        {#if editable && mode === "edit"}
          <Button size="xs" class="max-md:h-11 pointer-coarse:h-11" disabled={!canSave || saving} onclick={onSave} data-testid="work-save">
            {t("app.work.dialog.save")}
          </Button>
        {/if}
        <Button variant="ghost" size="icon-sm" class={iconBtn} aria-label={t("app.work.dialog.close")} data-testid="work-dialog-close" onclick={requestClose}>
          <XIcon class="size-4" />
        </Button>
      </div>
      {#if confirm}
        <div class="flex flex-wrap items-center gap-2 border-b bg-warning/10 px-3 py-2 text-xs" role="alert" data-testid="work-discard-confirm">
          <span class="flex-1">{t("app.work.dialog.discardTitle")}</span>
          <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" onclick={() => (confirm = false)} data-testid="work-keep-editing">
            {t("app.work.dialog.keepEditing")}
          </Button>
          <Button size="xs" variant="destructive" class="max-md:h-11 pointer-coarse:h-11" onclick={discard} data-testid="work-discard">
            {t("app.work.dialog.discard")}
          </Button>
        </div>
      {/if}
      {@render banner?.()}
      <div class="flex min-h-0 flex-1 flex-col">
        {#if editable && mode === "edit"}
          <div class="flex min-h-0 flex-1 flex-col">{@render edit?.()}</div>
        {:else}
          {#if dirty}
            <p class="shrink-0 border-b bg-warning/10 px-3 py-1.5 text-xs" role="status" data-testid="work-unsaved-notice">
              {t("app.work.dialog.unsavedNotice")}
            </p>
          {/if}
          <div class="min-h-0 flex-1 overflow-auto" data-testid="work-preview">{@render preview?.()}</div>
        {/if}
      </div>
      {@render footer?.()}
    </DialogPopup>
  </DialogPortal>
</Dialog>
