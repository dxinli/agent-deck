<script lang="ts" module>
  /** Status polling: every 2 s while an OAuth flow waits (the extension's), every 5 s while a server is connecting. */
  export const AUTH_POLL_MS = 2000;
  export const PENDING_POLL_MS = 5000;
</script>

<script lang="ts">
  import { focusOnMount } from "@/lib/focus-on-mount";
  // "MCP servers" dialog (/mcp), behaves like the Claude Code VS Code extension's: list by config scope, detail with the actions the
  // status allows, OAuth with paste-back, tools, add form, remove. Logic and texts in mcp.ts.
  import { untrack } from "svelte";
  import SearchIcon from "@lucide/svelte/icons/search";
  import type { ConfigScope, McpAddConfig, McpAuthResult, McpListResult, McpServerInfo } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import { isImeKey } from "@web/ime.ts";
  import { cn } from "@web/lib/utils";
  import {
    actionError,
    actionLabel,
    actionsFor,
    canRemove,
    errorLine,
    groupServers,
    resultText,
    safeAuthUrl,
    scopeLabel,
    type McpAction,
  } from "@web/mcp.ts";
  import Banner from "@/components/app/config-dialog-banner.svelte";
  import ConfigDialog from "@/components/app/config-dialog.svelte";
  import { Button } from "@/components/ui/button";
  import { locale as localeRune, t } from "@/lib/runes/i18n.svelte";
  import AddServer from "./mcp-dialog-add-server.svelte";
  import Remove from "./mcp-dialog-remove.svelte";
  import StatusBadge from "./mcp-dialog-status-badge.svelte";

  const loc = localeRune(); // the @web/mcp.ts helpers read the language without a rune: the template re-runs them on a change
  const DOCS = "https://code.claude.com/docs/en/mcp";

  type Busy = { server: string; action: McpAction | "remove" };

  /**
   * `cwd`: the project (session cwd or the new-session tab's project). `server`: opens that server's detail. `changed`: bumped
   * on `config.changed` for `cwd`.
   */
  type Props = {
    open: boolean;
    cwd: string;
    server?: string;
    changed?: number;
    request: <T>(msg: Request) => Promise<T>;
    onClose: () => void;
  };
  let { open, cwd, server: initialServer, changed = 0, request, onClose }: Props = $props();

  let servers = $state.raw<McpServerInfo[]>([]);
  let loading = $state(true);
  let retrying = $state(false);
  let loadError = $state<string>();
  let selected = $state<string | undefined>(untrack(() => initialServer));
  let busy = $state<Busy>();
  let error = $state<string>();
  let success = $state<string>();
  let showTools = $state(false);
  // OAuth flow waiting for the browser: the server and its sign-in page.
  let waiting = $state<string>();
  let authUrl = $state<string>();
  let callbackUrl = $state("");
  let adding = $state(false);
  let formBusy = $state(false);
  let filter = $state("");
  // Set when the CLI writes MCP config only in one scope: the add form replaces the scope picker with a note.
  let fixedScope = $state<ConfigScope>();
  // CLI scope metadata (Pi: only user and project, with a project-trust note); absent: Claude's default scopes.
  let scopes = $state<McpListResult["scopes"]>();
  let scopeNotes = $state<McpListResult["scopeNotes"]>();

  // The server whose sign-in the daemon is preparing or holding (authenticate still starting, or waiting for callback).
  const pendingAuth = $derived(waiting ?? (busy?.action === "authenticate" ? busy.server : undefined));
  // Last server cancelled from this dialog: the effect cleanup must not send a duplicate cancel for it.
  let cancelledAuth = $state<string>();

  // A slower older answer must not replace a newer one.
  let sent = 0;
  let shown = 0;
  async function load() {
    const n = ++sent;
    try {
      const r = await request<McpListResult>({ type: "mcp.list", cwd });
      if (n < shown) return;
      shown = n;
      loadError = undefined;
      servers = r.servers;
      fixedScope = r.fixedScope;
      scopes = r.scopes;
      scopeNotes = r.scopeNotes;
      const w = r.servers.find((s) => s.name === waiting);
      if (w?.status === "connected") ((waiting = undefined), (authUrl = undefined), (callbackUrl = ""));
    } catch (e) {
      if (n < shown) return;
      shown = n;
      loadError = (e as Error).message || t("session.mcp.loadFailed");
    } finally {
      if (n === shown) (loading = false), (retrying = false);
    }
  }

  $effect(() => {
    if (!open) return;
    const flowCwd = cwd;
    void [cwd];
    untrack(() => {
      servers = [];
      loading = true;
      selected = initialServer;
      busy = undefined;
      error = undefined;
      success = undefined;
      showTools = false;
      waiting = undefined;
      authUrl = undefined;
      callbackUrl = "";
      cancelledAuth = undefined;
      adding = false;
      filter = "";
      fixedScope = undefined;
      scopes = undefined;
      scopeNotes = undefined;
      void load();
    });
    return () => {
      const n = untrack(() => pendingAuth);
      if (!n || untrack(() => cancelledAuth) === n) return;
      untrack(() => {
        if (waiting === n) ((waiting = undefined), (authUrl = undefined), (callbackUrl = ""));
        cancelledAuth = n;
      });
      void Promise.resolve(request({ type: "mcp.cancelAuth", cwd: flowCwd, name: n })).catch(() => {});
    };
  });
  $effect(() => {
    const s = initialServer;
    untrack(() => {
      if (!open || selected === s) return;
      if (pendingAuth && pendingAuth !== s) cancelAuth(pendingAuth);
      selected = s;
    });
  });
  // The folder was reloaded (config.changed): refresh the list.
  $effect(() => {
    const c = changed;
    untrack(() => {
      if (!open || !c) return;
      void load();
    });
  });
  const pending = $derived(servers.some((s) => s.status === "pending"));
  $effect(() => {
    if (!open || (!waiting && !pending)) return;
    const timer = setInterval(load, waiting ? AUTH_POLL_MS : PENDING_POLL_MS);
    return () => clearInterval(timer);
  });
  // The shown server left the list (removed elsewhere, disabled by a plugin change): back to the list.
  $effect(() => {
    if (!loading && selected && servers.length && !servers.some((s) => s.name === selected)) {
      if (waiting === selected) cancelAuth(waiting);
      selected = undefined;
      waiting = undefined;
    }
  });
  // A waiting sign-in's server was removed or its dialog list reloaded without it: end that flow.
  $effect(() => {
    if (!loading && waiting && !servers.some((s) => s.name === waiting)) cancelAuth(waiting);
  });

  const clear = () => ((error = undefined), (success = undefined));
  /** Tells the daemon to end a waiting/starting sign-in flow; best effort, the dialog's own state is cleared here. */
  const cancelAuth = (name: string) => {
    if (waiting === name) ((waiting = undefined), (authUrl = undefined), (callbackUrl = ""));
    cancelledAuth = name;
    void Promise.resolve(request({ type: "mcp.cancelAuth", cwd, name })).catch(() => {});
  };
  /** Opens a server's detail, or the list (which ends a waiting OAuth block, as the extension's Back does). */
  const show = (name?: string) => {
    if (pendingAuth && pendingAuth !== name) cancelAuth(pendingAuth);
    clear();
    selected = name;
    showTools = false;
    if (!name) waiting = undefined;
  };
  /** Runs an action with its busy label, then the success text or the error, then refreshes the list. */
  const act = async (server: string, action: Busy["action"], run: () => Promise<unknown>, ok: string, after?: () => void) => {
    clear();
    busy = { server, action };
    try {
      await run();
      success = ok;
      after?.();
    } catch (e) {
      // The failure text of the action, with the CLI's reason when it gives one.
      const reason = (e as Error).message;
      error = reason ? `${actionError(action)}: ${reason}` : actionError(action);
    } finally {
      busy = undefined;
      await load();
    }
  };
  /** Back to the whole list after Disable or Remove (a filter would show only part of it). */
  const toList = () => {
    if (pendingAuth) cancelAuth(pendingAuth);
    selected = undefined;
    waiting = undefined;
    filter = "";
  };
  // Only a CLI with scope metadata gets the scope field on requests; Claude/Codex and older daemons keep the old shape.
  const scopeOf = (name: string) => {
    const scope = scopes ? servers.find((s) => s.name === name)?.scope : undefined;
    return scope === "local" || scope === "user" || scope === "project" ? scope : undefined;
  };
  const named = (type: "mcp.reconnect" | "mcp.clearAuth", name: string) => {
    if (type === "mcp.clearAuth") {
      const scope = scopeOf(name);
      return request({ type: "mcp.clearAuth", cwd, name, ...(scope && { scope }) });
    }
    return request({ type: "mcp.reconnect", cwd, name });
  };
  const toggle = (name: string, enabled: boolean) => {
    const scope = scopeOf(name);
    return request({ type: "mcp.toggle", cwd, name, enabled, ...(scope && { scope }) });
  };
  const run: Record<McpAction, (name: string) => unknown> = {
    reconnect: (n) => act(n, "reconnect", () => named("mcp.reconnect", n), resultText.reconnect(n)),
    clearAuth: (n) => act(n, "clearAuth", () => named("mcp.clearAuth", n), resultText.clearAuth(n)),
    disable: (n) => act(n, "disable", () => toggle(n, false), resultText.disable(n), toList),
    enable: (n) => act(n, "enable", () => toggle(n, true), resultText.enable(n)),
    authenticate: (n) => authenticate(n),
  };
  const checkConnection = (n: string) => {
    if (pendingAuth === n) cancelAuth(n);
    return run.reconnect(n);
  };

  async function authenticate(name: string) {
    clear();
    cancelledAuth = undefined;
    busy = { server: name, action: "authenticate" };
    // Opened now, in the click: a tab opened after the reply would be blocked as a popup.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    try {
      const scope = scopeOf(name);
      const r = await request<McpAuthResult>({ type: "mcp.authenticate", cwd, name, ...(scope && { scope }) });
      if (r.authUrl && !safeAuthUrl(r.authUrl)) throw new Error(t("session.mcpDialog.signInNotOpened", { url: r.authUrl }));
      if (r.authUrl && tab) tab.location.href = r.authUrl;
      else tab?.close();
      if (r.requiresUserAction) {
        waiting = name;
        authUrl = r.authUrl;
        callbackUrl = "";
      } else {
        success = resultText.authenticate();
        await load();
      }
    } catch (e) {
      tab?.close();
      if (cancelledAuth !== name) error = (e as Error).message || actionError("authenticate");
    } finally {
      busy = undefined;
    }
  }
  async function submitCallback(name: string) {
    const url = callbackUrl.trim();
    if (!url) return;
    try {
      await request({ type: "mcp.oauthCallback", cwd, name, callbackUrl: url });
      callbackUrl = "";
      if (waiting === name) ((waiting = undefined), (authUrl = undefined));
      void run.reconnect(name);
    } catch (e) {
      error = (e as Error).message || actionError("callback");
    }
  }
  const remove = (name: string, scope: ConfigScope) => {
    if (pendingAuth === name) cancelAuth(name);
    return act(name, "remove", () => request({ type: "mcp.remove", cwd, name, scope }), resultText.remove(name, scope), toList);
  };
  const add = async (name: string, scope: ConfigScope, config: McpAddConfig) => {
    await request({ type: "mcp.add", cwd, name, scope, config });
    success = resultText.add(name, scope);
    adding = false;
    filter = "";
    void load();
  };

  const closeDialog = () => {
    if (pendingAuth) cancelAuth(pendingAuth);
    onClose();
  };

  const current = $derived(servers.find((s) => s.name === selected));
  const groups = $derived(groupServers(servers, filter));
  const empty = $derived(!servers.length && !loadError);
</script>

{#snippet banners()}
  {#if success}<Banner kind="success">{success}</Banner>{/if}
  {#if error}<Banner kind="error">{error}</Banner>{/if}
{/snippet}

{#snippet addButton()}
  <Button variant="secondary" class="self-start max-md:h-11" onclick={() => (clear(), (adding = true))} data-testid="mcp-add">
    {t("session.mcpDialog.addServer")}
  </Button>
{/snippet}

{#snippet footer()}
  <a href={DOCS} target="_blank" rel="noopener noreferrer" class="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center">
    {t("session.mcpDialog.learnMore")}
  </a>
{/snippet}

<ConfigDialog title={t("session.mcpDialog.title")} {open} onClose={closeDialog} busy={formBusy || busy?.action === "remove"} testId="mcp-dialog" {footer}>
  {#if loading}<p class="text-muted-foreground text-sm">{t("session.mcpDialog.loading")}</p>{/if}
  {#if retrying && !adding}<p class="text-muted-foreground text-sm">{t("session.mcpDialog.retrying")}</p>{/if}
  {#if !loading && !retrying && !adding && empty}
    <div class="flex flex-col items-start gap-3 py-2">
      {@render banners()}
      <p class="text-muted-foreground text-sm">{t("session.mcpDialog.empty")}</p>
      {@render addButton()}
    </div>
  {/if}
  {#if loadError && !adding}
    <Banner kind="error">
      {t("session.mcpDialog.loadFailed", { error: loadError })}
      <br />
      <button
        type="button"
        class="underline underline-offset-4"
        onclick={() => {
          retrying = true;
          void load();
        }}
      >
        {t("session.mcpDialog.retry")}
      </button>
    </Banner>
  {/if}
  {#if loadError && !adding && !current && !servers.length}{@render addButton()}{/if}
  {#if !loading && !adding && servers.length > 0 && !current}
    {@render banners()}
    <label class="relative flex items-center">
      <SearchIcon class="pointer-events-none absolute left-3 size-4 text-faint" aria-hidden="true" />
      <input
        {@attach focusOnMount}
        type="text"
        bind:value={filter}
        placeholder={t("session.mcpDialog.filter")}
        aria-label={t("session.mcpDialog.filter")}
        autocomplete="off"
        spellcheck={false}
        class="h-9 w-full rounded-md bg-secondary/60 pr-3 pl-9 text-sm outline-none placeholder:text-muted-foreground hover:bg-secondary focus-visible:bg-secondary max-md:h-11 max-md:text-base"
        data-testid="mcp-filter"
      />
    </label>
    {#if !groups.length}<p class="py-6 text-center text-muted-foreground text-sm">{t("session.mcpDialog.noMatch")}</p>{/if}
    <div class="flex flex-col gap-4" data-testid="mcp-list">
      {#each groups as [scope, list] (scope)}
        {@const groupNote = scopeNotes?.[scope as ConfigScope]}
        <div class="flex flex-col gap-px">
          <p class="my-1.5 px-3 text-[13px] text-muted-foreground leading-4" data-testid="mcp-scope">
            {(loc.locale, scopeLabel(scope))} ({list.length})
          </p>
          {#if groupNote}<p class="mb-1.5 rounded-md bg-warning/10 px-3 py-2 text-sm" data-testid="mcp-scope-note">{groupNote}</p>{/if}
          {#each list as s (s.name)}
            <div
              role="button"
              tabindex={0}
              onclick={() => show(s.name)}
              onkeydown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                if (!e.repeat) show(s.name);
              }}
              class={cn(
                "flex h-9 cursor-pointer items-center gap-2 rounded-md px-3 text-[13px] outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring max-md:h-11",
                s.status === "disabled" && "opacity-60",
              )}
              data-testid="mcp-row"
            >
              <span class="min-w-0 truncate font-medium">{s.name}</span>
              <StatusBadge status={s.status} />
            </div>
          {/each}
        </div>
      {/each}
    </div>
    {@render addButton()}
  {/if}
  {#if !loading && adding}
    <AddServer onSubmit={add} onBack={() => (adding = false)} onBusy={(b) => (formBusy = b)} {fixedScope} {scopes} {scopeNotes} />
  {/if}
  {#if !loading && !adding && current}
    {@const cur = current}
    {@const detailNote = cur.scope ? (scopeNotes as Record<string, string | undefined> | undefined)?.[cur.scope] : undefined}
    <div class="flex flex-col items-start gap-3" data-testid="mcp-detail">
      <Button
        variant="ghost"
        size="sm"
        {@attach focusOnMount}
        class="-ml-2 text-muted-foreground max-md:h-11"
        onclick={() => show(undefined)}
        onkeydown={(e) => e.repeat && (e.key === "Enter" || e.key === " ") && e.preventDefault()}
      >
        {t("session.mcpDialog.back")}
      </Button>
      {@render banners()}
      {#if !error && cur.error}<Banner kind="error">{(loc.locale, errorLine(cur.error))}</Banner>{/if}
      <div class="flex min-w-0 max-w-full items-center gap-2">
        <h3 class="min-w-0 truncate font-medium text-[15px]">{cur.name}</h3>
        <StatusBadge status={cur.status} />
      </div>
      {#if detailNote}<p class="w-full rounded-md bg-warning/10 px-3 py-2 text-sm" data-testid="mcp-scope-note">{(loc.locale, detailNote)}</p>{/if}
      <div class="flex flex-wrap items-center gap-2">
        {#each actionsFor(cur, waiting === cur.name) as a (a)}
          <Button
            variant={a === "clearAuth" ? "destructive" : a === "authenticate" || a === "enable" ? "default" : "secondary"}
            class="max-md:h-11"
            disabled={a === "clearAuth" || a === "authenticate" ? !!busy : busy?.server === cur.name}
            onclick={() => run[a](cur.name)}
            data-testid={`mcp-${a}`}
          >
            {(loc.locale, actionLabel(a, busy?.server === cur.name && busy.action === a))}
          </Button>
        {/each}
        {#if canRemove(cur)}
          {#key cur.name}
            <Remove name={cur.name} scope={cur.scope} disabled={!!busy} removing={busy?.server === cur.name && busy.action === "remove"} onRemove={() => remove(cur.name, cur.scope)} />
          {/key}
        {/if}
      </div>
      {#if waiting === cur.name && cur.status !== "connected"}
        <div class="flex w-full flex-col gap-2 rounded-md bg-secondary/60 p-3 text-sm" data-testid="mcp-auth-wait">
          <div class="flex flex-wrap items-center gap-2">
            <span>{t("session.mcpDialog.waitingSignIn")}</span>
            <Button variant="secondary" size="sm" class="max-md:h-11" onclick={() => checkConnection(cur.name)}>
              {t("session.mcpDialog.checkConnection")}
            </Button>
          </div>
          <!-- The CLI's redirect listener is on the daemon machine: a phone's redirect fails, so its URL is pasted here. -->
          <strong class="font-medium">{t("session.mcpDialog.callbackHint")}</strong>
          <div class="flex gap-2">
            <input
              type="text"
              bind:value={callbackUrl}
              onkeydown={(e) => e.key === "Enter" && !isImeKey(e) && void submitCallback(cur.name)}
              placeholder={t("session.mcpDialog.callbackPlaceholder")}
              aria-label={t("session.mcpDialog.callbackLabel")}
              autocomplete="off"
              spellcheck={false}
              class="h-8 min-w-0 flex-1 rounded-md bg-background px-3 text-sm outline-none ring-1 ring-border placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:h-11 max-md:text-base"
              data-testid="mcp-callback"
            />
            <Button class="max-md:h-11" onclick={() => void submitCallback(cur.name)}>
              {t("session.mcpDialog.submit")}
            </Button>
          </div>
          {#if authUrl}
            <a href={authUrl} target="_blank" rel="noopener noreferrer" class="self-start text-muted-foreground underline underline-offset-4 hover:text-foreground max-md:inline-flex max-md:min-h-11 max-md:items-center">
              {t("session.mcpDialog.reopenAuth")}
            </a>
          {/if}
        </div>
      {/if}
      {#if cur.status === "connected" && !!cur.tools?.length}
        <button type="button" class="text-muted-foreground text-sm hover:text-foreground max-md:min-h-11" onclick={() => (showTools = !showTools)} aria-expanded={showTools} data-testid="mcp-tools-toggle">
          {showTools ? t("session.mcpDialog.hideTools") : t("session.mcpDialog.viewTools", { count: cur.tools.length })}
        </button>
      {/if}
      {#if showTools && cur.tools}
        <ul class="flex w-full flex-col gap-px" data-testid="mcp-tools">
          {#each cur.tools as tool (tool.name)}
            <li class="flex min-h-8 items-center gap-2 rounded-md px-3 text-[13px]">
              <span class="min-w-0 truncate font-mono">{tool.name}</span>
              {#if tool.readOnly}<span class="rounded px-1.5 py-0.5 text-muted-foreground text-xs ring-1 ring-border">{t("session.mcpDialog.readOnly")}</span>{/if}
              {#if tool.destructive}<span class="rounded px-1.5 py-0.5 text-destructive text-xs ring-1 ring-destructive/40">{t("session.mcpDialog.destructive")}</span>{/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</ConfigDialog>
