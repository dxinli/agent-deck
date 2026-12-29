<script lang="ts">
  // The `overlays` part 4 (App.tsx 5067-5106): the popup viewer and the file dialog, mounted from their first open.
  import type { GitRepo } from "@agent-deck/protocol";
  import { gapReason } from "@web/cli-capabilities.ts";
  import { projectOf } from "@web/sessions.ts";
  import OnFirstOpen from "@/components/app/lazy-dialog.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const pn = app.panels;
  const client = $derived(app.conn.client);
  const viewer = $derived(pn.viewer);
  const dlg = $derived(pn.fileDialog);
  const shown = $derived(app.ws.shown);
  const vcwd = $derived(viewer?.cwd ?? shown?.cwd);
  const dcwd = $derived(pn.panelTarget?.cwd);
  // GH-54: the viewer's Changes view gates commit message generation by the shown Session's capabilities.
  const generateGap = $derived(gapReason(shown?.capabilities, "commitMessage"));
</script>

{#if (viewer || shown) && client && vcwd}
  <OnFirstOpen
    open={!!viewer}
    load={() => import("@/files/viewer-dialog.svelte")}
    props={{
      target: viewer && viewer.target.kind !== "file" ? viewer.target : undefined,
      opener: viewer?.opener,
      client,
      cwd: vcwd,
      sessionId: viewer?.sessionId,
      repos: vcwd === pn.panelCwd ? pn.repoList : undefined,
      ignoreSubmodules: app.conn.ignoreSubmodules,
      project: projectOf(vcwd, app.conn.worktrees),
      ...(generateGap && { generateGap }),
      onClose: () => (pn.viewer = undefined),
      onOpenInEditor: (p: string, line?: number) => ((pn.viewer = undefined), (pn.openFile = { path: p, line, focus: true }), pn.reveal("files")),
      onOpenInTab: (p: string) => {
        const sid = viewer?.sessionId;
        pn.viewer = undefined;
        app.paneTab.openFileTab(p, sid);
      },
    }}
  />
{/if}
{#if pn.panelTarget && client && dcwd}
  <OnFirstOpen
    open={!!dlg}
    load={() => import("@/files/file-dialog.svelte")}
    props={{
      open: !!dlg,
      opener: dlg?.opener,
      client,
      status: app.conn.status,
      cwd: dcwd,
      side: app.conn.sideOf.sideOf(dcwd),
      sideLabel: app.conn.sideOf.label(dcwd),
      store: pn.editors,
      gitStamp: pn.treeStamp,
      repos: pn.repoList,
      onShowGraph: () => ((pn.fileDialog = undefined), pn.reveal("graph")),
      onOpenCommit: (repo: GitRepo, hash: string) => ((pn.fileDialog = undefined), pn.openCommit(repo, hash)),
      onClose: () => (pn.fileDialog = undefined),
      onSend: () => {
        pn.fileDialog = undefined;
        pn.setPane("session");
      },
      onCopy: (text: string, what: string) => app.ui.copyText(text, what),
      onShowChanges: (path: string) => ((pn.fileDialog = undefined), (pn.changesReveal = { path, seq: (pn.changesReveal?.seq ?? 0) + 1 }), pn.reveal("changes")),
      onOpenInFiles: () => ((pn.fileDialog = undefined), pn.reveal("files")),
      onOpenTab: (p: string) => app.paneTab.openFileTab(p),
      onItem: (path: string) => app.paneTab.focusFileTab(path),
    }}
  />
{/if}
