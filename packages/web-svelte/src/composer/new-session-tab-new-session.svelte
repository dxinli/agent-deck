<script lang="ts">
  // New-session tab: the TUI launch block (one click starts the CLI in tmux); the project and worktree pickers are shared.
  import { tick, untrack } from "svelte";
  import { CLI_NAMES, isCliName, type CliName, type Worktree } from "@agent-deck/protocol";
  import { branchFolder, branchNameError, normalizeBranchName } from "@agent-deck/protocol";
  import { lastSegment } from "@web/app-shell.ts";
  import { isImeKey } from "@web/ime.ts";
  import { byRow, projectOf, worktreeName } from "@web/sessions.ts";
  import { projectName } from "@web/tabs.ts";
  import type { Key } from "@web/i18n.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { Button } from "@/components/ui/button";
  import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
  import SideBadge from "@/components/app/sides.svelte";
  import ProjectAvatar from "../chrome/tabs-bar-project-avatar.svelte";
  import FolderPlusIcon from "@lucide/svelte/icons/folder-plus";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import GitBranchPlusIcon from "@lucide/svelte/icons/git-branch-plus";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import TerminalIcon from "@lucide/svelte/icons/terminal";
  import ProjectPicker from "./project-picker.svelte";

  interface Props {
    projects: string[];
    worktrees?: Record<string, Worktree[]>;
    cwd?: string;
    onCwd: (cwd: string) => void;
    onNewWorktree?: (project: string, branch?: string) => Promise<string | undefined> | void;
    draftTitle?: string;
    onDraftTitle?: (title: string | undefined) => void;
    worktreeJob?: { error?: string };
    onOpenProject: () => void;
    onNewProject: () => void;
    onCloneRepo: () => void;
    onOpenPath?: () => void;
    onStart: (cwd: string, opts?: { name?: string; cli?: CliName }) => Promise<void>;
    /** The resolved default CLI for a new Session in the current project (Project override, else global default). */
    defaultCli?: CliName;
    inputRef?: HTMLElement | null;
    connected?: boolean;
    projectAllow?: (cwd: string) => { ok: true; reason?: undefined } | { ok: false; reason: string };
  }

  let { projects, worktrees = {}, cwd, onCwd, onNewWorktree, draftTitle, onDraftTitle, worktreeJob, onOpenProject, onNewProject, onCloneRepo, onOpenPath, onStart, defaultCli, inputRef = $bindable(null), connected = true, projectAllow }: Props = $props();

  // The CLI labels are data (CLI_NAMES and the catalog), never a branch on the CLI name.
  const cliLabel = (v: string) => (isCliName(v) ? t(`tui.cli.${v}` as Key) : v);
  const cliOptions = $derived(CLI_NAMES.map((value) => ({ value, label: cliLabel(value) })));
  const resolvedCli = $derived(isCliName(defaultCli) ? defaultCli : "claude");
  const project = $derived(cwd ? projectOf(cwd, worktrees) : "");
  let chosenCli = $state<CliName>();
  const cli = $derived(chosenCli ?? resolvedCli);
  // A worktree of the same Project is still the same new-session draft: only a Project or default change resets a manual pick.
  let cliKey = untrack(() => `${project}\0${resolvedCli}`);
  $effect(() => {
    const key = `${project}\0${resolvedCli}`;
    if (key === cliKey) return;
    cliKey = key;
    chosenCli = undefined;
  });

  const runIn = $derived(((project && worktrees[project]) || []).filter((w) => !w.outsideRoots && !w.missing).sort(byRow));
  const here = $derived(runIn.find((w) => w.path === cwd));
  // The Select value while a new worktree is pending (never an item: the menu lists existing worktrees only).
  const NEW_WT = "\0worktree";
  const creating = $derived(worktreeJob && !worktreeJob.error);

  let namingSession = $state(false);
  let nameInput = $state<HTMLInputElement | null>(null);
  let nameBefore = "";
  let nameDone = false;
  const sessionTitle = $derived(draftTitle?.trim() || t("tui.launchTitle"));
  async function openNameSession() {
    nameBefore = draftTitle ?? "";
    nameDone = false;
    namingSession = true;
    await tick();
    nameInput?.focus();
    nameInput?.select();
  }
  function finishNameSession(raw: string, cancel = false) {
    if (nameDone) return;
    nameDone = true;
    namingSession = false;
    const next = cancel ? nameBefore.trim() : raw.trim();
    if ((next || undefined) !== (draftTitle?.trim() || undefined)) onDraftTitle?.(next || undefined);
  }

  let namingWt = $state(false);
  let wtName = $state("");
  let wtInput = $state<HTMLInputElement | null>(null);
  let wtError = $state<string | undefined>();
  // null: run in the selected worktree; string: run in a new worktree, empty when the daemon picks the default name.
  let newWt = $state<string | null>(null);
  let wtBefore: string | null = null;
  let wtDone = false;
  let wtSubmitted = false;
  let seenJobError = $state<string | undefined>();
  const wtBranch = $derived(normalizeBranchName(wtName));
  const wtTarget = $derived(namingWt ? wtBranch : (newWt ?? ""));
  const showingNewWt = $derived(namingWt || newWt !== null);
  const wtProblem = $derived(wtTarget ? branchNameError(wtTarget) : undefined);
  const wtPreview = $derived.by(() => {
    const random = t("app.main.worktreeRandomName");
    return { folder: wtTarget ? branchFolder(wtTarget) : random, branch: wtTarget || random };
  });
  async function openNameWorktree() {
    if (!namingWt) {
      wtBefore = newWt;
      wtName = newWt ?? "";
      wtError = undefined;
      wtDone = false;
      namingWt = true;
    }
    await tick();
    wtInput?.focus();
    wtInput?.select();
  }
  function finishNameWorktree(raw: string, cancel = false) {
    if (!namingWt || wtDone) return;
    wtDone = true;
    namingWt = false;
    if (cancel) {
      newWt = wtBefore;
      wtName = "";
      wtError = undefined;
      return;
    }
    newWt = normalizeBranchName(raw);
    wtError = undefined;
  }
  function newWorktreeProblem(branch: string): string | undefined {
    const problem = branchNameError(branch);
    if (problem) return problem;
    const folder = branchFolder(branch);
    const taken = (worktrees[project] ?? []).find((w) => w.branch === branch || lastSegment(w.path) === folder);
    if (!taken) return undefined;
    return taken.branch === branch ? t("app.main.worktreeBranchCheckedOut", { branch, folder: lastSegment(taken.path) }) : t("app.main.worktreeNameTaken", { name: branch });
  }
  $effect(() => {
    const err = worktreeJob?.error;
    if (!err) return void (seenJobError = undefined);
    if (!wtSubmitted || err === seenJobError) return;
    seenJobError = err;
    wtError = err;
    if (!namingWt) {
      namingWt = true;
      void tick().then(() => (wtInput?.focus(), wtInput?.select()));
    }
  });
  let lastWtCwd = untrack(() => cwd);
  $effect(() => {
    const next = cwd;
    if (next === lastWtCwd) return;
    lastWtCwd = next;
    namingWt = false;
    wtDone = false;
    wtName = "";
    wtError = undefined;
    wtSubmitted = false;
    newWt = null;
  });

  let tuiError = $state<string>();
  let tuiStarting = $state(false);
  let startButton = $state<HTMLButtonElement | null>(null);
  const canStartTui = $derived(!!cwd && connected && !creating && !tuiStarting && (!projectAllow || !cwd || projectAllow(cwd).ok));
  async function startTui() {
    if (!canStartTui || !cwd) return;
    tuiError = undefined;
    wtError = undefined;
    const creatingWt = namingWt || newWt !== null;
    const branch = creatingWt ? (namingWt ? wtBranch : newWt!) : "";
    if (branch) {
      const problem = newWorktreeProblem(branch);
      if (problem) {
        wtError = problem;
        return;
      }
    }
    tuiStarting = true;
    try {
      let at = cwd;
      if (creatingWt) {
        wtSubmitted = true;
        const path = await onNewWorktree?.(project, branch || undefined);
        if (!path) return;
        at = path;
        wtSubmitted = false;
        namingWt = false;
        newWt = null;
      }
      const name = draftTitle?.trim() || undefined;
      await onStart(at, { ...(name && { name }), cli });
      namingSession = false;
    } catch (e) {
      tuiError = (e as Error).message;
    } finally {
      tuiStarting = false;
    }
  }
  $effect(() => {
    void cwd;
    tuiError = undefined;
  });
</script>

<div class="flex w-full max-w-[720px] flex-col items-center gap-4">
  <div class="w-full">
    <!-- TUI: a launch block, not a composer. The composer is the SDK Session's surface (CONTEXT.md); a TUI Session is
         typed into in its terminal. Everything after the start is the daemon's: tmux, the Claude CLI, its own settings. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions, a11y_no_noninteractive_element_interactions -->
    <div
      class="flex w-full flex-col gap-3 rounded-xl border bg-background p-4 shadow-xs"
      data-testid="tui-launcher"
      role="group"
      aria-label={t("tui.launchTitle")}
      onclick={(e) => {
        if (!(e.target as HTMLElement).closest("button, a, input, select, textarea")) startButton?.focus();
      }}
    >
      <div class="flex items-center gap-2">
        <button
          type="button"
          class="-m-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t("sidebar.sessionTitle")}
          title={t("sidebar.sessionTitle")}
          onclick={openNameSession}
          data-testid="tui-launch-name-toggle"
        >
          <TerminalIcon aria-hidden="true" class="size-4 shrink-0" />
        </button>
        {#if namingSession}
          <input
            bind:this={nameInput}
            value={draftTitle ?? ""}
            oninput={(e) => onDraftTitle?.(e.currentTarget.value || undefined)}
            onblur={(e) => finishNameSession(e.currentTarget.value)}
            onkeydown={(e) => {
              if (isImeKey(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                finishNameSession(e.currentTarget.value);
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                finishNameSession(e.currentTarget.value, true);
              }
            }}
            placeholder={t("tui.launchTitle")}
            aria-label={t("sidebar.sessionTitle")}
            maxlength={200}
            class="h-7 min-w-0 flex-1 rounded-sm bg-background px-1 font-medium text-sm outline-none ring-2 ring-ring"
            data-testid="tui-launch-name"
          />
        {:else}
          <h2 class="min-w-0 truncate select-none font-medium text-sm" data-testid="tui-launch-title">{sessionTitle}</h2>
        {/if}
      </div>
      <p class="select-none text-muted-foreground text-sm" data-testid="tui-launch-hint">
        {cwd ? t("tui.launchHint", { place: worktreeName(cwd, worktrees) ?? projectName(cwd) }) : t("app.main.openProjectToStart")}
      </p>
      {#if tuiError}
        <p role="alert" class="text-destructive text-sm" data-testid="tui-launch-error">{tuiError}</p>
      {/if}
      <div class="flex items-center justify-between gap-2">
        <span class="flex min-w-0 items-center gap-1.5">
          <span class="select-none text-muted-foreground text-xs" aria-hidden="true">{t("tui.cliLabel")}</span>
          <Select value={cli} items={cliOptions} onValueChange={(v) => v && isCliName(v) && (chosenCli = v)}>
            <SelectTrigger aria-label={t("tui.cliLabel")} data-testid="tui-launch-cli" class="h-7! min-w-24 max-md:h-11! cursor-pointer gap-1.5 rounded-md text-sm font-normal">
              <SelectValue>{#snippet children(v)}{cliLabel(v ?? "")}{/snippet}</SelectValue>
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false} side="bottom" align="start">
              {#each cliOptions as option (option.value)}
                <SelectItem value={option.value} label={option.label} data-testid="tui-launch-cli-{option.value}">{option.label}</SelectItem>
              {/each}
            </SelectContent>
          </Select>
        </span>
        <Button
          bind:ref={startButton}
          size="sm"
          class="max-md:h-11"
          data-testid="tui-launch-start"
          disabled={!canStartTui}
          aria-busy={tuiStarting}
          onclick={startTui}
          aria-describedby={undefined}
        >
          {#if tuiStarting}
            <LoaderCircleIcon aria-hidden="true" class="animate-spin motion-reduce:animate-none" />
          {/if}
          {t("tui.startSession")}
        </Button>
      </div>
    </div>
  </div>
  {#if cwd}
    <div class="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-1">
      <ProjectPicker {projects} value={project} onChange={onCwd} {onOpenProject} {onNewProject} {onCloneRepo} {trigger} allow={projectAllow} />
      {#if projectAllow && cwd && !projectAllow(cwd).ok}
        <p role="alert" class="w-full text-center text-muted-foreground text-xs" data-testid="project-not-allowed">{projectAllow(cwd).reason}</p>
      {/if}
      {#if runIn.length > 1 || (onNewWorktree && runIn.length > 0)}
        <span class="inline-flex min-w-0 max-w-full items-center gap-1">
          <span aria-hidden="true" class="select-none text-faint">/</span>
          {#if namingWt}
            <input
              bind:this={wtInput}
              bind:value={wtName}
              oninput={() => (wtError = undefined)}
              onblur={(e) => finishNameWorktree(e.currentTarget.value)}
              onkeydown={(e) => {
                if (isImeKey(e)) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  finishNameWorktree(wtName, true);
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  finishNameWorktree(e.currentTarget.value);
                }
              }}
              placeholder={t("app.main.worktreeNamePlaceholder")}
              aria-label={t("app.main.worktreeNamePlaceholder")}
              maxlength={120}
              class="h-8 min-w-36 max-w-56 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
              data-testid="new-worktree-name"
            />
          {:else}
            <Select value={newWt !== null ? NEW_WT : cwd} onValueChange={(v) => {
              wtError = undefined;
              namingWt = false;
              newWt = null;
              if (v && v !== NEW_WT) onCwd(v);
            }}>
              <SelectTrigger aria-label={t("app.main.runSessionInLabel", { name: newWt !== null ? (newWt || t("app.main.worktreeRandomName")) : here?.main ? t("app.main.primaryWorktree") : (here?.branch ?? projectName(cwd)) })} title={newWt !== null ? undefined : cwd} data-testid="worktree-chip" class="h-7! min-w-0 max-w-full max-md:h-11! cursor-pointer gap-1.5 rounded-md border-0 bg-transparent px-[11px] text-muted-foreground text-sm font-normal hover:bg-accent hover:text-foreground">
                {#if newWt !== null}
                  <GitBranchIcon />
                  <span class="min-w-0 max-w-50 truncate">{newWt || t("app.main.worktreeRandomName")}</span>
                {:else if here?.main}
                  <MonitorIcon />
                  <span class="min-w-0 max-w-50 truncate">{t("app.main.primaryWorktree")}</span>
                {:else}
                  <GitBranchIcon />
                  <span class="min-w-0 max-w-50 truncate">{here?.branch ?? projectName(cwd)}</span>
                {/if}
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false} side="bottom" align="start" class="w-auto min-w-48 max-w-[calc(100vw-2rem)] p-0.5">
                <SelectGroup>
                  <SelectLabel>{t("app.main.runSessionIn")}</SelectLabel>
                  {#each runIn as w (w.path)}
                    {@const allowed = projectAllow ? projectAllow(w.path) : ({ ok: true } as const)}
                    <SelectItem value={w.path} title={allowed.ok ? w.path : allowed.reason} disabled={!allowed.ok} class="min-h-7 cursor-pointer gap-2 rounded-sm py-1 pr-8 pl-3 font-normal pointer-coarse:min-h-11 data-[selected]:font-medium" data-testid="worktree-option" data-worktree={w.path}>
                      {#if w.main}<MonitorIcon />{:else}<GitBranchIcon />{/if}
                      <span class="truncate">{w.main ? t("app.main.primaryWorktree") : (w.branch ?? projectName(w.path))}</span>
                      {#if !allowed.ok}<span class="truncate text-muted-foreground text-xs">{allowed.reason}</span>{/if}
                    </SelectItem>
                  {/each}
                </SelectGroup>
              </SelectContent>
            </Select>
          {/if}
          {#if onNewWorktree}
            <button
              type="button"
              class="-m-1 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t("app.main.newWorktree")}
              title={t("app.main.newWorktree")}
              onclick={openNameWorktree}
              data-testid="new-worktree-toggle"
            >
              <GitBranchPlusIcon aria-hidden="true" class="size-4 shrink-0" />
            </button>
          {/if}
        </span>
      {/if}
      {#if showingNewWt}
        <p class="w-full text-center text-muted-foreground text-xs" data-testid="new-worktree-name-preview">
          {t("app.main.worktreeNamePreview", { folder: wtPreview.folder, branch: wtPreview.branch })}
        </p>
        {#if wtError || wtProblem}
          <p role="alert" class="w-full text-center text-destructive text-sm" data-testid="new-worktree-name-error">{wtError || wtProblem}</p>
        {/if}
      {/if}
      {#if worktreeJob?.error && !namingWt}
        <p role="alert" class="w-full text-center text-destructive text-sm" data-testid="worktree-error">
          {t("app.main.worktreeNotCreated", { message: worktreeJob.error })}
        </p>
      {/if}
    </div>
  {:else}
    <Button variant="secondary" size="sm" onclick={onOpenProject} data-testid="new-open-project" class="max-md:h-11">
      <FolderPlusIcon />
      {t("app.main.openProject")}
    </Button>
  {/if}
  {#if onOpenPath}
    <Button variant="ghost" size="sm" onclick={onOpenPath} data-testid="new-open-path" class="max-md:h-11">
      {t("app.main.openPath")}
    </Button>
  {/if}
</div>

{#snippet trigger()}
  <ProjectAvatar cwd={project} />
  <span class="min-w-0 truncate font-medium" data-testid="new-project">{projectName(project)}</span>
  <SideBadge cwd={project} />
{/snippet}
