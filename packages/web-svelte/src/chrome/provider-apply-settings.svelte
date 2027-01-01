<script lang="ts">
  // Provider apply (ADR-0049): pick a CLI provider profile file on this browser's machine, preview the Hub's redacted
  // field-level diff over the authenticated WebSocket, then apply it to the Hub's user-level CLI config. Nothing here
  // stores provider data or paths; the target path is resolved by the daemon.
  import type { ProviderApplyInput, ProviderApplyPreviewResult } from "@agent-deck/protocol";
  import type { Key } from "@web/i18n.ts";
  import type { Request } from "@web/client.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import { ProviderApplyCliStateController, type ProviderApplyCliState } from "./provider-apply-settings-state.svelte";

  let { request }: { request: <T>(msg: Request) => Promise<T> } = $props();

  const claudeInput = (state: ProviderApplyCliState): ProviderApplyInput | undefined => {
    const settings = state.files.primary.text;
    return settings === undefined ? undefined : { cli: "claude", settings };
  };
  const codexInput = (state: ProviderApplyCliState): ProviderApplyInput | undefined => {
    const config = state.files.primary.text;
    if (config === undefined) return undefined;
    const catalog = state.files.secondary.text;
    return { cli: "codex", config, ...(catalog !== undefined && { catalog }) };
  };
  const piInput = (state: ProviderApplyCliState): ProviderApplyInput | undefined => {
    const models = state.files.primary.text;
    if (models === undefined) return undefined;
    const settings = state.files.secondary.text;
    return { cli: "pi", models, ...(settings !== undefined && { settings }) };
  };

  const send = <T>(msg: Request): Promise<T> => request(msg);
  const claudeApply = new ProviderApplyCliStateController(send, claudeInput);
  const codexApply = new ProviderApplyCliStateController(send, codexInput);
  const piApply = new ProviderApplyCliStateController(send, piInput);

  const changeLabel = (change: ProviderApplyPreviewResult["diff"][number]["change"]): string =>
    change === "add" ? t("settings.provider.change.add") : change === "update" ? t("settings.provider.change.update") : t("settings.provider.change.remove");

  type ApplyTextKey = "settings.provider.applied" | "settings.provider.codex.applied" | "settings.provider.pi.applied";
  type FileInputProps = {
    inputId: string;
    filenameId: string;
    labelKey: Key;
    chooseKey: Key;
    accept: string;
    fileName: string | undefined;
    onPick: (event: Event) => void;
  };
</script>

{#snippet fileInput({ inputId, filenameId, labelKey, chooseKey, accept, fileName, onPick }: FileInputProps)}
  <label class="flex flex-col gap-1 text-sm">
    <span>{t(labelKey)}</span>
    <input
      type="file"
      {accept}
      class="max-w-full text-sm max-md:min-h-11"
      aria-label={t(chooseKey)}
      onchange={onPick}
      data-testid={inputId}
    />
  </label>
  {#if fileName}
    <p class="font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid={filenameId}>{fileName}</p>
  {/if}
{/snippet}

{#snippet status(prefix: string, state: ProviderApplyCliState)}
  {#if state.error}
    <p role="alert" class="text-destructive text-xs [overflow-wrap:anywhere]" data-testid={`settings-provider-${prefix}-error`}>{state.error}</p>
  {/if}
  {#if state.busy === "preview"}
    <p role="status" class="text-muted-foreground text-xs" data-testid={`settings-provider-${prefix}-busy`}>{t("settings.provider.previewing")}</p>
  {/if}
{/snippet}

{#snippet previewDetails(prefix: string, preview: ProviderApplyPreviewResult)}
  <div class="flex flex-col gap-2" data-testid={`settings-provider-${prefix}-preview`}>
    <div>
      <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.summary")}</h5>
      {#if preview.summary.items.length}
        <ul class="font-mono text-xs [overflow-wrap:anywhere]" data-testid={`settings-provider-${prefix}-summary`}>
          {#each preview.summary.items as item (item.key)}
            <li>
              {item.key}: {item.value}{#if item.secret} <span class="text-muted-foreground">({t("settings.provider.secret")})</span>{/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p class="text-muted-foreground text-xs" data-testid={`settings-provider-${prefix}-summary-empty`}>{t("settings.provider.summaryEmpty")}</p>
      {/if}
    </div>
    <div>
      <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.diff")}</h5>
      {#if preview.diff.length}
        <ul class="flex flex-col gap-1 text-xs" data-testid={`settings-provider-${prefix}-diff`}>
          {#each preview.diff as d (`${d.path}-${d.change}`)}
            <li class="border-t pt-1" data-change={d.change}>
              <span class="font-medium">{changeLabel(d.change)}</span>
              <span class="font-mono [overflow-wrap:anywhere]"> {d.path}</span>
              {#if d.before !== undefined}
                <span class="block font-mono text-muted-foreground [overflow-wrap:anywhere]">{t("settings.provider.before")}: {d.before}</span>
              {/if}
              {#if d.after !== undefined}
                <span class="block font-mono [overflow-wrap:anywhere]">{t("settings.provider.after")}: {d.after}</span>
              {/if}
              {#if d.secret}
                <span class="block text-muted-foreground">{t("settings.provider.secret")}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p class="text-muted-foreground text-xs" data-testid={`settings-provider-${prefix}-diff-empty`}>{t("settings.provider.diffEmpty")}</p>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet applyControls(prefix: string, state: ProviderApplyCliState, canApply: boolean, controller: ProviderApplyCliStateController, appliedKey: ApplyTextKey)}
  <div class="flex flex-wrap items-center gap-2">
    <button
      type="button"
      disabled={!canApply}
      aria-busy={state.busy === "apply"}
      onclick={() => controller.apply()}
      class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 max-md:h-11"
      data-testid={`settings-provider-${prefix}-apply`}
    >
      {state.busy === "apply" ? t("settings.provider.applying") : t("settings.provider.apply")}
    </button>
    {#if state.applied}
      <button
        type="button"
        onclick={() => controller.preview()}
        class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
        data-testid={`settings-provider-${prefix}-preview-again`}
      >
        {t("settings.provider.previewAgain")}
      </button>
    {/if}
  </div>
  {#if state.applied}
    <p role="status" class="text-muted-foreground text-xs" data-testid={`settings-provider-${prefix}-result`}>
      {state.applied.changed ? t(appliedKey) : t("settings.provider.appliedNoChange")}
    </p>
  {/if}
{/snippet}

<section aria-labelledby="settings-provider" class="flex flex-col" data-testid="settings-provider">
  <h3 id="settings-provider" class="pb-1 font-medium text-[13px] text-muted-foreground">{t("settings.provider.title")}</h3>
  <p class="pb-2 text-muted-foreground text-xs">{t("settings.provider.hint")}</p>

  <div class="flex flex-col gap-2 border-t py-2" data-testid="settings-provider-claude">
    <h4 class="font-medium text-sm">{t("settings.provider.claude.title")}</h4>
    <p class="text-muted-foreground text-xs">{t("settings.provider.claude.hint")}</p>
    {@render fileInput({
      inputId: "settings-provider-claude-file",
      filenameId: "settings-provider-claude-filename",
      labelKey: "settings.provider.claude.file",
      chooseKey: "settings.provider.claude.choose",
      accept: ".json,application/json",
      fileName: claudeApply.state.files.primary.name,
      onPick: (event) => claudeApply.pickFile("primary", event),
    })}
    {@render status("claude", claudeApply.state)}
    {#if claudeApply.state.preview}
      {@render previewDetails("claude", claudeApply.state.preview)}
    {/if}
    {@render applyControls("claude", claudeApply.state, claudeApply.canApply, claudeApply, "settings.provider.applied")}
  </div>

  <div class="flex flex-col gap-2 border-t py-2" data-testid="settings-provider-codex">
    <h4 class="font-medium text-sm">{t("settings.provider.codex.title")}</h4>
    <p class="text-muted-foreground text-xs">{t("settings.provider.codex.hint")}</p>
    {@render fileInput({
      inputId: "settings-provider-codex-config",
      filenameId: "settings-provider-codex-config-filename",
      labelKey: "settings.provider.codex.config",
      chooseKey: "settings.provider.codex.chooseConfig",
      accept: ".toml,text/plain",
      fileName: codexApply.state.files.primary.name,
      onPick: (event) => codexApply.pickFile("primary", event),
    })}
    {@render fileInput({
      inputId: "settings-provider-codex-catalog",
      filenameId: "settings-provider-codex-catalog-filename",
      labelKey: "settings.provider.codex.catalog",
      chooseKey: "settings.provider.codex.chooseCatalog",
      accept: ".json,application/json",
      fileName: codexApply.state.files.secondary.name,
      onPick: (event) => codexApply.pickFile("secondary", event),
    })}
    {@render status("codex", codexApply.state)}
    {#if codexApply.state.preview}
      {@render previewDetails("codex", codexApply.state.preview)}
    {/if}
    {@render applyControls("codex", codexApply.state, codexApply.canApply, codexApply, "settings.provider.codex.applied")}
  </div>

  <div class="flex flex-col gap-2 border-t py-2" data-testid="settings-provider-pi">
    <h4 class="font-medium text-sm">{t("settings.provider.pi.title")}</h4>
    <p class="text-muted-foreground text-xs">{t("settings.provider.pi.hint")}</p>
    {@render fileInput({
      inputId: "settings-provider-pi-models",
      filenameId: "settings-provider-pi-models-filename",
      labelKey: "settings.provider.pi.models",
      chooseKey: "settings.provider.pi.chooseModels",
      accept: ".json,application/json",
      fileName: piApply.state.files.primary.name,
      onPick: (event) => piApply.pickFile("primary", event),
    })}
    {@render fileInput({
      inputId: "settings-provider-pi-settings",
      filenameId: "settings-provider-pi-settings-filename",
      labelKey: "settings.provider.pi.settings",
      chooseKey: "settings.provider.pi.chooseSettings",
      accept: ".json,application/json",
      fileName: piApply.state.files.secondary.name,
      onPick: (event) => piApply.pickFile("secondary", event),
    })}
    {@render status("pi", piApply.state)}
    {#if piApply.state.preview}
      {@render previewDetails("pi", piApply.state.preview)}
    {/if}
    {@render applyControls("pi", piApply.state, piApply.canApply, piApply, "settings.provider.pi.applied")}
  </div>
</section>
