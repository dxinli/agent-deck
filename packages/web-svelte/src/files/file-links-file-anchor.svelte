<script lang="ts">
  // A relative link travels as `streamdown:file/<target>` (see fileLinks): a button that opens the file.
  import { FILE_LINK, fileRef, linkRef, percentDecoded } from "@web/file-refs.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import SdLink from "@/markdown/sd-link.svelte";
  import { attrsOf } from "@/markdown/hast";
  import type { NodeProps } from "@/markdown/context";
  import { refClass, target } from "./file-links-target.ts";

  let { node, children }: NodeProps = $props();
  const tg = target();
  const href = $derived(typeof node.properties?.href === "string" ? node.properties.href : undefined);
  const file = $derived(href?.startsWith(FILE_LINK) ? decodeURIComponent(href.slice(FILE_LINK.length)) : undefined);
  const ref = $derived(file !== undefined && tg.open && tg.base ? (fileRef(percentDecoded(file), tg.base, tg.root) ?? linkRef(file, tg.base, tg.root)) : undefined);
</script>

{#if file === undefined}
  <SdLink {node} attrs={attrsOf(node)}>{@render children?.()}</SdLink>
{:else if !ref}
  <span>{@render children?.()}</span>
{:else}
  <button type="button" class={`text-primary ${refClass}`} title={t("files.openInDialog")} onclick={() => tg.open!(ref.path, ref.line)}>{@render children?.()}</button>
{/if}
