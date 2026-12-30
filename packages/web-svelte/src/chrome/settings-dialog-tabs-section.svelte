<script lang="ts">
  import { saveShakeLocate } from "@web/locate.ts";
  import { AUTO_CLOSE, type AutoClose } from "@web/tab-cleanup.ts";
  import Switch from "@/components/app/switch.svelte";
  import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
  import { shakeLocate } from "@/lib/runes/locate.svelte";
  import { phone as phoneRune } from "@/lib/runes/narrow.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import Section from "./settings-dialog-section.svelte";
  import AdvancedBlock from "./settings-advanced.svelte";

  /** Tab bar choices; App owns them (per browser) and passes the values in. */
  let { autoClose, onAutoClose }: { autoClose: AutoClose; onAutoClose?: (v: AutoClose) => void } = $props();
  const phone = phoneRune();
  const shake = shakeLocate();
</script>

<Section id="tabs" title={t("settings.tabs.title")}>
  <div class="flex items-center gap-3 border-t py-2 max-md:min-h-11">
    <div class="min-w-0 flex-1">
      <span id="settings-tabs-autoclose-label" class="block text-sm">{t("settings.tabs.autoClose")}</span>
      <span id="settings-tabs-autoclose-hint" class="block text-muted-foreground text-xs">
        {t("settings.tabs.autoCloseHint")}
      </span>
    </div>
    <Select value={autoClose} items={AUTO_CLOSE} onValueChange={(v) => v && onAutoClose?.(v as AutoClose)}>
      <SelectTrigger aria-labelledby="settings-tabs-autoclose-label" aria-describedby="settings-tabs-autoclose-hint" data-testid="settings-tabs-autoclose" class="w-36 max-md:data-[size=default]:h-11">
        <SelectValue>{#snippet children(v)}{AUTO_CLOSE.find((a) => a.value === v)?.label ?? v}{/snippet}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {#each AUTO_CLOSE as a (a.value)}
          <SelectItem value={a.value} label={a.label} data-testid="settings-tabs-autoclose-{a.value}">
            {a.label}
          </SelectItem>
        {/each}
      </SelectContent>
    </Select>
  </div>
  {#if !phone.current}
    <AdvancedBlock id="tabs" count={1}>
      <div class="flex items-center gap-3 border-t py-2 max-md:min-h-11">
        <div class="min-w-0 flex-1">
          <span id="settings-tabs-shake-label" class="block text-sm">{t("settings.tabs.shake")}</span>
          <span id="settings-tabs-shake-hint" class="block text-muted-foreground text-xs">{t("settings.tabs.shakeHint")}</span>
        </div>
        <Switch on={shake.current} label={t("settings.tabs.shake")} held={false} onToggle={saveShakeLocate} title={t("settings.tabs.shake")} describedBy="settings-tabs-shake-hint" testId="settings-tabs-shake" />
      </div>
    </AdvancedBlock>
  {/if}
</Section>
