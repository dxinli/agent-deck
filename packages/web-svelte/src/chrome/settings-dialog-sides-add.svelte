<script lang="ts">
  // Settings › Sides "Add Side" panel (ADR-0046): discovers Side candidates on demand when opened (and on Refresh),
  // checks tmux / supported CLIs (read-only, before Add), then installs / starts / attaches and saves the Side as a Configured Side.
  import type { SideCandidate, SideCheck, SideDiscoveryResult, SideInfo, SshAddResult } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import { cn } from "@web/lib/utils";
  import { dependencyRows } from "@web/side-panel-logic.ts";
  import AddSshHost from "@/git/add-ssh-host.svelte";
  import { t } from "@/lib/runes/i18n.svelte";

  let { request, sides, onChanged }: { request: <T>(msg: Request) => Promise<T>; sides?: SideInfo[]; onChanged?: () => Promise<void> | void } = $props();
  let open = $state(false);
  let loading = $state(false);
  let error = $state<string>();
  let result = $state.raw<SideDiscoveryResult>();
  let selected = $state<Record<string, string>>({});
  let busy = $state<string>();
  let checks = $state.raw<Record<string, SideCheck | undefined>>({});
  let checkFailures = $state.raw<Record<string, string | undefined>>({});
  let checking = $state.raw<Record<string, boolean>>({});
  let failures = $state.raw<Record<string, string | undefined>>({});
  let added = $state.raw<Set<string>>(new Set());
  let requestSeq = 0;
  let nextCheck = 0;
  const checkTokens = new Map<string, number>();
  const configured = $derived(new Set((sides ?? []).map((s) => s.id)));

  const discover = async () => {
    const seq = ++requestSeq;
    loading = true;
    error = undefined;
    try {
      const r = await request<SideDiscoveryResult>({ type: "side.discover" });
      if (seq !== requestSeq) return;
      result = { candidates: r.candidates ?? [] };
      checks = {};
      checkFailures = {};
      checking = {};
      checkTokens.clear();
      const next: Record<string, string> = {};
      for (const c of result.candidates) {
        const previous = selected[c.fingerprint];
        next[c.fingerprint] = c.aliases.some((a) => a.id === previous) ? previous! : c.id;
      }
      selected = next;
      // Check every discovered candidate read-only as it appears, so blocked reasons and CLI facts show before Add.
      for (const c of result.candidates) {
        const id = c.aliases.find((a) => a.id === next[c.fingerprint])?.id ?? c.id;
        void checkCandidate(id);
      }
    } catch (e) {
      if (seq !== requestSeq) return;
      error = (e as Error).message;
    } finally {
      if (seq === requestSeq) loading = false;
    }
  };
  const toggle = () => {
    if (open) {
      open = false;
      return;
    }
    open = true;
    // One probe when the panel opens; Refresh probes again.
    void discover();
  };
  const aliasOf = (c: SideCandidate) => c.aliases.find((a) => a.id === (selected[c.fingerprint] ?? c.id)) ?? c.aliases[0] ?? { id: c.id, kind: c.kind, name: c.name, label: c.label };
  const rowCheck = (id: string) => checks[id];
  const rowCheckFailure = (id: string) => checkFailures[id];
  const rowChecking = (id: string) => !!checking[id];
  const rowFailure = (id: string) => failures[id];
  const isAdded = (c: SideCandidate, id: string) => added.has(id) || configured.has(id) || c.aliases.some((a) => configured.has(a.id) || added.has(a.id));

  /** Read-only `side.check` of one candidate alias: fills its facts and marks it blocked (tmux / no supported CLI) before Add. */
  const checkCandidate = async (id: string) => {
    const seq = requestSeq;
    const token = ++nextCheck;
    checkTokens.set(id, token);
    checking = { ...checking, [id]: true };
    const { [id]: _oldCheckFailure, ...restCheckFailures } = checkFailures;
    checkFailures = restCheckFailures;
    try {
      const check = await request<SideCheck>({ type: "side.check", side: id });
      if (seq !== requestSeq || checkTokens.get(id) !== token) return;
      checks = { ...checks, [id]: check };
    } catch (e) {
      if (seq !== requestSeq || checkTokens.get(id) !== token) return;
      const { [id]: _oldCheck, ...restChecks } = checks;
      checks = restChecks;
      checkFailures = { ...checkFailures, [id]: (e as Error).message };
    } finally {
      if (seq === requestSeq && checkTokens.get(id) === token) {
        const { [id]: _checking, ...restChecking } = checking;
        checking = restChecking;
      }
    }
  };
  const chooseAlias = (c: SideCandidate, id: string) => {
    selected = { ...selected, [c.fingerprint]: id };
    if (!checking[id] && checks[id] === undefined && checkFailures[id] === undefined) void checkCandidate(id);
  };
  const addHost = async (command: string) => (await request<SshAddResult>({ type: "ssh.add", command })).side;

  /** Saves and installs / starts / attaches a checked candidate; blocked candidates stay disabled. */
  const add = async (c: SideCandidate) => {
    const alias = aliasOf(c);
    const id = alias.id;
    const check = checks[id];
    if (busy || !check || !check.facts || check.verdict === "blocked" || checking[id] || (isAdded(c, id) && !failures[id])) return;
    busy = id;
    const { [id]: _oldFailure, ...restFailures } = failures;
    failures = restFailures;
    try {
      await request({ type: "side.prefs", side: id, start: true });
      const setup = check.verdict === "install" || check.verdict === "update" ? "needed" : "never";
      await request({ type: "side.start", side: id, setup });
      added = new Set(added).add(id);
      await onChanged?.();
    } catch (e) {
      failures = { ...failures, [id]: (e as Error).message };
      await onChanged?.();
    } finally {
      busy = undefined;
    }
  };
</script>

<div class="flex flex-col gap-2 border-t pt-2" data-testid="settings-sides-add">
  <div class="flex items-center justify-between gap-2">
    <button type="button" onclick={toggle} aria-expanded={open} class="h-7 rounded-md px-1.5 text-left text-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="add-side-toggle">
      {t(open ? "settings.sides.addClose" : "settings.sides.add")}
    </button>
    {#if open}
      <button type="button" onclick={() => void discover()} disabled={loading} class="h-7 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-md:h-11" data-testid="add-side-refresh">
        {loading ? t("settings.sides.checking") : t("settings.sides.refresh")}
      </button>
    {/if}
  </div>
  {#if open}
    <div class="flex flex-col gap-2 rounded-md border p-2" data-testid="add-side-panel">
      <p class="text-muted-foreground text-xs">{t("settings.sides.addHint")}</p>
      {#if error}
        <p role="alert" class="text-destructive text-xs [overflow-wrap:anywhere]" data-testid="add-side-error">{error}</p>
      {:else if loading && !result}
        <p role="status" class="text-muted-foreground text-sm" data-testid="add-side-loading">{t("settings.sides.checking")}</p>
      {:else if result}
        {@const candidates = result.candidates}
        {#if !candidates.length}
          <p role="status" class="text-muted-foreground text-sm" data-testid="add-side-empty">{t("settings.sides.noCandidates")}</p>
        {:else}
          <ul class="flex flex-col gap-1" aria-label={t("settings.sides.candidates")} data-testid="add-side-candidates">
            {#each candidates as c (c.fingerprint)}
              {@const alias = aliasOf(c)}
              {@const check = rowCheck(alias.id)}
              {@const checkFailure = rowCheckFailure(alias.id)}
              {@const isChecking = rowChecking(alias.id)}
              {@const deps = check?.facts ? dependencyRows(check.facts) : []}
              {@const failure = rowFailure(alias.id)}
              {@const addedNow = isAdded(c, alias.id)}
              <li class="flex flex-col gap-1 rounded-md border px-2 py-1.5" data-testid="side-candidate-{alias.id}" data-fingerprint={c.fingerprint}>
                <div class="flex min-w-0 items-baseline justify-between gap-2">
                  <span class="min-w-0 truncate text-sm" data-testid="side-candidate-name">{alias.label}</span>
                  <span class="shrink-0 text-muted-foreground text-xs" data-testid="side-candidate-host">{c.hostname} · {c.platform}</span>
                </div>
                <span class={cn("text-xs", c.agentDeck ? "text-foreground" : "text-muted-foreground")} data-testid="side-candidate-agentdeck" data-agentdeck={c.agentDeck ? "running" : "none"}>
                  {c.agentDeck ? t("settings.sides.agentDeckRunning", { version: c.agentDeck.version }) : t("settings.sides.agentDeckNone")}
                </span>
                {#if c.agentDeck && !c.agentDeck.compatible}
                  <span class="text-warning text-xs" data-testid="side-candidate-update">{t("settings.sides.agentDeckIncompatible", { version: c.agentDeck.version })}</span>
                {/if}
                {#if deps.length}
                  <ul class="flex flex-col gap-0.5 text-xs" aria-label={t("settings.sides.dependencies")} data-testid="side-candidate-facts">
                    {#each deps as row (row.key)}
                      <li class={cn("flex items-baseline justify-between gap-2", row.status === "missing" ? "text-destructive" : "text-muted-foreground")} data-testid="side-candidate-fact-{row.key}" data-status={row.status}>
                        <span>{row.name}</span>
                        <span>{row.value}</span>
                      </li>
                    {/each}
                  </ul>
                {/if}
                {#if c.aliases.length > 1}
                  <div class="flex flex-wrap gap-1" role="group" aria-label={t("settings.sides.aliases")} data-testid="side-candidate-aliases">
                    {#each c.aliases as a (a.id)}
                      <button
                        type="button"
                        aria-pressed={a.id === alias.id}
                        onclick={() => chooseAlias(c, a.id)}
                        class={cn("h-6 rounded-md border px-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11", a.id === alias.id ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60")}
                        data-testid="side-candidate-alias-{a.id}"
                      >
                        {a.label}
                      </button>
                    {/each}
                  </div>
                {/if}
                {#if busy === alias.id}
                  <span role="status" class="text-muted-foreground text-xs" data-testid="side-candidate-busy">{t("settings.sides.adding")}</span>
                {:else if failure}
                  <p role="alert" class="break-words text-destructive text-xs [overflow-wrap:anywhere]" data-testid="side-candidate-error">{failure}</p>
                  <div>
                    <button type="button" onclick={() => void add(c)} class="h-6 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="side-candidate-retry">
                      {t("side.retry")}
                    </button>
                  </div>
                {:else if addedNow}
                  <span class="text-success text-xs" data-testid="side-candidate-added">{t("settings.sides.added")}</span>
                {:else}
                  {#if isChecking}
                    <span role="status" class="text-muted-foreground text-xs" data-testid="side-candidate-checking">{t("settings.sides.checking")}</span>
                  {/if}
                  {#if checkFailure}
                    <p role="alert" class="break-words text-destructive text-xs [overflow-wrap:anywhere]" data-testid="side-candidate-check-error">{checkFailure}</p>
                  {:else if check?.verdict === "blocked"}
                    <p role="alert" class="break-words text-destructive text-xs [overflow-wrap:anywhere]" data-testid="side-candidate-blocked">{check.message ?? t("settings.sides.blocked")}</p>
                  {/if}
                  <div class="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onclick={() => void add(c)}
                      disabled={isChecking || !check || !check.facts || check.verdict === "blocked" || !!checkFailure}
                      class="h-6 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11"
                      data-testid="side-candidate-add-{alias.id}"
                    >
                      {t("settings.sides.addSide")}
                    </button>
                    {#if check?.verdict === "blocked" || checkFailure}
                      <button type="button" onclick={() => void checkCandidate(alias.id)} disabled={isChecking} class="h-6 rounded-md border px-2 text-foreground text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-md:h-11" data-testid="side-candidate-recheck">
                        {t("settings.sides.recheck")}
                      </button>
                    {/if}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {/if}
      <AddSshHost onAdd={addHost} onAdded={() => void discover()} />
    </div>
  {/if}
</div>
