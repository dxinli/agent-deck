<script lang="ts">
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import type { Part } from "@agent-deck/protocol";
  import { splitUploads } from "@web/mentions.ts";
  import { splitPasted } from "@web/pasted-text.ts";
  import type { SessionView } from "@web/store.ts";
  import { planOfPart } from "@web/viewer.ts";
  import { Message, MessageContent } from "@/components/ai-elements/message";
  import { t } from "@/lib/runes/i18n.svelte";
  import ImageStrip from "./images.svelte";
  import RawPart from "./raw-part.svelte";
  import Timeline from "./timeline.svelte";
  import AssistantText from "./timeline-assistant-text.svelte";
  import BashCard from "./timeline-bash-card.svelte";
  import CompactionDivider from "./timeline-compaction-divider.svelte";
  import PastedBlock from "@/composer/pasted-text.svelte";
  import TurnFooter from "./timeline-turn-footer.svelte";
  import { pastedBlockId } from "@web/pasted-block-id.ts";
  import { resultOf } from "./timeline.ts";
  import SubagentGroup from "./tool-card-subagent-group.svelte";
  import ToolCard from "./tool-card.svelte";
  import UserMarkdown from "./user-markdown.svelte";

  import { DetailsScopeContext, TranscriptSessionContext } from "@/lib/context";
  let { part, view }: { part: Part; view: SessionView } = $props();
  const transcriptSession = TranscriptSessionContext.get();
  DetailsScopeContext.set({
    get current() {
      return transcriptSession?.current ? `${transcriptSession.current}:${part.id}` : undefined;
    },
  });
  const extOf = (name: string) => /\.([^.]+)$/.exec(name)?.[1]!.toUpperCase();

  // A pasted_content block (GH-441) is a collapsed block in place; attached files come from the typed text around it.
  const segments = $derived(part.type === "user_text" ? splitPasted(part.text).map((seg) => (seg.kind === "text" ? { ...seg, ...splitUploads(seg.text) } : seg)) : []);
  const files = $derived(segments.flatMap((seg) => (seg.kind === "text" ? seg.files : [])));
  const shown = $derived(segments.filter((seg) => seg.kind === "paste" || seg.text));
</script>

{#if part.type === "user_text"}
  {#if shown.length > 0 || part.images.length > 0}
    <Message from="user">
      <MessageContent class="[overflow-wrap:anywhere]">
        <ImageStrip images={part.images} partId={part.id} />
        {#each shown as seg, i (i)}
          {#if seg.kind === "paste"}
            <PastedBlock body={seg.body} id={pastedBlockId(part.text, i)} />
          {:else}
            <UserMarkdown text={seg.text} />
          {/if}
        {/each}
      </MessageContent>
    </Message>
  {/if}
  <!-- OpenCode AttachmentCardV2: 160px two-line card (name, type) below the bubble, right-aligned. -->
  {#if files.length > 0}
    <div class="ml-auto flex max-w-[min(82%,64ch)] flex-wrap justify-end gap-2">
      {#each files as f (f.path)}
        <div title={f.name} data-testid="attachment" class="flex w-40 flex-col gap-1.5 rounded-md bg-accent p-2 text-[11px] leading-3 tracking-[0.05px] shadow-[inset_0_0_0_0.5px_var(--border)]">
          <span class="truncate font-medium">{f.name}</span>
          <span class="text-muted-foreground">{extOf(f.name) ?? t("app.timeline.file")}</span>
        </div>
      {/each}
    </div>
  {/if}
{:else if part.type === "assistant_text"}
  <AssistantText text={part.text} streaming={part.streaming} />
{:else if part.type === "tool_call"}
  <ToolCard call={part} result={resultOf(view, part)} plan={planOfPart(view, part)} />
{:else if part.type === "subagent"}
  <SubagentGroup {part} result={resultOf(view, part)}>
    <Timeline {view} parentId={part.id} />
  </SubagentGroup>
{:else if part.type === "turn_result"}
  <TurnFooter {part} />
{:else if part.type === "compaction"}
  <CompactionDivider id={part.id} summary={part.summary} />
{:else if part.type === "turn_interrupted"}
  <div class="text-muted-foreground text-xs" data-testid="turn-interrupted">
    {t("app.timeline.interrupted")}
  </div>
{:else if part.type === "notice"}
  <!-- Claude Code's banner levels: notice in inactive gray, warning prominent. A run of blank lines shows as one. -->
  <div data-testid="notice" class="flex items-start gap-1.5 text-xs {part.level === 'warning' ? 'text-warning' : 'text-muted-foreground'}">
    {#if part.level === "warning"}<TriangleAlertIcon role="img" aria-label={t("app.timeline.warning")} class="mt-px size-3.5 shrink-0" />{/if}<span class="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{part.text.replace(/\n{3,}/g, "\n\n")}</span>
  </div>
{:else if part.type === "raw"}
  <RawPart message={part.message} />
{:else if part.type === "bash"}
  <BashCard {part} />
{/if}
