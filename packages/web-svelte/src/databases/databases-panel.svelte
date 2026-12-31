<script lang="ts">
  // Databases region of the unified Tool view (ADR-0036, ADR-0042). Machine and
  // Projects sections are fixed; activating the region or pressing Refresh runs one bounded scan. No background watcher.
  import DatabaseIcon from "@lucide/svelte/icons/database";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import { untrack } from "svelte";
  import {
    LOCAL_SIDE,
    databaseDsn,
    dbxConnectionLink,
    type DatabaseEndpointState,
    type DatabaseScanState,
    type DatabaseSource,
    type DatabaseSourceKind,
    type DatabasesListResult,
    type DataSourceDescriptor,
    type DataSourceDescriptorResult,
  } from "@agent-deck/protocol";
  import { baseName } from "@web/paths.ts";
  import { projectName } from "@web/tabs.ts";
  import type { Key } from "@web/i18n.ts";
  import ConfirmDialog from "@/components/app/session-actions-confirm-dialog.svelte";
  import { Button } from "@/components/ui/button";
  import { labels } from "@/lib/runes/labels.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import type { Client } from "./databases.types.ts";

  let { client, active, projectTarget, side = LOCAL_SIDE }: { client: Client; active: boolean; projectTarget?: { cwd: string; seq: number }; side?: string } = $props();
  // The Tool view's page-level Side selector (ADR-0046): a Side asks for that Side's sources; 本机 (Hub) keeps the legacy Hub-local request (no side field).
  const nodeSide = $derived(side && side !== LOCAL_SIDE ? side : undefined);

  type Phase = "idle" | "loading" | "ready" | "error";
  let phase = $state.raw<Phase>("idle");
  let machine = $state.raw<DatabaseScanState>();
  let projects = $state.raw<DatabaseScanState>();
  let endpoints = $state.raw<Record<string, DatabaseEndpointState>>({});
  let tailscale = $state.raw<DatabasesListResult["tailscale"]>();
  let loadError = $state.raw<string>();
  type BusyAction = "copy" | "copy-password" | "dbx" | "dbx-password";
  let busy = $state.raw<{ key: string; action: BusyAction }>();
  let actionNotice = $state.raw<{ key: string; kind: "copied" | "copied-password" | "dbx-fallback" | "error"; message?: string }>();
  let forgetTarget = $state.raw<DatabaseSource>();
  let seq = 0;
  let wasActive = false;
  let targetHandled = 0;
  let lastSide: string | undefined;
  const lbl = labels();
  const displayName = (cwd: string) => {
    void lbl.current;
    return projectName(cwd) || baseName(cwd) || cwd;
  };
  const projectEls = new Map<string, HTMLElement>();
  const registerProject = (node: HTMLElement, cwd: string) => {
    projectEls.set(cwd, node);
    return {
      destroy() {
        if (projectEls.get(cwd) === node) projectEls.delete(cwd);
      },
    };
  };

  const kindLabel: Record<DatabaseSourceKind, Key> = {
    postgres: "app.databases.kind.postgres",
    mysql: "app.databases.kind.mysql",
    redis: "app.databases.kind.redis",
    mongodb: "app.databases.kind.mongodb",
    rabbitmq: "app.databases.kind.rabbitmq",
    other: "app.databases.kind.other",
  };
  const statusLabel: Record<DatabaseSource["status"], Key> = {
    reachable: "app.databases.status.reachable",
    unreachable: "app.databases.status.unreachable",
    unsupported: "app.databases.status.unsupported",
    missing_credentials: "app.databases.status.missingCredentials",
    not_running: "app.databases.status.notRunning",
  };
  const platformLabel = (platform: string) =>
    platform === "darwin" ? t("app.databases.platform.macos") : platform === "win32" ? t("app.databases.platform.windows") : platform;

  const endpointUnavailableKey = (reason: Extract<DatabaseEndpointState, { status: "unavailable" }>["reason"]): Key => {
    switch (reason) {
      case "tailscale_disabled":
        return "app.databases.endpoint.reason.tailscaleDisabled";
      case "unreachable":
        return "app.databases.endpoint.reason.unreachable";
      case "unsupported":
        return "app.databases.endpoint.reason.unsupported";
      case "port_exhausted":
        return "app.databases.endpoint.reason.portExhausted";
      default:
        return "app.databases.endpoint.reason.error";
    }
  };

  const blockedReason = (source: DatabaseSource): Key | undefined => {
    if (source.status === "unsupported" || source.kind === "other") return "app.databases.endpoint.blocked.unsupported";
    if (source.status === "not_running" || source.status === "unreachable") return "app.databases.endpoint.blocked.unreachable";
    if (tailscale?.enabled !== true) return "app.databases.endpoint.blocked.tailscale";
    const endpoint = endpoints[source.key];
    if (endpoint?.status === "unavailable") {
      switch (endpoint.reason) {
        case "tailscale_disabled":
          return "app.databases.endpoint.blocked.tailscale";
        case "unreachable":
          return "app.databases.endpoint.blocked.unreachable";
        case "unsupported":
          return "app.databases.endpoint.blocked.unsupported";
        case "port_exhausted":
          return "app.databases.endpoint.blocked.portExhausted";
        default:
          return "app.databases.endpoint.blocked.error";
      }
    }
    if (endpoint?.status === "allocated" && endpoint.active === false && endpoint.error) return "app.databases.endpoint.blocked.error";
    return undefined;
  };

  const errorCode = (error: unknown) =>
    error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";

  const errorMessage = (error: unknown, fallback: Key): string => {
    const code = errorCode(error);
    if (code === "tailscale_disabled") return t("app.databases.endpoint.blocked.tailscale");
    if (code === "source_unreachable" || code === "unknown_source") return t("app.databases.endpoint.blocked.unreachable");
    if (code === "port_range_exhausted") return t("app.databases.endpoint.blocked.portExhausted");
    if (code === "endpoint_allocation_failed") return t("app.databases.endpoint.blocked.error");
    return t(fallback, { message: error instanceof Error ? error.message : String(error) });
  };

  const isMobileBrowser = () => {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent;
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
    if (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) return true;
    return (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile === true;
  };
  const mobileBrowser = isMobileBrowser();

  const connectionDescriptor = async (sourceKey: string, includePassword: boolean, sideKey = nodeSide): Promise<DataSourceDescriptor> => {
    const result = await client.request<DataSourceDescriptorResult>({
      type: "databases.connection",
      sourceKey,
      ...(includePassword ? { includePassword: true } : {}),
      ...(sideKey ? { side: sideKey } : {}),
    });
    return result.descriptor;
  };

  // Custom URI handoff happens on the browser's device, never on the daemon (ADR-0037).
  const launchClientUri = (uri: string) => {
    if (typeof window === "undefined") return;
    window.location.assign(uri);
  };

  const dbxErrorMessage = (error: unknown): string => {
    const detail = errorMessage(error, "app.databases.endpoint.openDbxFailed");
    const fallback = t("app.databases.endpoint.openDbxFallback");
    return detail.includes(fallback) ? detail : `${detail} ${fallback}`;
  };

  const copyDsn = async (source: DatabaseSource, withPassword = false) => {
    if (busy) return;
    const reqSide = nodeSide;
    busy = { key: source.key, action: withPassword ? "copy-password" : "copy" };
    actionNotice = undefined;
    try {
      const descriptor = await connectionDescriptor(source.key, withPassword, reqSide);
      if (withPassword && descriptor.password === undefined) throw new Error(t("app.databases.endpoint.passwordUnavailable"));
      const dsn = databaseDsn({
        kind: descriptor.kind,
        host: descriptor.endpoint.host,
        port: descriptor.endpoint.port,
        ...(descriptor.user ? { user: descriptor.user } : {}),
        ...(withPassword && descriptor.password !== undefined ? { password: descriptor.password } : {}),
        ...(descriptor.database ? { database: descriptor.database } : {}),
        ...(descriptor.vhost ? { vhost: descriptor.vhost } : {}),
      });
      if (!dsn) throw new Error(t("app.databases.endpoint.unsupportedDsn"));
      if (!navigator?.clipboard?.writeText) throw new Error(t("app.databases.endpoint.clipboardUnavailable"));
      await navigator.clipboard.writeText(dsn);
      actionNotice = { key: source.key, kind: withPassword ? "copied-password" : "copied" };
    } catch (error) {
      actionNotice = { key: source.key, kind: "error", message: errorMessage(error, "app.databases.endpoint.copyFailed") };
    } finally {
      await scan().catch(() => {});
      busy = undefined;
    }
  };

  const openInDbx = async (source: DatabaseSource, withPassword = false) => {
    if (busy) return;
    const reqSide = nodeSide;
    busy = { key: source.key, action: withPassword ? "dbx-password" : "dbx" };
    actionNotice = undefined;
    try {
      const descriptor = await connectionDescriptor(source.key, withPassword, reqSide);
      if (withPassword && descriptor.password === undefined) throw new Error(t("app.databases.endpoint.passwordUnavailable"));
      const link = dbxConnectionLink({
        kind: descriptor.kind,
        host: descriptor.endpoint.host,
        port: descriptor.endpoint.port,
        ...(descriptor.user ? { user: descriptor.user } : {}),
        ...(withPassword && descriptor.password !== undefined ? { password: descriptor.password } : {}),
        ...(descriptor.database ? { database: descriptor.database } : {}),
        ...(descriptor.vhost ? { vhost: descriptor.vhost } : {}),
        ...(descriptor.name ? { name: descriptor.name } : {}),
      });
      if (!link) throw new Error(t("app.databases.endpoint.unsupportedDbx"));
      launchClientUri(link);
      actionNotice = { key: source.key, kind: "dbx-fallback" };
    } catch (error) {
      actionNotice = { key: source.key, kind: "error", message: dbxErrorMessage(error) };
    } finally {
      await scan().catch(() => {});
      busy = undefined;
    }
  };

  const forgetPort = (key: string): number | undefined => {
    const endpoint = endpoints[key];
    return endpoint?.status === "allocated" ? endpoint.port : undefined;
  };

  const sourceLabel = (source: DatabaseSource) => source.service ?? source.name ?? source.address;

  const confirmForget = async () => {
    const target = forgetTarget;
    if (!target) return;
    const reqSide = nodeSide;
    forgetTarget = undefined;
    actionNotice = undefined;
    try {
      await client.request({ type: "databases.forget", sourceKey: target.key, ...(reqSide ? { side: reqSide } : {}) });
    } catch (error) {
      actionNotice = { key: target.key, kind: "error", message: errorMessage(error, "app.databases.endpoint.forgetFailed") };
    } finally {
      await scan().catch(() => {});
    }
  };

  const scan = async () => {
    const mine = ++seq;
    const reqSide = nodeSide;
    phase = "loading";
    loadError = undefined;
    try {
      const result = await client.request<DatabasesListResult>({ type: "databases.list", ...(reqSide ? { side: reqSide } : {}) });
      if (mine !== seq) return;
      machine = result.machine;
      projects = result.projects;
      endpoints = Object.fromEntries((result.endpoints ?? []).map((entry) => [entry.sourceKey, entry.state]));
      tailscale = result.tailscale;
      phase = "ready";
    } catch (e) {
      if (mine !== seq) return;
      loadError = e instanceof Error ? e.message : String(e);
      phase = "error";
    }
  };

  // One scan on each activation (open or return to the tab) or Side selector change, never a timer.
  $effect(() => {
    const a = active;
    const s = nodeSide;
    untrack(() => {
      const sideChanged = s !== lastSide;
      lastSide = s;
      if (sideChanged) {
        seq += 1;
        machine = undefined;
        projects = undefined;
        endpoints = {};
        tailscale = undefined;
        loadError = undefined;
        actionNotice = undefined;
        forgetTarget = undefined;
        busy = undefined;
        phase = "idle";
        wasActive = false;
        targetHandled = 0;
      }
      if (a && (!wasActive || sideChanged)) void scan();
      wasActive = a;
    });
  });

  // Project menu jump: when the Project's block is rendered after a scan, scroll it into view and focus it once.
  $effect(() => {
    const a = active;
    const target = projectTarget;
    const ready = phase;
    const all = projects?.sources.length;
    void all;
    if (!a || !target || ready !== "ready" || targetHandled === target.seq) return;
    const el = projectEls.get(target.cwd);
    if (!el) return;
    targetHandled = target.seq;
    untrack(() => {
      el.scrollIntoView({ block: "start", behavior: "smooth" });
      el.focus({ preventScroll: true });
    });
  });

  type ProjectGroup = { cwd: string; name: string; files: { composeRel: string; services: DatabaseSource[] }[] };
  const projectGroups = $derived.by(() => {
    const byProject = new Map<string, Map<string, DatabaseSource[]>>();
    for (const source of projects?.sources ?? []) {
      const cwd = source.projectCwd ?? "";
      const composeRel = source.composeRel ?? "";
      const files = byProject.get(cwd) ?? new Map<string, DatabaseSource[]>();
      const services = files.get(composeRel) ?? [];
      services.push(source);
      files.set(composeRel, services);
      byProject.set(cwd, files);
    }
    return [...byProject.entries()].map(
      ([cwd, files]): ProjectGroup => ({
        cwd,
        name: displayName(cwd),
        files: [...files.entries()].map(([composeRel, services]) => ({ composeRel, services })).sort((a, b) => a.composeRel.localeCompare(b.composeRel)),
      }),
    );
  });

  const projectsEmpty = $derived(projects?.status === "ok" && projects.sources.length === 0);
  const dockerSources = $derived(machine?.sources.filter((s) => s.key.startsWith("docker:") || s.key.startsWith("compose:")) ?? []);
  const hostSources = $derived(machine?.sources.filter((s) => s.key.startsWith("host:")) ?? []);
</script>

{#snippet sourceRow(s: DatabaseSource)}
  {@const endpoint = endpoints[s.key]}
  {@const blocked = blockedReason(s)}
  <li class="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2 text-sm" data-testid="databases-source" data-source-key={s.key}>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <DatabaseIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="font-medium" data-testid="databases-source-kind">{s.kind === "other" && s.engine ? s.engine : t(kindLabel[s.kind])}</span>
      {#if s.service}<span class="text-muted-foreground" data-testid="databases-source-service">{s.service}</span>{/if}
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
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      {#if endpoint?.status === "allocated"}
        <span class="font-mono text-xs" data-testid="databases-endpoint-address">{endpoint.address}</span>
        <span class="rounded-sm border border-border px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="databases-endpoint-status">{t("app.databases.endpoint.allocated")}</span>
        {#if endpoint.error}
          <span class="text-destructive text-xs" data-testid="databases-endpoint-error">{t("app.databases.endpoint.error", { message: endpoint.error })}</span>
        {/if}
      {:else if endpoint?.status === "unavailable"}
        <span class="text-muted-foreground text-xs" data-testid="databases-endpoint-status">{t(endpointUnavailableKey(endpoint.reason))}</span>
      {:else if tailscale?.enabled}
        <span class="text-muted-foreground text-xs" data-testid="databases-endpoint-status">{t("app.databases.endpoint.unallocated")}</span>
      {/if}
      <div class="ml-auto flex items-center gap-1.5">
        {#if !blocked && !mobileBrowser}
          <Button
            size="xs"
            variant="outline"
            data-testid="open-in-dbx"
            disabled={!!busy}
            onclick={() => void openInDbx(s)}
          >
            {busy?.key === s.key && busy.action === "dbx" ? t("app.databases.endpoint.opening") : t("app.databases.endpoint.openInDbx")}
          </Button>
          {#if s.hasPassword}
            <Button
              size="xs"
              variant="outline"
              data-testid="open-in-dbx-password"
              disabled={!!busy}
              onclick={() => void openInDbx(s, true)}
            >
              {busy?.key === s.key && busy.action === "dbx-password" ? t("app.databases.endpoint.opening") : t("app.databases.endpoint.openInDbxPassword")}
            </Button>
          {/if}
        {/if}
        <Button
          size="xs"
          variant="outline"
          data-testid="databases-copy-dsn"
          disabled={!!blocked || !!busy}
          onclick={() => void copyDsn(s)}
        >
          {busy?.key === s.key && busy.action === "copy" ? t("app.databases.endpoint.copying") : t("app.databases.endpoint.copyDsn")}
        </Button>
        {#if !blocked && s.hasPassword}
          <Button
            size="xs"
            variant="outline"
            data-testid="databases-copy-dsn-password"
            disabled={!!busy}
            onclick={() => void copyDsn(s, true)}
          >
            {busy?.key === s.key && busy.action === "copy-password" ? t("app.databases.endpoint.copying") : t("app.databases.endpoint.copyDsnPassword")}
          </Button>
        {/if}
        {#if endpoint?.status === "allocated"}
          <Button size="xs" variant="ghost" data-testid="databases-forget" onclick={() => (forgetTarget = s)}>{t("app.databases.endpoint.forget")}</Button>
        {/if}
      </div>
    </div>
    {#if blocked}
      <p class="text-muted-foreground text-xs" data-testid="databases-copy-reason">{t(blocked)}</p>
    {:else if tailscale?.enabled && endpoint?.status !== "allocated"}
      <p class="text-muted-foreground text-xs" data-testid="databases-endpoint-hint">
        {t(mobileBrowser ? "app.databases.endpoint.unallocatedHintMobile" : "app.databases.endpoint.unallocatedHint")}
      </p>
    {/if}
    {#if actionNotice?.key === s.key}
      {#if actionNotice.kind === "copied"}
        <p class="text-muted-foreground text-xs" role="status" data-testid="databases-copy-notice">{t("app.databases.endpoint.copied")}</p>
      {:else if actionNotice.kind === "copied-password"}
        <p class="text-muted-foreground text-xs" role="status" data-testid="databases-copy-notice">{t("app.databases.endpoint.copiedWithPassword")}</p>
      {:else if actionNotice.kind === "dbx-fallback"}
        <p class="text-muted-foreground text-xs" role="status" data-testid="databases-dbx-notice">{t("app.databases.endpoint.openDbxFallback")}</p>
      {:else}
        <p class="text-destructive text-xs" role="status" data-testid="databases-action-error">{actionNotice.message}</p>
      {/if}
    {/if}
  </li>
{/snippet}

{#snippet sourceList(sources: DatabaseSource[])}
  <ul class="flex flex-col gap-1.5">
    {#each sources as s (s.key)}
      {@render sourceRow(s)}
    {/each}
  </ul>
{/snippet}

{#snippet projectBody()}
  {#each projectGroups as group (group.cwd)}
    <section
      class="flex flex-col gap-2 rounded-md border border-border/70 p-3"
      data-testid="databases-project"
      data-project-cwd={group.cwd}
      tabindex="-1"
      use:registerProject={group.cwd}
      class:ring-2={projectTarget?.cwd === group.cwd}
      class:ring-ring={projectTarget?.cwd === group.cwd}
    >
      <h3 class="font-medium text-sm" data-testid="databases-project-name">{group.name}</h3>
      {#each group.files as file (file.composeRel)}
        <div class="flex flex-col gap-1.5" data-testid="databases-project-compose" data-compose-rel={file.composeRel}>
          <h4 class="font-medium text-muted-foreground text-xs">{file.composeRel}</h4>
          {@render sourceList(file.services)}
        </div>
      {/each}
    </section>
  {/each}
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
  <div class="mb-3 flex items-center justify-end gap-2">
    <IconButton class="shrink-0" label={t("app.databases.refresh")} onClick={() => void scan()} testId="databases-refresh" disabled={phase === "loading"}>
      <RefreshCwIcon class={phase === "loading" ? "animate-spin motion-reduce:animate-none" : undefined} />
    </IconButton>
  </div>

  {#if tailscale?.enabled === false}
    <p class="mb-3 text-muted-foreground text-xs" data-testid="databases-tailscale-off">{t("app.databases.endpoint.tailscaleOff")}</p>
  {/if}

  {#if phase === "error" && loadError && !machine}
    <p class="text-destructive text-sm" role="status" data-testid="databases-load-error">{t("app.databases.loadError", { message: loadError })}</p>
  {:else if phase === "loading" && !machine}
    <p class="text-muted-foreground text-sm" role="status" data-testid="databases-loading">{t("app.databases.loading")}</p>
  {:else if phase === "ready" || machine}
    {#if phase === "error" && loadError}
      <p class="mb-3 text-destructive text-sm" role="status" data-testid="databases-load-error">{t("app.databases.loadError", { message: loadError })}</p>
    {/if}
    <div class="flex flex-col gap-6">
      <section class="flex flex-col gap-2" data-testid="databases-machine">
        <h2 class="font-medium text-muted-foreground text-xs uppercase tracking-wide">{t("app.databases.machine")}</h2>
        {@render machineBody(machine)}
      </section>
      <section class="flex flex-col gap-2" data-testid="databases-projects">
        <h2 class="font-medium text-muted-foreground text-xs uppercase tracking-wide">{t("app.databases.projects")}</h2>
        {#if projectsEmpty}
          <p class="text-muted-foreground text-sm" data-testid="databases-projects-empty">{t("app.databases.projectsEmpty")}</p>
        {:else if projects?.status === "ok" && projectGroups.length}
          {@render projectBody()}
        {:else}
          {@render sectionBody(projects, false, "app.databases.projectsEmpty")}
        {/if}
      </section>
    </div>
  {/if}

  <ConfirmDialog
    open={!!forgetTarget}
    title={t("app.databases.endpoint.forget.title")}
    description={forgetTarget ? t("app.databases.endpoint.forget.description", { source: sourceLabel(forgetTarget), port: forgetPort(forgetTarget.key) ?? "" }) : ""}
    confirm={t("app.databases.endpoint.forget.confirm")}
    destructive
    onConfirm={() => void confirmForget()}
    onCancel={() => (forgetTarget = undefined)}
    testId="databases-forget"
  />
</section>
