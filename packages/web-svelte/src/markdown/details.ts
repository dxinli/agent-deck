import type { Component } from "svelte";
import type { NodeProps } from "./context";
import Details from "./markdown-details.svelte";

// Collapsible `<details>` sections (GH-1052): pure parts shared by the Svelte renderer; same rules as packages/web/src/markdown-details.tsx.

const FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[`~]*[ \t]*(?=\n|$)|(?![\s\S]))/gm;

/** Whether `text` has more `<details>` opening than closing tags, outside code fences and spans. */
export function hasUnclosedDetails(text: string): boolean {
  if (!text.includes("<details")) return false;
  const plain = text.replace(FENCE, "").replace(/`[^`\n]*`/g, "");
  return (plain.match(/<details[\s>]/gi)?.length ?? 0) > (plain.match(/<\/details\s*>/gi)?.length ?? 0);
}

/** `components` entries of MessageResponse (React DETAILS_COMPONENTS): the card reads its `<summary>` itself. */
export const DETAILS_COMPONENTS: Record<string, Component<NodeProps>> = { details: Details as Component<NodeProps> };

/** Bounded LRU of `<details>` open states keyed by session + part + block (+ node path), so a card scrolled out of
 *  the virtual window and back keeps the user's open/closed choice without growing without bound. */
export const DETAILS_OPEN_MAX = 1000;
const detailsOpen = new Map<string, boolean>();

export function readDetailsOpen(key: string): boolean | undefined {
  if (!detailsOpen.has(key)) return undefined;
  const value = detailsOpen.get(key)!;
  detailsOpen.delete(key);
  detailsOpen.set(key, value);
  return value;
}

export function writeDetailsOpen(key: string, open: boolean): void {
  detailsOpen.delete(key);
  detailsOpen.set(key, open);
  while (detailsOpen.size > DETAILS_OPEN_MAX) detailsOpen.delete(detailsOpen.keys().next().value!);
}
