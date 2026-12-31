<script lang="ts">
  import { LOCAL_SIDE, type SideInfo, type SideListResult } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import { saveLabel } from "@web/labels.ts";
  import { sideStatus, sideTitle } from "@web/side-info.ts";
  import { cn } from "@web/lib/utils";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import LabelIcon from "@/components/app/label-icon.svelte";
  import Switch from "@/components/app/switch.svelte";
  import { labels } from "@/lib/runes/labels.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import LabelDialog from "./label-dialog.svelte";
  import SidesAdd from "./settings-dialog-sides-add.svelte";

  /** The Sides group: Configured Sides only (this Hub is not a Side), their state, Retry / Update / Remove, labels, auto-start and auto-update. */
  let { sides, request, onError }: { sides: SideInfo[]; request: <T>(msg: Request) => Promise<T>; onError: (m: string) => void } = $props();
  const labelsRune = labels();
  const names = $derived(labelsRune.current.sides);
  let editing = $state<SideInfo>();
  let live = $state.raw<SideInfo[]>();
  const shown = $derived(live ?? sides);
  const rows = $derived(shown.filter((x) => x.id !== LOCAL_SIDE));
  let seq = 0;
  async function loadSides() {
    const my = ++seq;
    try {
      const r = await request<SideListResult>({ type: "side.list" });
      if (my !== seq) return;
      if (Array.isArray(r?.sides)) live = r.sides;
    } catch {
      // An older daemon without side.list keeps the list passed in by the shell.
    }
  }
  $effect(() => {
    void sides;
    void loadSides();
  });
  const run = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      onError((e as Error).message);
    }
    await loadSides();
  };
  const set = (side: string, patch: { start?: boolean; update?: boolean }) => void run(() => request({ type: "side.prefs", side, ...patch }));
  const start = (side: string, setup?: "needed") => void run(() => request({ type: "side.start", side, ...(setup && { setup }) }));
  const updateRemote = (side: string) => void run(() => request({ type: "side.updateRemote", side }));
  const remove = (side: string) => void run(() => request({ type: "side.remove", side }));
  const dotOf = (state: SideInfo["state"], blocked?: SideInfo["blocked"]) => (blocked ? "bg-destructive" : state === "ready" ? "bg-success" : state === "starting" || state === "reconnecting" ? "animate-pulse bg-warning motion-reduce:animate-none" : state === "error" ? "bg-destructive" : "bg-muted-foreground/40");
</script>

<section aria-labelledby="settings-sides" class="flex flex-col" data-testid="settings-sides">
  <h3 id="settings-sides" class="pb-1 font-medium text-[13px] text-muted-foreground">
    {t("settings.sides.title")}
  </h3>
  {#if rows.length}
    <div aria-hidden="true" class="grid grid-cols-[1fr_5.5rem_5.5rem] gap-3 border-t pt-2 pb-1 text-center text-muted-foreground text-xs">
      <span></span>
      <span>{t("settings.sides.colStart")}</span>
      <span>{t("settings.sides.colUpdate")}</span>
    </div>
  {/if}
  {#each rows as r (r.id)}
    {@const title = sideTitle(r, names)}
    {@const st = sideStatus(r)}
    {@const status = r.state === "ready" ? (r.updatePending ? t("side.updatePending") : t("settings.sides.running")) : (st?.text ?? "")}
    {@const sub = title !== r.label ? [r.label, status].filter(Boolean).join(" · ") : status}
    {@const icon = names[r.id]?.icon}
    <div class="grid grid-cols-[1fr_5.5rem_5.5rem] items-center gap-3 border-t py-2 max-md:min-h-11" data-testid="settings-side-{r.id}">
      <div class="flex min-w-0 items-start gap-2">
        <span aria-hidden="true" class={cn("mt-1.5 size-2 shrink-0 rounded-full", dotOf(r.state, r.blocked))}></span>
        {#if icon}<LabelIcon {icon} class="mt-0.5 size-4 text-[13px]" />{/if}
        <div class="min-w-0 flex-1">
          <span class="block truncate text-sm" {title} data-testid="settings-side-name">{title}</span>
          {#if sub}<span class={cn("block break-words text-xs", r.state === "error" || r.blocked ? "text-destructive" : "text-muted-foreground")} data-testid="settings-side-status">{sub}</span>{/if}
          <div class="mt-1 flex flex-wrap gap-1">
            {#if r.state !== "ready" && st?.action === "retry"}
              <button type="button" onclick={() => start(r.id)} class="h-6 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="settings-side-retry-{r.id}">
                {t("side.retry")}
              </button>
            {/if}
            {#if r.state !== "ready" && st?.action === "update"}
              <button type="button" onclick={() => start(r.id, "needed")} class="h-6 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="settings-side-update-action-{r.id}">
                {t("side.update")}
              </button>
            {/if}
            {#if st?.action === "updateRemote"}
              <button type="button" onclick={() => updateRemote(r.id)} class="h-6 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="settings-side-update-remote-{r.id}">
                {t("side.update")}
              </button>
            {/if}
          </div>
        </div>
        <button type="button" aria-label={t("settings.sides.edit", { name: title })} title={t("sidebar.menu.rename")} onclick={() => (editing = r)} class="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:size-11" data-testid="settings-side-edit-{r.id}">
          <PencilIcon class="size-3.5" />
        </button>
        <button type="button" aria-label={t("settings.sides.removeLabel", { name: title })} title={t("settings.sides.remove")} onclick={() => remove(r.id)} class="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring max-md:size-11" data-testid="settings-side-remove-{r.id}">
          <Trash2Icon class="size-3.5" />
        </button>
      </div>
      <div class="flex justify-center">
        <Switch on={!!r.autoStart} label={t("settings.sides.startLabel", { name: title })} held={false} onToggle={(on) => set(r.id, { start: on })} title={t("settings.sides.start")} testId="settings-side-start-{r.id}" />
      </div>
      <div class="flex justify-center">
        <Switch on={r.autoUpdate !== false} label={t("settings.sides.updateLabel", { name: title })} held={!r.autoStart} onToggle={(on) => set(r.id, { update: on })} title={r.autoStart ? t("settings.sides.update") : t("settings.sides.needsStart")} testId="settings-side-update-{r.id}" />
      </div>
    </div>
  {/each}
  {#if !rows.length}<p class="border-t py-2 text-muted-foreground text-sm" data-testid="settings-sides-empty">{t("settings.sides.empty")}</p>{/if}
  <SidesAdd {request} sides={shown} onChanged={loadSides} />
  <p class="pt-1 text-muted-foreground text-xs">{t("settings.sides.hint")}</p>
  <LabelDialog
    open={!!editing}
    title={t("label.machineTitle", { name: editing ? sideTitle(editing, names) : "" })}
    fallbackName={editing?.label ?? ""}
    label={editing && Object.hasOwn(names, editing.id) ? names[editing.id] : undefined}
    onSave={(l) => saveLabel(request, "sides", editing!.id, l)}
    onClose={() => (editing = undefined)}
  />
</section>
