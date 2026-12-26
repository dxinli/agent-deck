<script lang="ts">
  import { untrack } from "svelte";
  import type { PromptAnchor } from "@agent-deck/protocol";
  import { t } from "@/lib/runes/i18n.svelte";

  /** The Turn navigator (Transcript mode's right vertical rail): one tick per human user prompt, oldest at the top.
   *  Hover/focus shows the prompt + answer preview card with a bubble-like scale animation; click jumps to the Turn;
   *  keyboard: roving tabindex, arrows/Home/End move, Enter/Space jumps, Escape closes the card. */
  interface Props {
    anchors: readonly PromptAnchor[];
    activeId?: string;
    onJump: (id: string, keyboard: boolean) => void;
  }
  let { anchors, activeId, onJump }: Props = $props();

  let railEl = $state<HTMLDivElement>();
  let hoverId = $state<string | undefined>();
  let focusedId = $state<string | undefined>();
  let cardPos = $state<{ top: number; right: number } | undefined>();

  const openId = $derived(hoverId ?? focusedId);
  const openAnchor = $derived(openId ? anchors.find((a) => a.id === openId) : undefined);
  const tabStop = $derived.by(() => {
    if (focusedId && anchors.some((a) => a.id === focusedId)) return focusedId;
    if (activeId && anchors.some((a) => a.id === activeId)) return activeId;
    return anchors[0]?.id;
  });

  const labelOf = (a: PromptAnchor) => a.question || (a.images > 0 ? t("tui.navigator.imageOnly") : "");

  const buttonOf = (id: string): HTMLButtonElement | undefined => {
    if (!railEl) return undefined;
    for (const el of railEl.querySelectorAll<HTMLButtonElement>("[data-anchor-id]")) if (el.dataset.anchorId === id) return el;
    return undefined;
  };

  const showCard = (id: string) => {
    const el = buttonOf(id);
    if (!el || typeof window === "undefined") {
      cardPos = { top: 90, right: 56 };
      return;
    }
    const r = el.getBoundingClientRect();
    const top = Math.min(Math.max(r.top + r.height / 2, 80), Math.max(80, window.innerHeight - 80));
    const right = Math.max(8, window.innerWidth - r.left + 8);
    cardPos = { top, right };
  };

  const focusTick = (id: string) => {
    buttonOf(id)?.focus({ preventScroll: true });
  };

  // Keep the active tick inside the rail's own viewport (without scrolling the page).
  $effect(() => {
    const id = activeId;
    const el = railEl;
    if (!id || !el) return;
    untrack(() => {
      const btn = buttonOf(id);
      if (!btn) return;
      const br = btn.getBoundingClientRect();
      const rr = el.getBoundingClientRect();
      const top = br.top - rr.top + el.scrollTop;
      const bottom = top + br.height;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
    });
  });

  const onKeydown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    const current = target?.closest<HTMLButtonElement>("[data-anchor-id]")?.dataset.anchorId;
    if (!current) return;
    const i = anchors.findIndex((a) => a.id === current);
    if (i < 0) return;
    let next: number | undefined;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = Math.min(anchors.length - 1, i + 1);
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = Math.max(0, i - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = anchors.length - 1;
    else if (e.key === "Escape") {
      e.preventDefault();
      hoverId = undefined;
      focusedId = undefined;
      cardPos = undefined;
      return;
    } else return;
    const anchor = anchors[next];
    if (!anchor) return;
    e.preventDefault();
    focusedId = anchor.id;
    focusTick(anchor.id);
    showCard(anchor.id);
  };
</script>

<div class="relative flex h-full shrink-0" data-testid="tui-turn-navigator">
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <nav aria-label={t("tui.navigator.label")} class="flex h-full" onkeydown={onKeydown} onmouseleave={() => (hoverId = undefined)}>
    <div
      bind:this={railEl}
      data-testid="tui-turn-rail"
      class="relative flex h-full w-6 flex-col overflow-y-auto no-scrollbar pointer-coarse:w-10"
      onscroll={() => {
        if (hoverId) hoverId = undefined;
      }}
    >
      <div class="flex min-h-full flex-col justify-center py-1">
      {#each anchors as anchor (anchor.id)}
        {@const active = anchor.id === activeId}
        <button
          type="button"
          data-testid="tui-turn-tick"
          data-anchor-id={anchor.id}
          aria-label={t("tui.navigator.jump", { text: labelOf(anchor).slice(0, 120) })}
          aria-current={active ? "true" : undefined}
          tabindex={anchor.id === tabStop ? 0 : -1}
          class="group relative flex h-3.5 w-full shrink-0 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-1px] focus-visible:outline-info pointer-coarse:h-11"
          onclick={(e) => onJump(anchor.id, e.detail === 0)}
          onmouseenter={() => {
            hoverId = anchor.id;
            showCard(anchor.id);
          }}
          onfocus={() => {
            focusedId = anchor.id;
            showCard(anchor.id);
          }}
          onblur={(e) => {
            const next = e.relatedTarget as Node | null;
            if (!next || !railEl?.contains(next)) {
              if (focusedId === anchor.id) focusedId = undefined;
            }
          }}
        >
          <!-- Bubble backdrop: scales in on hover/focus and stays subtle on the active tick. -->
          <span
            aria-hidden="true"
            class="absolute left-1/2 top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/10 transition-[opacity,transform,background-color] duration-200 ease-out group-hover:scale-125 group-hover:opacity-100 group-focus-visible:scale-125 group-focus-visible:opacity-100 pointer-coarse:size-6 motion-reduce:transition-none {active ? 'scale-100 opacity-100' : 'scale-75 opacity-0'}"
          ></span>
          <!-- The tick: short horizontal dash that grows into a pill on hover/focus. -->
          <span
            aria-hidden="true"
            class="relative h-0.5 rounded-full bg-muted-foreground/50 transition-[width,height,background-color] duration-200 ease-out group-hover:h-1.5 group-hover:w-4 group-hover:bg-foreground group-focus-visible:h-1.5 group-focus-visible:w-4 group-focus-visible:bg-foreground pointer-coarse:h-1.5 pointer-coarse:w-5 motion-reduce:transition-none {active ? 'h-1.5 w-4 bg-foreground' : 'w-2'}"
          ></span>
        </button>
      {/each}
      </div>
    </div>
  </nav>
  {#if openAnchor && cardPos}
    <div
      aria-hidden="true"
      data-testid="tui-turn-card"
      class="turn-card pointer-events-none fixed z-50 w-[min(280px,calc(100vw-4rem))] rounded-2xl border bg-popover/95 px-3 py-2 text-popover-foreground shadow-lg backdrop-blur"
      style:top="{cardPos.top}px"
      style:right="{cardPos.right}px"
    >
      <p class="line-clamp-2 text-sm font-medium leading-snug">{labelOf(openAnchor)}</p>
      {#if openAnchor.answer}
        <p class="mt-1 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{openAnchor.answer}</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .turn-card {
    transform: translateY(-50%);
    transform-origin: right center;
    animation: turn-card-in 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  @keyframes turn-card-in {
    from {
      opacity: 0;
      transform: translateY(-50%) translateX(6px) scale(0.92);
    }
    to {
      opacity: 1;
      transform: translateY(-50%) translateX(0) scale(1);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .turn-card {
      animation: none;
    }
  }
</style>
