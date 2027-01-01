<script lang="ts">
  // Project Databases pane (Bottom panel, ADR-0043): only the current Project's Project-kind Data sources.
  // Machine sources and other Projects never show. The first activation for a Project scans once; afterwards only
  // its own Refresh rescans. No background watcher.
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
  import IconButton from "@/chrome/tabs-bar-icon-button.svelte";
  import { labels } from "@/lib/runes/labels.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import type { Client } from "./databases.types.ts";

  let { client, projectCwd, visible = false, side = LOCAL_SIDE }: { client: Client; projectCwd?: string; visible?: boolean; side?: string } = $props();
  // Project Databases follows the current Session's Side (ADR-0048): the same path on the Hub and on a Side (or on two Sides) keeps separate cached results.
  const nodeSide = $derived(side && side !== LOCAL_SIDE ? side : undefined);
  const currentSide = $derived(nodeSide ?? LOCAL_SIDE);
  const stateKey = (sideKey: string, proj: string) => `${sideKey}\u0000${proj}`;

  type Phase = "idle" | "loading" | "ready" | "error";
  type ProjectState = {
    phase: Phase;
    projects?: DatabaseScanState;
    endpoints?: Record<string, DatabaseEndpointState>;
    tailscale?: DatabasesListResult["tailscale"];
    loadError?: string;
  };
  // Results are kept per (Side, Project): each is scanned only on its first activation or its own Refresh.
  let states = $state.raw<Record<string, ProjectState>>({});
  const setState = (key: string, next: ProjectState) => void (states = { ...states, [key]: next });
  const current = $derived<ProjectState | undefined>(projectCwd ? states[stateKey(currentSide, projectCwd)] : undefined);
  const phase = $derived<Phase>(current?.phase ?? "idle");
  const projects = $derived<DatabaseScanState | undefined>(current?.projects);
  const endpoints = $derived<Record<string, DatabaseEndpointState>>(current?.endpoints ?? {});
  const tailscale = $derived<DatabasesListResult["tailscale"]>(current?.tailscale);
  const loadError = $derived<string | undefined>(current?.loadError);
  type BusyAction = "copy" | "copy-password" | "dbx" | "dbx-password";
  let busy = $state.raw<{ key: string; action: BusyAction }>();
  let actionNotice = $state.raw<{ key: string; kind: "copied" | "copied-password" | "dbx-fallback" | "error"; message?: string }>();
  let forgetTarget = $state.raw<DatabaseSource>();
  const seqByProject: Record<string, number> = {};
  const scannedProjects = new Set<string>();
  const lbl = labels();
  const displayName = (cwd: string) => {
    void lbl.current;
    return projectName(cwd) || baseName(cwd) || cwd;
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

  const scan = async (proj: string) => {
    const sideKey = currentSide;
    const reqSide = nodeSide;
    const key = stateKey(sideKey, proj);
    const mine = (seqByProject[key] ?? 0) + 1;
    seqByProject[key] = mine;
    const prev = states[key];
    setState(key, { ...(prev ?? {}), phase: "loading", loadError: undefined });
    try {
      const result = await client.request<DatabasesListResult>({ type: "databases.list", ...(reqSide ? { side: reqSide } : {}) });
      if (seqByProject[key] !== mine) return;
      setState(key, {
        phase: "ready",
        projects: result.projects,
        endpoints: Object.fromEntries((result.endpoints ?? []).map((entry) => [entry.sourceKey, entry.state])),
        tailscale: result.tailscale,
      });
    } catch (e) {
      if (seqByProject[key] !== mine) return;
      setState(key, { ...(states[key] ?? {}), phase: "error", loadError: e instanceof Error ? e.message : String(e) });
    }
  };

  const refreshNow = () => {
    if (projectCwd) void scan(projectCwd);
  };

  // A Project switch or Side switch clears transient action feedback of the previous target.
  let shownTarget: string | undefined;
  $effect(() => {
    const proj = projectCwd;
    const key = proj ? stateKey(currentSide, proj) : undefined;
    untrack(() => {
      if (key === shownTarget) return;
      shownTarget = key;
      actionNotice = undefined;
      busy = undefined;
      forgetTarget = undefined;
    });
  });

  // One scan the first time the pane is activated for a (Side, Project); hiding/showing or returning to the same one uses its kept results.
  $effect(() => {
    const v = visible;
    const proj = projectCwd;
    const sideKey = currentSide;
    if (!v || !proj) return;
    untrack(() => {
      const key = stateKey(sideKey, proj);
      if (scannedProjects.has(key)) return;
      scannedProjects.add(key);
      void scan(proj);
    });
  });

  const copyDsn = async (source: DatabaseSource, withPassword = false) => {
    if (busy) return;
    const proj = projectCwd;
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
      if (proj) await scan(proj).catch(() => {});
      busy = undefined;
    }
  };

  const openInDbx = async (source: DatabaseSource, withPassword = false) => {
    if (busy) return;
    const proj = projectCwd;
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
      if (proj) await scan(proj).catch(() => {});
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
    const proj = projectCwd;
    const reqSide = nodeSide;
    forgetTarget = undefined;
    actionNotice = undefined;
    try {
      await client.request({ type: "databases.forget", sourceKey: target.key, ...(reqSide ? { side: reqSide } : {}) });
    } catch (error) {
      actionNotice = { key: target.key, kind: "error", message: errorMessage(error, "app.databases.endpoint.forgetFailed") };
    } finally {
      if (proj) await scan(proj).catch(() => {});
    }
  };

  const projectSources = $derived.by(() => {
    if (!projectCwd || !projects) return [];
    return projects.sources.filter((s) => s.projectCwd === projectCwd);
  });
  const groups = $derived.by(() => {
    const byFile = new Map<string, DatabaseSource[]>();
    for (const source of projectSources) {
      const rel = source.composeRel ?? "";
      const services = byFile.get(rel) ?? [];
      services.push(source);
      byFile.set(rel, services);
    }
    return [...byFile.entries()].map(([composeRel, services]) => ({ composeRel, services })).sort((a, b) => a.composeRel.localeCompare(b.composeRel));
  });
  const projectsEmpty = $derived(projects?.status === "ok" && projectSources.length === 0);
</script>

{#snippet sourceRow(s: DatabaseSource)}
  {@const endpoint = endpoints[s.key]}
  {@const blocked = blockedReason(s)}
  <li class="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2 text-sm" data-testid="project-databases-source" data-source-key={s.key}>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <DatabaseIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="font-medium" data-testid="project-databases-source-kind">{s.kind === "other" && s.engine ? s.engine : t(kindLabel[s.kind])}</span>
      {#if s.service}<span class="text-muted-foreground" data-testid="project-databases-source-service">{s.service}</span>{/if}
      {#if s.name}<span class="text-muted-foreground" data-testid="project-databases-source-name">{s.name}</span>{/if}
      <span class="text-muted-foreground" data-testid="project-databases-source-address">{s.address}</span>
      {#if s.reason === "no_published_port"}
        <span class="text-xs text-muted-foreground" data-testid="project-databases-source-reason">{t("app.databases.noPublishedPort")}</span>
      {/if}
      {#if s.credentialSource}
        <span class="text-xs text-muted-foreground" data-testid="project-databases-source-credential">
          {t(s.hasPassword ? "app.databases.passwordAvailable" : "app.databases.missingPassword", { source: s.credentialSource })}
        </span>
      {/if}
      <span class="ml-auto rounded-sm border border-border px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="project-databases-source-status">{t(statusLabel[s.status])}</span>
    </div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      {#if endpoint?.status === "allocated"}
        <span class="font-mono text-xs" data-testid="project-databases-endpoint-address">{endpoint.address}</span>
        <span class="rounded-sm border border-border px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="project-databases-endpoint-status">{t("app.databases.endpoint.allocated")}</span>
        {#if endpoint.error}
          <span class="text-destructive text-xs" data-testid="project-databases-endpoint-error">{t("app.databases.endpoint.error", { message: endpoint.error })}</span>
        {/if}
      {:else if endpoint?.status === "unavailable"}
        <span class="text-muted-foreground text-xs" data-testid="project-databases-endpoint-status">{t(endpointUnavailableKey(endpoint.reason))}</span>
      {:else if tailscale?.enabled}
        <span class="text-muted-foreground text-xs" data-testid="project-databases-endpoint-status">{t("app.databases.endpoint.unallocated")}</span>
      {/if}
      <div class="ml-auto flex items-center gap-1.5">
        {#if !blocked && !mobileBrowser}
          <Button size="xs" variant="outline" data-testid="project-databases-open-in-dbx" disabled={!!busy} onclick={() => void openInDbx(s)}>
            {busy?.key === s.key && busy.action === "dbx" ? t("app.databases.endpoint.opening") : t("app.databases.endpoint.openInDbx")}
          </Button>
          {#if s.hasPassword}
            <Button size="xs" variant="outline" data-testid="project-databases-open-in-dbx-password" disabled={!!busy} onclick={() => void openInDbx(s, true)}>
              {busy?.key === s.key && busy.action === "dbx-password" ? t("app.databases.endpoint.opening") : t("app.databases.endpoint.openInDbxPassword")}
            </Button>
          {/if}
        {/if}
        <Button size="xs" variant="outline" data-testid="project-databases-copy-dsn" disabled={!!blocked || !!busy} onclick={() => void copyDsn(s)}>
          {busy?.key === s.key && busy.action === "copy" ? t("app.databases.endpoint.copying") : t("app.databases.endpoint.copyDsn")}
        </Button>
        {#if !blocked && s.hasPassword}
          <Button size="xs" variant="outline" data-testid="project-databases-copy-dsn-password" disabled={!!busy} onclick={() => void copyDsn(s, true)}>
            {busy?.key === s.key && busy.action === "copy-password" ? t("app.databases.endpoint.copying") : t("app.databases.endpoint.copyDsnPassword")}
          </Button>
        {/if}
        {#if endpoint?.status === "allocated"}
          <Button size="xs" variant="ghost" data-testid="project-databases-forget" onclick={() => (forgetTarget = s)}>{t("app.databases.endpoint.forget")}</Button>
        {/if}
      </div>
    </div>
    {#if blocked}
      <p class="text-muted-foreground text-xs" data-testid="project-databases-copy-reason">{t(blocked)}</p>
    {:else if tailscale?.enabled && endpoint?.status !== "allocated"}
      <p class="text-muted-foreground text-xs" data-testid="project-databases-endpoint-hint">
        {t(mobileBrowser ? "app.databases.endpoint.unallocatedHintMobile" : "app.databases.endpoint.unallocatedHint")}
      </p>
    {/if}
    {#if actionNotice?.key === s.key}
      {#if actionNotice.kind === "copied"}
        <p class="text-muted-foreground text-xs" role="status" data-testid="project-databases-copy-notice">{t("app.databases.endpoint.copied")}</p>
      {:else if actionNotice.kind === "copied-password"}
        <p class="text-muted-foreground text-xs" role="status" data-testid="project-databases-copy-notice">{t("app.databases.endpoint.copiedWithPassword")}</p>
      {:else if actionNotice.kind === "dbx-fallback"}
        <p class="text-muted-foreground text-xs" role="status" data-testid="project-databases-dbx-notice">{t("app.databases.endpoint.openDbxFallback")}</p>
      {:else}
        <p class="text-destructive text-xs" role="status" data-testid="project-databases-action-error">{actionNotice.message}</p>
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

<section class="flex min-h-0 flex-1 flex-col overflow-auto p-4" data-testid="project-databases" aria-label={t("app.databases.projectTitle")}>
  <div class="mb-3 flex flex-wrap items-center justify-end gap-2">
    {#if projectCwd}
      <h2 class="min-w-0 flex-1 font-medium text-sm" data-testid="project-databases-project-name">{displayName(projectCwd)}</h2>
    {/if}
    <IconButton class="shrink-0" label={t("app.databases.refresh")} onClick={refreshNow} testId="project-databases-refresh" disabled={phase === "loading"}>
      <RefreshCwIcon class={phase === "loading" ? "animate-spin motion-reduce:animate-none" : undefined} />
    </IconButton>
  </div>

  {#if tailscale?.enabled === false}
    <p class="mb-3 text-muted-foreground text-xs" data-testid="project-databases-tailscale-off">{t("app.databases.endpoint.tailscaleOff")}</p>
  {/if}

  {#if phase === "error" && loadError && !projects}
    <p class="text-destructive text-sm" role="status" data-testid="project-databases-load-error">{t("app.databases.loadError", { message: loadError })}</p>
  {:else if phase === "loading" && !projects}
    <p class="text-muted-foreground text-sm" role="status" data-testid="project-databases-loading">{t("app.databases.loading")}</p>
  {:else if phase === "ready" || projects}
    {#if phase === "error" && loadError}
      <p class="mb-3 text-destructive text-sm" role="status" data-testid="project-databases-load-error">{t("app.databases.loadError", { message: loadError })}</p>
    {/if}
    {#if projects?.status === "unsupported"}
      <p class="text-muted-foreground text-sm" data-testid="project-databases-unsupported">{t("app.databases.unsupported", { platform: platformLabel(projects.platform) })}</p>
    {:else if projects?.status === "error"}
      <p class="text-destructive text-sm" data-testid="project-databases-error">{t("app.databases.scanError", { message: projects.error })}</p>
    {:else if projectsEmpty}
      <p class="text-muted-foreground text-sm" data-testid="project-databases-empty">{t("app.databases.projectEmpty")}</p>
    {:else if projects?.status === "ok"}
      <section class="flex flex-col gap-2 rounded-md border border-border/70 p-3" data-testid="project-databases-project" data-project-cwd={projectCwd}>
        {#each groups as group (group.composeRel)}
          <div class="flex flex-col gap-1.5" data-testid="project-databases-compose" data-compose-rel={group.composeRel}>
            <h4 class="font-medium text-muted-foreground text-xs">{group.composeRel}</h4>
            {@render sourceList(group.services)}
          </div>
        {/each}
      </section>
    {/if}
  {/if}

  <ConfirmDialog
    open={!!forgetTarget}
    title={t("app.databases.endpoint.forget.title")}
    description={forgetTarget ? t("app.databases.endpoint.forget.description", { source: sourceLabel(forgetTarget), port: forgetPort(forgetTarget.key) ?? "" }) : ""}
    confirm={t("app.databases.endpoint.forget.confirm")}
    destructive
    onConfirm={() => void confirmForget()}
    onCancel={() => (forgetTarget = undefined)}
    testId="project-databases-forget"
  />
</section>
