<script lang="ts">
  import { COMMIT_INSTRUCTION_MAX } from "@agent-deck/protocol";
  import { isImeKey } from "@web/ime.ts";

  /** A multi-line text setting (commit message instruction, default PR template): saved when the box loses focus (Ctrl/Cmd+Enter leaves it); a changed `value` resets the draft to the saved value. */
  type Props = { id: string; label: string; hint: string; value: string; placeholder?: string; max?: number; onSave: (next: string) => void };
  let { id, label, hint, value, placeholder, max = COMMIT_INSTRUCTION_MAX, onSave }: Props = $props();
</script>

<div class="flex flex-col gap-1 border-t py-2" data-testid={id}>
  <label for={`${id}-input`} class="block text-sm">{label}</label>
  <span id={`${id}-hint`} class="block text-muted-foreground text-xs">{hint}</span>
  {#key value}
    <textarea
      id={`${id}-input`}
      {value}
      rows={4}
      maxlength={max}
      {placeholder}
      aria-describedby={`${id}-hint`}
      onblur={(e) => e.currentTarget.value.trim() !== value && onSave(e.currentTarget.value.trim())}
      onkeydown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && !isImeKey(e) && (e.preventDefault(), e.currentTarget.blur())}
      class="min-h-20 w-full resize-y rounded-md border bg-background px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:text-base"
      data-testid={`${id}-input`}
    ></textarea>
  {/key}
</div>
