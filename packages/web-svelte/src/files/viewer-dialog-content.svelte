<script lang="ts">
  import { relPath } from "@web/paths.ts";
  import type { RepoList } from "@web/repo-choice.ts";
  import { EMPTY_VIEW } from "@web/app-shell.ts";
  import { sessionDiffChoice } from "@web/diff-mode.ts";
  import type { SessionView } from "@web/store.ts";
  import { callPath } from "@web/viewer.ts";
  import { CwdContext } from "@/lib/context";
  import { t } from "@/lib/runes/i18n.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import ChangesPanel from "@/git/changes-panel.svelte";
  import CommitDetail from "@/git/git-commit-detail.svelte";
  import CompareBody from "./viewer-dialog-compare-body.svelte";
  import DiffBody from "./viewer-dialog-diff-body.svelte";
  import Header from "./viewer-dialog-header.svelte";
  import type { Client, PopupTarget } from "./viewer-dialog.types.ts";

  interface Props {
    target: PopupTarget;
    client: Client;
    cwd: string;
    view?: SessionView;
    sessionId?: string;
    repos?: RepoList;
    ignoreSubmodules?: boolean;
    project?: string;
    generateGap?: string;
    onOpenInEditor: (path: string, line?: number) => void;
  }
  let { target, client, cwd, view, sessionId, repos, ignoreSubmodules, project, generateGap, onOpenInEditor }: Props = $props();
  CwdContext.set({
    get current() {
      return cwd;
    },
  });
  const text = $derived(target.kind === "diff" ? relPath(callPath(target.call), cwd) : target.kind === "compare" ? relPath(target.path, cwd) : target.kind === "plan" ? t("files.viewer.plan") : target.kind === "commit" ? target.hash.slice(0, 7) : t("files.viewer.changes"));
</script>

{#if target.kind === "diff"}
  {#key target.call}
    <DiffBody {client} {cwd} call={target.call} {text} {onOpenInEditor} />
  {/key}
{:else if target.kind === "compare"}
  <Header {text} />
  <CompareBody path={target.path} old={target.old} new={target.new} />
{:else if target.kind === "plan"}
  <Header {text} />
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div tabindex="0" aria-label={t("files.viewer.plan")} data-testid="viewer-plan" class="min-h-0 flex-1 overflow-auto px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
    <MessageResponse children={target.plan} />
  </div>
{:else if target.kind === "changes"}
  <Header {text} />
  <div class="flex min-h-0 flex-1 flex-col">
    <ChangesPanel {client} view={view ?? EMPTY_VIEW} {cwd} {repos} {ignoreSubmodules} {project} {generateGap} onOpen={onOpenInEditor} initialChoice={sessionId ? sessionDiffChoice.get(sessionId) : undefined} />
  </div>
{:else if target.kind === "commit"}
  <Header {text} />
  <div class="flex min-h-0 flex-1 flex-col">
    <CommitDetail {client} cwd={target.repoCwd ?? cwd} rootCwd={cwd} exact={target.exact} hash={target.hash} repos={repos?.list ?? undefined} onOpen={onOpenInEditor} />
  </div>
{/if}
