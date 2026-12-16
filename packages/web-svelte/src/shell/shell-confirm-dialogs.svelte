<script lang="ts">
  // Remove project, Create worktree, Remove worktree (App.tsx 4250-4390).
  import { removeDialogText } from "@web/app-shell.ts";
  import { sideOfCwd } from "@web/project-settings.ts";
  import { projectName } from "@web/tabs.ts";
  import ConfirmDialog from "@/components/app/session-actions-confirm-dialog.svelte";
  import DialogFallback from "@/components/app/lazy-dialog-dialog-fallback.svelte";
  import OnFirstOpen from "@/components/app/lazy-dialog.svelte";
  import { shownPrompt } from "@/components/app/config-dialog.svelte";
  import { t } from "@/lib/runes/i18n.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const act = app.actions;
  const last = $derived(act.last);
  const many = $derived((last.removingAll?.length ?? 0) > 1);
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-group"]')];
</script>

<ConfirmDialog
  open={act.removing !== undefined}
  title={many ? t("app.main.removeRepoTitle", { name: projectName(last.removing ?? ""), count: last.removingAll!.length }) : t("app.main.removeProject")}
  description={many ? t("app.main.removeRepoBody", { name: projectName(last.removing ?? ""), count: last.removingAll!.length }) : t("app.main.removeProjectBody", { name: projectName(last.removing ?? "") })}
  confirm={t("app.main.remove")}
  onConfirm={() => act.confirmRemoveProject()}
  onCancel={() => {
    act.removing = undefined;
    act.removingAll = undefined;
  }}
  finalFocus={() => {
    const target = act.takeRemovedRow();
    if (target === undefined) return true;
    const row = rows().find((r) => target.next !== undefined && r.dataset.cwd === target.next);
    return row?.querySelector<HTMLElement>('[data-testid="group-toggle"]') ?? shownPrompt() ?? document.querySelector<HTMLElement>('[data-testid="open-project"]');
  }}
  testId="remove-project"
/>
{#snippet worktreeFallback()}<DialogFallback size="worktree" />{/snippet}
<OnFirstOpen
  open={!!act.creatingWt}
  fallback={worktreeFallback}
  load={() => import("@/git/create-worktree-dialog.svelte")}
  props={{
    project: act.creatingWt,
    side: act.creatingWt === undefined ? undefined : sideOfCwd(app.conn.cwdSides, act.creatingWt),
    sideLabel: act.creatingWt === undefined ? undefined : app.conn.sideOf.badge(act.creatingWt)?.label,
    request: app.conn.request,
    onClose: () => (act.creatingWt = undefined),
    onCreated: (project: string, r: { path: string }) => void act.openInWorktree(project, r.path),
    onJiraSettings: (own: boolean) => {
      const p = act.creatingWt;
      act.creatingWt = undefined;
      if (own && p) act.projectSettings = { open: true, cwd: p };
      else app.cmds.openSettingsGroup("jira");
    },
  }}
/>
<ConfirmDialog
  open={act.removingWt !== undefined}
  title={t("app.main.removeWorktreeTitle", { branch: last.removingWt?.branch ?? "" })}
  description={removeDialogText(last.removingWt, app.conn.worktrees)}
  confirm={t("app.main.removeWorktree")}
  destructive
  confirmDisabled={last.removingWt?.checking}
  hideConfirm={!!last.removingWt && (last.removingWt.error !== undefined || last.removingWt.status?.safety === "blocked")}
  onConfirm={() => act.confirmRemoveWorktree()}
  onCancel={() => act.cancelRemoveWorktree()}
  finalFocus={() => {
    const p = act.takeRemovedWt();
    if (p === undefined) return true;
    return rows().find((g) => g.dataset.cwd === p)?.querySelector<HTMLElement>('[data-testid="group-toggle"]') ?? true;
  }}
  testId="remove-worktree"
/>
