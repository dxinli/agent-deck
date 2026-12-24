<script lang="ts">
  import { focusOnMount } from "@/lib/focus-on-mount";
  // "Manage Plugins" dialog (/plugins), behaves like the Claude Code VS Code extension's: tab Plugins (installed with switch,
  // Update, Uninstall, MCP chips; available with search and Install behind the scope picker), tab Marketplaces. Logic in plugins.ts.
  import { untrack } from "svelte";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import type {
    AvailablePlugin,
    ConfigScope,
    InstalledPlugin,
    MarketplaceInfo,
    McpListResult,
    McpServerInfo,
    PluginsListResult,
    PluginUpdateFailure,
    PluginUpdateResult,
    PluginWriteResult,
  } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import { isImeKey } from "@web/ime.ts";
  import { cn } from "@web/lib/utils";
  import { chipOf, failureDialog, filterAvailable, formatInstalls, INSTALL_SCOPES, marketplaceLink, marketplaceOf, marketplaceText, pluginLabel, pluginName, pluginScopeNote, pluginScopeOptions, showsMarketplaces, trustWarning, updateNotice, type FailureAction } from "@web/plugins.ts";
  import Banner from "@/components/app/config-dialog-banner.svelte";
  import ConfigDialog from "@/components/app/config-dialog.svelte";
  import Switch from "@/components/app/switch.svelte";
  import { Button } from "@/components/ui/button";
  import { locale as localeRune, t } from "@/lib/runes/i18n.svelte";
  import IconButton from "./plugins-dialog-icon-button.svelte";
  import Official from "./plugins-dialog-official.svelte";
  import Section from "./plugins-dialog-section.svelte";
  import SmallDialog from "./plugins-dialog-small-dialog.svelte";

  type Failure = { plugin: InstalledPlugin; kind: PluginUpdateFailure; message: string };

  /** `cwd`: the project. `changed`: bumped on `config.changed` for `cwd`. */
  type Props = {
    open: boolean;
    cwd: string;
    changed?: number;
    request: <T>(msg: Request) => Promise<T>;
    onClose: () => void;
  };
  let { open, cwd, changed = 0, request, onClose }: Props = $props();

  const CHIP: Record<string, string> = { connected: "bg-success", failed: "bg-destructive", "needs-auth": "bg-warning", pending: "bg-info" };

  let tab = $state<"plugins" | "marketplaces">("plugins");
  let loading = $state(true);
  let loadError = $state<string>();
  let installed = $state.raw<InstalledPlugin[]>([]);
  let available = $state.raw<AvailablePlugin[]>([]);
  let marketplaces = $state.raw<MarketplaceInfo[]>([]);
  let servers = $state.raw<McpServerInfo[]>([]);
  let fixedScope = $state<ConfigScope>();
  let sourceInstall = $state(false);
  let marketplacesSupported = $state(true);
  let scopes = $state<PluginsListResult["scopes"]>();
  let scopeNotes = $state<PluginsListResult["scopeNotes"]>();
  let pkgSource = $state("");
  let pkgScope = $state<ConfigScope>("user");
  let refreshing = $state(false);
  let search = $state("");
  let picking = $state<string>();
  let updating = $state<string>();
  let installing = $state<string>();
  let notice = $state<string>();
  let error = $state<string>();
  let failure = $state.raw<Failure>();
  let source = $state("");
  let adding = $state(false);
  let removing = $state<string>();
  let confirmRemove = $state<string>();

  let sent = 0;
  /** Lists plugins and marketplaces (one CLI call each) and the MCP status for the chips; a newer answer wins. */
  const load = async () => {
    const n = ++sent;
    const mcp = request<McpListResult>({ type: "mcp.list", cwd }).catch(() => undefined);
    try {
      const r = await request<PluginsListResult>({ type: "plugins.list", cwd });
      if (n !== sent) return;
      installed = r.installed;
      available = r.available;
      marketplaces = r.marketplaces;
      fixedScope = r.fixedScope;
      sourceInstall = r.sourceInstall === true;
      marketplacesSupported = showsMarketplaces(r);
      scopes = r.scopes;
      scopeNotes = r.scopeNotes;
      const choices = pluginScopeOptions(r.scopes);
      if (!choices.some((s) => s.scope === pkgScope)) pkgScope = choices[0]?.scope ?? "user";
      if (!marketplacesSupported && tab === "marketplaces") tab = "plugins";
      loadError = undefined;
    } catch (e) {
      if (n === sent) loadError = (e as Error).message;
    } finally {
      if (n === sent) loading = false;
    }
    const m = await mcp;
    if (m && n === sent) servers = m.servers;
  };
  const refresh = async () => {
    refreshing = true;
    await load();
    refreshing = false;
  };

  $effect(() => {
    if (!open) return;
    void [cwd];
    untrack(() => {
      tab = "plugins";
      loading = true;
      installed = [];
      available = [];
      marketplaces = [];
      servers = [];
      fixedScope = undefined;
      sourceInstall = false;
      marketplacesSupported = true;
      scopes = undefined;
      scopeNotes = undefined;
      pkgScope = "user";
      search = "";
      picking = undefined;
      notice = undefined;
      error = undefined;
      failure = undefined;
      confirmRemove = undefined;
      void load();
    });
  });
  // The folder was reloaded (config.changed): refresh the lists.
  $effect(() => {
    const c = changed;
    untrack(() => {
      if (!open || !c) return;
      void load();
    });
  });

  const clear = () => ((error = undefined), (notice = undefined));
  /** A write that answers PluginWriteResult: the error line on failure, then a fresh list. */
  const write = async (msg: Request): Promise<boolean> => {
    clear();
    let done = false;
    try {
      await request<PluginWriteResult>(msg);
      done = true;
    } catch (e) {
      error = (e as Error).message;
    }
    await refresh();
    return done;
  };
  const install = async (p: AvailablePlugin, scope: ConfigScope) => {
    picking = undefined;
    installing = p.pluginId;
    try {
      await write({ type: "plugins.install", cwd, pluginId: p.pluginId, scope });
    } finally {
      installing = undefined;
    }
  };
  const installFromSource = async () => {
    const source = pkgSource.trim();
    if (!source || working) return;
    installing = source;
    try {
      if (await write({ type: "plugins.install", cwd, pluginId: source, scope: pkgScope })) pkgSource = "";
    } finally {
      installing = undefined;
    }
  };
  // The switch and Uninstall of a plugin wait for their own request, so a double click sends one.
  const busy = new Set<string>();
  type Pending = { id: string; what: "enabling" | "disabling" | "uninstalling" };
  let pending = $state.raw<Pending[]>([]);
  const pendingOf = (id: string) => pending.find((x) => x.id === id)?.what;
  const loc = localeRune(); // the @web/plugins.ts helpers read the language without a rune: the template re-runs them on a change
  const scopeChoices = $derived((loc.locale, pluginScopeOptions(scopes)));
  const pkgScopeNote = $derived((loc.locale, pluginScopeNote(pkgScope, scopeNotes)));
  const projectScopeNote = $derived((loc.locale, pluginScopeNote("project", scopeNotes)));
  const PENDING_TEXT = $derived({ enabling: t("session.pluginsDialog.enabling"), disabling: t("session.pluginsDialog.disabling"), uninstalling: t("session.pluginsDialog.uninstalling") });
  const pend = async (id: string, what: Pending["what"], msg: Request) => {
    if (busy.has(id)) return;
    busy.add(id);
    pending = [...pending, { id, what }];
    try {
      await write(msg);
    } finally {
      busy.delete(id);
      pending = pending.filter((x) => x.id !== id);
    }
  };
  const setEnabled = (id: string, enabled: boolean) => pend(id, enabled ? "enabling" : "disabling", { type: "plugins.setEnabled", cwd, pluginId: id, enabled });
  const uninstall = (p: InstalledPlugin) => pend(p.id, "uninstalling", { type: "plugins.uninstall", cwd, pluginId: p.id, scope: p.scope });

  async function update(p: InstalledPlugin) {
    if (updating) return;
    clear();
    failure = undefined;
    updating = p.id;
    try {
      const r = await request<PluginUpdateResult>({ type: "plugins.update", cwd, pluginId: p.id, scope: p.scope });
      if (r.outcome === "failed") {
        // A "turned off" answer for a plugin that is on is the generic failure (the extension's rule).
        failure = { plugin: p, kind: r.kind === "disabled" && p.enabled ? "other" : r.kind, message: r.message };
        return;
      }
      if (r.message) notice = updateNotice(p.id, r.message);
      else if (r.marketplace) notice = t("session.pluginsDialog.marketplaceUpgraded", { plugin: pluginName(p.id), marketplace: r.marketplace });
      await refresh();
    } catch (e) {
      failure = { plugin: p, kind: "other", message: (e as Error).message };
    } finally {
      updating = undefined;
    }
  }
  async function onFailure(action: FailureAction, f: Failure) {
    if (action === "copy") return void navigator.clipboard?.writeText(f.message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim());
    failure = undefined;
    try {
      if (action === "refreshList") return void (await refresh());
      if (action === "refreshMarketplace") await request({ type: "marketplace.update", cwd, name: marketplaceOf(f.plugin.id) });
      if (action === "enableAndUpdate") await request<PluginWriteResult>({ type: "plugins.setEnabled", cwd, pluginId: f.plugin.id, enabled: true });
    } catch (e) {
      failure = { ...f, kind: "other", message: (e as Error).message };
      return;
    }
    await update(f.plugin);
  }

  async function addMarketplace() {
    const s = source.trim();
    if (!s || adding) return;
    clear();
    adding = true;
    try {
      await request({ type: "marketplace.add", cwd, source: s });
      source = "";
      await refresh();
    } catch (e) {
      error = t("session.pluginsDialog.addFailed", { error: (e as Error).message });
    } finally {
      adding = false;
    }
  }
  async function removeMarketplace(name: string) {
    if (removing) return;
    confirmRemove = undefined;
    removing = name;
    await write({ type: "marketplace.remove", cwd, name });
    removing = undefined;
  }
  const refreshMarketplace = async (name: string) => {
    clear();
    try {
      await request({ type: "marketplace.update", cwd, name });
    } catch (e) {
      error = (e as Error).message;
    }
    await refresh();
  };

  const shown = $derived(filterAvailable(available, search));
  // Install and update clone from git and can take minutes: the dialog says what it waits for and holds the other writes.
  const working = $derived(!!(installing || updating));
  const tabs = $derived(
    marketplacesSupported
      ? ([
          ["plugins", t("session.pluginsDialog.tabPlugins"), installed.length],
          ["marketplaces", t("session.pluginsDialog.tabMarketplaces"), marketplaces.length],
        ] as const)
      : ([["plugins", t("session.pluginsDialog.tabPlugins"), installed.length]] as const),
  );
  const failureView = $derived((loc.locale, failure && failureDialog(failure.kind, failure.plugin.id)));
</script>

{#snippet status(text: string)}
  <p class="text-muted-foreground text-sm">{text}</p>
{/snippet}

{#snippet lines()}
  {#if working}
    <p role="status" class="text-muted-foreground text-sm" data-testid="plugins-installing">
      {installing ? t("session.pluginsDialog.installing", { name: installing }) : t("session.pluginsDialog.updating", { name: updating! })}
    </p>
  {/if}
  {#if error}<Banner kind="error">{error}</Banner>{/if}
  {#if notice}<Banner kind="success">{notice}</Banner>{/if}
{/snippet}

{#snippet pluginsTab()}
  {#if loading}
    {@render status(t("session.pluginsDialog.loading"))}
  {:else if adding}
    {@render status(t("session.pluginsDialog.addingMarketplace"))}
  {:else if loadError}
    <Banner kind="error">{t("session.pluginsDialog.loadFailed", { error: loadError })}</Banner>
  {:else if !installed.length && !shown.length && !search && !sourceInstall}
    {@render status(t("session.pluginsDialog.none"))}
  {:else}
    {@render lines()}
    {#if sourceInstall}
      <div class="flex flex-col gap-1.5" data-testid="plugins-install-source">
        <div class="flex flex-wrap items-center gap-2">
          <input
            type="text"
            bind:value={pkgSource}
            placeholder={t("session.pluginsDialog.packageSourcePlaceholder")}
            aria-label={t("session.pluginsDialog.packageSourcePlaceholder")}
            autocomplete="off"
            spellcheck={false}
            class="h-9 min-w-40 flex-1 rounded-md bg-secondary/60 px-3 text-sm outline-none placeholder:text-muted-foreground hover:bg-secondary focus-visible:bg-secondary max-md:h-11 max-md:text-base"
            data-testid="plugins-package-source"
          />
          <select bind:value={pkgScope} aria-label={t("session.pluginsDialog.install")} class="h-9 rounded-md bg-secondary/60 px-2 text-sm outline-none max-md:h-11" data-testid="plugins-package-scope">
            {#each scopeChoices as s (s.scope)}
              <option value={s.scope}>{s.label}</option>
            {/each}
          </select>
          <Button size="sm" class="max-md:h-11" disabled={working || !pkgSource.trim()} onclick={() => void installFromSource()} data-testid="plugins-package-install">
            {t("session.pluginsDialog.packageInstall")}
          </Button>
        </div>
        {#if pkgScopeNote}<p class="rounded-md bg-warning/10 px-3 py-2 text-xs leading-4" data-testid="plugins-scope-note">{pkgScopeNote}</p>{/if}
        <p class="text-muted-foreground text-xs leading-4">{t("session.pluginsDialog.packageHint")}</p>
      </div>
    {/if}
    {#if marketplacesSupported}
      <label class="relative flex items-center">
        <SearchIcon class="pointer-events-none absolute left-3 size-4 text-faint" aria-hidden="true" />
        <input
          type="text"
          bind:value={search}
          placeholder={t("session.pluginsDialog.search")}
          aria-label={t("session.pluginsDialog.search")}
          autocomplete="off"
          spellcheck={false}
          class="h-9 w-full rounded-md bg-secondary/60 pr-3 pl-9 text-sm outline-none placeholder:text-muted-foreground hover:bg-secondary focus-visible:bg-secondary max-md:h-11 max-md:text-base"
          data-testid="plugins-search"
        />
      </label>
    {/if}
    {#if installed.length > 0}
      <Section title={t("session.pluginsDialog.installed")}>
        {#each installed as p (`${p.id}:${p.scope}`)}
          {@const pend = pendingOf(p.id)}
          <li class="flex min-h-11 items-start gap-3 rounded-md px-3 py-2 hover:bg-secondary/50" data-testid="plugin-installed">
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <div class="flex min-w-0 items-center gap-2 font-medium text-[13px]">
                <span aria-hidden="true" class={cn("size-2 shrink-0 rounded-full", p.enabled ? "bg-success" : "bg-faint/50")} data-testid="plugin-dot"></span>
                <span class="min-w-0 [overflow-wrap:anywhere]">{pluginLabel(p)}</span>
                {#if p.version && (p.name || !marketplacesSupported)}<span class="text-muted-foreground text-xs" data-testid="plugin-version">{p.version}</span>{/if}
              </div>
              {#if p.name && p.name !== p.id}<p class="min-w-0 [overflow-wrap:anywhere] text-muted-foreground text-xs leading-4" data-testid="plugin-source">{p.id}</p>{/if}
              {#if p.description}<p class="text-muted-foreground text-xs leading-4">{p.description}</p>{/if}
              {#if p.scope === "project" && projectScopeNote}<p class="rounded-md bg-warning/10 px-2 py-1 text-xs leading-4" data-testid="plugin-project-note">{projectScopeNote}</p>{/if}
              {#if p.mcpServers?.length}
                <div class="flex flex-wrap gap-1">
                  {#each p.mcpServers as s (s)}
                    {@const c = (loc.locale, chipOf(p.id, s, servers))}
                    <span title={c.title} class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground text-xs ring-1 ring-border" data-testid="plugin-mcp">
                      <span aria-hidden="true" class={cn("size-1.5 rounded-full", CHIP[c.status] ?? "bg-faint/50")}></span>
                      {s}
                    </span>
                  {/each}
                </div>
              {/if}
            </div>
            <div class="flex shrink-0 items-center gap-1">
              {#if pend}
                <span role="status" class="text-muted-foreground text-xs" data-testid="plugin-pending">
                  {PENDING_TEXT[pend]}
                </span>
              {/if}
              {#if p.toggleable !== false}
                <Switch on={p.enabled} label={pend && pend !== "uninstalling" ? PENDING_TEXT[pend] : t("session.pluginsDialog.enable", { name: pluginLabel(p) })} held={working || !!pend} onToggle={(on) => void setEnabled(p.id, on)} />
              {:else}
                <span class="text-muted-foreground text-xs" title={t("session.pluginsDialog.toggleUnavailable")} data-testid="plugin-toggle-unavailable">{p.enabled ? t("session.pluginsDialog.enabled") : t("session.pluginsDialog.disabled")}</span>
              {/if}
              {#if p.updatable}
                <IconButton label={updating === p.id ? t("session.pluginsDialog.updatingShort") : t("session.pluginsDialog.update")} title={updating === p.id ? t("session.pluginsDialog.updatingShort") : t("session.pluginsDialog.updateTitle")} disabled={working} onClick={() => void update(p)}>
                  <RefreshCwIcon class={cn(updating === p.id && "motion-safe:animate-spin")} />
                </IconButton>
              {/if}
              <IconButton
                label={pend === "uninstalling" ? t("session.pluginsDialog.uninstalling") : t("session.pluginsDialog.uninstallLabel", { name: p.id })}
                title={pend === "uninstalling" ? t("session.pluginsDialog.uninstalling") : t("session.pluginsDialog.uninstall")}
                disabled={working || !!pend}
                onClick={() => void uninstall(p)}
              >
                <Trash2Icon />
              </IconButton>
            </div>
          </li>
        {/each}
      </Section>
    {/if}
    {#if marketplacesSupported && refreshing && !available.length}{@render status(t("session.pluginsDialog.loadingAvailable"))}{/if}
    {#if marketplacesSupported && shown.length > 0}
      <Section title={t("session.pluginsDialog.available")}>
        {#each shown as p (p.pluginId)}
          <li class="flex min-h-11 flex-wrap items-start gap-3 rounded-md px-3 py-2 hover:bg-secondary/50" data-testid="plugin-available">
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <div class="flex flex-wrap items-baseline gap-x-2">
                <span class="min-w-0 font-medium text-[13px] [overflow-wrap:anywhere]">{p.name}</span>
                {#if p.installCount > 0}<span class="text-muted-foreground text-xs">{t("session.pluginsDialog.installs", { n: (loc.locale, formatInstalls(p.installCount)) })}</span>{/if}
              </div>
              {#if p.description}<p class="text-muted-foreground text-xs leading-4">{p.description}</p>{/if}
              <p class="flex items-center gap-1 text-muted-foreground text-xs">
                {t("session.pluginsDialog.from", { name: p.marketplaceName })}
                {#if p.official}<Official />{/if}
              </p>
              {#if p.sourceUrl}
                <p class="min-w-0 break-all text-muted-foreground text-xs">
                  {t("session.pluginsDialog.source")}{" "}
                  <a href={p.sourceUrl} target="_blank" rel="noopener noreferrer" class="underline-offset-4 hover:text-foreground hover:underline">
                    {p.sourceUrl}
                  </a>
                </p>
              {/if}
              {#if picking === p.pluginId}
                {#if fixedScope}
                  <div class="mt-1 flex flex-col items-start gap-1.5" data-testid="plugin-fixed-scope">
                    <p class="rounded-md bg-warning/10 px-3 py-2 text-xs leading-4">{(loc.locale, trustWarning())}</p>
                    <p class="rounded-md bg-secondary/60 px-3 py-2 text-xs leading-4" data-testid="plugin-fixed-scope-note">{t("session.pluginsDialog.fixedScopeNote")}</p>
                    <Button size="sm" class="max-md:h-11" disabled={working} onclick={() => void install(p, fixedScope!)}>
                      {t("session.plugins.scope.user")}
                    </Button>
                    <button type="button" onclick={() => (picking = undefined)} class="self-start text-muted-foreground text-sm underline-offset-4 hover:text-foreground hover:underline max-md:min-h-11">
                      {t("session.pluginsDialog.cancel")}
                    </button>
                  </div>
                {:else}
                  <div class="mt-1 flex flex-col gap-1.5" data-testid="plugin-scopes">
                    <p class="rounded-md bg-warning/10 px-3 py-2 text-xs leading-4">{(loc.locale, trustWarning())}</p>
                    {#each INSTALL_SCOPES as s (s.scope)}
                      <button
                        type="button"
                        onclick={() => void install(p, s.scope)}
                        class="flex min-h-11 flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left outline-none ring-1 ring-border hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span class="font-medium text-[13px]">{s.label}</span>
                        <span class="text-muted-foreground text-xs">{s.description}</span>
                      </button>
                    {/each}
                    <button type="button" onclick={() => (picking = undefined)} class="self-start text-muted-foreground text-sm underline-offset-4 hover:text-foreground hover:underline max-md:min-h-11">
                      {t("session.pluginsDialog.cancel")}
                    </button>
                  </div>
                {/if}
              {/if}
            </div>
            {#if picking !== p.pluginId}
              <Button size="sm" class="shrink-0 max-md:h-11" disabled={working} onclick={() => (picking = p.pluginId)}>
                {t("session.pluginsDialog.install")}
              </Button>
            {/if}
          </li>
        {/each}
      </Section>
    {/if}
    {#if marketplacesSupported && search && !shown.length}{@render status(t("session.pluginsDialog.noMatch"))}{/if}
  {/if}
{/snippet}

{#snippet marketplacesTab()}
  {#if loading}
    {@render status(t("session.pluginsDialog.loadingMarketplaces"))}
  {:else if loadError}
    <Banner kind="error">{t("session.pluginsDialog.marketplacesFailed", { error: loadError })}</Banner>
  {:else}
    {#if error}<Banner kind="error">{error}</Banner>{/if}
    <div class="flex gap-2">
      <input
        type="text"
        bind:value={source}
        onkeydown={(e) => e.key === "Enter" && !isImeKey(e) && void addMarketplace()}
        placeholder={t("session.pluginsDialog.sourcePlaceholder")}
        aria-label={t("session.pluginsDialog.sourcePlaceholder")}
        autocomplete="off"
        spellcheck={false}
        class="h-9 min-w-0 flex-1 rounded-md bg-secondary/60 px-3 text-sm outline-none placeholder:text-muted-foreground hover:bg-secondary focus-visible:bg-secondary max-md:h-11 max-md:text-base"
        data-testid="marketplace-source"
      />
      <Button class="h-9 max-md:h-11" disabled={!source.trim() || adding} onclick={() => void addMarketplace()}>
        {adding ? t("session.pluginsDialog.adding") : t("session.pluginsDialog.add")}
      </Button>
    </div>
    {#if !marketplaces.length}
      {@render status(t("session.pluginsDialog.noMarketplaces"))}
    {:else}
      <ul class="flex flex-col gap-px">
        {#each marketplaces as m (m.name)}
          {@const link = marketplaceLink(m)}
          <li class="flex min-h-11 flex-wrap items-center gap-3 rounded-md px-3 py-2 hover:bg-secondary/50" data-testid="marketplace-row">
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
              <span class="flex items-center gap-1 font-medium text-[13px]">
                {m.name}
                {#if m.official}<Official />{/if}
              </span>
              <span class="min-w-0 break-all text-muted-foreground text-xs">
                {#if link}
                  <a href={link} target="_blank" rel="noopener noreferrer" class="underline-offset-4 hover:text-foreground hover:underline">
                    {(loc.locale, marketplaceText(m))}
                  </a>
                {:else}
                  {(loc.locale, marketplaceText(m))}
                {/if}
              </span>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <IconButton label={t("session.pluginsDialog.refreshMarketplace")} onClick={() => void refreshMarketplace(m.name)}>
                <RefreshCwIcon />
              </IconButton>
              <IconButton label={removing === m.name ? t("session.pluginsDialog.removing") : t("session.pluginsDialog.removeMarketplace")} disabled={!!removing} onClick={() => (confirmRemove = m.name)}>
                <Trash2Icon />
              </IconButton>
            </div>
            <!-- Removing a marketplace uninstalls its plugins, so it asks first. -->
            {#if confirmRemove === m.name}
              <div class="flex w-full flex-wrap items-center gap-2" data-testid="marketplace-remove-confirm">
                <span class="text-sm">{t("session.pluginsDialog.removeConfirm", { name: m.name })}</span>
                <Button variant="destructive" class="max-md:h-11" {@attach focusOnMount} onclick={() => void removeMarketplace(m.name)}>
                  {t("session.pluginsDialog.remove")}
                </Button>
                <Button variant="secondary" class="max-md:h-11" onclick={() => (confirmRemove = undefined)}>
                  {t("session.pluginsDialog.cancel")}
                </Button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
{/snippet}

<ConfigDialog title={t("session.pluginsDialog.title")} {open} {onClose} busy={!!removing} testId="plugins-dialog">
  <div role="tablist" aria-label={t("session.pluginsDialog.title")} class="flex gap-1 border-b pb-2">
    {#each tabs as [id, label, count] (id)}
      <button
        type="button"
        role="tab"
        aria-selected={tab === id}
        onclick={() => (clear(), (tab = id))}
        class={cn(
          "flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:h-11",
          tab === id && "bg-secondary text-foreground",
        )}
        data-testid={`plugins-tab-${id}`}
      >
        {label}
        {#if count > 0}<span class="rounded bg-background px-1 font-medium text-[11px] text-muted-foreground ring-1 ring-border">{count}</span>{/if}
      </button>
    {/each}
  </div>
  <div role="tabpanel" class="flex flex-col gap-3">
    {#if tab === "plugins" || !marketplacesSupported}{@render pluginsTab()}{:else}{@render marketplacesTab()}{/if}
  </div>
  {#if failure && failureView}
    {@const f = failure}
    <SmallDialog title={failureView.title} message={failureView.message} close={failureView.close} closePrimary={!failureView.actions.length} onClose={() => (failure = undefined)} testId="plugins-update-failure">
      {#each failureView.actions as a, i (a.label)}
        <Button variant={i === 0 ? "default" : "secondary"} class="max-md:h-11" onclick={() => void onFailure(a.action, f)}>
          {a.label}
        </Button>
      {/each}
    </SmallDialog>
  {/if}
</ConfigDialog>
