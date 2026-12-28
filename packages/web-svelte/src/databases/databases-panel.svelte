<script lang="ts">
  // Databases page (ADR-0035): one standalone main-area page per browser. Machine and Projects sections are fixed;
  // opening/activating the page or pressing Refresh runs one bounded scan. No background watcher.
  import DatabaseIcon from "@lucide/svelte/icons/database";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import { untrack } from "svelte";
  import type { DatabaseKind, DatabaseScanState, DatabaseSource, DatabasesListResult } from "@agent-deck/protocol";
  import type { Key } from "@web/i18n.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import type { Client } from "./databases.types.ts";

  let { client, active }: { client: Client; active: boolean } = $props();

  type Phase = "idle" | "loading" | "ready" | "error";
  let phase = $state.raw<Phase>("idle");
  let machine = $state.raw<DatabaseScanState>();
  let projects = $state.raw<DatabaseScanState>();
  let loadError = $state.raw<string>();
  let seq = 0;
  let wasActive = false;

  const kindLabel: Record<DatabaseKind, Key> = {
    postgres: "app.databases.kind.postgres",
    mysql: "app.databases.kind.mysql",
    redis: "app.databases.kind.redis",
    mongodb: "app.databases.kind.mongodb",
    rabbitmq: "app.databases.kind.rabbitmq",
  };
  const statusLabel: Record<DatabaseSource["status"], Key> = {
    reachable: "app.databases.status.reachable",
    unreachable: "app.databases.status.unreachable",
    unsupported: "app.databases.status.unsupported",
    missing_credentials: "app.databases.status.missingCredentials",
  };
  const platformLabel = (platform: string) =>
    platform === "darwin" ? t("app.databases.platform.macos") : platform === "win32" ? t("app.databases.platform.windows") : platform;

  const scan = async () => {
    const mine = ++seq;
    phase = "loading";
    loadError = undefined;
    try {
      const result = await client.request<DatabasesListResult>({ type: "databases.list" });
      if (mine !== seq) return;
      machine = result.machine;
      projects = result.projects;
      phase = "ready";
    } catch (e) {
      if (mine !== seq) return;
      loadError = e instanceof Error ? e.message : String(e);
      phase = "error";
    }
  };

  // One scan on each activation (open or return to the tab), never a timer.
  $effect(() => {
    const a = active;
    untrack(() => {
      if (a && !wasActive) void scan();
      wasActive = a;
    });
  });

  const projectsEmpty = $derived(phase === "ready" && projects?.status === "ok" && projects.sources.length === 0);
  const dockerSources = $derived(machine?.sources.filter((s) => s.key.startsWith("docker:") || s.key.startsWith("compose:")) ?? []);
  const hostSources = $derived(machine?.sources.filter((s) => s.key.startsWith("host:")) ?? []);
</script>

{#snippet sourceRow(s: DatabaseSource)}
  <li class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2 text-sm" data-testid="databases-source" data-source-key={s.key}>
    <DatabaseIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <span class="font-medium" data-testid="databases-source-kind">{t(kindLabel[s.kind])}</span>
    {#if s.name}<span class="text-muted-foreground" data-testid="databases-source-name">{s.name}</span>{/if}
    <span class="text-muted-foreground" data-testid="databases-source-address">{s.address}</span>
    {#if s.reason === "no_published_port"}
      <span class="text-xs text-muted-foreground" data-testid="databases-source-reason">{t("app.databases.noPublishedPort")}</span>
    {/if}
    {#if s.credentialSource}
      <span class="text-xs text-muted-foreground" data-testid="databases-source-credential">
        {t(s.hasPassword ? "app.databases.passwordAvailable" : "app.databases.missingPassword", { source: s.credentialSource })}
      </span>
    {/if}
    <span class="ml-auto rounded-sm border border-border px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="databases-source-status">{t(statusLabel[s.status])}</span>
  </li>
{/snippet}

{#snippet sourceList(sources: DatabaseSource[])}
  <ul class="flex flex-col gap-1.5">
    {#each sources as s (s.key)}
      {@render sourceRow(s)}
    {/each}
  </ul>
{/snippet}

{#snippet dockerStatus(state: DatabaseScanState)}
  {#if state.docker && state.docker.status !== "ok"}
    <p class="text-destructive text-sm" data-testid="databases-docker-status">{t("app.databases.dockerUnavailable", { message: state.docker.error })}</p>
  {:else if state.docker?.status === "ok" && state.docker.warnings}
    {#each state.docker.warnings as warning}
      <p class="text-muted-foreground text-sm" data-testid="databases-docker-status">{t("app.databases.dockerWarning", { message: warning })}</p>
    {/each}
  {/if}
{/snippet}

{#snippet sectionBody(state: DatabaseScanState | undefined, empty: boolean, emptyKey: Key)}
  {#if state?.status === "unsupported"}
    <p class="text-muted-foreground text-sm" data-testid="databases-unsupported">{t("app.databases.unsupported", { platform: platformLabel(state.platform) })}</p>
  {:else if state?.status === "error"}
    <p class="text-destructive text-sm" data-testid="databases-error">{t("app.databases.scanError", { message: state.error })}</p>
  {:else if empty}
    <p class="text-muted-foreground text-sm" data-testid="databases-machine-empty">{t(emptyKey)}</p>
  {:else if state?.sources.length}
    {@render sourceList(state.sources)}
  {/if}
{/snippet}

{#snippet machineBody(state: DatabaseScanState | undefined)}
  {#if state?.status === "unsupported"}
    <p class="text-muted-foreground text-sm" data-testid="databases-unsupported">{t("app.databases.unsupported", { platform: platformLabel(state.platform) })}</p>
  {:else if state?.status === "error"}
    <p class="text-destructive text-sm" data-testid="databases-error">{t("app.databases.scanError", { message: state.error })}</p>
  {:else if state?.status === "ok"}
    {@render dockerStatus(state)}
    {#if state.sources.length === 0 && (!state.docker || (state.docker.status === "ok" && !state.docker.warnings))}
      <p class="text-muted-foreground text-sm" data-testid="databases-machine-empty">{t("app.databases.machineEmpty")}</p>
    {:else}
      <div class="flex flex-col gap-2" data-testid="databases-docker-group">
        <h3 class="font-medium text-muted-foreground text-xs">{t("app.databases.group.docker")}</h3>
        {#if dockerSources.length}
          {@render sourceList(dockerSources)}
        {:else}
          <p class="text-muted-foreground text-sm" data-testid="databases-docker-empty">{t("app.databases.machineEmpty")}</p>
        {/if}
      </div>
      <div class="flex flex-col gap-2" data-testid="databases-host-group">
        <h3 class="font-medium text-muted-foreground text-xs">{t("app.databases.group.host")}</h3>
        {#if hostSources.length}
          {@render sourceList(hostSources)}
        {:else}
          <p class="text-muted-foreground text-sm" data-testid="databases-host-empty">{t("app.databases.machineEmpty")}</p>
        {/if}
      </div>
    {/if}
  {/if}
{/snippet}

<section class="flex min-h-0 flex-1 flex-col overflow-auto p-4" data-testid="databases" aria-label={t("app.databases.title")}>
  <header class="mb-4 flex items-center gap-2">
    <DatabaseIcon class="size-4 text-muted-foreground" aria-hidden="true" />
    <h1 class="font-semibold text-base">{t("app.databases.title")}</h1>
    <IconButton class="ml-auto" label={t("app.databases.refresh")} onClick={() => void scan()} testId="databases-refresh" disabled={phase === "loading"}>
      <RefreshCwIcon class={phase === "loading" ? "animate-spin motion-reduce:animate-none" : undefined} />
    </IconButton>
  </header>

  {#if phase === "error" && loadError}
    <p class="text-destructive text-sm" role="status" data-testid="databases-error">{t("app.databases.loadError", { message: loadError })}</p>
  {:else if phase === "loading" && !machine}
    <p class="text-muted-foreground text-sm" role="status" data-testid="databases-loading">{t("app.databases.loading")}</p>
  {:else if phase === "ready"}
    <div class="flex flex-col gap-6">
      <section class="flex flex-col gap-2" data-testid="databases-machine">
        <h2 class="font-medium text-muted-foreground text-xs uppercase tracking-wide">{t("app.databases.machine")}</h2>
        {@render machineBody(machine)}
      </section>
      <section class="flex flex-col gap-2" data-testid="databases-projects">
        <h2 class="font-medium text-muted-foreground text-xs uppercase tracking-wide">{t("app.databases.projects")}</h2>
        {#if projectsEmpty}
          <p class="text-muted-foreground text-sm" data-testid="databases-projects-empty">{t("app.databases.projectsEmpty")}</p>
        {:else}
          {@render sectionBody(projects, false, "app.databases.projectsEmpty")}
        {/if}
      </section>
    </div>
  {/if}
</section>
