<script lang="ts">
  // The new-session tab (TUI launch block, ADR-0011). The picker lists only the selected target's projects and worktrees.
  import { defaultCliOf } from "@web/project-settings.ts";
  import { projectOf, usableProjects } from "@web/sessions.ts";
  import { NEW_TAB } from "@web/tabs.ts";
  import NewSessionTab from "@/composer/new-session-tab.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const job = $derived(app.actions.worktreeJob);
  const projects = $derived(usableProjects(app.conn.projects, app.conn.list));
  const defaultCli = $derived(defaultCliOf(app.conn.settingsView ?? {}, app.conn.cwdSides, app.send.draftProject, app.conn.worktrees));
</script>

<!-- Mounted while the tab is open: hidden, it keeps its project pick; replaced by the created session, it starts empty next time. -->
{#if app.ws.tabs.includes(NEW_TAB)}
  <NewSessionTab
    active={app.ws.activeId === NEW_TAB}
    {projects}
    worktrees={app.conn.worktrees}
    cwd={app.send.draftProject}
    onCwd={(c) => {
      app.send.draftCwd = c;
      if (app.actions.worktreeJob?.error) app.actions.worktreeJob = undefined;
    }}
    onNewWorktree={(p, branch) => app.actions.newWorktree(p, branch)}
    {defaultCli}
    draftTitle={app.send.draftTitle}
    onDraftTitle={(title) => (app.send.draftTitle = title)}
    worktreeJob={job?.project === projectOf(app.send.draftProject ?? "", app.conn.worktrees) ? job : undefined}
    onOpenProject={() => (app.actions.openingProject = "open")}
    onNewProject={() => (app.actions.openingProject = "new")}
    onCloneRepo={() => (app.actions.openingProject = "clone")}
    onOpenPath={() => (app.paneTab.pathDialog = { value: "" })}
    onStart={(cwd, opts) => app.send.createSession(cwd, opts ?? {})}
    bind:inputRef={app.send.newPrompt}
    connected={app.conn.connected}
  />
{/if}
