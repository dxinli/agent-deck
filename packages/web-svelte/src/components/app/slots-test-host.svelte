<script lang="ts">
  // Test-only (slots.svelte.test.ts): the slot marks and a Thinking phrase inside the Slots provider.
  import ToolStatusMark from "@/components/ai-elements/tool/tool-status-mark.svelte";
  import Slots from "./slots.svelte";
  import SlotsTestPhrase from "./slots-test-phrase.svelte";
</script>

<Slots>
  <ToolStatusMark state="input-available" />
  <ToolStatusMark state="output-available" />
  <SlotsTestPhrase turn="prompt-1" />
</Slots>
