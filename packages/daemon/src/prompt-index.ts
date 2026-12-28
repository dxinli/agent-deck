// The Turn navigator's full-session prompt index: a compact, CLI-agnostic collector fed by the same normalized Part
// stream every transcript reader already produces (transcript-parts.ts PartWindow). It stores previews only, records
// each anchor's file byte offset for fast jump pages, and answers prefix-delta requests without a second file scan.
import { randomUUID } from "node:crypto";
import type { Part, PromptAnchor, PromptIndexCursor, TuiTranscriptPromptsResult } from "@agent-deck/protocol";

/** Preview caps: the wire and memory stay small; the full text stays in the Transcript Part. */
export const PROMPT_PREVIEW_MAX = 160;
export const ANSWER_PREVIEW_MAX = 240;

/** One indexed anchor with its internal file offset (never sent on the wire). */
export type StoredPromptAnchor = PromptAnchor & { offset?: number };

/** Collapses whitespace and caps a preview without splitting a UTF-16 surrogate pair. */
export function previewText(text: string, max: number): string {
  const flat = /\s{2,}|^\s|\s$|\n|\t|\r/.test(text) ? text.replace(/\s+/g, " ").trim() : text;
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

const wireOf = (a: StoredPromptAnchor): PromptAnchor => ({
  id: a.id,
  question: a.question,
  images: a.images,
  ...(a.answer !== undefined && a.answer !== "" ? { answer: a.answer } : {}),
});

/** Per-transcript prompt collector. `epoch` changes on every rebuild so a client cursor from an old file/branch resets. */
export class PromptIndex {
  readonly epoch: string = randomUUID();
  private anchors: StoredPromptAnchor[] = [];
  private byId = new Map<string, number>();
  /** The open Turn: its anchor and the id of the first top-level assistant_text seen in it. */
  private turn: { index: number; answerId?: string } | undefined;

  get length(): number {
    return this.anchors.length;
  }

  get list(): readonly StoredPromptAnchor[] {
    return this.anchors;
  }

  get(id: string): StoredPromptAnchor | undefined {
    const i = this.byId.get(id);
    return i === undefined ? undefined : this.anchors[i];
  }

  /** `offset`: byte offset of the transcript row that produced `part` (when the reader streams a file). */
  add(part: Part, offset?: number): void {
    if (part.parentId) return; // subagent content is not a user question
    if (part.type === "user_text") {
      // Every top-level user_text ends the previous Turn (even a filtered slash command/injected record): the next
      // assistant text must not attach to the earlier prompt.
      this.turn = undefined;
      if (part.command) return;
      const text = part.text.trim();
      if (!text && part.images.length === 0) return;
      const question = previewText(part.text, PROMPT_PREVIEW_MAX);
      const existing = this.byId.get(part.id);
      if (existing !== undefined) {
        const anchor = this.anchors[existing]!;
        anchor.question = question;
        anchor.images = part.images.length;
        if (offset !== undefined) anchor.offset = offset;
        this.turn = { index: existing };
        return;
      }
      const anchor: StoredPromptAnchor = { id: part.id, question, images: part.images.length, ...(offset !== undefined && { offset }) };
      this.anchors.push(anchor);
      const index = this.anchors.length - 1;
      this.byId.set(part.id, index);
      this.turn = { index };
      return;
    }
    if (part.type === "assistant_text" && this.turn) {
      const anchor = this.anchors[this.turn.index]!;
      if (this.turn.answerId === undefined) {
        this.turn.answerId = part.id;
        const answer = previewText(part.text, ANSWER_PREVIEW_MAX);
        if (answer) anchor.answer = answer;
        return;
      }
      if (this.turn.answerId === part.id) {
        const answer = previewText(part.text, ANSWER_PREVIEW_MAX);
        if (answer) anchor.answer = answer;
        else delete anchor.answer;
      }
    }
  }

  /** The current full list, without internal offsets. */
  snapshot(): PromptAnchor[] {
    return this.anchors.map(wireOf);
  }

  /** Prefix cursor describing a full snapshot. */
  cursor(ids: { transcriptId?: string; branchKey?: string } = {}): PromptIndexCursor {
    const last = this.anchors.at(-1);
    return {
      ...(ids.transcriptId !== undefined && { transcriptId: ids.transcriptId }),
      ...(ids.branchKey !== undefined && { branchKey: ids.branchKey }),
      epoch: this.epoch,
      count: this.anchors.length,
      lastId: last?.id ?? "",
    };
  }

  /** Full reset when the cursor is absent/stale; otherwise only the possibly-changed tail anchor + appended anchors. */
  delta(known: PromptIndexCursor | undefined, ids: { transcriptId?: string; branchKey?: string } = {}): TuiTranscriptPromptsResult {
    const base = {
      ...(ids.transcriptId !== undefined && { transcriptId: ids.transcriptId }),
      ...(ids.branchKey !== undefined && { branchKey: ids.branchKey }),
      epoch: this.epoch,
    };
    const valid =
      known !== undefined &&
      known.epoch === this.epoch &&
      known.transcriptId === ids.transcriptId &&
      known.branchKey === ids.branchKey &&
      Number.isInteger(known.count) &&
      known.count >= 0 &&
      known.count <= this.anchors.length &&
      (known.count === 0 || known.lastId === this.anchors[known.count - 1]!.id);
    if (!valid) return { ...base, reset: true, prompts: this.snapshot() };
    const count = known.count;
    const updated = count > 0 ? [wireOf(this.anchors[count - 1]!)] : [];
    const added = this.anchors.slice(count).map(wireOf);
    return { ...base, ...(updated.length && { updated }), ...(added.length && { added }) };
  }
}
