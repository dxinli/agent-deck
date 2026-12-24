<script lang="ts">
  import { focusOnMount } from "@/lib/focus-on-mount";
  // "Slash commands" dialog (/skills), behaves like the Claude Code VS Code extension's: the project's skills with their source,
  // token cost and state button. Logic and texts in skills.ts.
  import { untrack } from "svelte";
  import SearchIcon from "@lucide/svelte/icons/search";
  import type { SkillRow, SkillsResult, SkillsSetStateResult } from "@agent-deck/protocol";
  import type { Request, RequestError } from "@web/client.ts";
  import { buildRows, nextState, noticeSlow, noticeUnconfirmed } from "@web/skills.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import Banner from "@/components/app/config-dialog-banner.svelte";
  import ConfigDialog from "@/components/app/config-dialog.svelte";
  import SkillRowView from "./skills-dialog-skill-row-view.svelte";

  /** `cwd`: the project. `changed`: bumped on `config.changed` for `cwd`. */
  type Props = {
    open: boolean;
    cwd: string;
    changed?: number;
    request: <T>(msg: Request) => Promise<T>;
    onClose: () => void;
  };
  let { open, cwd, changed = 0, request, onClose }: Props = $props();

  let skills = $state.raw<SkillRow[]>([]);
  let loading = $state(true);
  let loadError = $state<string>();
  let saving = $state<string>();
  let error = $state<string>();
  let notice = $state<string>();
  let filter = $state("");

  // A slower older answer must not replace a newer one.
  let sent = 0;
  let shown = 0;
  async function load() {
    const n = ++sent;
    try {
      const r = await request<SkillsResult>({ type: "skills.list", cwd });
      if (n < shown) return;
      shown = n;
      loadError = undefined;
      skills = r.skills;
    } catch (e) {
      if (n < shown) return;
      shown = n;
      loadError = (e as Error).message || t("session.skillsDialog.loadFailedShort");
    } finally {
      if (n === shown) loading = false;
    }
  }

  $effect(() => {
    if (!open) return;
    void [cwd];
    untrack(() => {
      skills = [];
      loading = true;
      saving = undefined;
      error = undefined;
      notice = undefined;
      filter = "";
      void load();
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

  /** Cycles a skill's state: the row shows the next one at once, then the daemon's answer. */
  async function change(skill: SkillRow) {
    if (saving) return;
    const state = nextState(skill.state);
    error = undefined;
    notice = undefined;
    saving = skill.name;
    skills = skills.map((s) => (s.name === skill.name ? { ...s, state } : s));
    try {
      const r = await request<SkillsSetStateResult>({ type: "skills.setState", cwd, name: skill.name, state, ...(skill.handles && { handles: skill.handles }) });
      skills = r.skills;
      if (!r.confirmed) notice = noticeUnconfirmed();
    } catch (e) {
      if ((e as RequestError).code === "cli_timeout") notice = noticeSlow();
      else error = (e as Error).message || t("session.skillsDialog.changeFailed");
      await load();
    } finally {
      saving = undefined;
    }
  }

  const rows = $derived(buildRows([], skills, filter));
  const none = $derived(!skills.length);
</script>

<ConfigDialog title={t("session.skillsDialog.title")} {open} {onClose} testId="skills-dialog">
  <label class="relative flex items-center">
    <SearchIcon class="pointer-events-none absolute left-3 size-4 text-faint" aria-hidden="true" />
    <input
      {@attach focusOnMount}
      type="text"
      bind:value={filter}
      placeholder={t("session.skillsDialog.filter")}
      aria-label={t("session.skillsDialog.filter")}
      autocomplete="off"
      spellcheck={false}
      class="h-9 w-full rounded-md bg-secondary/60 pr-3 pl-9 text-sm outline-none placeholder:text-muted-foreground hover:bg-secondary focus-visible:bg-secondary max-md:h-11 max-md:text-base"
      data-testid="skills-filter"
    />
  </label>
  {#if loadError}<Banner kind="error">{t("session.skillsDialog.loadFailed", { error: loadError })}</Banner>{/if}
  {#if error}<Banner kind="error">{error}</Banner>{/if}
  {#if notice}<Banner kind="warning">{notice}</Banner>{/if}
  {#if loading}<p class="text-muted-foreground text-sm">{t("session.skillsDialog.loadingSkills")}</p>{/if}
  {#if !loading && !rows.length}
    <p class="py-6 text-center text-muted-foreground text-sm">{none || !filter.trim() ? t("session.skillsDialog.none") : t("session.skillsDialog.noMatch")}</p>
  {/if}
  <div class="flex flex-col gap-px" data-testid="skills-list">
    {#each rows as r (r.id)}
      <SkillRowView row={r} {saving} onChange={change} />
    {/each}
  </div>
</ConfigDialog>
