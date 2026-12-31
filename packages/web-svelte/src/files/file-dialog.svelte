<script lang="ts">
  // File dialog: the file editor popup (tabs + the active file's editor) over the shared editor store.
  // Opened by clicking a file in the Files tab and from the timeline (Read cards, file references). Esc or Close closes it; focus is trapped and returns to the opener.
  import type { GitRepo } from "@agent-deck/protocol";
  import type { EditorStore } from "@web/editor-store.ts";
  import { trapTab } from "@web/focus-trap.ts";
  import type { RepoList } from "@web/repo-choice.ts";
  import { shownPrompt } from "@/components/app/config-dialog.svelte";
  import { Dialog, DialogBackdrop, DialogPopup, DialogPortal } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";
  import DialogClose from "./viewer-dialog-dialog-close.svelte";
  import EditorPane from "./file-editor-pane.svelte";
  import type { Client } from "./files-panel.types.ts";

  interface Props {
    open: boolean;
    /** The element focused when the dialog opened; focus returns to it on close, else to the prompt box. */
    opener?: HTMLElement | null;
    client: Client;
    cwd: string;
    /** The Side of the files (ADR 0015): its editor keys carry it. */
    side?: string;
    store: EditorStore;
    onClose: () => void;
    /** An @mention for the prompt: the caller closes the dialog so the insertion is visible; the drafts stay in the store. */
    onSend: (mention: string) => void;
    onCopy?: (text: string, what: string) => void;
    repos?: RepoList;
    onOpenCommit?: (repo: GitRepo, hash: string) => void;
  }

  let { open, opener, client, cwd, side, store, onClose, onSend, onCopy, repos, onOpenCommit }: Props = $props();

  /** On a device with a mouse (not touch) the keyboard focus is in the editor, so Ctrl+Z works without a click. */
  const finePointer = () => !!window.matchMedia?.("(pointer: fine)").matches;

  // App clears the opener with the dialog, and the close asks finalFocus after that.
  let lastOpener: HTMLElement | null | undefined;
  $effect.pre(() => {
    if (open) lastOpener = opener;
  });
  // Esc that CodeMirror's search panel already handled (it closes the panel) must not close the dialog.
  let escHandled = false;
</script>

<Dialog bind:open={() => open, (o) => !o && onClose()}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" />
    <DialogPopup
      initialFocus={() => (finePointer() ? (store.view.current?.contentDOM ?? true) : true)}
      finalFocus={() => (lastOpener?.isConnected ? lastOpener : (shownPrompt() ?? true))}
      onkeydown={(e: KeyboardEvent) => {
        if (e.key === "Escape") escHandled = e.defaultPrevented;
        trapTab(e as never);
      }}
      onEscapeKeydown={(e: KeyboardEvent) => escHandled && e.preventDefault()}
      aria-modal="true"
      aria-label={t("files.title")}
      data-testid="file-dialog"
      class="fixed inset-0 z-50 m-auto flex h-[min(100dvh-32px,90dvh)] w-[min(100vw-32px,1200px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:h-dvh max-sm:w-full max-sm:rounded-none"
    >
      <!-- Unmounted with `open`: the editor view parks its CodeMirror state in the shared store for the next open. -->
      {#if open}
        <EditorPane {store} {client} {cwd} {side} {onSend} {onCopy} {repos} {onOpenCommit}>
          {#snippet headerEnd()}<DialogClose />{/snippet}
        </EditorPane>
      {/if}
    </DialogPopup>
  </DialogPortal>
</Dialog>
