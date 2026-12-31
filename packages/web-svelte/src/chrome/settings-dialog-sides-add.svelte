<script lang="ts">
  // Settings › Sides "Add Side" panel (ADR-0046): discovers Side candidates on demand when opened (and on Refresh).
  // The daemon runs the read-only handshake; candidates are not added to the normal Side selector from here.
  import type { SideCandidate, SideDiscoveryResult, SshAddResult } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import { cn } from "@web/lib/utils";
  import AddSshHost from "@/git/add-ssh-host.svelte";
  import { t } from "@/lib/runes/i18n.svelte";

  let { request }: { request: <T>(msg: Request) => Promise<T> } = $props();
  let open = $state(false);
  let loading = $state(false);
  let error = $state<string>();
  let result = $state.raw<SideDiscoveryResult>();
  let selected = $state<Record<string, string>>({});
  let requestSeq = 0;

  const discover = async () => {
    const seq = ++requestSeq;
    loading = true;
    error = undefined;
    try {
      const r = await request<SideDiscoveryResult>({ type: "side.discover" });
      if (seq !== requestSeq) return;
      result = { candidates: r.candidates ?? [] };
      const next: Record<string, string> = {};
      for (const c of result.candidates) {
        const previous = selected[c.fingerprint];
        next[c.fingerprint] = c.aliases.some((a) => a.id === previous) ? previous! : c.id;
      }
      selected = next;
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
  const chooseAlias = (c: SideCandidate, id: string) => (selected = { ...selected, [c.fingerprint]: id });
  const addHost = async (command: string) => (await request<SshAddResult>({ type: "ssh.add", command })).side;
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
              <li class="flex flex-col gap-1 rounded-md border px-2 py-1.5" data-testid="side-candidate-{alias.id}" data-fingerprint={c.fingerprint}>
                <div class="flex min-w-0 items-baseline justify-between gap-2">
                  <span class="min-w-0 truncate text-sm" data-testid="side-candidate-name">{alias.label}</span>
                  <span class="shrink-0 text-muted-foreground text-xs" data-testid="side-candidate-host">{c.hostname} · {c.platform}</span>
                </div>
                <span class={cn("text-xs", c.agentDeck ? "text-foreground" : "text-muted-foreground")} data-testid="side-candidate-agentdeck" data-agentdeck={c.agentDeck ? "running" : "none"}>
                  {c.agentDeck ? t("settings.sides.agentDeckRunning", { version: c.agentDeck.version }) : t("settings.sides.agentDeckNone")}
                </span>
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
              </li>
            {/each}
          </ul>
        {/if}
      {/if}
      <AddSshHost onAdd={addHost} onAdded={() => void discover()} />
    </div>
  {/if}
</div>
