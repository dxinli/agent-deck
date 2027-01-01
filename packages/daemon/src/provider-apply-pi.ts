// Provider apply for Pi (ADR-0049): merge models.json providers (same key overrides, Hub-only kept) and the three
// optional settings.json fields while preserving every other Pi setting and file.
import { join } from "node:path";
import { type ProviderApplyDiff, type ProviderApplyInput, type ProviderApplySummary, type ProviderApplySummaryItem } from "@agent-deck/protocol";
import {
  absent,
  diffNestedValues,
  displayProviderValue,
  fail,
  flattenNestedSummary,
  isObj,
  parseProviderJsonObject,
  present,
  providerFieldDiff,
  readProviderJsonTarget,
  withTopLevel,
  type ProviderApplyDirs,
  type ProviderPlan,
  type ProviderWrite,
} from "./provider-apply-core.ts";
const PI_SETTINGS_FIELDS = ["defaultProvider", "defaultModel", "enabledModels"] as const;

/** Validates one Pi models.json provider entry (and nested models/headers) without echoing uploaded values. */
function validatePiProviderEntry(entry: unknown, code: "bad_provider" | "target_invalid", label: string): void {
  const bad = (message: string): never => fail(code, `${label} ${message}`);
  if (!isObj(entry)) return bad("provider entries must be objects");
  for (const field of ["name", "baseUrl", "apiKey", "api"] as const) {
    if (Object.hasOwn(entry, field) && (typeof entry[field] !== "string" || entry[field] === "")) return bad(`provider ${field} must be a non-empty string`);
  }
  if (Object.hasOwn(entry, "headers")) {
    const headers = entry.headers;
    if (!isObj(headers)) return bad("provider headers must be an object of strings");
    for (const value of Object.values(headers)) if (typeof value !== "string") return bad("provider headers must be an object of strings");
  }
  if (Object.hasOwn(entry, "authHeader") && typeof entry.authHeader !== "boolean") return bad("provider authHeader must be a boolean");
  if (Object.hasOwn(entry, "oauth") && typeof entry.oauth !== "string") return bad("provider oauth must be a string");
  for (const field of ["compat", "modelOverrides", "imageModelOverrides", "classifierModelOverrides"] as const) {
    if (!Object.hasOwn(entry, field)) continue;
    if (!isObj(entry[field])) return bad(`provider ${field} must be an object`);
    if (field !== "compat") {
      for (const override of Object.values(entry[field] as Record<string, unknown>)) {
        if (!isObj(override)) return bad(`provider ${field} values must be objects`);
      }
    }
  }
  if (!Object.hasOwn(entry, "models")) return;
  const models = entry.models;
  if (!Array.isArray(models)) return bad("provider models must be an array");
  for (const model of models) {
    if (!isObj(model)) return bad("model entries must be objects");
    if (typeof model.id !== "string" || model.id === "") return bad("model entries must have a non-empty string id");
    if (Object.hasOwn(model, "type") && model.type !== "chat" && model.type !== "image" && model.type !== "classifier") {
      return bad("model type must be chat, image, or classifier");
    }
    for (const field of ["name", "api", "baseUrl"] as const) {
      if (Object.hasOwn(model, field) && (typeof model[field] !== "string" || model[field] === "")) return bad(`model ${field} must be a non-empty string`);
    }
    if (Object.hasOwn(model, "reasoning") && typeof model.reasoning !== "boolean") return bad("model reasoning must be a boolean");
    for (const field of ["contextWindow", "maxTokens"] as const) {
      if (Object.hasOwn(model, field) && (typeof model[field] !== "number" || !Number.isFinite(model[field]) || (model[field] as number) <= 0)) {
        return bad(`model ${field} must be a positive number`);
      }
    }
    for (const field of ["input", "output"] as const) {
      if (!Object.hasOwn(model, field)) continue;
      const modalities = model[field];
      if (!Array.isArray(modalities) || modalities.some((m) => m !== "text" && m !== "image")) return bad(`model ${field} must be an array of text/image modalities`);
    }
    if (Object.hasOwn(model, "headers")) {
      const headers = model.headers;
      if (!isObj(headers)) return bad("model headers must be an object of strings");
      for (const value of Object.values(headers)) if (typeof value !== "string") return bad("model headers must be an object of strings");
    }
    if (Object.hasOwn(model, "cost") && !isObj(model.cost)) return bad("model cost must be an object");
  }
}

function validatePiProviderObject(providers: unknown, code: "bad_provider" | "target_invalid", label: string): Record<string, unknown> {
  if (!isObj(providers)) return fail(code, `${label} providers must be an object`);
  for (const entry of Object.values(providers)) validatePiProviderEntry(entry, code, label);
  return providers;
}

/** Extracts the present defaultProvider/defaultModel/enabledModels fields from an uploaded Pi settings.json. */
function extractPiSettings(text: string): Record<string, unknown> {
  const uploaded = parseProviderJsonObject(text, "Pi settings.json");
  const patch: Record<string, unknown> = {};
  if (Object.hasOwn(uploaded, "defaultProvider")) {
    if (typeof uploaded.defaultProvider !== "string") return fail("bad_provider", "Pi settings.json defaultProvider must be a string");
    patch.defaultProvider = uploaded.defaultProvider;
  }
  if (Object.hasOwn(uploaded, "defaultModel")) {
    if (typeof uploaded.defaultModel !== "string") return fail("bad_provider", "Pi settings.json defaultModel must be a string");
    patch.defaultModel = uploaded.defaultModel;
  }
  if (Object.hasOwn(uploaded, "enabledModels")) {
    const models = uploaded.enabledModels;
    if (!Array.isArray(models) || models.some((m) => typeof m !== "string")) return fail("bad_provider", "Pi settings.json enabledModels must be an array of strings");
    patch.enabledModels = models;
  }
  return patch;
}

/** Pi: models.json providers merge (same key overrides, Hub-only kept) + optional settings.json three-field merge. */
export function buildPiPlan(dirs: ProviderApplyDirs, input: Extract<ProviderApplyInput, { cli: "pi" }>): ProviderPlan {
  const uploadedModels = parseProviderJsonObject(input.models, "Pi models.json");
  if (!Object.hasOwn(uploadedModels, "providers")) return fail("bad_provider", "Pi models.json must contain a providers object");
  const uploadedProviders = validatePiProviderObject(uploadedModels.providers, "bad_provider", "Pi models.json");

  const modelsFile = join(dirs.piAgentDir, "models.json");
  const modelsTarget = readProviderJsonTarget(modelsFile, "Pi models.json");
  if (Object.hasOwn(modelsTarget, "providers") && !isObj(modelsTarget.providers)) return fail("target_invalid", "The Hub Pi models.json has a providers that is not an object");
  const targetProviders = isObj(modelsTarget.providers) ? validatePiProviderObject(modelsTarget.providers, "target_invalid", "The Hub Pi models.json") : {};
  const mergedProviders = Object.fromEntries([
    ...Object.entries(targetProviders).map(([key, value]) => [key, Object.hasOwn(uploadedProviders, key) ? uploadedProviders[key] : value] as const),
    ...Object.entries(uploadedProviders).filter(([key]) => !Object.hasOwn(targetProviders, key)),
  ]);

  const summaryItems: ProviderApplySummaryItem[] = [];
  for (const [id, value] of Object.entries(uploadedProviders)) flattenNestedSummary(["providers", id], [], value, summaryItems);

  const modelsDiff: ProviderApplyDiff[] = [];
  for (const [id, value] of Object.entries(uploadedProviders)) {
    const existing = Object.hasOwn(targetProviders, id);
    diffNestedValues(["providers", id], [], existing ? present(targetProviders[id]) : absent, present(value), modelsDiff);
  }

  let settingsFile: string | undefined;
  let settingsText: string | undefined;
  const settingsDiff: ProviderApplyDiff[] = [];
  if (input.settings !== undefined) {
    const patch = extractPiSettings(input.settings);
    for (const [field, value] of [
      ["defaultProvider", patch.defaultProvider],
      ["defaultModel", patch.defaultModel],
      ["enabledModels", patch.enabledModels],
    ] as const) {
      if (!Object.hasOwn(patch, field)) continue;
      summaryItems.push({ key: `settings.${field}`, ...displayProviderValue([field], value) });
    }
    if (Object.keys(patch).length > 0) {
      settingsFile = join(dirs.piAgentDir, "settings.json");
      const settingsTarget = readProviderJsonTarget(settingsFile, "Pi settings.json");
      for (const field of ["defaultProvider", "defaultModel"] as const) {
        if (Object.hasOwn(settingsTarget, field) && typeof settingsTarget[field] !== "string") return fail("target_invalid", `The Hub Pi settings.json has an invalid ${field}`);
      }
      if (Object.hasOwn(settingsTarget, "enabledModels")) {
        const models = settingsTarget.enabledModels;
        if (!Array.isArray(models) || models.some((m) => typeof m !== "string")) return fail("target_invalid", "The Hub Pi settings.json has an invalid enabledModels");
      }
      for (const field of PI_SETTINGS_FIELDS) {
        if (!Object.hasOwn(patch, field)) continue;
        const d = providerFieldDiff(
          `settings.${field}`,
          { present: Object.hasOwn(settingsTarget, field), value: settingsTarget[field] },
          { present: true, value: patch[field] },
        );
        if (d) settingsDiff.push(d);
      }
      if (settingsDiff.length > 0) {
        let next = settingsTarget;
        for (const field of PI_SETTINGS_FIELDS) if (Object.hasOwn(patch, field)) next = withTopLevel(next, field, patch[field]);
        settingsText = JSON.stringify(next, null, 2) + "\n";
      }
    }
  }

  const diff = [...modelsDiff, ...settingsDiff];
  const changed = diff.length > 0;
  const writes: ProviderWrite[] = [];
  if (modelsDiff.length > 0) writes.push({ file: modelsFile, text: JSON.stringify(withTopLevel(modelsTarget, "providers", mergedProviders), null, 2) + "\n" });
  if (settingsDiff.length > 0 && settingsFile !== undefined && settingsText !== undefined) writes.push({ file: settingsFile, text: settingsText });
  const summary: ProviderApplySummary = {
    cli: "pi",
    files: input.settings !== undefined ? ["models.json", "settings.json"] : ["models.json"],
    fields: summaryItems.length,
    items: summaryItems,
  };
  return { cli: "pi", changed, preview: { cli: "pi", summary, diff, changed }, writes };
}