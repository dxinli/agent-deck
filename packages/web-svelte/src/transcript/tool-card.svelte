<script lang="ts">
  // Tool cards, context groups and thinking blocks (docs/spec.md "Message model", "Session view UX").
  // `awaiting`: the call waits for a permission answer, so the card is held open; except an Edit/Write with a diff,
  // which stays collapsed because the permission panel shows that diff (GH-86); a click still expands it.
  import type { ToolCall } from "@web/store.ts";
  import PlainToolCard from "./tool-card-plain-tool-card.svelte";
  import type { ToolResult, RunSteps } from "./tool-card.types.ts";

  interface Props {
    call: ToolCall;
    result?: ToolResult;
    awaiting?: boolean;
    /** An ExitPlanMode call's plan (planOfPart); absent: its `input.plan`. */
    plan?: string;
    /** An inline_task call's child steps (GH-734). */
    run?: RunSteps;
  }

  let { call, result, awaiting, plan }: Props = $props();
</script>

<PlainToolCard {call} {result} {awaiting} {plan} />
