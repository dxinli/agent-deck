<script lang="ts">
  // Handoff dialog (ADR-0055): from this pane's source Session to a new or an existing receiving TUI Session.
  import { CLI_NAMES, type CliName, type HandoffCandidate, type HandoffTarget } from "@agent-deck/protocol";
  import { trapTab } from "@web/focus-trap.ts";
  import { Button } from "@/components/ui/button";
  import { Dialog, DialogBackdrop, DialogPopup, DialogPortal, DialogTitle } from "@/components/ui/dialog";
  import { t } from "@/lib/runes/i18n.svelte";

  interface Props {
    open: boolean;
    busy?: boolean;
    error?: string;
    candidates: HandoffCandidate[];
    sourceCli: CliName;
    sourceCwd: string;
    existingFiles?: { path: string; mtimeMs: number }[];
    opener?: HTMLElement | null;
    onClose: () => void;
    onSubmit: (focus: string, target: HandoffTarget, filePath?: string) => void;
  }

  let { open, busy = false, error = "", candidates, sourceCli, sourceCwd, existingFiles = [], opener, onClose, onSubmit }: Props = $props();

  let focus = $state("");
  let sourceMode = $state<"new" | "existingDoc">("new");
  let selectedFile = $state("");
  let mode = $state<"new" | "existing">("new");
  let cli = $state<CliName>("claude");
  let cwd = $state("");
  let targetSessionId = $state("");
  let localError = $state("");
  let inputEl = $state<HTMLInputElement | null>(null);
  let lastOpen = false;

  $effect(() => {
    if (open && !lastOpen) {
      focus = "";
      sourceMode = "new";
      selectedFile = existingFiles[0]?.path ?? "";
      mode = "new";
      cli = sourceCli;
      cwd = sourceCwd;
      targetSessionId = candidates[0]?.id ?? "";
      localError = "";
    }
    lastOpen = open;
  });
  $effect(() => {
    if (open && inputEl) inputEl.focus();
  });
  $effect(() => {
    if (open && mode === "existing" && !targetSessionId && candidates.length > 0) targetSessionId = candidates[0]!.id;
  });

  function submit(e?: SubmitEvent) {
    e?.preventDefault();
    if (busy) return;
    localError = "";
    let target: HandoffTarget;
    if (mode === "new") {
      const targetCwd = cwd.trim();
      if (!targetCwd) {
        localError = t("app.handoff.error.cwd");
        return;
      }
      target = { mode: "new", cli, cwd: targetCwd };
    } else {
      const id = (targetSessionId || candidates[0]?.id || "").trim();
      if (!id) {
        localError = t("app.handoff.error.noTarget");
        return;
      }
      target = { mode: "existing", sessionId: id };
    }
    onSubmit(focus.trim(), target, sourceMode === "existingDoc" && selectedFile ? selectedFile : undefined);
  }
</script>

<Dialog {open} onOpenChange={(o) => !o && onClose()}>
  <DialogPortal>
    <DialogBackdrop class="fixed inset-0 z-50 bg-overlay" data-testid="handoff-backdrop" />
    <DialogPopup
      finalFocus={() => (opener?.isConnected ? opener : true)}
      onkeydown={(e: KeyboardEvent) => trapTab(e as never)}
      aria-modal="true"
      data-testid="handoff-dialog"
      class="fixed inset-0 z-50 m-auto flex h-fit w-[min(100vw-32px,460px)] flex-col overflow-hidden rounded-2xl border bg-card text-foreground shadow-floating outline-none max-sm:w-full max-sm:rounded-none"
    >
      <form onsubmit={submit} class="flex flex-col gap-3 p-4" data-testid="handoff-form">
        <DialogTitle class="font-medium text-[15px] tracking-[-0.13px]">{t("app.handoff.title")}</DialogTitle>
        <label class="flex flex-col gap-1 text-xs">
          <span class="text-muted-foreground">{t("app.handoff.focus")}</span>
          <input
            bind:this={inputEl}
            bind:value={focus}
            type="text"
            maxlength="1000"
            aria-label={t("app.handoff.focus")}
            placeholder={t("app.handoff.focusPlaceholder")}
            class="h-8 rounded-md border bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            data-testid="handoff-focus"
          />
        </label>
        {#if existingFiles.length > 0}
          <fieldset class="flex flex-col gap-1.5 rounded-md bg-muted/30 p-2 text-xs" data-testid="handoff-source-mode">
            <legend class="text-muted-foreground">{t("app.handoff.sourceModeLabel")}</legend>
            <label class="flex items-center gap-2 text-sm">
              <input type="radio" name="handoff-source-mode" value="new" checked={sourceMode === "new"} onchange={() => (sourceMode = "new")} data-testid="handoff-source-new" />
              {t("app.handoff.sourceNew")}
            </label>
            <label class="flex items-center gap-2 text-sm">
              <input type="radio" name="handoff-source-mode" value="existingDoc" checked={sourceMode === "existingDoc"} onchange={() => (sourceMode = "existingDoc")} data-testid="handoff-source-existing" />
              {t("app.handoff.sourceExisting")}
            </label>
            {#if sourceMode === "existingDoc"}
              <select bind:value={selectedFile} class="h-8 rounded-md border bg-background px-2 text-xs outline-none" data-testid="handoff-existing-file">
                {#each existingFiles as f (f.path)}<option value={f.path}>{f.path.split("/").pop()}</option>{/each}
              </select>
            {/if}
          </fieldset>
        {/if}
        <fieldset class="flex flex-col gap-1.5 text-xs">
          <legend class="mb-1 text-muted-foreground">{t("app.handoff.targetLabel")}</legend>
          <label class="flex items-center gap-2 text-sm">
            <input type="radio" name="handoff-mode" value="new" checked={mode === "new"} onchange={() => (mode = "new")} data-testid="handoff-mode-new" />
            {t("app.handoff.targetNew")}
          </label>
          <label class="flex items-center gap-2 text-sm">
            <input type="radio" name="handoff-mode" value="existing" checked={mode === "existing"} onchange={() => (mode = "existing")} data-testid="handoff-mode-existing" />
            {t("app.handoff.targetExisting")}
          </label>
        </fieldset>
        {#if mode === "new"}
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label class="flex flex-col gap-1 text-xs">
              <span class="text-muted-foreground">{t("app.handoff.cli")}</span>
              <select bind:value={cli} class="h-8 rounded-md border bg-background px-2 text-sm outline-none" data-testid="handoff-cli">
                {#each CLI_NAMES as name (name)}<option value={name}>{name}</option>{/each}
              </select>
            </label>
            <label class="flex flex-col gap-1 text-xs">
              <span class="text-muted-foreground">{t("app.handoff.cwd")}</span>
              <input bind:value={cwd} type="text" class="h-8 rounded-md border bg-background px-2 text-xs outline-none" data-testid="handoff-cwd" />
            </label>
          </div>
        {:else}
          {#if candidates.length === 0}
            <p class="text-muted-foreground text-xs" data-testid="handoff-no-candidates">{t("app.handoff.noCandidates")}</p>
          {:else}
            <label class="flex flex-col gap-1 text-xs">
              <span class="text-muted-foreground">{t("app.handoff.pickTarget")}</span>
              <select bind:value={targetSessionId} class="h-8 rounded-md border bg-background px-2 text-sm outline-none" data-testid="handoff-target-session">
                {#each candidates as c (c.id)}<option value={c.id}>{c.title} · {c.cli} · {c.state}</option>{/each}
              </select>
            </label>
            <p class="text-muted-foreground text-xs">{t("app.handoff.compactHint")}</p>
          {/if}
        {/if}
        {#if localError || error}
          <p role="alert" class="text-destructive text-xs" data-testid="handoff-error">{localError || error}</p>
        {/if}
        <div class="flex justify-end gap-1.5">
          <Button type="button" size="sm" variant="outline" class="max-md:h-11 pointer-coarse:h-11" data-testid="handoff-cancel" onclick={onClose}>{t("app.work.grill.cancel")}</Button>
          <Button type="submit" size="sm" class="max-md:h-11 pointer-coarse:h-11" disabled={busy} data-testid="handoff-submit">{t("app.handoff.submit")}</Button>
        </div>
      </form>
    </DialogPopup>
  </DialogPortal>
</Dialog>
