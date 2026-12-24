<script lang="ts">
  // A standalone file tab for a machine file (ADR 0015): `file:@<side>:<path>`, opened from the Filesystem page.
  // It keeps the shared Side + path editor state (transport `machine`) and stays read-only outside the Side's roots
  // even for a Host-local browser, so GH-1112's single-file read-only grant is not widened into whole-directory access.
  import { untrack } from "svelte";
  import type { MachineInfoResult } from "@agent-deck/protocol";
  import type { EditorStore } from "@web/editor-store.ts";
  import type { EditorTransport } from "@web/files.ts";
  import { isPathInside, normalizeMachinePath } from "@web/machine-fs-model.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import FileTab from "@/files/files-panel-file-tab.svelte";
  import type { Client } from "./machine-fs.types";

  type Props = {
    store: EditorStore;
    path: string;
    cwd: string;
    side: string;
    client: Client;
    focusKey?: number;
    onSend?: (mention: string) => void;
    onFolder?: (dir: string) => void;
    onLink: (path: string, line?: number) => void;
    onMoveToFiles?: (path: string) => void;
    onFocusTab: () => void;
  };

  let { store, path, cwd, side, client, focusKey, onSend, onFolder, onLink, onMoveToFiles, onFocusTab }: Props = $props();
  const transport = "machine" as EditorTransport;
  let info = $state.raw<MachineInfoResult>();
  let failed = $state(false);

  $effect(() => {
    const s = side;
    untrack(() => {
      info = undefined;
      failed = false;
      void client
        .request<MachineInfoResult>({ type: "machine.info", side: s })
        .then((r) => (info = r))
        .catch(() => (failed = true));
    });
  });

  /** Outside every allowlisted root of this Side: the standalone file tab stays read-only (GH-1112). */
  const readOnly = $derived.by(() => {
    if (!info) return false;
    const p = normalizeMachinePath(path);
    if (!p) return true;
    return !info.roots.some((r) => {
      const root = normalizeMachinePath(r);
      return !!root && isPathInside(root, p);
    });
  });
</script>

{#if failed}
  <p class="m-auto p-4 text-destructive text-sm" role="status" data-testid="machine-file-tab-loading">{t("files.notConnected")}</p>
{:else if info}
  <FileTab {store} {path} {cwd} {side} {transport} {client} {focusKey} {onSend} {onFolder} {onLink} {onMoveToFiles} {onFocusTab} viewReadOnly={readOnly} />
{:else}
  <p class="m-auto p-4 text-muted-foreground text-sm" role="status" data-testid="machine-file-tab-loading">{t("files.loadingFile")}</p>
{/if}
