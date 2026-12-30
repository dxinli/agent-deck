// Shared pure Work identity helpers (no Svelte): the parent/group key of a Spec or wayfinder map.
import type { SpecSummary, WorkSpecSummary } from "@agent-deck/protocol";

/** The identity of a Spec in work lists and parent relations (`github:<id>` or `scratch:<slug>`). */
export const workSpecKey = (spec: WorkSpecSummary | SpecSummary): string => (spec.source === "github" ? `github:${spec.id}` : `scratch:${spec.slug}`);
