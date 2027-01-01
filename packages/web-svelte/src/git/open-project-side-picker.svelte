<script lang="ts">
  // The folder browser of Open project for the Side selected in the sidebar (ADR-0048): no separate Side chooser.
  import { LOCAL_SIDE, type FsEntry, type RecentProject, type SideInfo } from "@agent-deck/protocol";
  import { sideTitle, usableSides } from "@web/side-info.ts";
  import { labels } from "@/lib/runes/labels.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import Browser from "./open-project-browser.svelte";
  import ProjectFormView from "./open-project-project-form.svelte";
  import type { ProjectFormState } from "./open-project-form.svelte.ts";
  import type { ProjectMode } from "./open-project.types.ts";

  type Props = {
    mode: ProjectMode;
    form: ProjectFormState;
    input?: HTMLInputElement | null;
    list: (path?: string, side?: string) => Promise<FsEntry[]>;
    onPick: (cwd: string, side?: string) => Promise<unknown>;
    recent?: RecentProject[];
    sides?: SideInfo[];
    /** Side selected in the sidebar; validated against ready Sides, falling back to this Hub. */
    side?: string;
  };
  let { input = $bindable(null), list, onPick, recent = [], sides: listed, side: requested = LOCAL_SIDE, mode, form }: Props = $props();

  const sides = $derived(usableSides(listed));
  const side = $derived(requested === LOCAL_SIDE || sides.some((s) => s.id === requested) ? requested : LOCAL_SIDE);
  const current = $derived(sides.find((s) => s.id === side));
  const names = $derived(labels().current.sides);
  const sideLabel = $derived(current ? sideTitle(current, names) : t("side.localHub"));
  const sideArg = $derived(side === LOCAL_SIDE ? undefined : side);
</script>

{#snippet footer(dir: string | undefined)}
  <ProjectFormView {mode} {form} parent={dir} side={sideArg} {sideLabel} />
{/snippet}

{#if current?.message}
  <p role="status" class="px-4 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="side-notice">{current.message}</p>
{/if}
{#key side}
  <Browser
    bind:input
    list={(path) => list(path, sideArg)}
    onPick={(cwd) => onPick(cwd, sideArg)}
    onPickRecent={(cwd) => onPick(cwd, sideArg)}
    recent={mode === "open" ? recent : []}
    footer={mode === "open" ? undefined : footer}
    locked={form.running}
  />
{/key}
