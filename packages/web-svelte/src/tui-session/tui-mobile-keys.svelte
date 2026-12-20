<script lang="ts">
  // The TUI Session's on-screen key bar (R4/Q4, DESIGN section 11), shown below `md`: a phone keyboard has no Esc or Tab
  // and its arrows may be missing, while the Claude Code TUI needs them. Every key goes through the pane's one input path
  // (`terminal.input` on the `tui:` id), so the focused-tab rule (C4) still holds: the pane's callback refuses a
  // non-active tab. Ctrl+C copies the xterm selection when there is one and interrupts (^C) otherwise (R4). The
  // keyboard key is the one explicit way the soft keyboard opens and closes (a touch on the terminal never focuses it).
  import KeyboardIcon from "@lucide/svelte/icons/keyboard";
  import { t } from "@/lib/runes/i18n.svelte";

  interface Props {
    /** Sends one raw byte sequence through the pane's terminal.input path. */
    onKey: (seq: string) => void;
    /** The xterm selection exists (Ctrl+C copies it instead of interrupting). */
    hasSelection?: () => boolean;
    /** Writes the xterm selection to the clipboard. */
    copySelection?: () => void;
    /** Opens or closes the soft keyboard (focuses / blurs xterm's hidden textarea). */
    onKeyboard?: () => void;
    /** The Ctrl latch: the next typed letter is sent as its control byte (^A .. ^Z). */
    ctrl?: boolean;
    onCtrl?: (on: boolean) => void;
  }

  let { onKey, hasSelection, copySelection, onKeyboard, ctrl = false, onCtrl }: Props = $props();

  /** Key-bar taps keep the terminal's focus (and its open IME) instead of moving it to the button. */
  const keepFocus = (e: Event) => e.preventDefault();

  const KEYS = [
    { id: "esc", label: "Esc", seq: "\x1b" },
    { id: "tab", label: "Tab", seq: "\t" },
    { id: "up", label: "↑", seq: "\x1b[A" },
    { id: "left", label: "←", seq: "\x1b[D" },
    { id: "down", label: "↓", seq: "\x1b[B" },
    { id: "right", label: "→", seq: "\x1b[C" },
  ] as const;

  /** Ctrl+C: a selection copies (the shell keeps its interrupt for no-selection, as a desktop Ctrl+C does). */
  const ctrlC = () => {
    // A control byte of its own: the latch is used up either way (it is never carried into a later letter).
    onCtrl?.(false);
    if (hasSelection?.()) return void copySelection?.();
    onKey("\x03");
  };
  /** One bar key: it goes out through the pane's input path, and an armed Ctrl latch is used up (never leaks to a letter). */
  const hit = (seq: string) => {
    if (ctrl) onCtrl?.(false);
    onKey(seq);
  };
</script>

<!-- Below `md` only: the desktop keyboard has all these keys. The bar scrolls on its own, never the page (Q4). -->
<div class="flex h-10 min-w-0 max-w-full shrink-0 items-stretch gap-1 overflow-x-auto border-t bg-background px-2 md:hidden" data-testid="tui-mobile-keys" role="toolbar" aria-label={t("tui.mobileKeys")}>
  <button
    type="button"
    class="flex h-full min-w-11 shrink-0 touch-manipulation items-center justify-center rounded px-2 text-muted-foreground active:bg-secondary hover:bg-secondary"
    data-testid="tui-key-keyboard"
    aria-label={t("tui.keyKeyboard")}
    onpointerdown={keepFocus}
    onmousedown={keepFocus}
    onclick={() => onKeyboard?.()}
  >
    <KeyboardIcon class="size-4" aria-hidden="true" />
  </button>
  {#each KEYS as k (k.id)}
    <button
      type="button"
      class="h-full min-w-11 shrink-0 touch-manipulation rounded px-2 text-xs text-muted-foreground active:bg-secondary hover:bg-secondary"
      data-testid={`tui-key-${k.id}`}
      aria-label={k.label}
      onpointerdown={keepFocus}
      onmousedown={keepFocus}
      onclick={() => hit(k.seq)}>{k.label}</button>
  {/each}
  <button
    type="button"
    class="h-full min-w-11 shrink-0 touch-manipulation rounded px-2 text-xs active:bg-secondary hover:bg-secondary {ctrl ? 'bg-secondary text-foreground' : 'text-muted-foreground'}"
    data-testid="tui-key-ctrl"
    aria-label={t("tui.keyCtrl")}
    aria-pressed={ctrl}
    onpointerdown={keepFocus}
    onmousedown={keepFocus}
    onclick={() => onCtrl?.(!ctrl)}
  >
    Ctrl
  </button>
  <button
    type="button"
    class="h-full min-w-11 shrink-0 touch-manipulation rounded px-2 text-xs text-muted-foreground active:bg-secondary hover:bg-secondary"
    data-testid="tui-key-ctrl-c"
    aria-label={t("tui.keyCtrlC")}
    onpointerdown={keepFocus}
    onmousedown={keepFocus}
    onclick={ctrlC}>^C</button>
</div>
