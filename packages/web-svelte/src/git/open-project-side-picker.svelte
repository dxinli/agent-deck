<script lang="ts">
  // The Side list and folder browser of Open project: the shared Side list picks this Hub or a ready Configured Side (ADR-0048).
  import { untrack } from "svelte";
  import { LOCAL_SIDE, type FsEntry, type RecentProject, type SideInfo } from "@agent-deck/protocol";
  import { defaultTarget, fromMnt, fromWslUnc, loadSide, loadSideFor, localIsWindows, saveSide, saveSideFor, sideKind, sideTitle, usableSides } from "@web/side-info.ts";
  import SideList from "@/components/app/side-list.svelte";
  import { Button } from "@/components/ui/button";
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
    sides: SideInfo[];
    sideOf: (cwd: string) => string;
  };
  let { input = $bindable(null), list, onPick, recent = [], sides: listed, sideOf, mode, form }: Props = $props();

  const sides = $derived(usableSides(listed));
  let chosen = $state<string>(
    untrack(() => {
      const last = loadSide();
      return last && sides.some((x) => x.id === last) ? last : LOCAL_SIDE;
    }),
  );
  const side = $derived(sides.some((s) => s.id === chosen) ? chosen : LOCAL_SIDE);
  const current = $derived(sides.find((s) => s.id === side));
  const names = $derived(labels().current.sides);
  const sideLabel = $derived(current ? sideTitle(current, names) : t("side.localHub"));
  let start = $state<{ value?: string; n: number }>({ n: 0 });
  const winLocal = $derived(localIsWindows(listed));

  const choose = (id: string, value?: string) => {
    chosen = id;
    saveSide(id);
    saveSideFor(sideKind(id), id);
    start = { value, n: start.n + 1 };
  };
  /** A path of another ready Configured Side: switch to it with the path typed (Windows hub only). */
  const onTyped = (v: string) => {
    const unc = fromWslUnc(v);
    if (unc && sides.some((s) => s.id === unc.side)) return void choose(unc.side, unc.path), true;
    if (winLocal && /^[a-z]:/i.test(v) && side !== LOCAL_SIDE) return void choose(LOCAL_SIDE, v), true;
    if (winLocal && v.startsWith("/") && side === LOCAL_SIDE) {
      const to = defaultTarget("wsl", sides, loadSideFor("wsl")) ?? sides.find((s) => s.id === loadSideFor("docker") && sideKind(s.id) === "docker") ?? sides.find((s) => sideKind(s.id) === "docker");
      if (to) return void choose(to.id, v), true;
    }
    return false;
  };
</script>

{#snippet hint(typed: string)}
  {@const win = sideKind(side) === "wsl" ? fromMnt(typed) : undefined}
  {#if win}
    <div class="mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-md bg-secondary/60 px-3 py-2 text-sm" data-testid="mnt-hint">
      <span class="min-w-0 flex-1">{t("sidebar.op.windowsFolder")}</span>
      <Button size="sm" variant="outline" class="max-md:h-11" onclick={() => choose(LOCAL_SIDE, win)} data-testid="open-as-windows">
        {t("sidebar.op.openOnWindows", { path: win })}
      </Button>
    </div>
  {/if}
{/snippet}

{#snippet footer(dir: string | undefined)}
  <ProjectFormView {mode} {form} parent={dir} {side} {sideLabel} />
{/snippet}

<div class="flex items-center gap-1 px-3 pb-2 max-md:flex-wrap" inert={form.running || undefined} data-testid="side-chooser">
  <SideList sides={sides} value={side} onChange={(id) => choose(id)} ariaLabel={t("sidebar.sideSelector")} testId="open-project-side-select" disabled={form.running} class="max-w-64" />
</div>
{#if current}
  {#if current.message}
    <p role="status" class="px-4 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="side-notice">{current.message}</p>
  {/if}
  {#key `${side}:${start.n}`}
    <Browser
      bind:input
      list={(path) => list(path, side)}
      onPick={(cwd) => onPick(cwd, side)}
      onPickRecent={(cwd) => onPick(cwd, sideOf(cwd))}
      recent={mode === "open" ? recent : []}
      footer={mode === "open" ? undefined : footer}
      locked={form.running}
      initial={start.value}
      {onTyped}
      {hint}
    />
  {/key}
{/if}
