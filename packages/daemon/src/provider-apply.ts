// Provider apply (ADR-0049): the user-triggered narrow write layer that parses files picked in the browser and merges the
// Provider profile into the Hub's user-level CLI configs. No provider storage, no Side writes, no CLI calls, no logs of content.
// Shared core lives in provider-apply-core/-files; Claude, Codex and Pi formats each have their own module.
import type { ProviderApplyInput, ProviderApplyPreviewResult, ProviderApplyResult } from "@agent-deck/protocol";
import { type ProviderApplyDirs, type ProviderPlan, validateProviderInput } from "./provider-apply-core.ts";
import { writeProviderFiles } from "./provider-apply-files.ts";
import { buildClaudePlan } from "./provider-apply-claude.ts";
import { buildCodexPlan } from "./provider-apply-codex.ts";
import { buildPiPlan } from "./provider-apply-pi.ts";

export { ProviderApplyError } from "./provider-apply-core.ts";

function buildPlan(dirs: ProviderApplyDirs, input: ProviderApplyInput): ProviderPlan {
  if (input.cli === "claude") return buildClaudePlan(dirs, input);
  if (input.cli === "codex") return buildCodexPlan(dirs, input);
  return buildPiPlan(dirs, input);
}

/** Parses and diffs without writing anything. */
export function previewProvider(dirs: ProviderApplyDirs, rawInput: unknown): ProviderApplyPreviewResult {
  return buildPlan(dirs, validateProviderInput(rawInput)).preview;
}

/** Re-validates the uploaded content and writes the Hub CLI config when it differs (backup + atomic replace, 0600). */
export function applyProvider(dirs: ProviderApplyDirs, rawInput: unknown, now: () => Date = () => new Date()): ProviderApplyResult {
  const plan = buildPlan(dirs, validateProviderInput(rawInput));
  if (!plan.changed || !plan.writes.length) return { cli: plan.cli, changed: false, backups: [] };
  const backups = writeProviderFiles(plan.writes, now);
  return { cli: plan.cli, changed: true, backups };
}
