<script lang="ts">
  // Provider apply (ADR-0049): pick a CLI provider profile file on this browser's machine, preview the Hub's redacted
  // field-level diff over the authenticated WebSocket, then apply it to the Hub's user-level CLI config. Nothing here
  // stores provider data or paths; the target path is resolved by the daemon.
  import { MAX_PROVIDER_APPLY_BYTES, type ProviderApplyInput, type ProviderApplyPreviewResult, type ProviderApplyResult } from "@agent-deck/protocol";
  import type { Request, RequestError } from "@web/client.ts";
  import { t } from "@/lib/runes/i18n.svelte";

  type ClaudeInput = Extract<ProviderApplyInput, { cli: "claude" }>;
  type ClaudeState = {
    fileName?: string;
    input?: ClaudeInput;
    preview?: ProviderApplyPreviewResult;
    applied?: ProviderApplyResult;
    error?: string;
    busy?: "preview" | "apply";
  };
  type CodexInput = Extract<ProviderApplyInput, { cli: "codex" }>;
  type CodexState = {
    configFileName?: string;
    configText?: string;
    catalogFileName?: string;
    catalogText?: string;
    preview?: ProviderApplyPreviewResult;
    applied?: ProviderApplyResult;
    error?: string;
    busy?: "preview" | "apply";
  };
  type PiInput = Extract<ProviderApplyInput, { cli: "pi" }>;
  type PiState = {
    modelsFileName?: string;
    modelsText?: string;
    settingsFileName?: string;
    settingsText?: string;
    preview?: ProviderApplyPreviewResult;
    applied?: ProviderApplyResult;
    error?: string;
    busy?: "preview" | "apply";
  };
  let { request }: { request: <T>(msg: Request) => Promise<T> } = $props();

  let claude = $state<ClaudeState>({});
  let codex = $state<CodexState>({});
  let pi = $state<PiState>({});
  let seq = 0;
  let codexSeq = 0;
  let piSeq = 0;

  const errorText = (e: unknown): string => {
    const err = e as RequestError;
    if (err?.code === "too_large") return t("settings.provider.error.tooLarge");
    if (err?.code === "unknown_type") return t("settings.provider.error.unsupported");
    return err?.message || t("settings.provider.error.failed");
  };

  const changeLabel = (change: ProviderApplyPreviewResult["diff"][number]["change"]): string =>
    change === "add" ? t("settings.provider.change.add") : change === "update" ? t("settings.provider.change.update") : t("settings.provider.change.remove");

  async function previewClaude(input: ClaudeInput, fileName: string) {
    const my = ++seq;
    claude = { fileName, input, busy: "preview" };
    try {
      const preview = await request<ProviderApplyPreviewResult>({ type: "provider.preview", input });
      if (my !== seq) return;
      claude = { fileName, input, preview, busy: undefined };
    } catch (e) {
      if (my !== seq) return;
      claude = { fileName, input, error: errorText(e), busy: undefined };
    }
  }

  async function chooseClaude(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    // Clear the input so picking the same file again fires `change` (a fresh preview, also after Apply).
    el.value = "";
    if (!file) return;
    if (file.size > MAX_PROVIDER_APPLY_BYTES) {
      seq++;
      claude = { fileName: file.name, error: t("settings.provider.error.tooLarge") };
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      seq++;
      claude = { fileName: file.name, error: t("settings.provider.error.read") };
      return;
    }
    await previewClaude({ cli: "claude", settings: text }, file.name);
  }

  async function applyClaude() {
    const input = claude.input;
    if (!input || !claude.preview || claude.preview.diff.length === 0 || claude.busy || claude.applied) return;
    const my = ++seq;
    claude = { ...claude, busy: "apply", error: undefined };
    try {
      const applied = await request<ProviderApplyResult>({ type: "provider.apply", input });
      if (my !== seq) return;
      claude = { ...claude, applied, busy: undefined };
    } catch (e) {
      if (my !== seq) return;
      claude = { ...claude, error: errorText(e), busy: undefined };
    }
  }

  const canApply = $derived(!!claude.preview && claude.preview.diff.length > 0 && !claude.busy && !claude.applied);

  const codexInputOf = (state: CodexState): CodexInput | undefined => {
    if (state.configText === undefined) return undefined;
    return { cli: "codex", config: state.configText, ...(state.catalogText !== undefined && { catalog: state.catalogText }) };
  };

  async function previewCodex() {
    const input = codexInputOf(codex);
    if (!input) return;
    const my = ++codexSeq;
    codex = { ...codex, preview: undefined, applied: undefined, error: undefined, busy: "preview" };
    try {
      const preview = await request<ProviderApplyPreviewResult>({ type: "provider.preview", input });
      if (my !== codexSeq) return;
      codex = { ...codex, preview, busy: undefined };
    } catch (e) {
      if (my !== codexSeq) return;
      codex = { ...codex, preview: undefined, error: errorText(e), busy: undefined };
    }
  }

  async function chooseCodexConfig(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    el.value = "";
    if (!file) return;
    const my = ++codexSeq;
    if (file.size > MAX_PROVIDER_APPLY_BYTES) {
      codex = { ...codex, configFileName: file.name, configText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.tooLarge"), busy: undefined };
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (my !== codexSeq) return;
      codex = { ...codex, configFileName: file.name, configText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.read"), busy: undefined };
      return;
    }
    if (my !== codexSeq) return;
    codex = { ...codex, configFileName: file.name, configText: text, preview: undefined, applied: undefined, error: undefined, busy: undefined };
    await previewCodex();
  }

  async function chooseCodexCatalog(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    el.value = "";
    if (!file) return;
    const my = ++codexSeq;
    if (file.size > MAX_PROVIDER_APPLY_BYTES) {
      codex = { ...codex, catalogFileName: file.name, catalogText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.tooLarge"), busy: undefined };
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (my !== codexSeq) return;
      codex = { ...codex, catalogFileName: file.name, catalogText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.read"), busy: undefined };
      return;
    }
    if (my !== codexSeq) return;
    codex = { ...codex, catalogFileName: file.name, catalogText: text, preview: undefined, applied: undefined, error: undefined, busy: undefined };
    if (codex.configText !== undefined) await previewCodex();
  }

  async function applyCodex() {
    const input = codexInputOf(codex);
    if (!input || !codex.preview || codex.preview.diff.length === 0 || codex.busy || codex.applied) return;
    const my = ++codexSeq;
    codex = { ...codex, busy: "apply", error: undefined };
    try {
      const applied = await request<ProviderApplyResult>({ type: "provider.apply", input });
      if (my !== codexSeq) return;
      codex = { ...codex, applied, busy: undefined };
    } catch (e) {
      if (my !== codexSeq) return;
      codex = { ...codex, error: errorText(e), busy: undefined };
    }
  }

  const canApplyCodex = $derived(
    !!codex.preview && codex.preview.diff.length > 0 && !codex.busy && !codex.applied && codex.configText !== undefined,
  );

  const piInputOf = (state: PiState): PiInput | undefined => {
    if (state.modelsText === undefined) return undefined;
    return { cli: "pi", models: state.modelsText, ...(state.settingsText !== undefined && { settings: state.settingsText }) };
  };

  async function previewPi() {
    const input = piInputOf(pi);
    if (!input) return;
    const my = ++piSeq;
    pi = { ...pi, preview: undefined, applied: undefined, error: undefined, busy: "preview" };
    try {
      const preview = await request<ProviderApplyPreviewResult>({ type: "provider.preview", input });
      if (my !== piSeq) return;
      pi = { ...pi, preview, busy: undefined };
    } catch (e) {
      if (my !== piSeq) return;
      pi = { ...pi, preview: undefined, error: errorText(e), busy: undefined };
    }
  }

  async function choosePiModels(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    el.value = "";
    if (!file) return;
    const my = ++piSeq;
    if (file.size > MAX_PROVIDER_APPLY_BYTES) {
      pi = { ...pi, modelsFileName: file.name, modelsText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.tooLarge"), busy: undefined };
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (my !== piSeq) return;
      pi = { ...pi, modelsFileName: file.name, modelsText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.read"), busy: undefined };
      return;
    }
    if (my !== piSeq) return;
    pi = { ...pi, modelsFileName: file.name, modelsText: text, preview: undefined, applied: undefined, error: undefined, busy: undefined };
    await previewPi();
  }

  async function choosePiSettings(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    const file = el.files?.[0];
    el.value = "";
    if (!file) return;
    const my = ++piSeq;
    if (file.size > MAX_PROVIDER_APPLY_BYTES) {
      pi = { ...pi, settingsFileName: file.name, settingsText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.tooLarge"), busy: undefined };
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (my !== piSeq) return;
      pi = { ...pi, settingsFileName: file.name, settingsText: undefined, preview: undefined, applied: undefined, error: t("settings.provider.error.read"), busy: undefined };
      return;
    }
    if (my !== piSeq) return;
    pi = { ...pi, settingsFileName: file.name, settingsText: text, preview: undefined, applied: undefined, error: undefined, busy: undefined };
    if (pi.modelsText !== undefined) await previewPi();
  }

  async function applyPi() {
    const input = piInputOf(pi);
    if (!input || !pi.preview || pi.preview.diff.length === 0 || pi.busy || pi.applied) return;
    const my = ++piSeq;
    pi = { ...pi, busy: "apply", error: undefined };
    try {
      const applied = await request<ProviderApplyResult>({ type: "provider.apply", input });
      if (my !== piSeq) return;
      pi = { ...pi, applied, busy: undefined };
    } catch (e) {
      if (my !== piSeq) return;
      pi = { ...pi, error: errorText(e), busy: undefined };
    }
  }

  const canApplyPi = $derived(
    !!pi.preview && pi.preview.diff.length > 0 && !pi.busy && !pi.applied && pi.modelsText !== undefined,
  );
</script>

<section aria-labelledby="settings-provider" class="flex flex-col" data-testid="settings-provider">
  <h3 id="settings-provider" class="pb-1 font-medium text-[13px] text-muted-foreground">{t("settings.provider.title")}</h3>
  <p class="pb-2 text-muted-foreground text-xs">{t("settings.provider.hint")}</p>

  <div class="flex flex-col gap-2 border-t py-2" data-testid="settings-provider-claude">
    <h4 class="font-medium text-sm">{t("settings.provider.claude.title")}</h4>
    <p class="text-muted-foreground text-xs">{t("settings.provider.claude.hint")}</p>
    <label class="flex flex-col gap-1 text-sm">
      <span>{t("settings.provider.claude.file")}</span>
      <input
        type="file"
        accept=".json,application/json"
        class="max-w-full text-sm max-md:min-h-11"
        aria-label={t("settings.provider.claude.choose")}
        onchange={chooseClaude}
        data-testid="settings-provider-claude-file"
      />
    </label>
    {#if claude.fileName}
      <p class="font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-claude-filename">{claude.fileName}</p>
    {/if}
    {#if claude.error}
      <p role="alert" class="text-destructive text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-claude-error">{claude.error}</p>
    {/if}
    {#if claude.busy === "preview"}
      <p role="status" class="text-muted-foreground text-xs" data-testid="settings-provider-claude-busy">{t("settings.provider.previewing")}</p>
    {/if}

    {#if claude.preview}
      <div class="flex flex-col gap-2" data-testid="settings-provider-claude-preview">
        <div>
          <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.summary")}</h5>
          {#if claude.preview.summary.items.length}
            <ul class="font-mono text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-claude-summary">
              {#each claude.preview.summary.items as item (item.key)}
                <li>
                  {item.key}: {item.value}{#if item.secret} <span class="text-muted-foreground">({t("settings.provider.secret")})</span>{/if}
                </li>
              {/each}
            </ul>
          {:else}
            <p class="text-muted-foreground text-xs" data-testid="settings-provider-claude-summary-empty">{t("settings.provider.summaryEmpty")}</p>
          {/if}
        </div>
        <div>
          <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.diff")}</h5>
          {#if claude.preview.diff.length}
            <ul class="flex flex-col gap-1 text-xs" data-testid="settings-provider-claude-diff">
              {#each claude.preview.diff as d (`${d.path}-${d.change}`)}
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
            <p class="text-muted-foreground text-xs" data-testid="settings-provider-claude-diff-empty">{t("settings.provider.diffEmpty")}</p>
          {/if}
        </div>
      </div>
    {/if}

    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={!canApply}
        aria-busy={claude.busy === "apply"}
        onclick={applyClaude}
        class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 max-md:h-11"
        data-testid="settings-provider-claude-apply"
      >
        {claude.busy === "apply" ? t("settings.provider.applying") : t("settings.provider.apply")}
      </button>
      {#if claude.applied && claude.input}
        <button
          type="button"
          onclick={() => previewClaude(claude.input!, claude.fileName ?? "")}
          class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
          data-testid="settings-provider-claude-preview-again"
        >
          {t("settings.provider.previewAgain")}
        </button>
      {/if}
    </div>
    {#if claude.applied}
      <p role="status" class="text-muted-foreground text-xs" data-testid="settings-provider-claude-result">
        {claude.applied.changed ? t("settings.provider.applied") : t("settings.provider.appliedNoChange")}
      </p>
    {/if}
  </div>

  <div class="flex flex-col gap-2 border-t py-2" data-testid="settings-provider-codex">
    <h4 class="font-medium text-sm">{t("settings.provider.codex.title")}</h4>
    <p class="text-muted-foreground text-xs">{t("settings.provider.codex.hint")}</p>
    <label class="flex flex-col gap-1 text-sm">
      <span>{t("settings.provider.codex.config")}</span>
      <input
        type="file"
        accept=".toml,text/plain"
        class="max-w-full text-sm max-md:min-h-11"
        aria-label={t("settings.provider.codex.chooseConfig")}
        onchange={chooseCodexConfig}
        data-testid="settings-provider-codex-config"
      />
    </label>
    {#if codex.configFileName}
      <p class="font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-codex-config-filename">{codex.configFileName}</p>
    {/if}
    <label class="flex flex-col gap-1 text-sm">
      <span>{t("settings.provider.codex.catalog")}</span>
      <input
        type="file"
        accept=".json,application/json"
        class="max-w-full text-sm max-md:min-h-11"
        aria-label={t("settings.provider.codex.chooseCatalog")}
        onchange={chooseCodexCatalog}
        data-testid="settings-provider-codex-catalog"
      />
    </label>
    {#if codex.catalogFileName}
      <p class="font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-codex-catalog-filename">{codex.catalogFileName}</p>
    {/if}
    {#if codex.error}
      <p role="alert" class="text-destructive text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-codex-error">{codex.error}</p>
    {/if}
    {#if codex.busy === "preview"}
      <p role="status" class="text-muted-foreground text-xs" data-testid="settings-provider-codex-busy">{t("settings.provider.previewing")}</p>
    {/if}

    {#if codex.preview}
      <div class="flex flex-col gap-2" data-testid="settings-provider-codex-preview">
        <div>
          <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.summary")}</h5>
          {#if codex.preview.summary.items.length}
            <ul class="font-mono text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-codex-summary">
              {#each codex.preview.summary.items as item (item.key)}
                <li>
                  {item.key}: {item.value}{#if item.secret} <span class="text-muted-foreground">({t("settings.provider.secret")})</span>{/if}
                </li>
              {/each}
            </ul>
          {:else}
            <p class="text-muted-foreground text-xs" data-testid="settings-provider-codex-summary-empty">{t("settings.provider.summaryEmpty")}</p>
          {/if}
        </div>
        <div>
          <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.diff")}</h5>
          {#if codex.preview.diff.length}
            <ul class="flex flex-col gap-1 text-xs" data-testid="settings-provider-codex-diff">
              {#each codex.preview.diff as d (`${d.path}-${d.change}`)}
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
            <p class="text-muted-foreground text-xs" data-testid="settings-provider-codex-diff-empty">{t("settings.provider.diffEmpty")}</p>
          {/if}
        </div>
      </div>
    {/if}

    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={!canApplyCodex}
        aria-busy={codex.busy === "apply"}
        onclick={applyCodex}
        class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 max-md:h-11"
        data-testid="settings-provider-codex-apply"
      >
        {codex.busy === "apply" ? t("settings.provider.applying") : t("settings.provider.apply")}
      </button>
      {#if codex.applied}
        <button
          type="button"
          onclick={() => previewCodex()}
          class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
          data-testid="settings-provider-codex-preview-again"
        >
          {t("settings.provider.previewAgain")}
        </button>
      {/if}
    </div>
    {#if codex.applied}
      <p role="status" class="text-muted-foreground text-xs" data-testid="settings-provider-codex-result">
        {codex.applied.changed ? t("settings.provider.codex.applied") : t("settings.provider.appliedNoChange")}
      </p>
    {/if}
  </div>

  <div class="flex flex-col gap-2 border-t py-2" data-testid="settings-provider-pi">
    <h4 class="font-medium text-sm">{t("settings.provider.pi.title")}</h4>
    <p class="text-muted-foreground text-xs">{t("settings.provider.pi.hint")}</p>
    <label class="flex flex-col gap-1 text-sm">
      <span>{t("settings.provider.pi.models")}</span>
      <input
        type="file"
        accept=".json,application/json"
        class="max-w-full text-sm max-md:min-h-11"
        aria-label={t("settings.provider.pi.chooseModels")}
        onchange={choosePiModels}
        data-testid="settings-provider-pi-models"
      />
    </label>
    {#if pi.modelsFileName}
      <p class="font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-pi-models-filename">{pi.modelsFileName}</p>
    {/if}
    <label class="flex flex-col gap-1 text-sm">
      <span>{t("settings.provider.pi.settings")}</span>
      <input
        type="file"
        accept=".json,application/json"
        class="max-w-full text-sm max-md:min-h-11"
        aria-label={t("settings.provider.pi.chooseSettings")}
        onchange={choosePiSettings}
        data-testid="settings-provider-pi-settings"
      />
    </label>
    {#if pi.settingsFileName}
      <p class="font-mono text-muted-foreground text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-pi-settings-filename">{pi.settingsFileName}</p>
    {/if}
    {#if pi.error}
      <p role="alert" class="text-destructive text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-pi-error">{pi.error}</p>
    {/if}
    {#if pi.busy === "preview"}
      <p role="status" class="text-muted-foreground text-xs" data-testid="settings-provider-pi-busy">{t("settings.provider.previewing")}</p>
    {/if}

    {#if pi.preview}
      <div class="flex flex-col gap-2" data-testid="settings-provider-pi-preview">
        <div>
          <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.summary")}</h5>
          {#if pi.preview.summary.items.length}
            <ul class="font-mono text-xs [overflow-wrap:anywhere]" data-testid="settings-provider-pi-summary">
              {#each pi.preview.summary.items as item (item.key)}
                <li>
                  {item.key}: {item.value}{#if item.secret} <span class="text-muted-foreground">({t("settings.provider.secret")})</span>{/if}
                </li>
              {/each}
            </ul>
          {:else}
            <p class="text-muted-foreground text-xs" data-testid="settings-provider-pi-summary-empty">{t("settings.provider.summaryEmpty")}</p>
          {/if}
        </div>
        <div>
          <h5 class="font-medium text-muted-foreground text-xs">{t("settings.provider.diff")}</h5>
          {#if pi.preview.diff.length}
            <ul class="flex flex-col gap-1 text-xs" data-testid="settings-provider-pi-diff">
              {#each pi.preview.diff as d (`${d.path}-${d.change}`)}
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
            <p class="text-muted-foreground text-xs" data-testid="settings-provider-pi-diff-empty">{t("settings.provider.diffEmpty")}</p>
          {/if}
        </div>
      </div>
    {/if}

    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={!canApplyPi}
        aria-busy={pi.busy === "apply"}
        onclick={applyPi}
        class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 max-md:h-11"
        data-testid="settings-provider-pi-apply"
      >
        {pi.busy === "apply" ? t("settings.provider.applying") : t("settings.provider.apply")}
      </button>
      {#if pi.applied}
        <button
          type="button"
          onclick={() => previewPi()}
          class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
          data-testid="settings-provider-pi-preview-again"
        >
          {t("settings.provider.previewAgain")}
        </button>
      {/if}
    </div>
    {#if pi.applied}
      <p role="status" class="text-muted-foreground text-xs" data-testid="settings-provider-pi-result">
        {pi.applied.changed ? t("settings.provider.pi.applied") : t("settings.provider.appliedNoChange")}
      </p>
    {/if}
  </div>
</section>
