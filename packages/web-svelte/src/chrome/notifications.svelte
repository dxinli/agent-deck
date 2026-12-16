<script lang="ts">
  import { untrack, type Component } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import CircleCheck from "@lucide/svelte/icons/circle-check";
  import MessageCircleQuestionMark from "@lucide/svelte/icons/message-circle-question-mark";
  import X from "@lucide/svelte/icons/x";
  import type { Key } from "@web/i18n.ts";
  import { ageLabel, visibleCards, type Card } from "@web/notify.ts";
  import { Button } from "@/components/ui/button";
  import { TOAST_CARD } from "@/components/app/toast.svelte";
  import { t as tr } from "@/lib/runes/i18n.svelte";
  import { phone } from "@/lib/runes/narrow.svelte";
  import { FINISHED_MS, MAX_CARDS } from "./notifications.ts";
  import type { CardItem } from "./notifications.types.ts";
  import TabsBarProjectAvatar from "./tabs-bar-project-avatar.svelte";

  type IconComponent = Component<{ class?: string; "aria-hidden"?: "true" }>;
  const KIND: Record<"question" | "finished", { label: Key; Icon: IconComponent; color: string }> = {
    question: { label: "notifications.kind.question", Icon: MessageCircleQuestionMark, color: "text-warning" },
    finished: { label: "notifications.kind.finished", Icon: CircleCheck, color: "text-success" },
  };

  const FOCUS_RING = "outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-info";
  const ACT = "max-sm:h-11 pointer-coarse:h-11";

  interface Props {
    items: CardItem[];
    /** Date.now() as of the last minute tick: the age label. */
    now: number;
    /** Bumped by the "Go to notifications" command: focus moves to the newest card. */
    focusTick: number;
    /** A drawer, a dialog or the palette is open: the cards wait out of sight. */
    hidden: boolean;
    onOpenSession: (card: Card) => void;
    onDismiss: (sessionId: string) => void;
    /** The "+N more need you" pill: lists the waiting sessions. */
    onOpenAll?: () => void;
    /** Where focus goes when a card that had it leaves and nothing else can take it: the prompt box. */
    restoreFocus?: () => void;
    /** Removed with the SDK permission cards; accepted so older callers still compile. */
    onRespond?: (card: Card, decision: "allow" | "deny") => Promise<unknown>;
    onOpenFocus?: (card: Card) => void;
  }

  let { items, now, focusTick, hidden, onOpenSession, onDismiss, onOpenAll, restoreFocus = () => {} }: Props = $props();

  const isPhone = phone();
  const visibility = $derived(visibleCards(items.map((i) => i.card), isPhone.current ? 1 : MAX_CARDS));
  const hiddenWaiting = $derived(visibility.hiddenWaiting);
  const byCard = $derived(new Map(items.map((i) => [i.card, i])));
  const visible = $derived(hidden ? [] : visibility.shown.map((c) => byCard.get(c)!));
  let region = $state<HTMLElement | null>(null);
  let remembered: HTMLElement | null = null;
  let focusedSession: string | undefined;

  // A finished card goes after 8 s, unless the pointer is over the region or focus is inside it (WCAG 2.2.1); the timer waits while the page is hidden.
  const left = new Map<string, number>();
  // Finished cards that do not fit are dropped, not kept for later (they would come back with an old age).
  const dropped = $derived(
    items
      .filter((i) => !visibility.shown.includes(i.card) && i.card.kind === "finished")
      .map((i) => i.card.sessionId)
      .join(),
  );
  $effect(() => {
    const d = dropped;
    if (d) untrack(() => d.split(",").forEach((id) => onDismiss(id)));
  });
  const finishedKeys = $derived(
    visible
      .filter((i) => i.card.kind === "finished")
      .map((i) => `${i.card.sessionId}:${i.card.since}`)
      .join(),
  );
  $effect(() => {
    const live = new Set(finishedKeys.split(",").filter(Boolean));
    for (const k of [...left.keys()]) if (!live.has(k)) left.delete(k);
    if (!live.size) return;
    const timer = setInterval(() => {
      // Read at the tick, not tracked by events: a card removed under the pointer or the focus fires no leave or blur.
      if (region?.matches(":hover") || region?.contains(document.activeElement) || document.visibilityState === "hidden") return;
      for (const k of live) {
        const rest = (left.get(k) ?? FINISHED_MS) - 250;
        left.set(k, rest);
        if (rest <= 0) {
          // Stays in the map (never due again) until the card is gone.
          left.set(k, Infinity);
          onDismiss(k.slice(0, k.lastIndexOf(":")));
        }
      }
    }, 250);
    return () => clearInterval(timer);
  });

  const actions = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-action]")].filter((b) => b.closest("article"));
  /** Focus after a card leaves: the neighbour card, else what had focus before, else the prompt box. */
  const handOver = (article: Element) => {
    const sibling = article.nextElementSibling?.matches("article") ? article.nextElementSibling : article.previousElementSibling?.matches("article") ? article.previousElementSibling : null;
    const next = sibling?.querySelector<HTMLElement>("[data-action]") ?? (remembered?.isConnected ? remembered : null);
    if (next) next.focus();
    else restoreFocus();
    remembered = null;
  };

  $effect(() => {
    const tick = focusTick;
    if (!tick) return;
    untrack(() => {
      const first = region && actions(region)[0];
      if (!first) return;
      if (!region!.contains(document.activeElement)) remembered = document.activeElement as HTMLElement | null;
      first.focus();
    });
  });

  // A card that had focus left without a key press: focus must not fall to the page.
  const keys = $derived(visible.map((i) => i.card.sessionId).join());
  $effect(() => {
    const ks = keys;
    untrack(() => {
      const id = focusedSession;
      if (!id || ks.split(",").includes(id)) return;
      focusedSession = undefined;
      if (document.activeElement && document.activeElement !== document.body) return;
      const next = region && actions(region)[0];
      if (next) next.focus();
      else if (remembered?.isConnected) remembered.focus();
      else restoreFocus();
    });
  });

  // Native listener (not a delegated one): Esc in the page stops the running turn, so a notice must take it before it reaches the document.
  const keydown: Attachment<HTMLElement> = (node) => {
    const onKeyDown = (e: KeyboardEvent) => {
      const article = (e.target as Element).closest("article");
      if (!article) {
        // The "+N more" pill: Esc must not stop the page's running turn either.
        if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), restoreFocus());
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        handOver(article);
        onDismiss(article.getAttribute("data-session")!);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const all = [...node.querySelectorAll("article")];
        const to = all[all.indexOf(article) + (e.key === "ArrowDown" ? 1 : -1)]?.querySelector<HTMLElement>("[data-action]");
        if (to) (e.preventDefault(), to.focus());
      }
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  };
</script>

{#if visible.length}
  <section
    bind:this={region}
    aria-label={tr("notifications.region")}
    data-testid="notifications"
    class="pointer-events-none flex flex-col gap-2 max-sm:fixed max-sm:inset-x-4 max-sm:top-20 max-sm:z-1000 sm:flex-col-reverse"
    {@attach keydown}
    onfocusin={(e) => {
      focusedSession = (e.target as Element).closest("article")?.getAttribute("data-session") ?? undefined;
    }}
    onfocusout={(e) => {
      // Focus left the cards (a click on a blank area, another control): forget the card, so a later arrival never pulls it back.
      // A card removed under focus is not a departure: the effect above still hands the focus over.
      if (!e.currentTarget.contains(e.relatedTarget as Node | null) && (e.target as Element).isConnected) focusedSession = undefined;
    }}
  >
    {#each visible as { card, d, title, place, cwd } (card.sessionId)}
      {@const id = `n-${card.sessionId}`}
      {@const kind = KIND[d.kind === "question" ? "question" : "finished"]}
      <article
        aria-labelledby="{id}-t"
        aria-describedby="{id}-k {id}-b"
        data-session={card.sessionId}
        data-kind={d.kind}
        data-testid="notification"
        class="{TOAST_CARD} flex flex-col gap-1.5 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2"
      >
        <div class="flex items-start gap-2">
          {#if cwd}<TabsBarProjectAvatar {cwd} />{/if}
          <div class="min-w-0 flex-1">
            <p id="{id}-t" class="truncate font-[530] text-[13px] leading-4">{title}</p>
            <p class="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground leading-4">
              <span class="truncate">{place}</span>
            </p>
          </div>
          <time class="shrink-0 text-[11px] text-muted-foreground leading-4 tabular-nums">{ageLabel(now - card.since)}</time>
          <button
            type="button"
            aria-label={tr("notifications.dismiss", { title })}
            onclick={(e) => (handOver(e.currentTarget.closest("article")!), onDismiss(card.sessionId))}
            class="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground pointer-coarse:-m-3 pointer-coarse:size-11 max-sm:-m-3 max-sm:size-11 {FOCUS_RING}"
          >
            <X aria-hidden="true" class="size-4" />
          </button>
        </div>
        <p id="{id}-k" class="flex items-center gap-1.5 text-xs leading-4 font-medium {kind.color}">
          <kind.Icon aria-hidden="true" class="size-3.5 shrink-0" />
          <span>{d.escalated ? tr("notifications.escalated", { kind: tr(kind.label) }) : tr(kind.label)}</span>
        </p>
        <p id="{id}-b" class="line-clamp-2 text-[13px] leading-[18px] [overflow-wrap:anywhere]">
          {#if d.tool}
            <strong data-tool class="font-[530]">{d.tool}</strong>{#if d.body}{` · ${d.body}`}{/if}
          {:else}
            {d.body}
          {/if}
        </p>
        {#if d.extra > 0}<p class="text-[11px] text-muted-foreground leading-4">{tr("notifications.more", { count: d.extra })}</p>{/if}
        <div class="mt-0.5 flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="secondary" data-action aria-label={tr("notifications.openSessionLabel", { title })} class={ACT} onclick={() => onOpenSession(card)}>
            {tr("notifications.openSession")}
          </Button>
        </div>
      </article>
    {/each}
    {#if hiddenWaiting > 0 && !hidden}
      <button
        type="button"
        data-testid="notifications-more"
        onclick={() => onOpenAll?.()}
        class="{TOAST_CARD} min-h-11 cursor-pointer py-2 text-left text-[13px] font-medium hover:bg-accent max-sm:w-full sm:min-h-8 sm:py-1.5 {FOCUS_RING}"
      >
        {tr("notifications.moreWaiting", { count: hiddenWaiting })}
      </button>
    {/if}
  </section>
{/if}