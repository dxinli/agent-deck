<script lang="ts">
  // Per-browser SSH host for Remote browser Open in app (ADR 0032): stored in localStorage, never sent to the daemon.
  import { loadRemoteSshHost, saveRemoteSshHost } from "@web/open-external-menu.ts";
  import { t } from "@/lib/runes/i18n.svelte";

  let host = $state(loadRemoteSshHost());
</script>

<section aria-labelledby="settings-remote-open" class="flex flex-col" data-testid="settings-remote-open">
  <h3 id="settings-remote-open" class="pb-1 font-medium text-[13px] text-muted-foreground">{t("settings.remoteOpen.title")}</h3>
  <label class="flex flex-col gap-1 border-t py-2">
    <span class="text-sm">{t("settings.remoteOpen.host")}</span>
    <input
      type="text"
      value={host}
      placeholder={t("settings.remoteOpen.hostPlaceholder")}
      oninput={(e) => {
        host = e.currentTarget.value;
        saveRemoteSshHost(host);
      }}
      spellcheck={false}
      autocapitalize="off"
      autocorrect="off"
      autocomplete="off"
      class="h-8 w-full min-w-0 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11 max-md:text-base"
      data-testid="settings-remote-open-host"
    />
    <span class="text-muted-foreground text-xs">{t("settings.remoteOpen.hostHint")}</span>
  </label>
</section>
