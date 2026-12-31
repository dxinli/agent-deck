<script lang="ts">
  // Test-only: the editor view of the file dialog, with the old openPath convenience for editor tests.
  import { untrack } from "svelte";
  import type { GitRepo } from "@agent-deck/protocol";
  import type { connect } from "@web/client.ts";
  import { createEditorStore, type EditorStore } from "@web/editor-store.ts";
  import { editorSync } from "@/lib/runes/editor-store.svelte";
  import type { RepoList } from "@web/repo-choice.ts";
  import EditorPane from "./file-editor-pane.svelte";

  let {
    client,
    cwd = "/p",
    side,
    editors,
    openPath,
    openLine,
    openFocus,
    onOpened,
    onSend,
    onCopy,
    repos,
    onOpenCommit,
    sync = true,
  }: {
    client: ReturnType<typeof connect>;
    cwd?: string;
    side?: string;
    editors?: EditorStore;
    openPath?: string;
    openLine?: number;
    openFocus?: boolean;
    onOpened?: () => void;
    onSend?: (mention: string) => void;
    onCopy?: (text: string, what: string) => void;
    repos?: RepoList;
    onOpenCommit?: (repo: GitRepo, hash: string) => void;
    /** Ignored: kept so old test fixtures can pass it. */
    status?: string;
    showTree?: boolean;
    onToggleTree?: () => void;
    watch?: string[];
    /** Run the editor sync (fs.watch / fs.changed) for the store; like the Files panel did. */
    sync?: boolean;
  } = $props();
  const own = untrack(() => editors ?? createEditorStore(() => client));
  const store = $derived(own);
  editorSync(untrack(() => store), untrack(() => client), () => "connected", () => [], () => sync);

  $effect(() => {
    const p = openPath;
    if (!p) return;
    untrack(() => {
      void store.open(p, { cwd, side, line: openLine, focusEditor: openFocus });
      onOpened?.();
    });
  });
</script>

<EditorPane {store} {client} {cwd} {side} {onSend} {onCopy} {repos} {onOpenCommit} />
