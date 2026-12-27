<script lang="ts">
  // Tickets pane: the Project's issue tracker when available, else `.scratch/<feature>/issues/*.md`; skills own ticket
  // content (docs/adr/0016-skills-own-spec-tickets-artifacts.md).
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import type {
    TicketDetail,
    TicketDetailResult,
    TicketsListResult,
    TicketSummary,
    TicketUpdateAction,
    TrackerState,
  } from "@agent-deck/protocol";
  import type { RequestError } from "@web/client.ts";
  import { inDir } from "@web/paths.ts";
  import { Button } from "@/components/ui/button";
  import type { Client } from "@/files/files-panel.types.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { watch } from "@/shell/runes.svelte.ts";

  let { client, cwd, visible = true }: { client: Client; cwd: string; visible?: boolean } = $props();

  let list = $state<TicketsListResult>();
  let listError = $state("");
  let selected = $state<string>();
  let detail = $state<TicketDetail>();
  let reading = $state(false);
  let readError = $state("");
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
  const body = $derived(detail ? bodyWithoutAcceptance(detail.body) : "");

  function trackerText(state: TrackerState): string {
    if (state.kind === "github") {
      if (!state.available && state.reason) return t("app.work.tickets.trackerUnavailable", { reason: state.reason });
      return state.repo ? t("app.work.tickets.tracker.github", { repo: state.repo }) : t("app.work.tickets.tracker.githubGeneric");
    }
    if (state.kind === "local") return t("app.work.tickets.tracker.local");
    return t("app.work.tickets.tracker.none");
  }

  function failureText(e: RequestError): string {
    switch (e.code) {
      case "unsupported_action":
        return t("app.work.tickets.errUnsupported");
      case "tracker_unavailable":
        return t("app.work.tickets.errUnavailable");
      case "gh_failed":
        return t("app.work.tickets.errGh", { message: e.message });
      case "fs_error":
        return t("app.work.tickets.errFs", { message: e.message });
      default:
        return t("app.work.tickets.actionFailed", { message: e.message });
    }
  }

  watch(
    () => [client, cwd, reload, visible],
    () => {
      if (!visible || !cwd) return;
      if (loadedFor !== cwd) {
        loadedFor = cwd;
        list = undefined;
        selected = undefined;
        detail = undefined;
        readError = "";
        actionError = "";
        statusDraft = "";
        readSeq += 1;
      }
      const seq = ++listSeq;
      listError = "";
      client.request<TicketsListResult>({ type: "tickets.list", cwd }).then(
        (r) => {
          if (seq !== listSeq) return;
          list = r;
          if (!selected || !r.tickets.some((x) => x.id === selected)) selected = r.tickets[0]?.id;
        },
        (e: Error) => {
          if (seq !== listSeq) return;
          listError = e.message;
        },
      );
    },
  );

  watch(
    () => [client, cwd, selected, reload, visible],
    () => {
      if (!visible || !cwd || !selected || !tickets.some((x) => x.id === selected)) return;
      const seq = ++readSeq;
      reading = true;
      readError = "";
      actionError = "";
      client.request<TicketDetailResult>({ type: "tickets.read", cwd, id: selected }).then(
        (r) => {
          if (seq !== readSeq) return;
          reading = false;
          detail = r.ticket;
        },
        (e: Error) => {
          if (seq !== readSeq) return;
          reading = false;
          readError = e.message;
        },
      );
    },
  );

  watch(
    () => [client, cwd],
    () => {
      if (!cwd) return;
      return client.onFsChanged((m) => {
        if (inDir(m.path, cwd)) bump();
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
      detail = r.ticket;
      statusDraft = "";
      bump();
    } catch (e) {
      actionError = failureText(e as RequestError);
    } finally {
      busy = false;
    }
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="tickets-panel">
  <div class="flex shrink-0 items-center gap-2 border-b px-3 py-2">
    <span class="text-sm font-medium">{t("app.work.tickets.title")}</span>
    <span class="flex-1"></span>
    <Button size="xs" variant="ghost" onclick={bump} aria-label={t("app.work.refresh")} title={t("app.work.refresh")}>
      <RotateCwIcon class="size-3.5" aria-hidden="true" />
    </Button>
  </div>
  {#if list}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-muted-foreground text-xs" data-testid="tickets-tracker">
      <span>{trackerText(list.tracker)}</span>
      <span>{list.source === "github" ? t("app.work.tickets.source.github") : t("app.work.tickets.source.scratch")}</span>
      {#if list.fallback}<span role="status">{t("app.work.tickets.fallback")}</span>{/if}
    </div>
  {/if}
  <div class="flex min-h-0 flex-1">
    <nav class="flex w-56 shrink-0 flex-col overflow-auto border-r p-1" aria-label={t("app.work.tickets.title")}>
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
            class={`flex flex-col items-start gap-0.5 rounded px-2 py-1 text-left ${selected === ticket.id ? "bg-muted" : "hover:bg-muted/50"}`}
            aria-pressed={selected === ticket.id}
            onclick={() => (selected = ticket.id)}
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
    <section class="min-h-0 min-w-0 flex-1 overflow-auto p-3" data-testid="ticket-detail" aria-label={t("app.work.tickets.title")}>
      <div class="flex flex-col gap-3">
        {#if readError}
          <p role="alert" class="text-destructive text-xs">{readError}</p>
        {:else if reading}
          <p aria-live="polite" class="text-muted-foreground text-xs">{t("app.work.tickets.reading")}</p>
        {:else if !detail}
          <p class="text-muted-foreground text-sm">{t("app.work.tickets.select")}</p>
        {:else}
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-muted-foreground text-xs">{detail.id}</span>
            <span class="font-medium text-base">{detail.title}</span>
            <span class="text-muted-foreground text-xs">{detail.status}</span>
          </div>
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
              <p class="text-muted-foreground text-xs">{t("app.work.tickets.scratchOnly")}</p>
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
        {/if}
      </div>
    </section>
  </div>
</div>
