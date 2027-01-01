<script lang="ts">
  // "Open project" dialog (OpenCode dialog-select-directory): browse folders inside the allowlisted roots with type-ahead.
  // Click a folder to list its subfolders, Enter or "Open" picks it; the daemon remembers it as a project.
  // The target Side is the one selected in the sidebar (ADR-0048): the dialog has no separate Side chooser.
  import XIcon from "@lucide/svelte/icons/x";
  import { LOCAL_SIDE, type FsEntry, type SideInfo, type RecentProject } from "@agent-deck/protocol";
  import { usableSides } from "@web/side-info.ts";
  import { trapTab } from "@web/focus-trap.ts";
  import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";
  import SidePicker from "./open-project-side-picker.svelte";
  import UrlField from "./open-project-url-field.svelte";
  import { ProjectFormState } from "./open-project-form.svelte.ts";
  import type { ProjectMode, CloneProgress } from "./open-project.types.ts";

  interface Props {
    /** `new` and `clone` (GH-1018): the browser picks the parent folder and a form below it (the repository URL above it) replaces "Open". */
    mode?: ProjectMode;
    /** New project: rejects with the daemon's refusal. */
    onCreate?: (a: { parent: string; name: string; gitInit: boolean; side?: string }) => Promise<unknown>;
    /** Clone: `id` names it for `onCancelClone`; `onProgress` gets the progress lines. Rejects with the daemon's refusal (`cancelled` after a cancel). */
    onClone?: (a: { parent: string; url: string; name: string; id: string; side?: string }, onProgress: (p: CloneProgress) => void) => Promise<unknown>;
    onCancelClone?: (a: { parent: string; id: string; side?: string }) => Promise<unknown>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    list: (path?: string, side?: string) => Promise<FsEntry[]>;
    onPick: (cwd: string, side?: string) => Promise<unknown>;
    sides?: SideInfo[];
    /** Side of a recent project. */
    sideOf?: (cwd: string) => string;
    /** Projects that are not added but have sessions, newest first: offered above the folders (OpenCode's "Recent projects"). */
    recent?: RecentProject[];
    /** Side selected in the sidebar; Open project has no separate Side selector. */
    side?: string;
    /** Gets the focus when the dialog closes after a pick, when it exists; a cancel gives it back to the opener. */
    finalFocus?: HTMLElement | null /* bindable: ref -> $bindable element */;
  }

  let { open, onOpenChange, list, onPick, recent, finalFocus = $bindable(), sides: listed, side: requested = LOCAL_SIDE, sideOf = () => LOCAL_SIDE, mode = "open", onCreate, onClone, onCancelClone }: Props = $props();

  // Open project follows the sidebar's Side (this Hub or a ready Configured Side); no separate Side list here.
  const sides = $derived(usableSides(listed));
  const side = $derived(requested === LOCAL_SIDE || sides.some((s) => s.id === requested) ? requested : LOCAL_SIDE);
  const shownRecent = $derived((recent ?? []).filter((r) => sideOf(r.cwd) === side));
  let input = $state<HTMLInputElement | null>(null);
  // Set when a pick starts: the parent closes the dialog before onPick resolves.
  let picked = false;
  $effect(() => void (open && (picked = false)));
  const form = new ProjectFormState(
    () => mode,
    () => open,
    () => ({ onCreate, onClone, onCancelClone }),
  );
  const title = $derived(mode === "new" ? "sidebar.op.newTitle" : mode === "clone" ? "sidebar.op.cloneTitle" : "sidebar.op.title");
  const pick = async (cwd: string, side?: string) => {
    picked = true;
    try {
      await (side ? onPick(cwd, side) : onPick(cwd));
    } catch (e) {
      picked = false;
      throw e;
    }
  };
  const initialFocus = () => (mode === "clone" ? form.urlRef : mode === "new" ? (form.nameRef ?? input ?? true) : input);
</script>

<!-- A running clone ends by its own result or Cancel: Esc and a click outside do not close the dialog. -->
<Dialog bind:open={() => open, (o) => (o || !form.running) && onOpenChange(o)}>
  <DialogContent
    {initialFocus}
    finalFocus={() => (picked && finalFocus) || true}
    onkeydown={trapTab}
    class="-translate-x-1/2 fixed top-[max(48px,calc((100dvh-480px)/2))] left-1/2 z-50 flex max-h-[min(100dvh-96px,var(--op-h,480px))] w-[min(100vw-24px,640px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none"
    style={mode === "open" ? undefined : "--op-h: 640px"}
    data-testid="open-project-dialog"
    aria-modal="true"
  >
    <div class="flex items-center gap-2 py-2 pr-2 pl-4">
      <DialogTitle class="flex-1 font-medium text-[15px] tracking-[-0.13px]">{t(title)}</DialogTitle>
      {#if !form.running}
        <DialogClose aria-label={t("sidebar.close")} class="grid size-7 place-items-center rounded-md text-faint outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:size-11">
          <XIcon class="size-4" />
        </DialogClose>
      {/if}
    </div>
    {#if mode === "clone"}<UrlField {form} />{/if}
    <SidePicker bind:input {list} onPick={pick} recent={shownRecent} {mode} {form} sides={listed} {side} />
  </DialogContent>
</Dialog>
