<script lang="ts">
  // One provider profile file row: a role label and hint, a styled choose / replace control with drag & drop,
  // and the selected file name with a remove action. The native input stays hidden so its text never leaks the
  // browser's language or platform styling into Settings.
  import FileTextIcon from "@lucide/svelte/icons/file-text";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "@/components/ui/button";
  import { cn } from "@web/lib/utils";
  import { t } from "@/lib/runes/i18n.svelte";

  type Props = {
    inputId: string;
    filenameId: string;
    label: string;
    hint: string;
    chooseLabel: string;
    accept: string;
    fileName?: string;
    optional?: boolean;
    onPick: (event: Event) => void;
    onDropFile: (file: File) => void;
    onClear: () => void;
  };
  let { inputId, filenameId, label, hint, chooseLabel, accept, fileName, optional = false, onPick, onDropFile, onClear }: Props = $props();

  let input = $state<HTMLInputElement>();
  let dragging = $state(false);
  const labelId = $derived(`${inputId}-label`);
  const hintId = $derived(`${inputId}-hint`);

  const dragOver = (event: DragEvent) => {
    event.preventDefault();
    if (!dragging) dragging = true;
  };
  const dragLeave = (event: DragEvent) => {
    const current = event.currentTarget as HTMLElement;
    if (event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return;
    dragging = false;
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    dragging = false;
    const file = event.dataTransfer?.files?.[0];
    if (file) onDropFile(file);
  };
</script>

<div class="flex flex-col gap-1.5" data-testid={`${inputId}-field`}>
  <div class="flex flex-wrap items-baseline gap-x-2">
    <label for={inputId} id={labelId} class="font-medium text-sm">{label}</label>
    {#if optional}<span class="text-muted-foreground text-xs">{t("settings.provider.file.optional")}</span>{/if}
  </div>
  <p id={hintId} class="text-muted-foreground text-xs">{hint}</p>
  <div
    class={cn(
      "flex items-center gap-2 rounded-md border border-dashed bg-muted/20 px-2.5 py-2 transition-colors",
      dragging && "border-ring bg-accent/60",
    )}
    role="group"
    aria-labelledby={labelId}
    ondragover={dragOver}
    ondragleave={dragLeave}
    ondrop={drop}
    data-testid={`${inputId}-picker`}
    data-dragging={dragging ? "true" : undefined}
  >
    {#if fileName}
      <FileTextIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate font-mono text-xs" title={fileName} data-testid={filenameId}>{fileName}</span>
      <Button
        variant="outline"
        size="sm"
        class="cursor-pointer max-md:h-11"
        aria-label={chooseLabel}
        aria-describedby={hintId}
        onclick={() => input?.click()}
        data-testid={`${inputId}-choose`}>{t("settings.provider.file.replace")}</Button>
      <Button
        variant="ghost"
        size="icon-sm"
        class="cursor-pointer max-md:size-11"
        aria-label={t("settings.provider.file.remove")}
        title={t("settings.provider.file.remove")}
        onclick={onClear}
        data-testid={`${filenameId}-clear`}><XIcon /></Button>
    {:else}
      <UploadIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate text-muted-foreground text-sm">{t("settings.provider.file.none")}</span>
      <Button
        variant="outline"
        size="sm"
        class="cursor-pointer max-md:h-11"
        aria-label={chooseLabel}
        aria-describedby={hintId}
        onclick={() => input?.click()}
        data-testid={`${inputId}-choose`}>{t("settings.provider.file.choose")}</Button>
    {/if}
    <input bind:this={input} id={inputId} type="file" {accept} class="hidden" aria-label={chooseLabel} onchange={onPick} data-testid={inputId} />
  </div>
</div>
