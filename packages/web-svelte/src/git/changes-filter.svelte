<script lang="ts">
  // Collapsed filter: a search icon button in the toolbar; clicking it reveals the input, focused.
  // Escape clears and collapses; leaving an empty input collapses it again (a non-empty filter stays visible).
  import SearchIcon from "@lucide/svelte/icons/search";
  import { tick } from "svelte";
  import { cn } from "@web/lib/utils";
  import { Button } from "@/components/ui/button";

  interface Props {
    value?: string;
    /** Accessible name and collapsed button tooltip. */
    label: string;
    placeholder?: string;
    /** The input's test id; the collapsed button uses `toggleTestId`. */
    testId?: string;
    toggleTestId?: string;
    inputClass?: string;
    buttonClass?: string;
    wrapperClass?: string;
  }
  let { value = $bindable(""), label, placeholder = label, testId, toggleTestId, inputClass, buttonClass, wrapperClass }: Props = $props();

  let open = $state(false);
  let input = $state<HTMLInputElement>();
  const expand = async () => {
    open = true;
    await tick();
    input?.focus();
  };
  const collapseIfEmpty = () => {
    if (!value) open = false;
  };
  const onkeydown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    value = "";
    open = false;
  };
</script>

{#if open}
  <label class={cn("relative flex items-center", wrapperClass)}>
    <SearchIcon class="pointer-events-none absolute left-2 size-4 text-faint" aria-hidden="true" />
    <input
      bind:this={input}
      type="search"
      bind:value
      {placeholder}
      aria-label={label}
      class={cn("rounded-md bg-secondary/60 pr-2 pl-8 text-sm outline-none placeholder:text-muted-foreground hover:bg-secondary focus-visible:bg-secondary focus-visible:ring-2 focus-visible:ring-ring", inputClass ?? "h-9 w-full")}
      data-testid={testId}
      onblur={collapseIfEmpty}
      onkeydown={onkeydown}
    />
  </label>
{:else}
  <Button size="icon-sm" variant="ghost" class={cn("shrink-0", buttonClass)} onclick={expand} title={label} aria-label={label} data-testid={toggleTestId}>
    <SearchIcon />
  </Button>
{/if}
