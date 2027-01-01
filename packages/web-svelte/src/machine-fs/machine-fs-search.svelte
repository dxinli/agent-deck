<script lang="ts">
  // Whole-machine search and batch replace for one explicitly selected directory (ADR 0015). Every request is a
  // `machine.*` request on this Side's connection; the pure replace state machine in `@web/machine-fs-model.ts`
  // owns preview/apply validity, so a stale reply or an edited draft can never confirm the wrong edit.
  import RegexIcon from "@lucide/svelte/icons/regex";
  import ReplaceIcon from "@lucide/svelte/icons/replace";
  import SearchIcon from "@lucide/svelte/icons/search";
  import XIcon from "@lucide/svelte/icons/x";
  import { onMount, untrack } from "svelte";
  import type { FsGrepResult, FsReplaceResult, GrepLine, MachineInfoResult } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { lineSegments, skippedRows } from "@web/find-in-files.ts";
  import type { Key } from "@web/i18n.ts";
  import { joinPath } from "@web/paths.ts";
  import {
    canConfirmReplace,
    cancelReplacePreview,
    clearReplaceUndoError,
    completeReplaceApply,
    completeReplacePreview,
    confirmReplace,
    createReplaceState,
    failReplace,
    failReplaceUndo,
    startReplacePreview,
    updateReplaceDraft,
  } from "@web/machine-fs-model.ts";
  import type { ReplaceDraft, ReplaceFailure, ReplaceState } from "@web/machine-fs-model.ts";
  import FileIcon from "@/components/app/file-icon.svelte";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";
  import type { Client } from "./machine-fs.types";
  import { ft } from "./i18n";
  import { errorInfo, type ErrorInfo } from "./machine-fs-model";

  type Props = {
    client: Client;
    side: string;
    info: MachineInfoResult;
    cwd: string;
    onOpen: (absPath: string, line: number) => void;
    onClose: () => void;
    onApplied: () => void;
    /** A relative path whose editor tab has unsaved changes: batch Replace never overwrites it. */
    isUnsaved?: (rel: string) => boolean;
  };

  let { client, side, info, cwd, onOpen, onClose, onApplied, isUnsaved }: Props = $props();

  const DEBOUNCE_MS = 250;
  const iconBtn =
    "grid size-7 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 pointer-coarse:size-11";
  const toggle =
    "grid size-7 shrink-0 place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground pointer-coarse:size-11";

  type Failed = { info: ErrorInfo; message: string };

  let query = $state("");
  let regex = $state(false);
  let replace = $state("");
  let input = $state<HTMLInputElement>();

  let grep = $state.raw<{ key: string; res: FsGrepResult } | undefined>(undefined);
  let searchError = $state.raw<Failed | undefined>(undefined);
  let searchLoading = $state(false);
  let rerun = $state(0);

  let repl = $state.raw<ReplaceState>(untrack(() => createReplaceState({ cwd, query: "", replace: "", regex: false, files: [] })));
  let summary = $state.raw<{ key: string; res: FsReplaceResult; undone?: boolean } | undefined>(undefined);
  let undoBusy = $state(false);

  const searchKey = $derived(JSON.stringify([cwd, query, regex]));
  const settled = $derived(grep?.key === searchKey);
  const res = $derived(settled ? grep?.res : undefined);
  /** Query + replacement inputs: a summary describes exactly the inputs it was applied with. */
  const inputKey = $derived(JSON.stringify([cwd, query, regex, replace]));

  const draft = $derived<ReplaceDraft>({
    cwd,
    query,
    replace,
    regex,
    files: (res?.files ?? [])
      .filter((file) => !isUnsaved?.(file.path))
      .map((file) => ({ path: file.path, lines: file.lines.filter((line) => line.ranges !== undefined).map((line) => line.n) }))
      .filter((file) => file.lines.length > 0),
  });
  const unsavedMatches = $derived((res?.files ?? []).filter((file) => isUnsaved?.(file.path)));
  const unsavedNote = $derived(unsavedMatches.length ? t("app.find.skipped", { count: unsavedMatches.length }) + " (" + t("app.find.skip.unsaved") + ")" : "");
  const replaceInFlight = $derived(repl.phase === "previewing" || repl.phase === "applying");

  /** Dispatch the model's explicit draft event for the current inputs/selection. The model owns key/phase validation. */
  function syncDraft(next: ReplaceDraft = draft) {
    const updated = updateReplaceDraft(repl, next);
    if (updated !== repl) repl = updated;
  }

  let seq = 0;

  onMount(() => input?.focus());

  // Debounced `machine.grep` for the current directory. `seq` is bumped synchronously on every change, so an older
  // reply (or a request cancelled by a blank query) can never win.
  $effect(() => {
    const q = query;
    const rx = regex;
    const dir = cwd;
    const s = side;
    void rerun;
    return untrack(() => {
      const my = ++seq;
      if (!q.trim()) {
        searchLoading = false;
        searchError = undefined;
        grep = undefined;
        return;
      }
      searchLoading = true;
      searchError = undefined;
      const key = JSON.stringify([dir, q, rx]);
      const timer = setTimeout(() => {
        if (my !== seq) return;
        void client
          .request<FsGrepResult>({ type: "machine.grep", side: s, cwd: dir, query: q, regex: rx })
          .then((r) => {
            if (my !== seq) return;
            grep = { key, res: r };
            searchError = undefined;
            syncDraft();
          })
          .catch((e: RequestError) => {
            if (my !== seq) return;
            grep = undefined;
            searchError = { info: errorInfo(e), message: e.message };
          })
          .finally(() => {
            if (my === seq) searchLoading = false;
          });
      }, DEBOUNCE_MS);
      return () => clearTimeout(timer);
    });
  });

  // Closing the panel drops any in-flight reply.
  $effect(() => () => {
    seq += 1;
  });

  // Directory and unsaved-file filter props change the draft outside input events: dispatch the model's explicit
  // draft event so the model's key/phase rules decide whether an in-flight preview is invalidated.
  $effect(() => {
    void cwd;
    void isUnsaved;
    untrack(() => syncDraft());
  });

  const errorText = (failed: Failed | undefined) => (failed ? ft(failed.info.key, { ...failed.info.vars, message: failed.message }) : "");

  const issueText = (issue: string): string => {
    switch (issue) {
      case "search-at-root-disabled":
        return ft("app.filesystem.searchDisabledRoot");
      case "read-only-directory":
        return ft("app.filesystem.searchDisabledReadOnly");
      case "bad-regex":
        return ft("app.filesystem.err.bad_regex");
      case "bad-replacement":
        return ft("app.filesystem.err.bad_replacement");
      case "empty-query":
        return ft("app.filesystem.err.bad_query");
      case "invalid-cwd":
        return ft("app.filesystem.err.cwd_not_allowed");
      case "invalid-file-path":
        return ft("app.filesystem.err.path_not_allowed");
      case "empty-selection":
        return t("app.find.none");
      default:
        return ft("app.filesystem.err.unknown_code", { code: issue, message: "" });
    }
  };

  const searchErrorText = $derived(errorText(searchError));
  const replaceFailure = (e: unknown): ReplaceFailure => {
    const err = e as { code?: string; message?: string } | undefined;
    return {
      ...(typeof err?.code === "string" ? { code: err.code } : {}),
      message: typeof err?.message === "string" ? err.message : String(e),
    };
  };
  const replaceFailureText = (failure: ReplaceFailure | undefined) => {
    if (!failure) return "";
    if (typeof failure === "string") return issueText(failure);
    return errorText({ info: errorInfo({ code: failure.code, message: failure.message }), message: failure.message });
  };
  const replaceMessage = $derived(replaceFailureText(repl.phase === "error" ? repl.error : repl.undoError));

  const status = $derived(
    query.trim()
      ? searchLoading && !res
        ? t("app.find.searching")
        : res
          ? res.matches
            ? t("app.find.count", { matches: t("app.find.matchCount", { count: res.matches }), files: t("app.find.fileCount", { count: res.files.length }) })
            : t("app.find.none")
          : ""
      : "",
  );
  const notes = $derived(
    [
      res?.stopped === "matches" || res?.stopped === "files" || res?.stopped === "bytes"
        ? t("app.find.truncated", { matches: res.matches, files: res.files.length })
        : undefined,
      res?.stopped === "time" ? t("app.find.timeout") : undefined,
      res?.cut ? t("app.find.cut") : undefined,
    ].filter((note): note is string => !!note),
  );

  const preview = $derived(repl.preview);
  const previewCount = $derived(
    preview
      ? t("app.find.replaceCount", {
          matches: t("app.find.matchCount", { count: preview.applyFiles.reduce((n, file) => n + file.lines.length, 0) }),
          files: t("app.find.fileCount", { count: preview.applyFiles.length }),
        })
      : "",
  );
  const previewRows = $derived.by(() => {
    const p = preview;
    if (!p) return [];
    return p.result.files
      .map((file) => ({ file, lines: file.lines ?? [] }))
      .filter((row) => row.lines.length > 0 || !!row.file.skipped);
  });
  const beforeLines = $derived.by(() => {
    const map = new Map<string, GrepLine>();
    for (const file of res?.files ?? []) for (const line of file.lines) map.set(`${file.path}:${line.n}`, line);
    return map;
  });

  const canPreview = $derived(
    !!query.trim() &&
      !!res &&
      draft.files.length > 0 &&
      !searchLoading &&
      !replaceInFlight,
  );
  const canConfirm = $derived(canConfirmReplace(repl, info));

  const shownEntry = $derived(summary && summary.key === inputKey ? summary : undefined);
  const shownSummary = $derived(shownEntry?.res);
  const shownUndone = $derived(!!shownEntry?.undone);
  const skipped = $derived(shownSummary ? skippedRows(shownSummary, []) : []);

  const skipText = (reason: string | undefined) => (reason ? t(`app.find.skip.${reason}` as Key) : "");

  const onInputKeydown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  const openMatch = (filePath: string, line: number) => onOpen(joinPath(cwd, filePath), line);

  function runPreview() {
    if (replaceInFlight) return;
    summary = undefined;
    const tr = startReplacePreview(updateReplaceDraft(repl, draft), info);
    repl = tr.state;
    if (!tr.effect) return;
    const key = tr.effect.key;
    void client
      .request<FsReplaceResult>({ ...tr.effect.request, side })
      .then((r) => {
        repl = completeReplacePreview(repl, key, r, info);
      })
      .catch((e: RequestError) => {
        repl = failReplace(repl, replaceFailure(e), key);
      });
  }

  function runConfirm() {
    if (replaceInFlight) return;
    const appliedKey = inputKey;
    summary = undefined;
    const tr = confirmReplace(updateReplaceDraft(repl, draft), info);
    repl = tr.state;
    if (!tr.effect) return;
    const key = tr.effect.key;
    void client
      .request<FsReplaceResult>({ ...tr.effect.request, side })
      .then((r) => {
        const completed = completeReplaceApply(repl, key, r);
        if (completed === repl) return;
        repl = updateReplaceDraft(completed, draft);
        summary = { key: appliedKey, res: r };
        onApplied();
        rerun += 1;
      })
      .catch((e: RequestError) => {
        repl = failReplace(repl, replaceFailure(e), key);
      });
  }

  function cancelPreview() {
    repl = cancelReplacePreview(repl);
  }

  const canUndo = $derived(!!shownEntry?.res.undoId && !shownEntry.undone && !replaceInFlight && !undoBusy);

  async function runUndo() {
    const s = shownEntry?.res;
    if (!s?.undoId || undoBusy) return;
    undoBusy = true;
    const key = repl.key;
    repl = clearReplaceUndoError(repl);
    try {
      const r = await client.request<FsReplaceResult>({ type: "machine.replaceUndo", side, cwd, id: s.undoId });
      summary = { key: inputKey, res: r, undone: true };
      onApplied();
      rerun += 1;
    } catch (e) {
      repl = failReplaceUndo(repl, replaceFailure(e), key);
    } finally {
      undoBusy = false;
    }
  }
</script>

<section class="flex min-h-0 min-w-0 flex-col border-b bg-card" data-testid="machine-fs-search" aria-label={ft("app.filesystem.searchToggle")}>
  <div class="flex items-center gap-1.5 border-b px-3 py-2">
    <SearchIcon class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    <span class="min-w-0 flex-1 truncate text-xs font-medium">{ft("app.filesystem.searchToggle")}</span>
    <button
      type="button"
      aria-pressed={regex}
      aria-label={t("app.find.regex")}
      title={t("app.find.regex")}
      class={toggle}
      onclick={() => {
        regex = !regex;
        syncDraft();
      }}
      data-testid="machine-fs-search-regex"
    >
      <RegexIcon class="size-4" />
    </button>
    <button type="button" aria-label={t("files.close")} title={t("files.close")} class={iconBtn} onclick={onClose} data-testid="machine-fs-search-close">
      <XIcon class="size-4" />
    </button>
  </div>

  <div class="flex flex-col gap-1.5 border-b px-3 py-2">
    <div class="flex h-8 items-center gap-2 rounded-md bg-secondary/60 px-2 focus-within:bg-secondary">
      <input
        bind:this={input}
        aria-label={ft("app.filesystem.searchPlaceholder")}
        placeholder={ft("app.filesystem.searchPlaceholder")}
        autocomplete="off"
        spellcheck={false}
        class="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        value={query}
        oninput={(e) => {
          query = e.currentTarget.value;
          syncDraft();
        }}
        onkeydown={onInputKeydown}
        data-testid="machine-fs-search-input"
      />
    </div>
    <div class="flex items-center gap-1.5">
      <input
        aria-label={ft("app.filesystem.replacePlaceholder")}
        placeholder={ft("app.filesystem.replacePlaceholder")}
        autocomplete="off"
        spellcheck={false}
        class="h-8 min-w-0 flex-1 rounded-md bg-secondary/60 px-2 text-sm outline-none placeholder:text-muted-foreground focus:bg-secondary"
        value={replace}
        oninput={(e) => {
          replace = e.currentTarget.value;
          syncDraft();
        }}
        onkeydown={onInputKeydown}
        data-testid="machine-fs-replace-input"
      />
      <Button variant="outline" size="sm" disabled={!canPreview} onclick={runPreview} data-testid="machine-fs-preview-replace">
        <ReplaceIcon class="size-3.5" />
        {ft("app.filesystem.previewReplace")}
      </Button>
    </div>
  </div>

  {#if status || notes.length}
    <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-1 text-xs text-muted-foreground" role="status">
      {#if status}<span>{status}</span>{/if}
      {#each notes as note (note)}
        <span>{note}</span>
      {/each}
    </div>
  {/if}

  {#if unsavedNote}
    <p role="status" class="px-3 pb-2 text-warning text-xs" data-testid="machine-fs-unsaved-note">{unsavedNote}</p>
  {/if}
  {#if searchErrorText}
    <p role="alert" class="px-3 pb-2 text-xs text-destructive" data-testid="machine-fs-search-error">{searchErrorText}</p>
  {/if}

  {#if replaceMessage}
    <p role="alert" class="px-3 pb-2 text-xs text-destructive" data-testid="machine-fs-replace-error">{replaceMessage}</p>
  {/if}

  {#if preview}
    <div class="border-b bg-muted/30 px-3 py-2" data-testid="machine-fs-replace-preview">
      <div class="mb-1.5 flex items-center justify-between gap-2">
        <span class="text-xs font-medium">{ft("app.filesystem.previewTitle")}</span>
        {#if preview.applyFiles.length > 0}<span class="text-xs text-muted-foreground">{previewCount}</span>{/if}
      </div>
      {#if preview.applyFiles.length === 0}
        <p class="text-xs text-muted-foreground">{ft("app.filesystem.previewNoChanges")}</p>
      {:else}
        <div class="max-h-56 overflow-auto rounded-md border bg-background p-1.5">
          {#each previewRows as row (row.file.path)}
            <div class="mb-1.5 last:mb-0">
              <div class="flex items-center gap-1.5 px-1 py-0.5 text-xs" title={row.file.path}>
                <FileIcon path={row.file.path} class="size-3.5 shrink-0" />
                <span class="min-w-0 flex-1 truncate font-medium">{row.file.path}</span>
                {#if row.file.skipped}<span class="shrink-0 text-muted-foreground">{skipText(row.file.skipped)}</span>{/if}
              </div>
              {#each row.lines as pl (pl.n)}
                {@const orig = beforeLines.get(`${row.file.path}:${pl.n}`)}
                <div class="mb-1 rounded-sm bg-muted/50 px-1.5 py-1 text-xs">
                  <div class="flex items-start gap-2">
                    <span class="w-[7ch] shrink-0 select-none text-faint">{ft("app.filesystem.previewBefore")}</span>
                    <span class="min-w-0 flex-1 whitespace-pre-wrap break-all">
                      {#each lineSegments(orig?.text ?? "", orig?.ranges) as seg, j (j)}
                        {#if seg.hit}<del class="rounded-xs bg-destructive/15 text-foreground line-through">{seg.text}</del>{:else}{seg.text}{/if}
                      {/each}
                    </span>
                  </div>
                  <div class="flex items-start gap-2">
                    <span class="w-[7ch] shrink-0 select-none text-faint">{ft("app.filesystem.previewAfter")}</span>
                    <span class="min-w-0 flex-1 whitespace-pre-wrap break-all">
                      {#if pl.none}
                        <span class="text-muted-foreground">{t("app.find.replaceNone")}</span>
                      {:else}
                        {#each lineSegments(pl.after ?? "", pl.ranges) as seg, j (j)}
                          {#if seg.hit}<ins class="rounded-xs bg-success/20 text-foreground no-underline">{seg.text}</ins>{:else}{seg.text}{/if}
                        {/each}
                      {/if}
                    </span>
                  </div>
                </div>
              {/each}
            </div>
          {/each}
        </div>
      {/if}
      <div class="mt-2 flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={repl.phase === "applying"} onclick={cancelPreview}>{t("sidebar.cancel")}</Button>
        <Button size="sm" disabled={!canConfirm} onclick={runConfirm} data-testid="machine-fs-replace-confirm">{ft("app.filesystem.confirmReplace")}</Button>
      </div>
    </div>
  {/if}

  {#if shownSummary}
    <div class="border-b px-3 py-2 text-xs" role="status" data-testid="machine-fs-replace-summary">
      <p class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          {#if shownUndone}
            {t("app.find.undone", { files: t("app.find.fileCount", { count: shownSummary.changedFiles }) })}
          {:else if shownSummary.changedFiles}
            {t("app.find.replaced", {
              matches: t("app.find.matchCount", { count: shownSummary.changedLines }),
              files: t("app.find.fileCount", { count: shownSummary.changedFiles }),
            })}
          {:else}
            {t("app.find.replacedNone")}
          {/if}
        </span>
        {#if canUndo}
          <Button variant="link" size="xs" disabled={undoBusy} onclick={() => void runUndo()} data-testid="machine-fs-replace-undo">{t("app.find.undo")}</Button>
        {/if}
        {#if !shownUndone && shownSummary.changedFiles > 0 && !shownSummary.undoId}
          <span class="text-muted-foreground">{t("app.find.cannotUndo")}</span>
        {/if}
      </p>
      {#if skipped.length}
        <div class="mt-1 text-muted-foreground">
          <p>{t("app.find.skipped", { count: skipped.length })}</p>
          <ul class="list-disc pl-5">
            {#each skipped as row (row.path)}
              <li class="break-all">{row.path} ({skipText(row.reason)})</li>
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  {/if}

  <div class="min-h-0 flex-1 overflow-auto p-1.5" data-testid="machine-fs-search-results">
    {#if res?.files.length}
      {#each res.files as file (file.path)}
        {@const slash = file.path.lastIndexOf("/")}
        <div class="mb-1">
          <div class="flex items-center gap-1.5 px-2 py-1 text-xs" title={file.path}>
            <FileIcon path={file.path} class="size-4 shrink-0" />
            <span class="min-w-0 flex-1 truncate">
              <span class="text-muted-foreground">{file.path.slice(0, slash + 1)}</span><span class="font-medium">{file.path.slice(slash + 1)}</span>
            </span>
          </div>
          {#each file.lines as line, i (line.n)}
            {@const gap = i > 0 && line.n > file.lines[i - 1]!.n + 1}
            {#if gap}
              <div aria-hidden="true" class="px-2 text-xs text-faint">⋯</div>
            {/if}
            {#if line.ranges !== undefined}
              <button
                type="button"
                class="flex w-full min-w-0 items-start gap-2 rounded-sm px-2 py-0.5 text-left text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                onclick={() => openMatch(file.path, line.n)}
                data-testid="machine-fs-search-match"
                data-path={file.path}
                data-line={line.n}
              >
                <span class="w-[4ch] shrink-0 select-none text-right text-faint">{line.n}</span>
                <span class="min-w-0 flex-1 whitespace-pre-wrap break-all">
                  {#each lineSegments(line.text, line.ranges) as seg, j (j)}
                    {#if seg.hit}<mark class="rounded-xs bg-warning/25 text-foreground">{seg.text}</mark>{:else}{seg.text}{/if}
                  {/each}
                </span>
              </button>
            {:else}
              <div class="flex min-w-0 items-start gap-2 px-2 py-0.5 text-xs text-muted-foreground">
                <span class="w-[4ch] shrink-0 select-none text-right text-faint">{line.n}</span>
                <span class="min-w-0 flex-1 whitespace-pre-wrap break-all">{line.text}</span>
              </div>
            {/if}
          {/each}
        </div>
      {/each}
    {:else if res}
      <div class="px-2 py-2 text-sm text-muted-foreground">{t("app.find.none")}</div>
    {/if}
  </div>
</section>
