<script module lang="ts">
  /** Closers of the open context menus by root: only one may be open. bits-ui dismisses only its top-most layer on an
   *  outside interaction, so opening a second menu (right click on another row) left the first one open for good. */
  const openMenus = new Map<symbol, () => void>();
</script>

<script lang="ts">
  import { ContextMenu as M } from "bits-ui";
  import type { Snippet } from "svelte";

  /** `modal` is accepted for parity (bits-ui menus are modal when a pointer-blocking layer is wanted: use `preventScroll` on content). */
  type Props = { open?: boolean; onOpenChange?: (open: boolean) => void; onOpenChangeComplete?: (open: boolean) => void; dir?: "ltr" | "rtl"; modal?: boolean; children?: Snippet };
  let { open = $bindable(false), onOpenChange, modal: _modal, children, ...rest }: Props = $props();
  const id = Symbol("context-menu");
  $effect(() => {
    if (!open) {
      openMenus.delete(id);
      return;
    }
    for (const [other, close] of [...openMenus]) if (other !== id) close();
    openMenus.set(id, () => {
      open = false;
      onOpenChange?.(false);
    });
    return () => {
      openMenus.delete(id);
    };
  });
</script>

<M.Root bind:open {onOpenChange} {...rest}>{@render children?.()}</M.Root>
