<script lang="ts">
  // Destination picker for a Filesystem copy/move (ADR 0015). Same-Side copy/move and cross-Side copy (copy only, with
  // an explicit target Side, never a Hub-trust guess). An existing destination is confirmed before it is replaced.
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import FolderIcon from "@lucide/svelte/icons/folder";
  import { untrack } from "svelte";
  import { LOCAL_SIDE, type FsPathResult, type MachineEntry, type MachineInfoResult, type MachineListResult, type SideInfo } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { trapTab } from "@web/focus-trap.ts";
  import { isInsideMachineView } from "@web/machine-fs-model.ts";
  import { baseName } from "@web/paths.ts";
  import { askSettings } from "@web/settings-group.ts";
  import { usableSides } from "@web/side-info.ts";
  import ConfirmDialog from "@/components/app/session-actions-confirm-dialog.svelte";
  import { AlertDialog, AlertDialogBackdrop, AlertDialogClose, AlertDialogDescription, AlertDialogPopup, AlertDialogPortal, AlertDialogTitle } from "@/components/ui/alert-dialog";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";
  import type { Client } from "./machine-fs.types";
  import { ft } from "./i18n";
  import {
    breadcrumbs,
    destinationPath,
    destinationProblem,
    errorInfo,
    mountsOf,
    parentLocation,
    type ErrorInfo,
    type Location,
  } from "./machine-fs-model";

  type Props = {
    open: boolean;
    client: Client;
    side: string;
    info: MachineInfoResult;
    source: MachineEntry;
    mode: "copy" | "move";
    initialPath: Location;
    /** The configured Sides: cross-Side copy is offered in copy mode (never for a move). */
    sides?: SideInfo[];
    onClose: () => void;
    onDone: (result: { from: string; to: string }) => void;
    onMounts?: (paths: string[]) => void;
    /** Opens Settings › Sides; default asks the app to open it at the Sides group. */
    onManageSides?: () => void;
  };

  let { open, client, side, info, source, mode, initialPath, sides, onClose, onDone, onMounts, onManageSides }: Props = $props();

  let path = $state.raw<Location>(null);
  let entries = $state.raw<MachineEntry[]>([]);
  let loading = $state(false);
  let busy = $state(false);
  let failure = $state.raw<{ info: ErrorInfo; message: string } | undefined>(undefined);
  let actionError = $state.raw<{ info: ErrorInfo; message: string } | undefined>(undefined);
  let targetSide = $state.raw<string>("");
  let targetInfo = $state.raw<MachineInfoResult>();
  let replaceTarget = $state.raw<string>();
  let seq = 0;

  const viewInfo = $derived(targetSide === side ? info : targetInfo);
  const crossSide = $derived(targetSide !== side);
  const failureText = $derived(failure ? ft(failure.info.key, { ...failure.info.vars, message: failure.message }) : "");
  const actionErrorText = $derived(actionError ? ft(actionError.info.key, { ...actionError.info.vars, message: actionError.message }) : "");
  const up = $derived(viewInfo ? parentLocation(path, viewInfo) : undefined);
  const crumbs = $derived(viewInfo ? breadcrumbs(path, viewInfo) : []);
  const dirs = $derived(entries.filter((e) => e.kind === "dir" && !e.outside && !e.loop));
  const problem = $derived(path === null || loading || failure || !viewInfo ? undefined : destinationProblem(source, path, mode, entries, !crossSide));
  const problemText = $derived(
    problem === "into_itself"
      ? ft("app.filesystem.intoItself")
      : problem === "same_folder"
        ? ft("app.filesystem.sameFolder")
        : problem === "target_exists"
          ? ft("app.filesystem.targetExists", { name: baseName(source.path) })
          : "",
  );
  const targetPath = $derived(path !== null && viewInfo ? destinationPath(path, source) : undefined);
  const canChoose = $derived(path !== null && !loading && !busy && !failure && !!viewInfo && (!problem || (problem === "target_exists" && mode === "copy")));
  const choices = $derived(usableSides(sides));
  const sideName = (id: string) => (id === LOCAL_SIDE ? t("side.localHub") : (choices.find((s) => s.id === id)?.label ?? id));
  const sideHint = (id: string) => {
    const host = id === LOCAL_SIDE ? choices.find((s) => s.id === LOCAL_SIDE)?.hostname : undefined;
    return host ? `${sideName(id)} · ${host}` : sideName(id);
  };
  const manage = () => {
    if (onManageSides) onManageSides();
    else askSettings("sides");
    onClose();
  };

  function startFor(i: MachineInfoResult): Location {
    if (i.wholeMachine) return i.homeUsable && i.home ? i.home : "/";
    if (i.syntheticRoots || i.roots.length > 1) return null;
    return i.roots[0] ?? null;
  }

  async function go(next: Location) {
    const my = ++seq;
    path = next;
    loading = true;
    failure = undefined;
    actionError = undefined;
    try {
      const r = await client.request<MachineListResult>({ type: "machine.list", side: targetSide, path: next });
      if (my !== seq) return;
      entries = r.entries;
      onMounts?.(mountsOf(r.entries));
    } catch (e) {
      if (my !== seq) return;
      const err = e as RequestError;
      failure = { info: errorInfo(err), message: err.message };
      entries = [];
    } finally {
      if (my === seq) loading = false;
    }
  }

  $effect(() => {
    const isOpen = open;
    const start = initialPath;
    if (!isOpen) return;
    untrack(() => {
      targetSide = side;
      targetInfo = undefined;
      entries = [];
      actionError = undefined;
      replaceTarget = undefined;
      void go(start);
    });
  });

  async function pickSide(next: string) {
    if (next === targetSide || busy) return;
    targetSide = next;
    targetInfo = undefined;
    failure = undefined;
    actionError = undefined;
    entries = [];
    if (next === side) return void go(initialPath);
    loading = true;
    try {
      const ti = await client.request<MachineInfoResult>({ type: "machine.info", side: next });
      if (targetSide !== next) return;
      targetInfo = ti;
      loading = false;
      await go(startFor(ti));
    } catch (e) {
      if (targetSide !== next) return;
      loading = false;
      const err = e as RequestError;
      failure = { info: errorInfo(err), message: err.message };
    }
  }

  async function doCopy(dest: string, target: string) {
    busy = true;
    actionError = undefined;
    try {
      const made = await client.request<FsPathResult>({ type: "machine.copy", side, from: source.path, to: target, ...(crossSide ? { toSide: targetSide } : {}) });
      onDone({ from: source.path, to: made.path });
    } catch (e) {
      const err = e as RequestError;
      actionError = { info: errorInfo(err), message: err.message };
    } finally {
      busy = false;
    }
  }

  async function choose() {
    if (!canChoose || path === null) return;
    if (problem === "target_exists") {
      replaceTarget = targetPath;
      return;
    }
    const dest = path;
    const target = destinationPath(dest, source);
    if (mode === "copy") return void doCopy(dest, target);
    busy = true;
    actionError = undefined;
    try {
      const made = await client.request<FsPathResult>({ type: "machine.rename", side, path: source.path, name: baseName(source.path), dir: dest });
      onDone({ from: source.path, to: made.path });
    } catch (e) {
      const err = e as RequestError;
      actionError = { info: errorInfo(err), message: err.message };
    } finally {
      busy = false;
    }
  }

  async function replaceAndCopy() {
    const target = replaceTarget;
    if (!target || path === null) return;
    replaceTarget = undefined;
    busy = true;
    actionError = undefined;
    try {
      await client.request({ type: "machine.delete", side: targetSide, path: target });
    } catch (e) {
      busy = false;
      const err = e as RequestError;
      actionError = { info: errorInfo(err), message: err.message };
      return;
    }
    busy = false;
    await doCopy(path, target);
  }

  const title = $derived(mode === "copy" ? ft("app.filesystem.copyTitle", { name: source.name }) : ft("app.filesystem.moveTitle", { name: source.name }));
  const description = $derived(
    crossSide ? ft("app.filesystem.crossCopyDesc", { name: source.name, side: sideName(targetSide) }) : mode === "copy" ? ft("app.filesystem.copyDesc", { name: source.name }) : ft("app.filesystem.moveDesc", { name: source.name }),
  );
  const canCrossSide = $derived(mode === "copy" && choices.length > 1);
</script>

<AlertDialog bind:open={() => open, (o) => !o && !busy && onClose()}>
  <AlertDialogPortal>
    <AlertDialogBackdrop class="fixed inset-0 z-50 bg-overlay transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none" />
    <AlertDialogPopup
      class="-translate-x-1/2 -translate-y-1/2 fixed top-1/2 left-1/2 z-50 flex max-h-[min(42rem,calc(100vh-2rem))] w-[min(34rem,calc(100vw-2rem))] flex-col gap-4 rounded-2xl border bg-popover p-4 text-popover-foreground shadow-floating outline-none"
      onkeydown={trapTab}
      data-testid="machine-fs-destination-dialog"
      aria-modal="true"
    >
      <div class="flex flex-col gap-1">
        <AlertDialogTitle class="break-words font-medium text-[15px]">{title}</AlertDialogTitle>
        <AlertDialogDescription class="break-words text-muted-foreground text-sm">{description}</AlertDialogDescription>
      </div>

      <div class="flex min-h-0 flex-1 flex-col gap-2">
        {#if canCrossSide}
          <div class="flex items-center gap-1.5">
            <label class="flex min-w-0 flex-1 items-center gap-2 text-xs">
              <span class="text-muted-foreground">{ft("app.filesystem.destSide")}</span>
              <select
                class="h-7 min-w-0 flex-1 cursor-pointer truncate rounded-md border bg-background px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={ft("app.filesystem.destSide")}
                title={sideHint(targetSide)}
                value={targetSide}
                disabled={busy}
                onchange={(e) => void pickSide(e.currentTarget.value)}
                data-testid="machine-fs-destination-side"
              >
                {#each choices as s (s.id)}
                  <option value={s.id}>{s.id === LOCAL_SIDE ? t("side.localHub") : s.label}</option>
                {/each}
              </select>
            </label>
            <button type="button" disabled={busy} onclick={manage} class="h-7 shrink-0 rounded-md border px-2 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="machine-fs-destination-manage-sides">
              {t("settings.sides.manage")}
            </button>
          </div>
        {:else if mode === "copy" && sides !== undefined}
          <div class="flex justify-end">
            <button type="button" disabled={busy} onclick={manage} class="h-7 shrink-0 rounded-md border px-2 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="machine-fs-destination-manage-sides">
              {t("settings.sides.manage")}
            </button>
          </div>
        {/if}
        {#if crossSide}
          <p class="text-muted-foreground text-xs">{ft("app.filesystem.crossCopyNote")}</p>
        {/if}
        <div class="flex items-center gap-1.5">
          <Button variant="outline" size="icon-sm" disabled={up === undefined || busy} aria-label={ft("app.filesystem.up")} title={ft("app.filesystem.up")} onclick={() => up !== undefined && void go(up)}>
            <ArrowUpIcon />
          </Button>
          {#if viewInfo?.syntheticRoots}
            <Button variant="ghost" size="sm" disabled={path === null || busy} onclick={() => void go(null)}>{ft("app.filesystem.roots")}</Button>
          {/if}
          <div class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-md border bg-background px-2 py-1 text-xs" aria-label={ft("app.filesystem.breadcrumb")}>
            {#each crumbs as crumb, i (crumb.path ?? "roots")}
              {@const allowed = crumb.path === null || (!!viewInfo && isInsideMachineView(viewInfo, crumb.path))}
              {#if i > 0}<ChevronRightIcon class="mx-0.5 inline size-3 text-muted-foreground" />{/if}
              <button type="button" class="rounded px-1 py-0.5 hover:bg-muted disabled:pointer-events-none" disabled={busy || !allowed} onclick={() => allowed && void go(crumb.path)}>
                {crumb.path === null ? ft("app.filesystem.roots") : crumb.label}
              </button>
            {/each}
          </div>
        </div>

        <div class="text-xs text-muted-foreground">{ft("app.filesystem.destChoose")}</div>
        <div class="min-h-44 flex-1 overflow-auto rounded-lg border bg-background p-1.5" data-testid="machine-fs-destination-list">
          {#if loading}
            <div class="p-2 text-sm text-muted-foreground">{ft("app.filesystem.destLoading")}</div>
          {:else if failure}
            <div class="flex items-center justify-between gap-2 p-2 text-sm text-destructive">
              <span class="min-w-0 truncate">{failureText}</span>
              <Button variant="ghost" size="sm" onclick={() => void go(path)}>{t("files.retry")}</Button>
            </div>
          {:else if dirs.length === 0}
            <div class="p-2 text-sm text-muted-foreground">{ft("app.filesystem.destEmpty")}</div>
          {:else}
            {#each dirs as dir (dir.path)}
              <button
                type="button"
                class="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                disabled={busy}
                onclick={() => void go(dir.path)}
              >
                <FolderIcon class="size-4 shrink-0 text-muted-foreground" />
                <span class="min-w-0 flex-1 truncate">{dir.name}</span>
                {#if dir.mount}<span class="text-[10px] text-muted-foreground">{ft("app.filesystem.mount")}</span>{/if}
                <ChevronRightIcon class="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            {/each}
          {/if}
        </div>

        {#if busy}
          <p role="status" class="text-muted-foreground text-xs" data-testid="machine-fs-destination-progress">
            {mode === "copy" ? ft("app.filesystem.copying") : ft("app.filesystem.moving")}
          </p>
        {/if}
        <div class="flex min-h-5 flex-wrap items-center justify-between gap-2 text-xs">
          <span class="min-w-0 truncate text-muted-foreground">
            {#if path !== null}{ft("app.filesystem.destCurrent")}: {path}{/if}
          </span>
          {#if problemText}<span class="text-destructive">{problemText}</span>{/if}
          {#if actionErrorText}<span class="text-destructive" role="alert">{actionErrorText}</span>{/if}
        </div>
      </div>

      <div class="flex justify-end gap-2">
        <AlertDialogClose>
          {#snippet child({ props })}
            <Button variant="ghost" class="cursor-pointer max-md:h-11" disabled={busy} {...props}>{t("sidebar.cancel")}</Button>
          {/snippet}
        </AlertDialogClose>
        <Button class="cursor-pointer max-md:h-11" disabled={!canChoose} onclick={() => void choose()} data-testid="machine-fs-destination-confirm">
          {busy ? ft("app.filesystem.copying", { name: source.name }) : problem === "target_exists" ? ft("app.filesystem.overwriteConfirm") : mode === "copy" ? ft("app.filesystem.copy") : ft("app.filesystem.move")}
        </Button>
      </div>

      {#if replaceTarget}
        <ConfirmDialog
          open
          title={ft("app.filesystem.overwriteTitle", { name: baseName(replaceTarget) })}
          description={ft("app.filesystem.overwriteDesc", { name: baseName(replaceTarget) })}
          confirm={ft("app.filesystem.overwriteConfirm")}
          destructive
          onConfirm={() => void replaceAndCopy()}
          onCancel={() => (replaceTarget = undefined)}
          testId="machine-fs-destination-overwrite"
        />
      {/if}
    </AlertDialogPopup>
  </AlertDialogPortal>
</AlertDialog>
