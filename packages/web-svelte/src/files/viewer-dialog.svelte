<script lang="ts">
  // Popup viewer: a modal dialog showing a file, a diff, a plan or the Changes view opened from the timeline or the palette
  //. Esc or Close closes it; focus is trapped and returns to the control that opened it.
  import { LOCAL_SIDE } from "@agent-deck/protocol";
  import { trapTab } from "@web/focus-trap.ts";
  import { withSide } from "@web/side-client.ts";
  import type { RepoList } from "@web/repo-choice.ts";
  import type { SessionView } from "@web/store.ts";
  import { shownPrompt } from "@/components/app/config-dialog.svelte";
  import { Dialog, DialogBackdrop, DialogPopup, DialogPortal } from "@/components/ui/dialog";
  import Content from "./viewer-dialog-content.svelte";
  import type { Client, PopupTarget } from "./viewer-dialog.types.ts";

  interface Props {
    target: PopupTarget | undefined;
    /** The element focused when the popup opened; focus returns to it on close, else to the prompt box. */
    opener?: HTMLElement | null;
    client: Client;
    cwd: string;
    /** The Side the viewer reads from (ADR 0048); absent: Hub-local. */
    side?: string;
    view?: SessionView;
    sessionId?: string;
    /** `git.repos` of the pane's cwd (App); see ChangesPanel. */
    repos?: RepoList;
    ignoreSubmodules?: boolean;
    /** The project folder (key of the per-project commit message instruction). */
    project?: string;
    /** Why commit message generation is unavailable for the session's CLI (GH-54); undefined = available. */
    generateGap?: string;
    onClose: () => void;
    /** Opens `path` in the Files tab (at `line`) and closes the viewer. */
    onOpenInEditor: (path: string, line?: number) => void;
  }

  let { target, opener, client: rawClient, cwd, side = LOCAL_SIDE, view, sessionId, repos, ignoreSubmodules, project, generateGap, onClose, onOpenInEditor }: Props = $props();
  const client = $derived(withSide(rawClient, side));

  // Keep the last target while the close transition runs, so the content does not vanish first; same for the opener (App clears it with the target).
  let last: PopupTarget | undefined;
  let lastOpener: HTMLElement | null | undefined;
  const shown = $derived.by(() => {
    if (target) {
      last = target;
      lastOpener = opener;
    }
    return target ?? last;
  });
  // Esc that CodeMirror's search panel already handled (it closes the panel) must not close the dialog.
  let escHandled = false;
</script>

<Dialog bind:open={() => !!target, (o) => !o && onClose()}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" />
    <DialogPopup
      finalFocus={() => (lastOpener?.isConnected ? lastOpener : (shownPrompt() ?? true))}
      onkeydown={(e: KeyboardEvent) => {
        if (e.key === "Escape") escHandled = e.defaultPrevented;
        trapTab(e as never);
      }}
      onEscapeKeydown={(e: KeyboardEvent) => escHandled && e.preventDefault()}
      aria-modal="true"
      data-testid="viewer-dialog"
      data-kind={shown?.kind}
      class="fixed inset-0 z-50 m-auto flex h-[min(100dvh-32px,90dvh)] w-[min(100vw-32px,1200px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:h-dvh max-sm:w-full max-sm:rounded-none"
    >
      {#if shown}
        <Content target={shown} {client} {cwd} {view} {sessionId} {repos} {ignoreSubmodules} {project} {generateGap} {onOpenInEditor} />
      {/if}
    </DialogPopup>
  </DialogPortal>
</Dialog>
