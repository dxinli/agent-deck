<script lang="ts">
  // Provider apply (ADR-0049): pick a CLI provider profile file on this browser's machine, preview the Hub's redacted
  // field-level diff over the authenticated WebSocket, then apply it to the Hub's user-level CLI config. Nothing here
  // stores provider data or paths; the target path is resolved by the daemon. Claude is the first end-to-end path.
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
  let { request }: { request: <T>(msg: Request) => Promise<T> } = $props();

  let claude = $state<ClaudeState>({});
  let seq = 0;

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
</section>
