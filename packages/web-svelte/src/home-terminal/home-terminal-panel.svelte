<script lang="ts">
  // HOME Terminal page (ADR 0015): a standalone main-area page, one per Side, independent of any Session. It lists only
  // that Side's daemon-held `home` Shell Terminal group (shared by every browser), talks only machine.* requests, and
  // talks to the wire only through machine.terminal.* + client.onMachineTerminal() — never terminal.*.
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import { untrack } from "svelte";
  import type { MachineInfoResult, SideInfo, TerminalCreateResult, TerminalInfo, TerminalListResult } from "@agent-deck/protocol";
  import type { MachineTerminalMessage, RequestError } from "@web/client.ts";
  import type { Key } from "@web/i18n.ts";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import HomeTerminalView from "./home-terminal-panel-terminal-view.svelte";
  import type { Client } from "./home-terminal.types.ts";
  import { machineTerminalConnectionEpoch, subscribeMachineTerminal } from "./machine-terminal-events.svelte.ts";

  /**
   * `side`: SideInfo.id of the Side whose HOME this page is; sent on every machine.* request.
   * `client`: the app connection's client (connect() in shell/app-connection.svelte.ts); machine.terminal.* frames are
   *   received through client.onMachineTerminal() (and the app-connection fan-out, deduped).
   * `active`: the page is the visible focused main-area pane. Inactive pages neither create nor attach; they only detach
   *   (deactivation unmounts the view, whose cleanup sends machine.terminal.detach — the shell keeps running).
   */
  interface Props {
    side: string;
    client: Client;
    active: boolean;
    /** The configured Sides for the page's Side selector (ADR 0015, ticket 07); the shell passes them. */
    sides?: SideInfo[];
    sideLabel?: string;
    /** Choosing another Side opens or focuses that Side's own page; it never mutates this one. */
    onSelectSide?: (side: string) => void;
  }
  let { side, client, active, sides, sideLabel, onSelectSide }: Props = $props();
  // Kept in script so the i18n scan does not mistake this protocol/status literal for user-visible copy.
  const STATUS_CONNECTED = "connected";

  type Phase = "idle" | "loading" | "ready" | "empty" | "unavailable" | "error";

  // Error / reason codes of machine.* (ADR 0015) mapped to catalog keys (the app.homeTerminal.error.* keys to add).
  const key = (k: string) => k as Key;
  const CODE_KEYS: Record<string, Key> = {
    no_home: key("app.homeTerminal.error.no_home"),
    home_outside_roots: key("app.homeTerminal.error.home_outside_roots"),
    windows_unsupported: key("app.homeTerminal.error.windows_unsupported"),
    not_local: key("app.homeTerminal.error.not_local"),
    spawn_failed: key("app.homeTerminal.error.spawn_failed"),
    too_many_terminals: key("app.homeTerminal.error.too_many_terminals"),
    read_only: key("app.homeTerminal.error.read_only"),
    side_not_ready: key("app.homeTerminal.error.side_not_ready"),
    unknown_side: key("app.homeTerminal.error.unknown_side"),
    unknown_terminal: key("app.homeTerminal.error.unknown_terminal"),
    disconnected: key("app.homeTerminal.error.disconnected"),
  };
  const errorKeyFor = (e: unknown): Key => {
    const err = e as RequestError | undefined;
    const code = err?.code ?? err?.message;
    return (code && CODE_KEYS[code]) || key("app.homeTerminal.error.generic");
  };
  const reasonKeyFor = (reason: MachineInfoResult["reason"]): Key => (reason && CODE_KEYS[reason]) || key("app.homeTerminal.error.read_only");

  let phase = $state.raw<Phase>("idle");
  let terminals = $state.raw<TerminalInfo[]>([]);
  let selectedId = $state.raw<string>();
  let home = $state.raw<string>();
  let failure = $state.raw<Key>();
  let actionError = $state.raw<Key>();
  let creating = $state.raw(false);
  let focusTick = $state.raw(0);
  const focusShell = { current: false };
  /** Terminals closed on purpose or exited: unmounting them sends no machine.terminal.detach. */
  const closedIds = new Set<string>();
  /** Stale-request guard: a newer load, reset or Side discards the replies of an older one. */
  let seq = 0;
  /** The Side this page has already loaded on an active open ("" before the first). */
  let opened = "";
  const connectionEpoch = $derived(machineTerminalConnectionEpoch());

  const listen = (listener: (m: MachineTerminalMessage) => void) => {
    const seen = new WeakSet<object>();
    const deliver = (m: MachineTerminalMessage) => {
      if (seen.has(m)) return;
      seen.add(m);
      listener(m);
    };
    const offClient = client.onMachineTerminal(deliver);
    const offBus = subscribeMachineTerminal(deliver);
    return () => {
      offClient();
      offBus();
    };
  };

  const reset = () => {
    seq += 1;
    terminals = [];
    selectedId = undefined;
    home = undefined;
    failure = undefined;
    actionError = undefined;
    creating = false;
    closedIds.clear();
    phase = "idle";
  };

  // First active open of a Side: machine.info, then machine.terminal.list; a first shell is created only when the group
  // is empty AND the page is still active. Later activations re-attach the mounted shell (the daemon kept it running).
  const initialize = async () => {
    const my = ++seq;
    const s = side;
    failure = undefined;
    actionError = undefined;
    phase = "loading";
    try {
      const info = await client.request<MachineInfoResult>({ type: "machine.info", side: s });
      if (my !== seq) return;
      home = info.home;
      if (!info.terminalUsable) {
        failure = reasonKeyFor(info.reason);
        phase = "unavailable";
        return;
      }
      const list = await client.request<TerminalListResult>({ type: "machine.terminal.list", side: s });
      if (my !== seq) return;
      let items = list.terminals;
      if (items.length === 0) {
        // A shell is never started for a hidden page: leave it unloaded so the next active open starts one.
        if (!active) {
          opened = "";
          phase = "idle";
          return;
        }
        const { terminal } = await client.request<TerminalCreateResult>({ type: "machine.terminal.create", side: s, cols: 80, rows: 24 });
        if (my !== seq) return;
        items = [terminal];
      }
      terminals = items;
      selectedId = items[0]?.id;
      phase = "ready";
    } catch (e) {
      if (my !== seq) return;
      failure = errorKeyFor(e);
      phase = "error";
    }
  };

  // Re-check the Side's HOME availability when the page is shown again (trust can be lost or restored meanwhile).
  const recheck = () => {
    const s = side;
    void client.request<MachineInfoResult>({ type: "machine.info", side: s }).then(
      (info) =>
        untrack(() => {
          if (s !== side) return;
          home = info.home;
          if (!info.terminalUsable) {
            if (phase !== "unavailable") {
              failure = reasonKeyFor(info.reason);
              phase = "unavailable";
            }
          } else if (phase === "unavailable" || phase === "error") {
            opened = s;
            void initialize();
          }
        }),
      () => {
        // A transient failure keeps the current page; the Retry button covers it.
      },
    );
  };

  // Only an active open loads: mounting hidden neither creates nor attaches. A Side change starts over.
  $effect(() => {
    const a = active;
    const s = side;
    untrack(() => {
      if (!a) return;
      if (opened !== s) {
        if (opened !== "") reset();
        opened = s;
        void initialize();
        return;
      }
      recheck();
    });
  });

  // A new connection can change this browser's trust class: re-check the Side's HOME availability.
  $effect(() => {
    const e = connectionEpoch;
    untrack(() => {
      if (e > 0 && opened === side && phase !== "idle" && phase !== "loading") recheck();
    });
  });

  const select = (id: string) => {
    focusShell.current = true;
    selectedId = id;
    focusTick += 1;
    actionError = undefined;
  };

  const remove = (id: string) => {
    closedIds.add(id);
    const i = terminals.findIndex((x) => x.id === id);
    if (i < 0) return;
    const rest = terminals.filter((x) => x.id !== id);
    terminals = rest;
    if (selectedId === id) selectedId = rest[Math.max(0, i - 1)]?.id;
    if (!rest.length) phase = "empty";
  };

  /** Explicit close: kills that shell in the daemon; the other shells (and the page) stay. */
  const closeTerminal = (id: string) => {
    if (closedIds.has(id)) return;
    client.request({ type: "machine.terminal.close", side, terminalId: id }).then(
      () => untrack(() => remove(id)),
      (e: unknown) => (actionError = errorKeyFor(e)),
    );
  };

  /** New terminal: another shell in the same Side's HOME group. */
  const newTerminal = async () => {
    if (creating) return;
    creating = true;
    actionError = undefined;
    focusShell.current = true;
    try {
      const { terminal } = await client.request<TerminalCreateResult>({ type: "machine.terminal.create", side, cols: 80, rows: 24 });
      if (!terminals.some((x) => x.id === terminal.id)) terminals = [...terminals, terminal];
      selectedId = terminal.id;
      phase = "ready";
      focusTick += 1;
    } catch (e) {
      actionError = errorKeyFor(e);
    } finally {
      creating = false;
    }
  };

  /** Retry: reload machine.info and the list, starting a first shell again if the group is empty and the page active. */
  const retry = () => {
    if (!active) return;
    opened = side;
    void initialize();
  };

  // The daemon ends a shell: drop it; the last one leaves the empty state with New terminal.
  $effect(() => {
    return listen((m) => {
      if (m.type === "machine.terminal.exit") untrack(() => remove(m.terminalId));
    });
  });

  // An attach failed (daemon restarted, Side unavailable, shell gone): keep the page and show the reason with Retry.
  const onAttachError = (id: string, e: unknown) => {
    if (!terminals.some((x) => x.id === id)) return;
    failure = errorKeyFor(e);
    const code = (e as RequestError | undefined)?.code;
    // The HOME is no longer visible to this browser: disabled with the reason until access is restored.
    phase = code === "home_outside_roots" || code === "no_home" || code === "windows_unsupported" || code === "read_only" ? "unavailable" : "error";
  };

  const focusable = $derived(terminals.some((x) => x.id === selectedId) ? selectedId : terminals[0]?.id);
  const onTabKey = (e: KeyboardEvent & { currentTarget: HTMLElement }) => {
    const at = terminals.findIndex((x) => x.id === focusable);
    const n = terminals.length;
    const to = ({ ArrowRight: at + 1, ArrowLeft: at - 1 + n, Home: 0, End: n - 1 } as Record<string, number>)[e.key];
    if (at < 0 || to === undefined || (e.target as HTMLElement).getAttribute("role") !== "tab") return;
    e.preventDefault();
    focusShell.current = false;
    selectedId = terminals[to % n]!.id;
    e.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[to % n]?.focus();
  };

  const failureText = $derived(t(failure ?? key("app.homeTerminal.error.generic")));
  const actionErrorText = $derived(actionError && t(actionError));
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid="home-terminal">
  <div class="flex h-13 shrink-0 items-center gap-1 border-b px-2 font-[500] text-[14px]">
    <span class="shrink-0 px-1" data-testid="home-terminal-title">{t("app.homeTerminal.title" as Key)}</span>
    {#if phase === "ready" || phase === "empty"}
      <!-- WAI-ARIA tabs: one tab in the Tab order; arrows, Home and End select and focus. -->
      <!-- svelte-ignore a11y_interactive_supports_focus -->
      <div class="flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label={t("app.homeTerminal.terminals" as Key)} onkeydown={onTabKey}>
        {#each terminals as tab (tab.id)}
          <div class="flex h-7 shrink-0 items-center rounded-md max-md:h-11 {tab.id === selectedId ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-accent'}">
            <button
              role="tab"
              aria-selected={tab.id === selectedId}
              tabindex={tab.id === focusable ? 0 : -1}
              class="h-full cursor-pointer whitespace-nowrap rounded-md pl-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onclick={() => select(tab.id)}
              data-testid="home-terminal-tab">{tab.title}</button
            >
            <IconButton label={t("app.homeTerminal.closeTerminal" as Key)} class="size-6 [&_svg]:size-3" testId="home-terminal-close" onClick={() => closeTerminal(tab.id)}>
              <XIcon />
            </IconButton>
          </div>
        {/each}
      </div>
      <IconButton label={t("app.homeTerminal.newTerminal" as Key)} onClick={() => void newTerminal()} testId="home-terminal-new" disabled={creating}>
        <PlusIcon />
      </IconButton>
    {/if}
    {#if sides && sides.length > 1 && onSelectSide}
      <select
        class="ml-auto h-7 max-w-44 shrink-0 cursor-pointer truncate rounded-md border bg-background px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={t("app.homeTerminal.side" as Key)}
        title={sideLabel ?? side}
        value={side}
        onchange={(e) => onSelectSide?.(e.currentTarget.value)}
        data-testid="home-terminal-side-select"
      >
        {#each sides as s (s.id)}
          <option value={s.id} disabled={s.state !== "ready"}>{s.label}</option>
        {/each}
      </select>
    {:else}
      <span class="ml-auto shrink-0 truncate px-1 text-muted-foreground text-xs" data-testid="home-terminal-side">{t("app.homeTerminal.side" as Key)} · {sideLabel ?? side}</span>
    {/if}
  </div>
  {#if actionErrorText}
    <p role="alert" class="shrink-0 border-b px-3.5 py-1 text-destructive text-xs" data-testid="home-terminal-action-error">{actionErrorText}</p>
  {/if}
  {#if phase === "idle" || phase === "loading"}
    <div class="flex flex-1 items-center justify-center text-muted-foreground text-sm" role="status" data-testid="home-terminal-loading">{t("app.homeTerminal.loading" as Key)}</div>
  {:else if phase === "unavailable" || phase === "error"}
    <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="home-terminal-unavailable">
      <p class="font-[500] text-sm">{t("app.homeTerminal.unavailable" as Key)}</p>
      <p class="max-w-96 text-muted-foreground text-sm" role="alert" data-testid="home-terminal-reason">{failureText}</p>
      <button
        type="button"
        class="cursor-pointer rounded-md border px-3 py-1.5 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
        onclick={retry}
        data-testid="home-terminal-retry">{t("app.homeTerminal.retry" as Key)}</button
      >
    </div>
  {:else if phase === "empty"}
    <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="home-terminal-empty">
      <p class="font-[500] text-sm">{t("app.homeTerminal.empty" as Key)}</p>
      <p class="max-w-96 text-muted-foreground text-sm">{t("app.homeTerminal.emptyHint" as Key)}</p>
      <button
        type="button"
        class="cursor-pointer rounded-md border px-3 py-1.5 text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none disabled:opacity-60"
        disabled={creating}
        onclick={() => void newTerminal()}
        data-testid="home-terminal-empty-new">{t("app.homeTerminal.newTerminal" as Key)}</button
      >
    </div>
  {:else if phase === "ready" && active}
    {#each terminals as tab (tab.id)}
      {#if tab.id === selectedId}
        <HomeTerminalView
          {client}
          {side}
          status={STATUS_CONNECTED}
          {connectionEpoch}
          id={tab.id}
          title={tab.title}
          cwd={home ?? ""}
          {active}
          {focusShell}
          {focusTick}
          {closedIds}
          onAttachError={(e) => onAttachError(tab.id, e)}
        />
      {/if}
    {/each}
  {/if}
</div>
