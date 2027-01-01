<script lang="ts">
  // Provider apply (ADR-0049): pick a CLI provider profile file on this browser's machine, preview the Hub's redacted
  // field-level diff over the authenticated WebSocket, then apply it to the Hub's user-level CLI config. Nothing here
  // stores provider data or paths; the target path is resolved by the daemon.
  import type { ProviderApplyInput, ProviderApplyPreviewResult } from "@agent-deck/protocol";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import type { Request } from "@web/client.ts";
  import { cn } from "@web/lib/utils";
  import { Badge } from "@/components/ui/badge";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";
  import ProviderFilePicker from "./provider-file-picker.svelte";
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
  const changeTone = (change: ProviderApplyPreviewResult["diff"][number]["change"]): string =>
    change === "add"
      ? "border-success/30 bg-success/10 text-success"
      : change === "update"
        ? "border-warning/30 bg-warning/10 text-warning"
        : "border-destructive/30 bg-destructive/10 text-destructive";

  type ApplyTextKey = "settings.provider.applied" | "settings.provider.codex.applied" | "settings.provider.pi.applied";
  type StatusProps = { prefix: string; state: ProviderApplyCliState };
</script>

{#snippet status({ prefix, state }: StatusProps)}
  {#if state.error}
    <p role="alert" class="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive text-xs [overflow-wrap:anywhere]" data-testid={`settings-provider-${prefix}-error`}>{state.error}</p>
  {/if}
  {#if state.busy === "preview"}
    <p role="status" class="flex items-center gap-1.5 text-muted-foreground text-xs" data-testid={`settings-provider-${prefix}-busy`}>
      <LoaderCircleIcon class="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      {t("settings.provider.previewing")}
    </p>
  {/if}
{/snippet}

{#snippet previewDetails(prefix: string, preview: ProviderApplyPreviewResult)}
  <div class="flex flex-col gap-3 rounded-md border bg-muted/30 p-3" data-testid={`settings-provider-${prefix}-preview`}>
    <div class="flex flex-col gap-1.5">
      <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.summary")}</h5>
      {#if preview.summary.items.length}
        <dl class="flex flex-col gap-1 font-mono text-xs" data-testid={`settings-provider-${prefix}-summary`}>
          {#each preview.summary.items as item (item.key)}
            <div class="flex min-w-0 flex-wrap gap-x-1.5">
              <dt class="shrink-0 text-muted-foreground">{item.key}:</dt>
              <dd class="min-w-0 [overflow-wrap:anywhere]">
                {item.value}{#if item.secret} <span class="text-muted-foreground">({t("settings.provider.secret")})</span>{/if}
              </dd>
            </div>
          {/each}
        </dl>
      {:else}
        <p class="text-muted-foreground text-xs" data-testid={`settings-provider-${prefix}-summary-empty`}>{t("settings.provider.summaryEmpty")}</p>
      {/if}
    </div>
    <div class="flex flex-col gap-1.5">
      <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.diff")}</h5>
      {#if preview.diff.length}
        <ul class="flex flex-col gap-1.5 text-xs" data-testid={`settings-provider-${prefix}-diff`}>
          {#each preview.diff as d (`${d.path}-${d.change}`)}
            <li class="rounded-md border bg-background px-2.5 py-2" data-change={d.change}>
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" class={cn("h-4 px-1.5 text-[10px]", changeTone(d.change))}>{changeLabel(d.change)}</Badge>
                <span class="min-w-0 font-mono [overflow-wrap:anywhere]">{d.path}</span>
              </div>
              {#if d.before !== undefined || d.after !== undefined}
                <div class="mt-1.5 flex flex-col gap-1 font-mono text-xs">
                  {#if d.before !== undefined}
                    <div class="flex gap-1.5">
                      <span class="w-10 shrink-0 text-muted-foreground">{t("settings.provider.before")}</span>
                      <span class="min-w-0 text-muted-foreground line-through decoration-destructive/40 [overflow-wrap:anywhere]">{d.before}</span>
                    </div>
                  {/if}
                  {#if d.after !== undefined}
                    <div class="flex gap-1.5">
                      <span class="w-10 shrink-0 text-muted-foreground">{t("settings.provider.after")}</span>
                      <span class="min-w-0 [overflow-wrap:anywhere]">{d.after}</span>
                    </div>
                  {/if}
                </div>
              {/if}
              {#if d.secret}<p class="mt-1 text-muted-foreground text-xs">{t("settings.provider.secret")}</p>{/if}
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
    <Button
      type="button"
      disabled={!canApply}
      aria-busy={state.busy === "apply"}
      onclick={() => controller.apply()}
      class="cursor-pointer max-md:h-11"
      data-testid={`settings-provider-${prefix}-apply`}
    >
      {#if state.busy === "apply"}<LoaderCircleIcon class="animate-spin motion-reduce:animate-none" aria-hidden="true" />{/if}
      {state.busy === "apply" ? t("settings.provider.applying") : t("settings.provider.apply")}
    </Button>
    {#if state.applied}
      <Button
        variant="outline"
        type="button"
        onclick={() => controller.preview()}
        class="cursor-pointer max-md:h-11"
        data-testid={`settings-provider-${prefix}-preview-again`}
      >
        {t("settings.provider.previewAgain")}
      </Button>
    {/if}
  </div>
  {#if state.applied}
    <p
      role="status"
      class={cn("text-xs", state.applied.changed ? "text-success" : "text-muted-foreground")}
      data-testid={`settings-provider-${prefix}-result`}
    >
      {state.applied.changed ? t(appliedKey) : t("settings.provider.appliedNoChange")}
    </p>
  {/if}
{/snippet}

<section aria-labelledby="settings-provider" class="flex flex-col gap-3" data-testid="settings-provider">
  <div class="flex flex-col gap-1">
    <h3 id="settings-provider" class="font-medium text-[13px] text-muted-foreground">{t("settings.provider.title")}</h3>
    <p class="text-muted-foreground text-xs">{t("settings.provider.hint")}</p>
  </div>

  <section aria-labelledby="settings-provider-claude-title" class="flex flex-col rounded-lg border" data-testid="settings-provider-claude">
    <header class="flex flex-col gap-0.5 px-4 pt-3 pb-2">
      <h4 id="settings-provider-claude-title" class="font-medium text-sm">{t("settings.provider.claude.title")}</h4>
      <p class="text-muted-foreground text-xs">{t("settings.provider.claude.hint")}</p>
    </header>
    <div class="flex flex-col gap-3 border-t px-4 py-3">
      <ProviderFilePicker
        inputId="settings-provider-claude-file"
        filenameId="settings-provider-claude-filename"
        label={t("settings.provider.claude.file")}
        hint={t("settings.provider.claude.fileHint")}
        chooseLabel={t("settings.provider.claude.choose")}
        accept=".json,application/json"
        fileName={claudeApply.state.files.primary.name}
        onPick={(event) => void claudeApply.pickFile("primary", event)}
        onDropFile={(file) => void claudeApply.pick("primary", file)}
        onClear={() => void claudeApply.clear("primary")}
      />
      {@render status({ prefix: "claude", state: claudeApply.state })}
      {#if claudeApply.state.preview}
        {@render previewDetails("claude", claudeApply.state.preview)}
      {/if}
    </div>
    <div class="flex flex-col gap-2 border-t px-4 py-3">
      {@render applyControls("claude", claudeApply.state, claudeApply.canApply, claudeApply, "settings.provider.applied")}
    </div>
  </section>

  <section aria-labelledby="settings-provider-codex-title" class="flex flex-col rounded-lg border" data-testid="settings-provider-codex">
    <header class="flex flex-col gap-0.5 px-4 pt-3 pb-2">
      <h4 id="settings-provider-codex-title" class="font-medium text-sm">{t("settings.provider.codex.title")}</h4>
      <p class="text-muted-foreground text-xs">{t("settings.provider.codex.hint")}</p>
    </header>
    <div class="flex flex-col gap-3 border-t px-4 py-3">
      <ProviderFilePicker
        inputId="settings-provider-codex-config"
        filenameId="settings-provider-codex-config-filename"
        label={t("settings.provider.codex.config")}
        hint={t("settings.provider.codex.configHint")}
        chooseLabel={t("settings.provider.codex.chooseConfig")}
        accept=".toml,text/plain"
        fileName={codexApply.state.files.primary.name}
        onPick={(event) => void codexApply.pickFile("primary", event)}
        onDropFile={(file) => void codexApply.pick("primary", file)}
        onClear={() => void codexApply.clear("primary")}
      />
      <ProviderFilePicker
        inputId="settings-provider-codex-catalog"
        filenameId="settings-provider-codex-catalog-filename"
        label={t("settings.provider.codex.catalog")}
        hint={t("settings.provider.codex.catalogHint")}
        chooseLabel={t("settings.provider.codex.chooseCatalog")}
        accept=".json,application/json"
        fileName={codexApply.state.files.secondary.name}
        optional
        onPick={(event) => void codexApply.pickFile("secondary", event)}
        onDropFile={(file) => void codexApply.pick("secondary", file)}
        onClear={() => void codexApply.clear("secondary")}
      />
      {@render status({ prefix: "codex", state: codexApply.state })}
      {#if codexApply.state.preview}
        {@render previewDetails("codex", codexApply.state.preview)}
      {/if}
    </div>
    <div class="flex flex-col gap-2 border-t px-4 py-3">
      {@render applyControls("codex", codexApply.state, codexApply.canApply, codexApply, "settings.provider.codex.applied")}
    </div>
  </section>

  <section aria-labelledby="settings-provider-pi-title" class="flex flex-col rounded-lg border" data-testid="settings-provider-pi">
    <header class="flex flex-col gap-0.5 px-4 pt-3 pb-2">
      <h4 id="settings-provider-pi-title" class="font-medium text-sm">{t("settings.provider.pi.title")}</h4>
      <p class="text-muted-foreground text-xs">{t("settings.provider.pi.hint")}</p>
    </header>
    <div class="flex flex-col gap-3 border-t px-4 py-3">
      <ProviderFilePicker
        inputId="settings-provider-pi-models"
        filenameId="settings-provider-pi-models-filename"
        label={t("settings.provider.pi.models")}
        hint={t("settings.provider.pi.modelsHint")}
        chooseLabel={t("settings.provider.pi.chooseModels")}
        accept=".json,application/json"
        fileName={piApply.state.files.primary.name}
        onPick={(event) => void piApply.pickFile("primary", event)}
        onDropFile={(file) => void piApply.pick("primary", file)}
        onClear={() => void piApply.clear("primary")}
      />
      <ProviderFilePicker
        inputId="settings-provider-pi-settings"
        filenameId="settings-provider-pi-settings-filename"
        label={t("settings.provider.pi.settings")}
        hint={t("settings.provider.pi.settingsHint")}
        chooseLabel={t("settings.provider.pi.chooseSettings")}
        accept=".json,application/json"
        fileName={piApply.state.files.secondary.name}
        optional
        onPick={(event) => void piApply.pickFile("secondary", event)}
        onDropFile={(file) => void piApply.pick("secondary", file)}
        onClear={() => void piApply.clear("secondary")}
      />
      {@render status({ prefix: "pi", state: piApply.state })}
      {#if piApply.state.preview}
        {@render previewDetails("pi", piApply.state.preview)}
      {/if}
    </div>
    <div class="flex flex-col gap-2 border-t px-4 py-3">
      {@render applyControls("pi", piApply.state, piApply.canApply, piApply, "settings.provider.pi.applied")}
    </div>
  </section>
</section>
