<script lang="ts">
  import { untrack } from "svelte";
  import XIcon from "@lucide/svelte/icons/x";
  import { trapTab } from "@web/focus-trap.ts";
  import { cn } from "@web/lib/utils";
  import { normalizePath } from "@web/paths.ts";
  import { Button } from "@/components/ui/button";
  import { DialogBackdrop, DialogPopup, DialogPortal, DialogTitle } from "@/components/ui/dialog";
  import type { DirectoryPickerOption } from "./directory-picker-dialog.types.ts";
  import { focusOnMount } from "@/lib/focus-on-mount";
  import { t } from "@/lib/runes/i18n.svelte";

  type Props = {
    title: string;
    description?: string;
    initial?: string;
    options: readonly DirectoryPickerOption[];
    confirmLabel?: string;
    onConfirm: (cwd: string) => void;
    onClose: () => void;
  };
  let { title, description, initial, options, confirmLabel, onConfirm, onClose }: Props = $props();

  // Mounted per open: the draft starts from the prefill.
  // svelte-ignore state_referenced_locally
  let path = $state(initial ?? "");
  const normalized = (p: string) => normalizePath(p.trim());
  const selected = $derived(options.find((o) => normalized(o.path) === normalized(path)));
  const invalid = $derived(!!path.trim() && !selected);
  const choose = (p: string) => (path = p);
  const submit = () => {
    if (!selected) return;
    onConfirm(selected.path);
    onClose();
  };
</script>

<DialogPortal>
  <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" />
  <DialogPopup
    finalFocus={() => true}
    onkeydown={trapTab}
    class="-translate-x-1/2 fixed top-[max(48px,calc((100dvh-520px)/2))] left-1/2 z-50 flex max-h-[min(100dvh-96px,560px)] w-[min(100vw-24px,460px)] flex-col rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:top-0 max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:rounded-none"
    data-testid="directory-picker"
    aria-modal="true"
  >
    <div class="flex items-start gap-2 px-4 pt-4 pb-2">
      <div class="min-w-0 flex-1">
        <DialogTitle class="font-medium text-[15px] tracking-[-0.13px]">{title}</DialogTitle>
        {#if description}<p class="mt-1 text-muted-foreground text-sm">{description}</p>{/if}
      </div>
      <button
        type="button"
        aria-label={t("sidebar.close")}
        onclick={onClose}
        class="grid size-7 shrink-0 place-items-center rounded-md text-faint outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:size-11"
      >
        <XIcon class="size-4" />
      </button>
    </div>
    <form class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-2" onsubmit={(e) => (e.preventDefault(), submit())}>
      <label class="flex flex-col gap-1 text-sm">
        {t("resumeDir.folder")}
        <input
          bind:value={path}
          {@attach focusOnMount}
          spellcheck="false"
          autocomplete="off"
          aria-label={t("resumeDir.folder")}
          class="h-8 w-full rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
          data-testid="directory-picker-input"
        />
      </label>
      {#if !options.length}
        <p class="text-muted-foreground text-sm" data-testid="directory-picker-empty">{t("resumeDir.empty")}</p>
      {:else}
        <div role="listbox" aria-label={t("resumeDir.folder")} class="flex min-h-0 flex-col gap-1 overflow-y-auto py-0.5" data-testid="directory-picker-options">
          {#each options as o (o.path)}
            <button
              type="button"
              role="option"
              aria-selected={selected?.path === o.path}
              onclick={() => choose(o.path)}
              class={cn(
                "flex h-9 w-full shrink-0 flex-col justify-center rounded-md border px-2 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11",
                selected?.path === o.path && "bg-accent",
              )}
              data-testid="directory-picker-option"
              data-path={o.path}
              data-kind={o.kind}
            >
              <span class="truncate font-medium text-sm">{o.label ?? o.path}</span>
              {#if o.label && o.label !== o.path}<span class="truncate text-muted-foreground text-xs">{o.path}</span>{/if}
            </button>
          {/each}
        </div>
      {/if}
      {#if invalid}
        <p class="text-muted-foreground text-xs" data-testid="directory-picker-hint">{t("resumeDir.onlyOpen")}</p>
      {/if}
    </form>
    <div class="flex justify-end gap-2 border-t px-4 py-3">
      <Button variant="ghost" type="button" onclick={onClose} class="max-md:h-11" data-testid="directory-picker-cancel">{t("sidebar.cancel")}</Button>
      <Button type="button" disabled={!selected} onclick={submit} class="max-md:h-11" data-testid="directory-picker-confirm">
        {confirmLabel ?? t("resumeDir.confirm")}
      </Button>
    </div>
  </DialogPopup>
</DialogPortal>
