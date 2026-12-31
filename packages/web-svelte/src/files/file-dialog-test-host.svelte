<script lang="ts">
  // Test-only: the Files tab list and the file dialog on one editor store, as App wires them.
  import { untrack } from "svelte";
  import type { connect } from "@web/client.ts";
  import type { createEditorStore } from "@web/editor-store.ts";
  import FileDialog from "./file-dialog.svelte";
  import FilesPanel from "./files-panel.svelte";

  let {
    client,
    store,
    onSend,
    startOpen,
  }: {
    client: ReturnType<typeof connect>;
    store: ReturnType<typeof createEditorStore>;
    onSend?: (m: string) => void;
    startOpen?: boolean;
  } = $props();
  let open = $state(untrack(() => !!startOpen));
  let opener = $state<HTMLElement | null>(null);
</script>

<div data-testid="side">
  <FilesPanel
    {client}
    cwd="/p"
    onSend={onSend ?? (() => {})}
    onOpenFile={(path, o) => {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void store.open(path, { cwd: "/p", preview: o?.pinned ? false : true, focusEditor: o?.focusEditor });
      open = true;
    }}
    showTree
    onToggleTree={() => {}}
    editors={store}
  />
</div>
<FileDialog
  {open}
  {opener}
  {client}
  cwd="/p"
  {store}
  onClose={() => (open = false)}
  onSend={(m) => {
    open = false;
    onSend?.(m);
  }}
/>
