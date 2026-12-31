<script lang="ts">
  import { untrack } from "svelte";
  import { CLI_NAMES, DEFAULT_COMMIT_INSTRUCTION, isCliName, jiraIsCloud, LOCAL_SIDE, type ClaudeAccountInfo, type CodexAccountInfo, type CliCapabilities, type CliName, type Label, type ProjectOverrides, type Settings, type SettingsResult } from "@agent-deck/protocol";
  import type { Request } from "@web/client.ts";
  import { gapReason } from "@web/cli-capabilities.ts";
  import { setLabels, withLabel } from "@web/labels.ts";
  import { baseName } from "@web/paths.ts";
  import { jiraOf, jiraOriginOf, jiraTokenFor, overridesOf, overridesRequest } from "@web/project-settings.ts";
  import Banner from "@/components/app/config-dialog-banner.svelte";
  import ConfigDialog from "@/components/app/config-dialog.svelte";
  import LabelIcon from "@/components/app/label-icon.svelte";
  import { Button } from "@/components/ui/button";
  import type { Key } from "@web/i18n.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import InstructionSetting from "./instruction-setting.svelte";
  import LabelDialog from "./label-dialog.svelte";
  import ProjectJiraToken from "./project-jira-token.svelte";
  import Choice from "./project-settings-dialog-choice.svelte";
  import Row from "./project-settings-dialog-row.svelte";
  import Section from "./project-settings-dialog-section.svelte";
  import TextField from "./project-settings-dialog-text-field.svelte";
  import type { Change, Ui } from "./project-settings-dialog.types.ts";

  type Props = {
    open: boolean;
    /** The Project (never a Worktree path: a Worktree reads its Project's entry). */
    cwd: string;
    name: string;
    /** Side id of the Project, `local` for this daemon. */
    side: string;
    request: <T>(msg: Request) => Promise<T>;
    /** Bumped when another client changed the settings. */
    changed?: number;
    /** Per-CLI capability tables (GH-54): gate the Claude-only rows by the Project's CLI; absent = all supported. */
    cliCapabilities?: Partial<Record<CliName, CliCapabilities>>;
    onClose: () => void;
  };
  let { open, cwd, name, side, request, changed = 0, cliCapabilities, onClose }: Props = $props();

  /** What `git.commitMessageModel` means when the daemon sends none (an older one). */
  const DEFAULT_COMMIT_MODEL = "haiku";
  const DEFAULT_ACCOUNT = "__default__";

  let settings = $state.raw<Settings>();
  let accounts = $state.raw<ClaudeAccountInfo[]>([]);
  let codexAccounts = $state.raw<CodexAccountInfo[]>([]);
  let envToken = $state(false);
  // 外部 provider（ADR-0043）：该 CLI 的账号覆盖让位。
  let externalProvider = $state<{ claude: boolean; codex: boolean }>({ claude: false, codex: false });
  let tokens = $state.raw<Pick<SettingsResult, "jiraToken" | "jiraTokens">>({});
  // The daemon takes one Project's entry (settings.project); an older one only the whole map.
  let projectPatch = $state<boolean>();
  let error = $state<string>();
  let fieldError = $state<{ id: string; message: string }>();
  let busy = $state(false);
  let labelOpen = $state(false);
  let labelButton = $state<HTMLButtonElement | null>(null);
  // The Label dialog never outlives its Project settings dialog or shows for another Project.
  $effect(() => {
    open;
    cwd;
    labelOpen = false;
  });

  const take = (r: SettingsResult) => {
    settings = r.settings;
    accounts = r.claudeAccounts ?? [];
    codexAccounts = r.codexAccounts ?? [];
    envToken = !!r.daemon?.claudeEnvToken;
    externalProvider = r.daemon?.externalProvider ?? { claude: false, codex: false };
    projectPatch = r.projectPatch;
    tokens = { jiraToken: r.jiraToken, jiraTokens: r.jiraTokens };
  };
  $effect(() => {
    if (!open) return;
    changed;
    let live = true;
    untrack(() =>
      request<SettingsResult>({ type: "settings.get" }).then(
        (r) => live && (take(r), (error = undefined)),
        (e: Error) => live && (error = e.message),
      ),
    );
    return () => void (live = false);
  });

  const all = $derived(settings?.projects?.overrides);
  const o: ProjectOverrides = $derived(overridesOf(all, side === LOCAL_SIDE ? {} : { [cwd]: side }, cwd));

  const save = async (id: string, change: Change): Promise<boolean> => {
    busy = true;
    try {
      take(await request<SettingsResult>(overridesRequest(all, side, cwd, change, projectPatch)));
      fieldError = undefined;
      return true;
    } catch (e) {
      fieldError = { id, message: (e as Error).message };
      return false;
    } finally {
      busy = false;
    }
  };

  // Label and commit message instruction keep their own cwd-keyed maps (labels.projects, git.commitMessageInstructions); a patch replaces the whole map.
  const projectLabel = $derived(settings?.labels && Object.hasOwn(settings.labels.projects, cwd) ? settings.labels.projects[cwd] : undefined);
  const saveLabel = async (label: Label | undefined) => {
    const r = await request<SettingsResult>({ type: "settings.set", patch: { labels: { projects: withLabel(settings!.labels.projects, cwd, label) } } });
    take(r);
    setLabels(r.settings.labels);
  };
  const saveInstruction = async (next: string) => {
    const { [cwd]: _, ...rest } = settings!.git.commitMessageInstructions;
    busy = true;
    try {
      take(await request<SettingsResult>({ type: "settings.set", patch: { git: { commitMessageInstructions: next ? { ...rest, [cwd]: next } : rest } } }));
      fieldError = undefined;
    } catch (e) {
      fieldError = { id: "project-commit-instruction", message: (e as Error).message };
    } finally {
      busy = false;
    }
  };

  const ui: Ui = {
    get busy() {
      return busy;
    },
    get error() {
      return fieldError;
    },
    save,
  };

  const cliLabel = (v: string) => (isCliName(v) ? t(`tui.cli.${v}` as Key) : v);
  const cliOptions = $derived(CLI_NAMES.map((value) => ({ value, label: cliLabel(value) })));
  type WorkflowField = keyof NonNullable<ProjectOverrides["workflow"]>;
  const workflowRows: { field: WorkflowField; id: string }[] = [
    { field: "toTickets", id: "project-workflow-toTickets" },
    { field: "implementSpec", id: "project-workflow-implementSpec" },
    { field: "implement", id: "project-workflow-implement" },
  ];
  const workflowReset = (field: WorkflowField): Change => ({ workflow: { [field]: undefined } });
  const workflowChange = (field: WorkflowField, v: string | undefined): Change => ({ workflow: { [field]: isCliName(v) ? v : undefined } });
  // GH-54: the Project's effective CLI (its override, else the global default) decides which Claude-only rows apply.
  const projectCli = $derived<CliName>(isCliName(o.cli) ? o.cli : isCliName(settings?.sessions?.defaultCli) ? settings.sessions.defaultCli : "claude");
  const projectCaps = $derived(cliCapabilities?.[projectCli]);
  const accountSwitchGap = $derived(gapReason(projectCaps, "accountSwitch"));
  const externalProviderForCli = $derived(projectCli === "codex" ? externalProvider.codex : projectCli === "claude" ? externalProvider.claude : false);
  const commitMessageGap = $derived(gapReason(projectCaps, "commitMessage"));
  // A CLI whose commit-message model field ignores Claude aliases (Codex) gets its own label, hint and default placeholder.
  const commitModelAliases = $derived(projectCaps?.commitMessage.commitMessageModelAliases !== false);
  const commitModelLabel = $derived(commitModelAliases ? t("projectSettings.commitModel.label") : t("projectSettings.commitModel.cliLabel", { cli: cliLabel(projectCli) }));
  const commitModelHint = $derived(commitModelAliases ? t("projectSettings.commitModel.hint") : t("projectSettings.commitModel.cliHint", { cli: cliLabel(projectCli) }));
  const commitModelPlaceholder = $derived(commitModelAliases ? undefined : t("projectSettings.commitModel.cliDefault", { cli: cliLabel(projectCli) }));
  const accountName = (id: string) => (id === "cli" ? t("app.plan.accountCli") : id === "" ? t("app.plan.accountDefault") : (accounts.find((a) => a.id === id)?.name ?? id));
  const accountOptions = $derived([...(envToken ? [{ value: DEFAULT_ACCOUNT, label: t("app.plan.accountDefault") }] : []), { value: "cli", label: t("app.plan.accountCli") }, ...accounts.map((a) => ({ value: a.id, label: a.name }))]);
  const codexAccountOptions = $derived([{ value: DEFAULT_ACCOUNT, label: t("settings.codexAccount.default") }, ...codexAccounts.map((a) => ({ value: a.id, label: a.name }))]);
  const codexAccountName = (id: string) => (id === "" ? t("settings.codexAccount.default") : (codexAccounts.find((a) => a.id === id)?.name ?? id));
  // Jira: the connection in effect, and who shares the token of its origin. Shown only when the daemon keeps a token per origin (`jiraTokens`).
  const jiraNow = $derived(settings?.jira ? jiraOf(all, side, cwd, settings.jira) : undefined);
  const jiraOrigin = $derived(jiraNow ? jiraOriginOf(jiraNow.url) : "");
  const sharedWith = $derived.by(() => {
    const others = Object.entries(all ?? {}).flatMap(([s, projects]) => Object.entries(projects).filter(([c, p]) => !(s === side && c === cwd) && p.jira?.url && jiraOriginOf(p.jira.url) === jiraOrigin));
    return [...(settings?.jira && jiraOriginOf(settings.jira.url) === jiraOrigin ? [t("projectSettings.jira.sharedGlobal")] : []), ...(others.length ? [t("projectSettings.jira.sharedProjects", { count: others.length })] : [])].join(", ");
  });
</script>

<ConfigDialog title={t("projectSettings.title", { name })} {open} {onClose} testId="project-settings-dialog">
  {#if error}<Banner kind="error">{error}</Banner>{/if}
  {#if !settings && !error}<p class="text-muted-foreground text-sm">{t("settings.loading")}</p>{/if}
  {#if settings && !settings.projects}<p class="text-muted-foreground text-sm" data-testid="project-settings-unsupported">{t("projectSettings.unsupported")}</p>{/if}
  {#if settings?.projects}
    {@const s = settings}
    <p class="text-muted-foreground text-xs">{t("projectSettings.intro")}</p>
    {#if s.labels}
      <Section id="identity" title={t("projectSettings.group.identity")}>
        <div class="flex flex-col gap-1 border-t py-2" data-testid="project-label">
          <div class="flex gap-3 max-md:flex-col max-md:gap-1">
            <div class="min-w-0 flex-1">
              <span class="block text-sm">{t("projectSettings.label.label")}</span>
              <span class="block text-muted-foreground text-xs">{t("projectSettings.label.hint")}</span>
            </div>
            <div class="flex items-center gap-2 max-md:w-full">
              {#if projectLabel?.icon}<LabelIcon icon={projectLabel.icon} class="size-6 text-lg" />{/if}
              <span class="min-w-0 max-w-40 truncate text-sm max-md:max-w-none max-md:flex-1" data-testid="project-label-name">{projectLabel?.name || name}</span>
              <Button bind:ref={labelButton} variant="outline" type="button" onclick={() => (labelOpen = true)} class="max-md:h-11" data-testid="project-label-edit">{t("projectSettings.label.edit")}</Button>
            </div>
          </div>
        </div>
      </Section>
    {/if}
    <Section id="sessions" title={t("projectSettings.group.sessions")}>
      {#if side === LOCAL_SIDE}
        <Row {ui} id="project-cli" label={t("projectSettings.cli.label")} hint={t("projectSettings.cli.hint")} set={o.cli !== undefined} reset={{ cli: undefined }}>
          {#snippet children(p)}
            <Choice
              {ui}
              id="project-cli"
              {p}
              value={o.cli}
              globalValue={cliLabel(s.sessions?.defaultCli ?? "claude")}
              options={cliOptions}
              onChange={(v) => ui.save("project-cli", { cli: isCliName(v) ? v : undefined })}
            />
          {/snippet}
        </Row>
        {#if externalProviderForCli}
          <p class="border-t py-2 text-muted-foreground text-xs" data-testid="project-account-external-provider">{t("projectSettings.account.externalProvider")}</p>
        {:else if accountSwitchGap}
          <p class="border-t py-2 text-muted-foreground text-xs" data-testid="project-account-gap">{t("projectSettings.account.label")}: {accountSwitchGap}</p>
        {:else}
          <Row {ui} id="project-account" label={projectCli === "codex" ? t("projectSettings.codexAccount.label") : t("projectSettings.account.label")} hint={projectCli === "codex" ? t("projectSettings.codexAccount.hint") : t("projectSettings.account.hint")} set={o.account !== undefined} reset={{ account: undefined }}>
            {#snippet children(p)}
              <Choice
                {ui}
                id="project-account"
                {p}
                value={o.account === undefined ? undefined : o.account === "" ? DEFAULT_ACCOUNT : o.account}
                globalValue={projectCli === "codex" ? codexAccountName(s.codex?.account ?? "") : accountName(s.claude?.account ?? "")}
                options={projectCli === "codex" ? codexAccountOptions : accountOptions}
                onChange={(v) => ui.save("project-account", { account: v === undefined ? undefined : v === DEFAULT_ACCOUNT ? "" : v })}
              />
            {/snippet}
          </Row>
        {/if}
      {:else}
        <p class="border-t py-2 text-muted-foreground text-xs" data-testid="project-account-side">{t("projectSettings.account.side")}</p>
      {/if}
    </Section>
    {#if s.workflow && side === LOCAL_SIDE}
      {@const globalWorkflow = s.workflow}
      <Section id="workflow" title={t("projectSettings.group.workflow")}>
        {#each workflowRows as row (row.id)}
          <Row
            {ui}
            id={row.id}
            label={t(`projectSettings.workflow.${row.field}.label` as Key)}
            hint={t(`projectSettings.workflow.${row.field}.hint` as Key)}
            set={o.workflow?.[row.field] !== undefined}
            reset={workflowReset(row.field)}
          >
            {#snippet children(p)}
              <Choice
                {ui}
                id={row.id}
                {p}
                value={o.workflow?.[row.field]}
                globalValue={cliLabel(globalWorkflow[row.field])}
                options={cliOptions}
                onChange={(v) => ui.save(row.id, workflowChange(row.field, v))}
              />
            {/snippet}
          </Row>
        {/each}
      </Section>
    {/if}
    {#if s.git}
      {@const git = s.git}
      <Section id="commit" title={t("projectSettings.group.commit")}>
        {#if commitMessageGap}
          <p class="border-t py-2 text-muted-foreground text-xs" data-testid="project-commit-gap">{commitMessageGap}</p>
        {:else}
          <Row {ui} id="project-commit-format" label={t("projectSettings.commitFormat.label")} hint={t("projectSettings.commitFormat.hint")} set={o.commitMessage?.format !== undefined} reset={{ commitMessage: { format: undefined } }}>
            {#snippet children(p)}
              <Choice
                {ui}
                id="project-commit-format"
                {p}
                value={o.commitMessage?.format}
                globalValue={git.commitMessageFormat === "conventional" ? t("settings.git.format.conventional") : t("settings.git.format.off")}
                options={[
                  { value: "off", label: t("settings.git.format.off") },
                  { value: "conventional", label: t("settings.git.format.conventional") },
                ]}
                onChange={(v) => ui.save("project-commit-format", { commitMessage: { format: v === "off" || v === "conventional" ? v : undefined } })}
              />
            {/snippet}
          </Row>
          <Row {ui} id="project-commit-model" label={commitModelLabel} hint={commitModelHint} set={o.commitMessage?.model !== undefined} reset={{ commitMessage: { model: undefined } }}>
            {#snippet children(p)}
              <TextField {ui} id="project-commit-model" value={o.commitMessage?.model} globalValue={git.commitMessageModel || DEFAULT_COMMIT_MODEL} placeholder={commitModelPlaceholder} onSave={(v) => ui.save("project-commit-model", { commitMessage: { model: v } })} {p} />
            {/snippet}
          </Row>
          <InstructionSetting
            id="project-commit-instruction"
            label={t("projectSettings.commit.label")}
            hint={t("projectSettings.commit.hint")}
            value={git.commitMessageInstructions[cwd] ?? ""}
            placeholder={git.commitMessageInstruction || DEFAULT_COMMIT_INSTRUCTION}
            onSave={(next) => void saveInstruction(next)}
          />
          {#if fieldError?.id === "project-commit-instruction"}
            <p role="alert" class="text-destructive text-xs" data-testid="project-commit-instruction-error">{fieldError.message}</p>
          {/if}
        {/if}
      </Section>
    {/if}
    <Section id="history" title={t("projectSettings.group.history")}>
      <Row {ui} id="project-history" label={t("projectSettings.history.label")} hint={t("projectSettings.history.hint")} set={o.history?.enabled !== undefined} reset={{ history: { enabled: undefined } }}>
        {#snippet children(p)}
          <Choice
            {ui}
            id="project-history"
            {p}
            value={o.history?.enabled === undefined ? undefined : o.history.enabled ? "on" : "off"}
            globalValue={s.history?.enabled === false ? t("projectSettings.off") : t("projectSettings.on")}
            options={[
              { value: "on", label: t("projectSettings.on") },
              { value: "off", label: t("projectSettings.off") },
            ]}
            onChange={(v) => ui.save("project-history", { history: { enabled: v === undefined ? undefined : v === "on" } })}
          />
        {/snippet}
      </Row>
    </Section>
    {#if tokens.jiraTokens && s.jira && jiraNow}
      {@const jira = s.jira}
      {@const now = jiraNow}
      <Section id="jira" title={t("projectSettings.group.jira")}>
        <Row {ui} id="project-jira-url" label={t("jira.url")} hint={t("projectSettings.jira.url.hint")} set={o.jira?.url !== undefined} reset={{ jira: { url: undefined } }}>
          {#snippet children(p)}
            <TextField {ui} id="project-jira-url" value={o.jira?.url} globalValue={jira.url} onSave={(v) => ui.save("project-jira-url", { jira: { url: v } })} {p} />
          {/snippet}
        </Row>
        {#if jiraIsCloud(now.url) || o.jira?.email !== undefined}
          <Row {ui} id="project-jira-email" label={t("jira.email")} hint={t("jira.emailHint")} set={o.jira?.email !== undefined} reset={{ jira: { email: undefined } }}>
            {#snippet children(p)}
              <TextField {ui} id="project-jira-email" value={o.jira?.email} globalValue={jira.email} onSave={(v) => ui.save("project-jira-email", { jira: { email: v } })} {p} />
            {/snippet}
          </Row>
        {/if}
        {#key `${side}|${cwd}|${jiraOrigin}`}
          <ProjectJiraToken project={{ side, cwd }} url={now.url} own={o.jira?.url !== undefined} cloud={jiraIsCloud(now.url)} tokenSet={jiraTokenFor(tokens, now.url)} {sharedWith} {request} onResult={take} />
        {/key}
        <Row {ui} id="project-jira-jql" label={t("jira.jql")} hint={t("projectSettings.jira.jql.hint")} set={o.jira?.jql !== undefined} reset={{ jira: { jql: undefined } }}>
          {#snippet children(p)}
            <TextField {ui} id="project-jira-jql" value={o.jira?.jql} globalValue={jira.jql} onSave={(v) => ui.save("project-jira-jql", { jira: { jql: v } })} {p} />
          {/snippet}
        </Row>
        <Row {ui} id="project-jira-template" label={t("jira.template")} hint={t("jira.templateHint")} set={o.jira?.template !== undefined} reset={{ jira: { template: undefined } }}>
          {#snippet children(p)}
            <TextField {ui} id="project-jira-template" value={o.jira?.template} globalValue={jira.template} onSave={(v) => ui.save("project-jira-template", { jira: { template: v } })} {p} />
          {/snippet}
        </Row>
      </Section>
    {/if}
  {/if}
  {#if settings?.labels}
    <LabelDialog open={labelOpen} title={t("label.projectTitle", { name })} fallbackName={baseName(cwd)} label={projectLabel} onSave={saveLabel} finalFocus={() => labelButton} onClose={() => (labelOpen = false)} />
  {/if}
</ConfigDialog>
