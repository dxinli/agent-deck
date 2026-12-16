<script lang="ts">
  import { Message, MessageContent } from "@/components/ai-elements/message";
  import { smoothText } from "@/lib/runes/smooth.svelte";
  import MessageResponse from "@/markdown/message-response.svelte";
  import { FILE_LINK_PROPS } from "@/files/file-links";

  let { text, streaming }: { text: string; streaming: boolean } = $props();
  const smooth = smoothText(() => text, () => streaming);
  const shown = $derived(smooth.current);
  const revealing = $derived(streaming || shown.length < text.length);
  // A text with a `<details>` that streamed stays in streaming mode: the static mode renders another tree, which would remount the cards and close the ones the user opened (GH-1052). The repair of incomplete Markdown stops with the reveal.
  let streamed = false;
  const mode = $derived.by(() => {
    if (revealing && text.includes("<details")) streamed = true;
    return revealing || streamed ? "streaming" : "static";
  });
</script>

<!-- OpenCode text part margin-top 24px, on top of the 12px timeline gap. -->
<Message from="assistant" class="relative mt-6" data-testid="assistant-text" data-part="assistant-text">
  <MessageContent>
    <MessageResponse {mode} isAnimating={revealing} parseIncompleteMarkdown={revealing} {...FILE_LINK_PROPS} children={shown} />
  </MessageContent>
</Message>
