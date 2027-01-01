// Provider apply shared core (ADR-0049): errors, input validation and size caps, redaction, nested field-level diffs and
// JSON target helpers shared by the Claude, Codex and Pi format modules. No provider content is logged or stored.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  MAX_PROVIDER_APPLY_BYTES,
  MAX_PROVIDER_APPLY_TOTAL_BYTES,
  type ProviderApplyDiff,
  type ProviderApplyInput,
  type ProviderApplyPreviewResult,
  type ProviderApplySummaryItem,
} from "@agent-deck/protocol";

/** The protocol error codes Provider apply can return (wire strings unchanged). */
export type ProviderApplyErrorCode = "bad_request" | "too_large" | "bad_provider" | "target_invalid" | "write_failed";
/** The Hub user-level CLI config directories this daemon may write (resolved by the daemon, never by the browser). */
export type ProviderApplyDirs = { claudeDir: string; codexHome: string; piAgentDir: string };

/** A Provider apply failure as the wire sees it; the message never contains uploaded content or credential values. */
export class ProviderApplyError extends Error {
  constructor(
    public readonly code: ProviderApplyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProviderApplyError";
  }
}

export const fail = (code: ProviderApplyErrorCode, message: string): never => {
  throw new ProviderApplyError(code, message);
};

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export type ProviderPresence = { present: boolean; value?: unknown };
export const absent: ProviderPresence = { present: false };
export const present = (value: unknown): ProviderPresence => ({ present: true, value });

const isNonEmptyContainer = (value: unknown): value is Record<string, unknown> | unknown[] =>
  Array.isArray(value) ? value.length > 0 : isObj(value) && Object.keys(value).length > 0;
const containerKeys = (value: Record<string, unknown> | unknown[]): string[] => (Array.isArray(value) ? value.map((_, i) => String(i)) : Object.keys(value));
const containerHas = (value: Record<string, unknown> | unknown[], key: string): boolean =>
  Array.isArray(value) ? Number(key) < value.length : Object.hasOwn(value, key);
const containerGet = (value: Record<string, unknown> | unknown[], key: string): unknown => (Array.isArray(value) ? value[Number(key)] : value[key]);

/** Whether a profile key holds a credential (token, API key, secret, password, auth header, ...). */
function isSecretProviderKey(key: string): boolean {
  const k = key.toLowerCase();
  if (/(token|secret|password|passwd|credential|authorization|cookie|bearer|header)/.test(k)) return true;
  if (/(^|[._\-\s])(api|access|private|secret|auth|env)?_?key($|[._\-\s])/.test(k)) return true;
  if (k.length > 3 && k.endsWith("key")) return true;
  if (/(^|[._\-\s])(auth|authorization)($|[._\-\s])/.test(k)) return true;
  return false;
}

/** Masks URL userinfo/query/fragment of a non-secret string so a base URL cannot carry a credential into the preview. */
function redactProviderUrl(value: string): string {
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const u = new URL(value);
    if (!u.username && !u.password && !u.search && !u.hash) return value;
    if (u.username) u.username = "***";
    if (u.password) u.password = "***";
    for (const key of new Set(u.searchParams.keys())) u.searchParams.set(key, "***");
    if (u.hash) u.hash = "#***";
    return u.toString();
  } catch {
    return value;
  }
}

/** A display value for a diff/summary entry, redacted when any path segment names a credential. */
export function displayProviderValue(secretPath: string[], value: unknown): { value: string; secret?: true } {
  if (secretPath.some((p) => isSecretProviderKey(p))) return { value: "***", secret: true };
  const text = typeof value === "string" ? value : typeof value === "undefined" ? "undefined" : JSON.stringify(value);
  return { value: redactProviderUrl(text ?? "null") };
}

/** One field-level diff when `before`/`after` differ; absent positions are `present: false`. */
export function providerFieldDiff(
  path: string,
  before: ProviderPresence,
  after: ProviderPresence,
  secretPath: string[] = path.split("."),
): ProviderApplyDiff | undefined {
  if (before.present && after.present && isDeepStrictEqual(before.value, after.value)) return undefined;
  if (!before.present && !after.present) return undefined;
  const change: ProviderApplyDiff["change"] = !before.present ? "add" : !after.present ? "remove" : "update";
  const b = before.present ? displayProviderValue(secretPath, before.value) : undefined;
  const a = after.present ? displayProviderValue(secretPath, after.value) : undefined;
  return {
    path,
    change,
    ...(b ? { before: b.value } : {}),
    ...(a ? { after: a.value } : {}),
    ...(a?.secret || b?.secret ? { secret: true as const } : {}),
  };
}

/** Flattens a nested table or array for the preview summary, redacting credentials by their own key path (not provider ids). */
export function flattenNestedSummary(displayPath: string[], secretPath: string[], value: unknown, out: ProviderApplySummaryItem[]): void {
  if (isNonEmptyContainer(value)) {
    for (const key of containerKeys(value)) flattenNestedSummary([...displayPath, key], [...secretPath, key], containerGet(value, key), out);
    return;
  }
  out.push({ key: displayPath.join("."), ...displayProviderValue(secretPath, value) });
}

function collectNestedAdds(displayPath: string[], secretPath: string[], value: unknown, out: ProviderApplyDiff[]): void {
  if (isNonEmptyContainer(value)) {
    for (const key of containerKeys(value)) collectNestedAdds([...displayPath, key], [...secretPath, key], containerGet(value, key), out);
    return;
  }
  const d = providerFieldDiff(displayPath.join("."), absent, present(value), secretPath);
  if (d) out.push(d);
}

function collectNestedRemoves(displayPath: string[], secretPath: string[], value: unknown, out: ProviderApplyDiff[]): void {
  if (isNonEmptyContainer(value)) {
    for (const key of containerKeys(value)) collectNestedRemoves([...displayPath, key], [...secretPath, key], containerGet(value, key), out);
    return;
  }
  const d = providerFieldDiff(displayPath.join("."), present(value), absent, secretPath);
  if (d) out.push(d);
}

/** Field-level diff for nested tables/arrays (Codex provider/agents and Pi providers), redacting credentials by key path. */
export function diffNestedValues(displayPath: string[], secretPath: string[], before: ProviderPresence, after: ProviderPresence, out: ProviderApplyDiff[]): void {
  const bContainer = before.present && isNonEmptyContainer(before.value);
  const aContainer = after.present && isNonEmptyContainer(after.value);
  if (bContainer && aContainer) {
    const b = before.value as Record<string, unknown> | unknown[];
    const a = after.value as Record<string, unknown> | unknown[];
    const aKeys = containerKeys(a);
    const keys = [...aKeys, ...containerKeys(b).filter((k) => !aKeys.includes(k))];
    for (const k of keys) {
      diffNestedValues(
        [...displayPath, k],
        [...secretPath, k],
        { present: containerHas(b, k), value: containerGet(b, k) },
        { present: containerHas(a, k), value: containerGet(a, k) },
        out,
      );
    }
    return;
  }
  if (!before.present && aContainer) return collectNestedAdds(displayPath, secretPath, after.value, out);
  if (!after.present && bContainer) return collectNestedRemoves(displayPath, secretPath, before.value, out);
  const d = providerFieldDiff(displayPath.join("."), before, after, secretPath);
  if (d) out.push(d);
}

/** Rejects a catalog/aux file name that could escape its config directory. Returns the safe file name. */
export function safeProviderFileName(name: unknown, label = "file name"): string {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) return fail("bad_provider", `${label} must be a non-empty file name`);
  if (name === "." || name.includes("..") || name.includes("/") || name.includes("\\") || name.includes("\0")) return fail("bad_provider", `${label} must be a plain file name`);
  if (/^[A-Za-z]:/.test(name) || /[\0-\x1f\x7f]/.test(name) || name.trim() === "") return fail("bad_provider", `${label} must be a plain file name`);
  return name;
}

/** Validates the request shape and size caps before any parsing; returns the normalized input. */
export function validateProviderInput(raw: unknown): ProviderApplyInput {
  if (!isObj(raw)) return fail("bad_request", "input must be an object");
  // Size cap covers the whole input object, including fields that are not recognized (e.g. client-supplied paths or padding).
  let serializedBytes: number;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(raw) ?? "null", "utf8");
  } catch {
    serializedBytes = Infinity;
  }
  if (serializedBytes > MAX_PROVIDER_APPLY_TOTAL_BYTES) return fail("too_large", `input exceeds the ${MAX_PROVIDER_APPLY_TOTAL_BYTES} byte limit`);
  const text = (key: string, required: boolean): string | undefined => {
    const v = raw[key];
    if (v === undefined && !required) return undefined;
    if (typeof v !== "string") return fail("bad_request", `input.${key} must be a string`);
    return v;
  };
  let input: ProviderApplyInput;
  if (raw.cli === "claude") {
    input = { cli: "claude", settings: text("settings", true)! };
  } else if (raw.cli === "codex") {
    const config = text("config", true)!;
    const catalog = text("catalog", false);
    input = { cli: "codex", config, ...(catalog !== undefined && { catalog }) };
  } else if (raw.cli === "pi") {
    const models = text("models", true)!;
    const settings = text("settings", false);
    input = { cli: "pi", models, ...(settings !== undefined && { settings }) };
  } else return fail("bad_request", "input.cli must be claude, codex, or pi");

  // Sizes are UTF-8 bytes of the uploaded files; checked before parse so `too_large` never depends on valid JSON/TOML.
  let total = 0;
  const check = (value: string | undefined, label: string) => {
    if (value === undefined) return;
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > MAX_PROVIDER_APPLY_BYTES) return fail("too_large", `${label} exceeds the ${MAX_PROVIDER_APPLY_BYTES} byte limit`);
    total += bytes;
  };
  if (input.cli === "claude") check(input.settings, "settings.json");
  else if (input.cli === "codex") (check(input.config, "config.toml"), check(input.catalog, "model catalog"));
  else (check(input.models, "models.json"), check(input.settings, "settings.json"));
  if (total > MAX_PROVIDER_APPLY_TOTAL_BYTES) return fail("too_large", `uploaded files exceed the ${MAX_PROVIDER_APPLY_TOTAL_BYTES} byte limit`);
  return input;
}

/** Parses an uploaded JSON object without ever echoing the content in the error. */
export function parseProviderJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("bad_provider", `${label} is not valid JSON`);
  }
  if (!isObj(parsed)) return fail("bad_provider", `${label} must be a JSON object`);
  return parsed;
}

/** Reads an existing Hub config as a JSON object; missing is `{}`, unreadable/invalid is `target_invalid` (never overwritten). */
export function readProviderJsonTarget(file: string, label: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    return fail("target_invalid", `Could not read the Hub ${label}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail("target_invalid", `The Hub ${label} is not valid JSON`);
  }
  if (!isObj(parsed)) return fail("target_invalid", `The Hub ${label} is not a JSON object`);
  return parsed;
}

/** Replaces one top-level key in place (keeping other keys and their order) or appends it. */
export const withTopLevel = (obj: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> =>
  Object.hasOwn(obj, key)
    ? Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, k === key ? value : v]))
    : Object.fromEntries([...Object.entries(obj), [key, value]]);

export type ProviderWrite = { file: string; text: string };
export type ProviderPlan = { cli: ProviderApplyInput["cli"]; changed: boolean; preview: ProviderApplyPreviewResult; writes: ProviderWrite[] };
