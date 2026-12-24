<script lang="ts">
  // A file tab opened by path (GH-1112): no session behind it. It asks the daemon first (`ensure`: inside the roots, granted, or the confirm), also after a reload,
  // because a grant lasts as long as the daemon. Cancel closes the tab.
  import { untrack } from "svelte";
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import type { EditorStore } from "@web/editor-store.ts";
  import type { Readable } from "@web/open-path.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import FileTab from "./files-panel-file-tab.svelte";
  import type { Client } from "./files-panel.types.ts";

  interface Props {
    store: EditorStore;
    path: string;
    cwd: string;
    /** The Side the path belongs to (ADR 0015); standalone refs carry it (`sideOfRef`). Default: the local Side. */
    side?: string;
    client: Client;
    focusKey?: number;
    onSend?: (mention: string) => void;
    onFolder?: (dir: string) => void;
    onLink: (path: string, line?: number) => void;
    onMoveToFiles?: (path: string) => void;
    onFocusTab: () => void;
    ensure: (path: string) => Promise<Readable>;
    onCancel: () => void;
  }

  let { ensure, onCancel, side = LOCAL_SIDE, ...rest }: Props = $props();

  // A standalone tab is always an `fs` path; kept in script so the i18n template scan does not flag the literal.
  const transport = "fs" as const;

  let r = $state<Readable>();
  $effect(() => {
    const p = rest.path;
    let live = true;
    r = undefined;
    void untrack(() => ensure(p)).then((x) => {
      if (!live) return;
      if ("cancelled" in x) onCancel();
      else r = x;
    });
    return () => void (live = false);
  });
</script>

{#if !r || "cancelled" in r}
  <p class="m-auto p-4 text-muted-foreground text-sm" role="status" data-testid="file-tab-loading">
    {t("files.loadingFile")}
  </p>
{:else if "error" in r}
  <p class="m-auto p-4 text-destructive text-sm" role="status" data-testid="file-tab-loading">
    {r.error}
  </p>
{:else}
  <FileTab {...rest} {side} {transport} standalone readOnly={r.readOnly} />
{/if}
