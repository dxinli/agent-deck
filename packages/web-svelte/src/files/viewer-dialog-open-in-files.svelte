<script lang="ts">
  // Header button: the file in the Files tab (editable, with the tree), at `line` when the viewer shows one.
  import SquareArrowOutUpRightIcon from "@lucide/svelte/icons/square-arrow-out-up-right";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";

  let { path, line, onOpen }: { path: string; line?: number; onOpen?: (path: string, line?: number) => void } = $props();
</script>

{#if onOpen}
  <Button size="icon-sm" variant="ghost" class="max-md:size-11" onclick={() => onOpen(path, line)} title={t("files.viewer.openInFiles")} aria-label={t("files.viewer.openInFiles")} data-testid="viewer-open-editor">
    <SquareArrowOutUpRightIcon />
  </Button>
{/if}
