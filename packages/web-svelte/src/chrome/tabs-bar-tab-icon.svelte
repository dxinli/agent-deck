<script lang="ts">
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
  import SquarePenIcon from "@lucide/svelte/icons/square-pen";
  import type { TabStatus } from "@web/tab-status.ts";
  import LoaderMark from "@/components/app/slots-loader-mark.svelte";
  import ProjectAvatar from "./tabs-bar-project-avatar.svelte";

  /** The icon of a tab: its status (running / needs input), else the project avatar. */
  let { s, cwd }: { s: TabStatus; cwd?: string } = $props();
</script>

{#if s === "new"}
  <SquarePenIcon class="size-4 shrink-0 text-faint" aria-hidden="true" />
{:else if s === "running"}
  <LoaderMark><LoaderCircleIcon class="size-4 shrink-0 animate-spin text-faint motion-reduce:animate-none" aria-hidden="true" /></LoaderMark>
{:else if s === "needs_input"}
  <!-- Needs input gets its own shape, not only another dot colour than unread. -->
  <CircleAlertIcon class="size-4 shrink-0 text-warning" aria-hidden="true" />
{:else if !cwd}
  <span class="size-4 shrink-0 rounded-[3px] border border-border" aria-hidden="true"></span>
{:else}
  <ProjectAvatar {cwd} unread={s === "unread"} />
{/if}
