<script lang="ts">
  import X from "@lucide/svelte/icons/x";
  import { trapTab } from "@web/focus-trap.ts";
  import { Dialog, DialogBackdrop, DialogClose, DialogPopup, DialogPortal } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";

  /** The enlarged `[Image #N]` of a TUI terminal: the same lightbox as the transcript image thumbnails, loaded on first open. */
  interface Props {
    n: number;
    url: string;
    onClose: () => void;
  }
  let { n, url, onClose }: Props = $props();
</script>

<Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-black/80" />
    <DialogPopup onkeydown={trapTab} aria-label={t("files.image.n", { n })} aria-modal="true" data-testid="image-lightbox" class="-translate-x-1/2 -translate-y-1/2 fixed top-1/2 left-1/2 z-50 outline-none">
      <img src={url} alt={t("files.image.n", { n })} class="block h-auto max-h-[90vh] w-auto max-w-[90vw] rounded-md object-contain" />
      <DialogClose aria-label={t("files.image.close")} class="absolute top-2 right-2 grid size-11 place-items-center rounded-full bg-black/60 text-white outline-none hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-ring">
        <X class="size-5" />
      </DialogClose>
    </DialogPopup>
  </DialogPortal>
</Dialog>