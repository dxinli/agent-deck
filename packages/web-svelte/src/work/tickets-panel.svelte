<script lang="ts">
  // Tickets pane: the Project's issue tracker when available, else `.scratch/<feature>/issues/*.md`; skills own ticket
  // content (docs/adr/0016-skills-own-spec-tickets-artifacts.md), except a GitHub issue's title and body, which the user
  // edits here (docs/adr/0039-github-ticket-title-body-edit.md).
  // A single full-width list; clicking a row opens the shared detail dialog (Markdown preview, ticket actions, edit + save for `.scratch` files and GitHub issue titles/bodies).
  import type { EditorView } from "@codemirror/view";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import type {
    FsReadResult,
    FsWriteResult,
    TicketDetail,
    TicketDetailResult,
    TicketsListResult,
    TicketSummary,
    TicketUpdateAction,
  } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { inDir } from "@web/paths.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import CodeEditor from "@/files/files-panel-code-editor.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { watch } from "@/shell/runes.svelte.ts";
  import WorkDetailDialog from "./work-detail-dialog.svelte";
  import { workErrorText } from "./work-display.ts";

  let { client, cwd, visible = true }: { client: Client; cwd: string; visible?: boolean } = $props();

  let list = $state<TicketsListResult>();
  let listError = $state("");
  let statusDraft = $state("");
  let busy = $state(false);
  let actionError = $state("");
  let reload = $state(0);

  let loadedFor: string | undefined;
  let listSeq = 0;
  let readSeq = 0;

  const bump = () => void (reload += 1);
  const tickets = $derived<TicketSummary[]>(list?.tickets ?? []);
  // The acceptance checklist renders in its own section below, so leave it out of the markdown body.
  function bodyWithoutAcceptance(markdown: string): string {
    const lines = markdown.split(/\r?\n/);
    const inFence = lines.map(() => false);
    const isTask = lines.map(() => false);
    let fence: string | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const marker = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence) {
        inFence[i] = true;
        if (marker && line.trimStart().startsWith(fence)) fence = undefined;
        continue;
      }
      if (marker) {
        fence = marker[1]!;
        inFence[i] = true;
        continue;
      }
      isTask[i] = /^\s*[-*]\s+\[[ xX]\]\s+/.test(line);
    }
    const drop = isTask.map(Boolean);
    for (let i = 0; i < lines.length; i++) {
      if (inFence[i] || drop[i] || !/^#{1,6}\s+/.test(lines[i]!)) continue;
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() === "") j++;
      if (j < lines.length && isTask[j]) drop[i] = true;
    }
    return lines
      .filter((_, i) => !drop[i])
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // The opened detail dialog.
  let activeId = $state<string>();
  let opener = $state<HTMLElement | null>(null);
  let detail = $state<TicketDetail>();
  let mode = $state<"preview" | "edit">("preview");
  let disk = $state(""); // the version on disk (or on GitHub), shown by Preview
  let draft = $state(""); // the body edit draft
  let diskTitle = $state(""); // the saved GitHub issue title
  let titleDraft = $state(""); // the GitHub issue title draft
  let baseMtime = $state<number | undefined>();
  let reading = $state(false);
  let readError = $state("");
  let conflict = $state(false);
  let saveError = $state("");
  let saving = $state(false);
  const viewRef: { current: EditorView | undefined } = { current: undefined };

  const activeSummary = $derived(tickets.find((x) => x.id === activeId));
  const dialogTitle = $derived(detail?.title ?? activeSummary?.title ?? t("app.work.tickets.title"));
  const scratchEditable = $derived(activeSummary?.source === "scratch" && !!activeSummary.path && !readError && !reading);
  const githubEditable = $derived(detail?.source === "github" && !readError && !reading);
  const editable = $derived(scratchEditable || githubEditable);
  const titleMissing = $derived(githubEditable && titleDraft.trim() === "");
  const dirty = $derived(scratchEditable ? draft !== disk : githubEditable && (draft !== disk || titleDraft !== diskTitle));
  const previewSource = $derived(detail ? (detail.source === "scratch" ? disk : detail.body) : "");
  const body = $derived(bodyWithoutAcceptance(previewSource));

  function failureText(e: RequestError): string {
    if (e.code === "fs_error") return t("app.work.tickets.errFs", { message: e.message });
    return workErrorText(e, "app.work.tickets.actionFailed");
  }

  function resetDialog() {
    activeId = undefined;
    opener = null;
    detail = undefined;
    mode = "preview";
    disk = "";
    draft = "";
    diskTitle = "";
    titleDraft = "";
    baseMtime = undefined;
    reading = false;
    readError = "";
    conflict = false;
    saveError = "";
    saving = false;
    statusDraft = "";
    busy = false;
    actionError = "";
    readSeq += 1;
  }

  function openTicket(id: string, el: HTMLElement | null) {
    activeId = id;
    opener = el;
    detail = undefined;
    mode = "preview";
    disk = "";
    draft = "";
    diskTitle = "";
    titleDraft = "";
    baseMtime = undefined;
    conflict = false;
    saveError = "";
    readError = "";
    actionError = "";
    statusDraft = "";
    busy = false;
    saving = false;
    loadTicket(id);
  }

  // Reads the ticket (parsed detail) and, for `.scratch`, the file itself for the disk version and mtime.
  function loadTicket(id: string) {
    const seq = ++readSeq;
    reading = true;
    readError = "";
    client.request<TicketDetailResult>({ type: "tickets.read", cwd, id }).then(
      async (r) => {
        if (seq !== readSeq) return;
        let file: FsReadResult | undefined;
        if (r.ticket.source === "scratch" && r.ticket.path) {
          try {
            file = await client.request<FsReadResult>({ type: "fs.read", path: r.ticket.path });
          } catch (e) {
            if (seq !== readSeq) return;
            reading = false;
            readError = (e as Error).message;
            return;
          }
          if (seq !== readSeq) return;
        }
        reading = false;
        detail = r.ticket;
        disk = file ? file.content : r.ticket.body;
        draft = disk;
        diskTitle = r.ticket.title;
        titleDraft = r.ticket.title;
        baseMtime = file?.mtime;
      },
      (e: Error) => {
        if (seq !== readSeq) return;
        reading = false;
        readError = e.message;
      },
    );
  }

  function reloadFromDisk() {
    if (!activeId) return;
    conflict = false;
    saveError = "";
    actionError = "";
    loadTicket(activeId);
  }

  // Re-reads detail and file while the dialog is open: Preview follows the disk, a dirty draft is kept and keeps
  // its base mtime so a save reports the conflict.
  function refreshFromDisk() {
    const current = detail;
    if (!current || current.source !== "scratch" || !current.path) return;
    const id = current.id;
    const path = current.path;
    const seq = readSeq;
    Promise.all([
      client.request<TicketDetailResult>({ type: "tickets.read", cwd, id }).then((r) => r.ticket),
      client.request<FsReadResult>({ type: "fs.read", path }),
    ]).then(
      ([ticket, file]) => {
        if (activeId !== id || seq !== readSeq) return;
        detail = ticket;
        if (file.content === disk && file.mtime === baseMtime) return;
        const wasDirty = dirty;
        disk = file.content;
        if (!wasDirty) {
          draft = file.content;
          baseMtime = file.mtime;
        }
      },
      () => {},
    );
  }

  // The unified refresh: re-reads the open ticket, following the saved version when clean and keeping a dirty
  // edit draft (body and title) when not.
  function refreshOpen() {
    const current = detail;
    if (!current) return;
    if (current.source === "scratch") return refreshFromDisk();
    if (current.source !== "github") return;
    const id = current.id;
    const seq = readSeq;
    client.request<TicketDetailResult>({ type: "tickets.read", cwd, id }).then(
      (r) => {
        if (activeId !== id || seq !== readSeq) return;
        detail = r.ticket;
        if (r.ticket.body === disk && r.ticket.title === diskTitle) return;
        const wasDirty = dirty;
        disk = r.ticket.body;
        diskTitle = r.ticket.title;
        if (!wasDirty) {
          draft = r.ticket.body;
          titleDraft = r.ticket.title;
        }
      },
      () => {},
    );
  }

  const refreshNow = () => {
    bump();
    refreshOpen();
  };

  // Re-reads the parsed detail only (after a save), leaving the draft/disk state as saved.
  function refreshDetail() {
    const id = activeId;
    if (!id) return Promise.resolve();
    const seq = readSeq;
    return client.request<TicketDetailResult>({ type: "tickets.read", cwd, id }).then(
      (r) => {
        if (seq === readSeq && activeId === id) detail = r.ticket;
      },
      () => {},
    );
  }

  async function save(overwrite = false) {
    const current = detail;
    if (!current || saving) return;
    if (current.source === "github") return saveGithub(current);
    if (current.source !== "scratch" || !current.path) return;
    const sent = draft;
    saving = true;
    saveError = "";
    try {
      const r = await client.request<FsWriteResult>({
        type: "fs.write",
        path: current.path,
        content: sent,
        ...(overwrite ? {} : { baseMtime }),
      });
      if (activeId !== current.id) return;
      disk = sent;
      baseMtime = r.mtime;
      conflict = false;
      saveError = "";
      bump();
      await refreshDetail();
    } catch (e) {
      if (activeId !== current.id) return;
      const err = e as RequestError;
      if (err.code === "conflict") conflict = true;
      else saveError = workErrorText(err, "app.work.tickets.saveFailed");
    } finally {
      saving = false;
    }
  }

  // GitHub issues save title and body through `tickets.update`; the daemon sends one `gh issue edit`.
  async function saveGithub(current: TicketDetail) {
    const title = titleDraft.trim();
    if (!title) return;
    saving = true;
    saveError = "";
    try {
      const r = await client.request<TicketDetailResult>({
        type: "tickets.update",
        cwd,
        id: current.id,
        action: { kind: "edit", title, body: draft },
      });
      if (activeId !== current.id) return;
      detail = r.ticket;
      disk = r.ticket.body;
      draft = r.ticket.body;
      diskTitle = r.ticket.title;
      titleDraft = r.ticket.title;
      conflict = false;
      saveError = "";
      bump();
    } catch (e) {
      if (activeId !== current.id) return;
      saveError = workErrorText(e as RequestError, "app.work.tickets.saveFailed");
    } finally {
      saving = false;
    }
  }

  watch(
    () => [client, cwd, reload, visible],
    () => {
      if (!visible || !cwd) return;
      if (loadedFor !== cwd) {
        loadedFor = cwd;
        list = undefined;
        resetDialog();
      }
      const seq = ++listSeq;
      listError = "";
      client.request<TicketsListResult>({ type: "tickets.list", cwd }).then(
        (r) => {
          if (seq !== listSeq) return;
          list = r;
          if (activeId && !r.tickets.some((x) => x.id === activeId)) resetDialog();
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = e.message;
        },
      );
    },
  );

  watch(
    () => [client, cwd],
    () => {
      if (!cwd) return;
      return client.onFsChanged((m) => {
        if (!inDir(m.path, cwd)) return;
        bump();
        const current = detail;
        if (current && current.source === "scratch" && current.path === m.path) refreshFromDisk();
      });
    },
  );

  async function update(action: TicketUpdateAction) {
    const current = detail;
    if (!current || !cwd || busy) return;
    busy = true;
    actionError = "";
    try {
      const r = await client.request<TicketDetailResult>({ type: "tickets.update", cwd, id: current.id, action });
      if (activeId !== current.id) return;
      detail = r.ticket;
      statusDraft = "";
      if (r.ticket.source === "github") {
        // A GitHub action (claim, close, status) returns fresh title and body; keep the editor in step unless the user has a draft.
        if (!dirty) {
          disk = r.ticket.body;
          draft = r.ticket.body;
          diskTitle = r.ticket.title;
          titleDraft = r.ticket.title;
        }
      }
      bump();
      if (r.ticket.source === "scratch") refreshFromDisk();
    } catch (e) {
      if (activeId !== current.id) return;
      actionError = failureText(e as RequestError);
    } finally {
      busy = false;
    }
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="tickets-panel">
  <div class="flex shrink-0 items-center justify-end border-b px-2 py-1">
    <Button size="icon-sm" variant="ghost" onclick={refreshNow} title={t("app.dock.refresh")} aria-label={t("app.dock.refresh")} data-testid="tickets-refresh">
      <RefreshCwIcon />
    </Button>
  </div>
  <nav class="flex min-h-0 flex-1 flex-col overflow-auto p-1" aria-label={t("app.work.tickets.title")}>
    {#if listError}
      <p role="alert" class="p-2 text-destructive text-xs">{listError}</p>
    {:else if !list}
      <p aria-live="polite" class="p-2 text-muted-foreground text-xs">{t("app.work.tickets.loading")}</p>
    {:else if tickets.length === 0}
      <p class="p-2 text-muted-foreground text-xs">{t("app.work.tickets.empty")}</p>
    {:else}
      {#each tickets as ticket (ticket.id)}
        <button
          type="button"
          class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${activeId === ticket.id ? "bg-muted" : "hover:bg-muted/50"}`}
          aria-pressed={activeId === ticket.id}
          onclick={(e) => openTicket(ticket.id, e.currentTarget)}
          title={ticket.path}
          data-testid="ticket-row"
          data-ticket-id={ticket.id}
          data-ticket-path={ticket.path}
        >
          <span class="flex w-full items-center gap-1">
            <span class="shrink-0 text-muted-foreground text-xs">{ticket.id}</span>
            <span class="min-w-0 flex-1 truncate text-sm">{ticket.title}</span>
          </span>
          <span class="flex flex-wrap items-center gap-1 text-muted-foreground text-xs">
            <span>{ticket.status}</span>
            {#if ticket.frontier}<span>{t("app.work.tickets.frontier")}</span>{/if}
            {#if ticket.claimed}<span>{t("app.work.tickets.claimed")}</span>{/if}
            {#if ticket.completed}<span>{t("app.work.tickets.completed")}</span>{/if}
            {#if ticket.blocked}<span>{t("app.work.tickets.blocked")}</span>{/if}
          </span>
          {#if ticket.blockers.length > 0}
            <span class="text-muted-foreground text-xs">{t("app.work.tickets.blockers", { ids: ticket.blockers.join(", ") })}</span>
          {/if}
          {#if ticket.labels.length > 0}
            <span class="text-muted-foreground text-xs">{ticket.labels.join(", ")}</span>
          {/if}
          {#if ticket.feature}
            <span class="text-muted-foreground text-xs">{ticket.feature}</span>
          {/if}
        </button>
      {/each}
    {/if}
  </nav>

  <WorkDetailDialog
    open={activeId !== undefined}
    title={dialogTitle}
    {opener}
    {editable}
    {mode}
    onModeChange={(m) => (mode = m)}
    {dirty}
    canSave={dirty && !conflict && !saving && !titleMissing}
    {saving}
    onSave={() => void save()}
    onClose={resetDialog}
  >
    {#snippet headerActions()}
      {#if detail}
        <span class="shrink-0 text-muted-foreground text-xs" data-testid="ticket-dialog-meta">{detail.id} · {detail.status}</span>
      {/if}
    {/snippet}
    {#snippet banner()}
      {#if conflict}
        <div class="flex shrink-0 flex-wrap items-center gap-2 border-b bg-warning/10 px-3 py-1.5 text-xs" role="alert" data-testid="ticket-conflict">
          <span class="flex-1">{t("app.work.dialog.conflict")}</span>
          <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" onclick={reloadFromDisk} data-testid="ticket-reload">
            {t("app.work.dialog.reload")}
          </Button>
          <Button size="xs" variant="outline" class="max-md:h-11 pointer-coarse:h-11" disabled={saving} onclick={() => void save(true)} data-testid="ticket-overwrite">
            {t("app.work.dialog.overwrite")}
          </Button>
        </div>
      {/if}
      {#if saveError}
        <p class="shrink-0 border-b px-3 py-1.5 text-destructive text-xs" role="alert" data-testid="ticket-save-error">{saveError}</p>
      {/if}
    {/snippet}
    {#snippet preview()}
      <div class="p-4" data-testid="ticket-preview">
        {#if readError}
          <p role="alert" class="text-destructive text-xs">{readError}</p>
        {:else if reading}
          <p aria-live="polite" class="text-muted-foreground text-xs">{t("app.work.tickets.reading")}</p>
        {:else if detail}
          <div class="flex flex-col gap-3">
            <div class="flex flex-wrap items-center gap-1.5">
              <Button size="xs" variant="outline" disabled={busy} onclick={() => void update({ kind: "claim" })}>{t("app.work.tickets.claim")}</Button>
              <Button size="xs" variant="outline" disabled={busy} onclick={() => void update({ kind: "close" })}>{t("app.work.tickets.close")}</Button>
              <input
                class="h-6 min-w-0 flex-1 rounded-md border px-2 text-xs"
                placeholder={t("app.work.tickets.statusPlaceholder")}
                aria-label={t("app.work.tickets.status")}
                bind:value={statusDraft}
                disabled={busy}
                data-testid="ticket-status-input"
              />
              <Button
                size="xs"
                disabled={busy || statusDraft.trim() === ""}
                onclick={() => void update({ kind: "status", status: statusDraft.trim() })}
                data-testid="ticket-set-status"
              >{t("app.work.tickets.setStatus")}</Button>
            </div>
            {#if actionError}
              <p role="alert" class="text-destructive text-xs" data-testid="ticket-action-error">{actionError}</p>
            {/if}
            {#if body}
              <div class="min-w-0" data-testid="ticket-body">
                <MessageResponse mode="static" tableMaxHeight={0} children={body} />
              </div>
            {/if}
            <div class="flex flex-col gap-1" data-testid="ticket-acceptance">
              <span class="font-medium text-xs">{t("app.work.tickets.acceptance")}</span>
              {#if detail.source !== "scratch"}
                <p class="text-muted-foreground text-xs">{t("app.work.tickets.acceptanceScratchOnly")}</p>
              {/if}
              {#if detail.acceptance.length === 0}
                <p class="text-muted-foreground text-xs">{t("app.work.tickets.noAcceptance")}</p>
              {:else}
                {#each detail.acceptance as item (item.index)}
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={item.checked}
                      disabled={busy || detail.source !== "scratch"}
                      onchange={(e) => void update({ kind: "check", index: item.index, checked: e.currentTarget.checked })}
                      data-testid="ticket-acceptance-item"
                    />
                    <span>{item.text}</span>
                  </label>
                {/each}
              {/if}
            </div>
          </div>
        {/if}
      </div>
    {/snippet}
    {#snippet edit()}
      {#if detail && detail.source === "github"}
        <div class="flex shrink-0 flex-col gap-1 border-b px-3 py-2">
          <label class="flex flex-col gap-1 text-muted-foreground text-xs">
            {t("app.work.tickets.titleLabel")}
            <input
              class="h-8 min-w-0 rounded-md border px-2 text-foreground text-sm"
              value={titleDraft}
              oninput={(e) => (titleDraft = e.currentTarget.value)}
              disabled={saving}
              aria-invalid={titleMissing}
              data-testid="ticket-title-input"
            />
          </label>
          {#if titleMissing}
            <p class="text-destructive text-xs" role="alert" data-testid="ticket-title-error">{t("app.work.tickets.titleRequired")}</p>
          {/if}
        </div>
        <CodeEditor
          path={`${detail.id}.md`}
          doc={draft}
          {viewRef}
          onChange={(d) => (draft = d)}
          onSave={() => void save()}
        />
      {:else if detail && detail.source === "scratch" && detail.path}
        <CodeEditor
          path={detail.path}
          doc={draft}
          {viewRef}
          onChange={(d) => (draft = d)}
          onSave={() => void save()}
        />
      {/if}
    {/snippet}
  </WorkDetailDialog>
</div>
