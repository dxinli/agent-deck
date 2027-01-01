// Provider apply for Claude (ADR-0049): the uploaded settings.json env object replaces the Hub env while other
// top-level settings stay untouched.
import { join } from "node:path";
import { type ProviderApplyInput, type ProviderApplySummary, type ProviderApplySummaryItem } from "@agent-deck/protocol";
import {
  displayProviderValue,
  fail,
  isObj,
  parseProviderJsonObject,
  providerFieldDiff,
  readProviderJsonTarget,
  withTopLevel,
  type ProviderApplyDirs,
  type ProviderPlan,
} from "./provider-apply-core.ts";
/** Claude: upload must be a JSON object whose `env` is an object (empty allowed); writing replaces `env` and keeps other top-level keys. */
export function buildClaudePlan(dirs: ProviderApplyDirs, input: Extract<ProviderApplyInput, { cli: "claude" }>): ProviderPlan {
  const uploaded = parseProviderJsonObject(input.settings, "Claude settings.json");
  if (!isObj(uploaded.env)) return fail("bad_provider", "Claude settings.json must contain an env object");
  const env = uploaded.env;
  const targetFile = join(dirs.claudeDir, "settings.json");
  const target = readProviderJsonTarget(targetFile, "Claude settings.json");
  if (Object.hasOwn(target, "env") && !isObj(target.env)) return fail("target_invalid", "The Hub Claude settings.json has an env that is not an object");
  const targetEnv = isObj(target.env) ? target.env : {};

  const keys = [...new Set([...Object.keys(env), ...Object.keys(targetEnv)])];
  const diff = keys.flatMap((key) => {
    const d = providerFieldDiff(
      `env.${key}`,
      { present: Object.hasOwn(targetEnv, key), value: targetEnv[key] },
      { present: Object.hasOwn(env, key), value: env[key] },
    );
    return d ? [d] : [];
  });
  const items: ProviderApplySummaryItem[] = Object.keys(env).map((key) => ({ key: `env.${key}`, ...displayProviderValue(["env", key], env[key]) }));
  const summary: ProviderApplySummary = { cli: "claude", files: ["settings.json"], fields: Object.keys(env).length, items };
  const changed = diff.length > 0;
  const nextText = changed ? JSON.stringify(withTopLevel(target, "env", env), null, 2) + "\n" : undefined;
  return {
    cli: "claude",
    changed,
    preview: { cli: "claude", summary, diff, changed },
    writes: nextText === undefined ? [] : [{ file: targetFile, text: nextText }],
  };
}