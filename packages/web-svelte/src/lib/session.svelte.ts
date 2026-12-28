import type { TimelineItem } from "@web/store.ts";

/** Stable key of a timeline item for keyed `{#each}`. */
export const itemKey = (item: TimelineItem): string => (item.kind === "part" ? item.part.id : item.id);
