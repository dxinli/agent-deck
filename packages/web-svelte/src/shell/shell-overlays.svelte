<script lang="ts">
  // The `overlays` part 1 (App.tsx 4841-4859): the guide tour.
  import GuideTour from "@/chrome/guide-tour.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
</script>

{#if app.guide.guideRun}
  {@const run = app.guide.guideRun}
  {#key run.n}
    <GuideTour ids={run.ids} start={run.start} host={app.guide.guideHost} onStep={(id) => app.guide.onStep(id)} onEnd={(o) => app.guide.endGuide(o)} returnFocus={app.guide.returnFocus()} />
  {/key}
{/if}
