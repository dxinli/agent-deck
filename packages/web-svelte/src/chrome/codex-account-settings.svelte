<script lang="ts">
  import type { CodexAccountInfo, SettingsResult } from "@agent-deck/protocol";
  import CheckIcon from "@lucide/svelte/icons/check";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import type { Request, RequestError } from "@web/client.ts";
  import { isImeKey } from "@web/ime.ts";
  import { Button } from "@/components/ui/button";
  import { t } from "@/lib/runes/i18n.svelte";

  type Props = {
    active: string;
    accounts: CodexAccountInfo[];
    /** 外部 provider 已写入 `~/.codex/config.toml`（ADR-0043）：账号选择器禁用。 */
    externalProvider?: boolean;
    request: <T>(msg: Request) => Promise<T>;
    onResult: (r: SettingsResult) => void;
    onError: (m: string) => void;
    onLogin: () => void;
  };
  let { active, accounts, externalProvider = false, request, onResult, onError, onLogin }: Props = $props();

  const INPUT = "h-8 min-w-0 flex-1 rounded-md border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11";
  const ROW = "flex items-center gap-2 border-t py-1 max-md:min-h-11";
  const btn = "cursor-pointer max-md:h-11";

  let name = $state("");
  let key = $state("");
  let busy = $state(false);
  // Test results live here only: gone when Settings closes, never stored or broadcast.
  let tests = $state<Record<string, { busy: true } | { ok: boolean; text: string }>>({});
  const test = async (id: string) => {
    tests = { ...tests, [id]: { busy: true } };
    let r: { ok: boolean; text: string };
    try {
      await request({ type: "codex.account.test", id });
      r = { ok: true, text: t("settings.codexAccount.testOk") };
    } catch (e) {
      const { message, code } = e as RequestError;
      r = { ok: false, text: code === "codex_auth" ? t("settings.codexAccount.testRefused", { message }) : message };
    }
    tests = { ...tests, [id]: r };
  };
  const isBusy = (id: string) => !!tests[id] && "busy" in tests[id];
  const run = async (msg: Request, done?: () => void) => {
    busy = true;
    try {
      onResult(await request<SettingsResult>(msg));
      done?.();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      busy = false;
    }
  };
  const pick = (id: string) => void run({ type: "settings.set", patch: { codex: { account: id } } });
  const choices = $derived([{ id: "", name: t("settings.codexAccount.default") }, ...accounts]);
  const add = () => name.trim() && key.trim() && void run({ type: "codex.account.add", name: name.trim(), token: key.trim() }, () => ((name = ""), (key = "")));
</script>

<section aria-labelledby="settings-codex-account" class="flex flex-col" data-testid="settings-codex-account">
  <h3 id="settings-codex-account" class="pb-1 font-medium text-[13px] text-muted-foreground">{t("settings.codexAccount.title")}</h3>
  {#if externalProvider}
    <p class="border-t py-2 text-muted-foreground text-xs" data-testid="settings-codex-account-external-provider">{t("settings.codexAccount.externalProvider")}</p>
  {/if}
  <div role="radiogroup" aria-label={t("settings.codexAccount.title")} class="flex flex-col" data-testid="settings-codex-account-list">
    {#each choices as c (c.id || "default")}
      {@const on = c.id === active}
      {@const own = accounts.some((a) => a.id === c.id)}
      {@const res = tests[c.id]}
      <div class={`${ROW} flex-wrap`}>
        <button
          type="button"
          role="radio"
          aria-checked={on}
          disabled={busy || externalProvider}
          onclick={() => !on && !externalProvider && pick(c.id)}
          data-testid="settings-codex-account-option"
          class="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11"
        >
          <span class="min-w-0 flex-1 truncate">{c.name}</span>
          {#if own}<span class="text-muted-foreground text-xs" data-testid="settings-codex-account-key-set">{t("settings.codexAccount.keySet")}</span>{/if}
          {#if on}<CheckIcon class="size-3.5 shrink-0" aria-hidden="true" />{/if}
        </button>
        {#if own}
          <Button variant="outline" size="sm" class={btn} disabled={isBusy(c.id)} aria-busy={isBusy(c.id)} onclick={() => void test(c.id)} data-testid="settings-codex-account-test">
            {#if isBusy(c.id)}<LoaderCircleIcon class="animate-spin motion-reduce:animate-none" aria-hidden="true" />{/if}
            {t("settings.codexAccount.test")}
          </Button>
          <Button variant="destructive" size="sm" class={btn} disabled={busy} onclick={() => void run({ type: "codex.account.remove", id: c.id })} data-testid="settings-codex-account-remove">{t("settings.account.remove")}</Button>
        {/if}
        {#if res && !("busy" in res)}
          <span role={res.ok ? "status" : "alert"} title={res.text} class={`min-w-0 basis-full truncate px-1 text-xs ${res.ok ? "text-muted-foreground" : "text-destructive"}`} data-testid="settings-codex-account-test-result" data-ok={res.ok}>{res.text}</span>
        {/if}
      </div>
    {/each}
  </div>
  <div class={ROW}>
    <div class="min-w-0 flex-1">
      <span class="block text-sm">{t("settings.codexAccount.login")}</span>
      <span class="block text-muted-foreground text-xs">{t("settings.codexAccount.loginHint")}</span>
    </div>
    <button type="button" onclick={onLogin} class="h-8 rounded-md border px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:h-11" data-testid="settings-codex-login">{t("settings.codexAccount.loginAction")}</button>
  </div>
  <div class="flex flex-col gap-2 border-t py-2">
    <span class="text-sm">{t("settings.codexAccount.add")}</span>
    <div class="flex items-center gap-2">
      <input bind:value={name} maxlength={60} placeholder={t("settings.account.name")} aria-label={t("settings.account.name")} class={INPUT} data-testid="settings-codex-account-name" />
      <input
        type="password"
        autocomplete="off"
        bind:value={key}
        onkeydown={(e) => e.key === "Enter" && !isImeKey(e) && add()}
        placeholder={t("settings.codexAccount.key")}
        aria-label={t("settings.codexAccount.key")}
        class={INPUT}
        data-testid="settings-codex-account-key"
      />
      <Button size="sm" class={btn} disabled={busy || !name.trim() || !key.trim()} onclick={add} data-testid="settings-codex-account-add">{t("settings.account.addAction")}</Button>
    </div>
    <span class="text-muted-foreground text-xs">{t("settings.codexAccount.keyHint")}</span>
  </div>
</section>
