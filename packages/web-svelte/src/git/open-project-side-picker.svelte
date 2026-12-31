<script lang="ts">
  // The side chooser (kind row; below it the distro / container / host dropdown) and the browser of the chosen side.
  // Normal UI only offers this Hub and ready Configured Sides (ADR-0046): installing, checking, Retry and Remove live in Settings.
  import { untrack, type Snippet } from "svelte";
  import { LOCAL_SIDE, type FsEntry, type RecentProject, type SideInfo } from "@agent-deck/protocol";
  import { defaultTarget, fromMnt, fromWslUnc, kindsOf, loadSide, loadSideFor, localIsWindows, saveSide, saveSideFor, sideKind, sideNameOf, sideTitle, usableSides, type SideKind } from "@web/side-info.ts";
  import { Button } from "@/components/ui/button";
  import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
  import LabelIcon from "@/components/app/label-icon.svelte";
  import { labels } from "@/lib/runes/labels.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import Browser from "./open-project-browser.svelte";
  import KindRow from "./open-project-kind-row.svelte";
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
    /** Opens Settings › Sides (the one management entry for Candidates, Add, Retry and Remove). */
    onManageSides?: () => void;
  };
  let { input = $bindable(null), list, onPick, recent = [], sides: listed, sideOf, onManageSides, mode, form }: Props = $props();

  const sides = $derived(usableSides(listed));
  let chosen = $state<{ kind: SideKind; target?: string }>(
    untrack(() => {
      const last = loadSide();
      return last && sides.some((x) => x.id === last) ? { kind: sideKind(last), target: last } : { kind: "local" };
    }),
  );
  let start = $state<{ value?: string; n: number }>({ n: 0 });
  let targetOpen = $state(false);
  let targetRow = $state<HTMLDivElement | null>(null);
  const labelsRune = labels();
  const names = $derived(labelsRune.current.sides);
  const kinds = $derived(kindsOf(sides));
  const info = $derived(chosen.kind === "local" ? sides.find((s) => s.id === LOCAL_SIDE) : sides.find((s) => s.id === chosen.target && sideKind(s.id) === chosen.kind));
  const kind = $derived<SideKind>(kinds.includes(chosen.kind) && (info || chosen.kind === "local") ? chosen.kind : "local");
  const current = $derived(kind === chosen.kind ? info : sides.find((s) => s.id === LOCAL_SIDE));
  const side = $derived(current?.id ?? LOCAL_SIDE);
  const localSide = $derived(sides.find((s) => s.id === LOCAL_SIDE));
  const kindLabel = (k: SideKind) => (k === "local" ? ((localSide && sideTitle(localSide, names)) ?? t("side.localHub")) : k === "wsl" ? "WSL" : k === "ssh" ? "SSH" : "Docker");
  const kindTitle = (k: SideKind) => {
    if (k !== "local") return undefined;
    const host = localSide?.hostname;
    return host ? `${kindLabel(k)} · ${host}` : kindLabel(k);
  };
  const choose = (id: string, value?: string) => {
    const k = sideKind(id);
    chosen = { kind: k, target: id };
    saveSide(id);
    if (k !== "local") saveSideFor(k, id);
    start = { value, n: start.n + 1 };
  };
  const chooseKind = (k: SideKind) => {
    if (k === kind) return;
    if (k === "local") return void choose(LOCAL_SIDE);
    const to = defaultTarget(k, sides, loadSideFor(k)) ?? sides.find((s) => sideKind(s.id) === k);
    if (to) void choose(to.id);
  };
  const winLocal = $derived(localIsWindows(listed));
  /** A path of another ready Configured Side: switch to it with the path typed (Windows hub only). */
  const onTyped = (v: string) => {
    const unc = fromWslUnc(v);
    if (unc && sides.some((s) => s.id === unc.side)) return void choose(unc.side, unc.path), true;
    if (winLocal && /^[a-z]:/i.test(v) && kind !== "local") return void choose(LOCAL_SIDE, v), true;
    if (winLocal && v.startsWith("/") && kind === "local") {
      const to = defaultTarget("wsl", sides, loadSideFor("wsl")) ?? sides.find((s) => s.id === loadSideFor("docker") && sideKind(s.id) === "docker") ?? sides.find((s) => sideKind(s.id) === "docker");
      if (to) return void choose(to.id, v), true;
    }
    return false;
  };
  const onPopupKey = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    e.stopPropagation();
    targetOpen = false;
    targetRow?.querySelector<HTMLElement>('[data-testid="side-target"]')?.focus();
  };
  const members = $derived(sides.filter((s) => sideKind(s.id) === kind));
</script>

{#snippet hint(typed: string)}
  {@const win = kind === "wsl" ? fromMnt(typed) : undefined}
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
  <ProjectFormView {mode} {form} parent={dir} {side} sideLabel={kindLabel(kind)} />
{/snippet}

<div class="flex items-center gap-1 px-3 pb-2 max-md:flex-wrap" inert={form.running || undefined}>
  <KindRow {kinds} {kind} label={kindLabel} localIcon={names[LOCAL_SIDE]?.icon} onChoose={chooseKind} title={kindTitle} />
  <button type="button" onclick={() => onManageSides?.()} class="ml-auto h-7 shrink-0 rounded-md px-2 text-muted-foreground text-xs underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="manage-sides">
    {t("settings.sides.manage")}
  </button>
</div>
{#if kind !== "local" && current}
  <div bind:this={targetRow} class="flex items-center gap-1 px-3 pb-2 max-md:flex-wrap" inert={form.running || undefined}>
    <Select value={side} onValueChange={(id) => id && choose(id)} bind:open={targetOpen}>
      <SelectTrigger aria-label={t(kind === "wsl" ? "sidebar.op.wslDistro" : kind === "ssh" ? "sidebar.op.sshHost" : "sidebar.op.dockerContainer")} size="sm" class="min-w-0 max-w-full max-md:h-11! max-md:flex-1" data-testid="side-target" title={sideTitle(current, names)}>
        <span class="flex min-w-0 items-center gap-1.5 truncate">{#if names[current.id]?.icon}<LabelIcon icon={names[current.id]!.icon!} class="size-4 text-[13px]" />{/if}{sideNameOf(current, names)}</span>
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} side="bottom" align="start" class="w-auto min-w-56 max-w-[calc(100vw-2rem)] rounded-md p-0.5" onkeydown={onPopupKey}>
        {#each members as s (s.id)}
          <SelectItem value={s.id} label={sideNameOf(s, names)} class="h-8 max-md:h-11" data-testid="side-target-item">
            <span class="flex min-w-0 flex-1 items-center gap-1.5 truncate">{#if names[s.id]?.icon}<LabelIcon icon={names[s.id]!.icon!} class="size-4 text-[13px]" />{/if}{sideNameOf(s, names)}</span>
          </SelectItem>
        {/each}
      </SelectContent>
    </Select>
  </div>
{/if}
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
