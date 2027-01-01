// Provider apply (ADR-0049): the user-triggered narrow write layer that parses files picked in the browser and merges the
// Provider profile into the Hub's user-level CLI configs. No provider storage, no Side writes, no CLI calls, no logs of content.
// Shared by Claude (settings.json env), Codex (config.toml + optional catalog) and Pi (models.json providers + optional settings.json).
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
  MAX_PROVIDER_APPLY_BYTES,
  MAX_PROVIDER_APPLY_TOTAL_BYTES,
  type ProviderApplyDiff,
  type ProviderApplyInput,
  type ProviderApplyPreviewResult,
  type ProviderApplyResult,
  type ProviderApplySummary,
  type ProviderApplySummaryItem,
} from "@agent-deck/protocol";

/** The Hub user-level CLI config directories this daemon may write (resolved by the daemon, never by the browser). */
export type ProviderApplyDirs = { claudeDir: string; codexHome: string; piAgentDir: string };

/** A Provider apply failure as the wire sees it; the message never contains uploaded content or credential values. */
export class ProviderApplyError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProviderApplyError";
  }
}

const fail = (code: string, message: string): never => {
  throw new ProviderApplyError(code, message);
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Whether a profile key holds a credential (token, API key, secret, password, auth header, ...). */
export function isSecretProviderKey(key: string): boolean {
  const k = key.toLowerCase();
  if (/(token|secret|password|passwd|credential|authorization|cookie|bearer|header)/.test(k)) return true;
  if (/(^|[._\-\s])(api|access|private|secret|auth|env)?_?key($|[._\-\s])/.test(k)) return true;
  if (k.length > 3 && k.endsWith("key")) return true;
  if (/(^|[._\-\s])(auth|authorization)($|[._\-\s])/.test(k)) return true;
  return false;
}

/** Masks URL userinfo/query/fragment of a non-secret string so a base URL cannot carry a credential into the preview. */
export function redactProviderUrl(value: string): string {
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
export function displayProviderValue(path: string[], value: unknown, secretPath: string[] = path): { value: string; secret?: true } {
  if (secretPath.some((p) => isSecretProviderKey(p))) return { value: "***", secret: true };
  const text = typeof value === "string" ? value : typeof value === "undefined" ? "undefined" : JSON.stringify(value);
  return { value: redactProviderUrl(text ?? "null") };
}

/** One field-level diff when `before`/`after` differ; absent positions are `present: false`. */
export function providerFieldDiff(
  path: string,
  before: { present: boolean; value?: unknown },
  after: { present: boolean; value?: unknown },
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

/** The compact UTC timestamp used in backup names (`settings.json.2027-01-01T00-00-00-000Z.bak`). */
export const providerBackupStamp = (date: Date): string => date.toISOString().replace(/[:.]/g, "-");

/** Creates a same-directory timestamped backup (`0600`, never overwriting an existing backup); returns its basename. */
export function createProviderBackup(file: string, content: string, now: () => Date = () => new Date()): string {
  const dir = dirname(file);
  const base = `${basename(file)}.${providerBackupStamp(now())}`;
  for (let n = 0; n < 1000; n++) {
    const backup = join(dir, `${base}${n ? `-${n}` : ""}.bak`);
    try {
      writeFileSync(backup, content, { flag: "wx", mode: 0o600 });
      chmodSync(backup, 0o600);
      return basename(backup);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      return fail("write_failed", "Could not back up the Hub config file");
    }
  }
  return fail("write_failed", "Could not back up the Hub config file");
}

export type ProviderWrite = { file: string; text: string };

/**
 * Writes changed files safely: prepare same-directory `0600` temp files first, back up existing targets (`0600` timestamped,
 * same directory) before replacing, then rename atomically. On any failure the original targets stay unchanged and temp files
 * (plus backups from the failed attempt) are cleaned up. Returns the backup basenames created.
 */
export function writeProviderFiles(targets: ProviderWrite[], now: () => Date = () => new Date()): string[] {
  const pending: { file: string; text: string; tmp: string; existed: boolean; oldText?: string; backup?: string }[] = [];
  const renamed: typeof pending = [];
  try {
    for (const t of targets) {
      let current: string | undefined;
      try {
        current = readFileSync(t.file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail("write_failed", "Could not read the Hub config file");
      }
      if (current === t.text) continue;
      mkdirSync(dirname(t.file), { recursive: true, mode: 0o700 });
      const tmp = `${t.file}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(tmp, t.text, { flag: "wx", mode: 0o600 });
      pending.push({ file: t.file, text: t.text, tmp, existed: current !== undefined, ...(current !== undefined && { oldText: current }) });
      chmodSync(tmp, 0o600);
    }
    if (!pending.length) return [];
    for (const p of pending) {
      if (p.existed && p.oldText !== undefined) p.backup = createProviderBackup(p.file, p.oldText, now);
    }
    for (const p of pending) {
      renameSync(p.tmp, p.file);
      renamed.push(p);
      chmodSync(p.file, 0o600);
    }
    return pending.flatMap((p) => (p.backup ? [p.backup] : []));
  } catch (e) {
    for (const p of pending) {
      try {
        rmSync(p.tmp, { force: true });
      } catch {}
    }
    for (const p of renamed.reverse()) {
      try {
        if (p.existed && p.oldText !== undefined) {
          const restore = `${p.file}.${randomBytes(6).toString("hex")}.tmp`;
          writeFileSync(restore, p.oldText, { flag: "wx", mode: 0o600 });
          renameSync(restore, p.file);
        } else rmSync(p.file, { force: true });
      } catch {}
    }
    for (const p of pending) {
      if (p.backup) {
        try {
          rmSync(join(dirname(p.file), p.backup), { force: true });
        } catch {}
      }
    }
    if (e instanceof ProviderApplyError) throw e;
    return fail("write_failed", "Could not write the Hub config file");
  }
}

type ProviderPlan = { cli: ProviderApplyInput["cli"]; changed: boolean; preview: ProviderApplyPreviewResult; writes: ProviderWrite[] };

const CODEX_PROVIDER_KEYS = [
  "model_provider",
  "model",
  "model_reasoning_effort",
  "model_context_window",
  "model_auto_compact_token_limit",
  "default_subagent_model",
  "model_catalog_json",
] as const;

/** Converts smol-toml's null-prototype tables to plain objects so equality and JSON display behave uniformly. */
function normalizeTomlValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeTomlValue);
  if (isObj(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeTomlValue(v)]));
  }
  return value;
}

/** Parses TOML without ever putting the parser's content-bearing message (or the upload) into the error. */
function parseProviderTomlObject(text: string, label: string, code: "bad_provider" | "target_invalid"): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseToml(text);
  } catch {
    return fail(code, `${label} is not valid TOML`);
  }
  const normalized = normalizeTomlValue(parsed);
  if (!isObj(normalized)) return fail(code, `${label} must be a TOML table`);
  return normalized;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isTomlNonNegativeInteger = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function validateCodexTopValue(key: string, value: unknown): unknown {
  if (key === "model_context_window" || key === "model_auto_compact_token_limit") {
    if (!isTomlNonNegativeInteger(value)) return fail("bad_provider", `Codex config.toml ${key} must be a non-negative integer`);
    return value;
  }
  if (key === "model_provider") {
    if (!isNonEmptyString(value)) return fail("bad_provider", "Codex config.toml model_provider must be a non-empty string");
    return value;
  }
  if (key === "model_catalog_json") {
    if (typeof value !== "string") return fail("bad_provider", "Codex config.toml model_catalog_json must be a string");
    return safeProviderFileName(value, "model_catalog_json");
  }
  if (typeof value !== "string") return fail("bad_provider", `Codex config.toml ${key} must be a string`);
  return value;
}

function validateCodexProviderSection(section: Record<string, unknown>): void {
  for (const field of ["name", "base_url", "env_key", "wire_api", "experimental_bearer_token"]) {
    if (Object.hasOwn(section, field) && typeof section[field] !== "string") return fail("bad_provider", `Codex model_providers.${field} must be a string`);
  }
  for (const field of ["http_headers", "env_http_headers", "query_params"]) {
    if (!Object.hasOwn(section, field)) continue;
    const headers = section[field];
    if (!isObj(headers)) return fail("bad_provider", `Codex model_providers.${field} must be a table`);
    for (const value of Object.values(headers)) {
      if (typeof value !== "string") return fail("bad_provider", `Codex model_providers.${field} values must be strings`);
    }
  }
  if (Object.hasOwn(section, "requires_openai_auth") && typeof section.requires_openai_auth !== "boolean") {
    return fail("bad_provider", "Codex model_providers.requires_openai_auth must be a boolean");
  }
  for (const field of ["request_max_retries", "stream_max_retries", "stream_idle_timeout_ms"]) {
    if (Object.hasOwn(section, field) && !isTomlNonNegativeInteger(section[field])) return fail("bad_provider", `Codex model_providers.${field} must be a non-negative integer`);
  }
}

type CodexProfile = {
  top: Record<string, unknown>;
  provider?: { id: string; value: Record<string, unknown> };
  agents?: Record<string, unknown>;
};

/** Extracts the Codex Provider profile from the uploaded config.toml: provider keys, the pointed provider table and [agents]. */
function extractCodexProfile(text: string): CodexProfile {
  const root = parseProviderTomlObject(text, "Codex config.toml", "bad_provider");
  if (Object.hasOwn(root, "model_providers") && !isObj(root.model_providers)) return fail("bad_provider", "Codex config.toml model_providers must be a table");
  if (Object.hasOwn(root, "agents") && !isObj(root.agents)) return fail("bad_provider", "Codex config.toml agents must be a table");
  const top: Record<string, unknown> = {};
  for (const key of CODEX_PROVIDER_KEYS) {
    if (!Object.hasOwn(root, key)) continue;
    top[key] = validateCodexTopValue(key, root[key]);
  }
  let provider: CodexProfile["provider"];
  if (Object.hasOwn(top, "model_provider")) {
    const id = top.model_provider as string;
    const providers = root.model_providers;
    if (!isObj(providers) || !Object.hasOwn(providers, id) || !isObj(providers[id])) {
      return fail("bad_provider", "Codex config.toml model_provider must point to a [model_providers.<id>] table");
    }
    const value = providers[id] as Record<string, unknown>;
    validateCodexProviderSection(value);
    provider = { id, value };
  }
  const agents = Object.hasOwn(root, "agents") ? (root.agents as Record<string, unknown>) : undefined;
  if (!Object.keys(top).length && !agents) return fail("bad_provider", "Codex config.toml has no provider fields");
  return { top, ...(provider && { provider }), ...(agents && { agents }) };
}

type CodexTarget = { text?: string; root: Record<string, unknown> };

function readCodexTarget(file: string): CodexTarget {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { root: {} };
    return fail("target_invalid", "Could not read the Hub Codex config.toml");
  }
  return { text, root: parseProviderTomlObject(text, "The Hub Codex config.toml", "target_invalid") };
}

const targetCodexProvider = (root: Record<string, unknown>, id: string): Record<string, unknown> | undefined => {
  const providers = root.model_providers;
  if (!isObj(providers) || !Object.hasOwn(providers, id)) return undefined;
  const section = providers[id];
  return isObj(section) ? section : undefined;
};

function flattenCodexSummary(prefix: string, value: unknown, out: ProviderApplySummaryItem[]): void {
  if (isObj(value) && Object.keys(value).length) {
    for (const [k, v] of Object.entries(value)) flattenCodexSummary(prefix ? `${prefix}.${k}` : k, v, out);
    return;
  }
  out.push({ key: prefix, ...displayProviderValue(prefix.split("."), value) });
}

function collectCodexAdds(prefix: string, value: unknown, out: ProviderApplyDiff[]): void {
  if (isObj(value) && Object.keys(value).length) {
    for (const [k, v] of Object.entries(value)) collectCodexAdds(prefix ? `${prefix}.${k}` : k, v, out);
    return;
  }
  const d = providerFieldDiff(prefix, { present: false }, { present: true, value });
  if (d) out.push(d);
}

function collectCodexRemoves(prefix: string, value: unknown, out: ProviderApplyDiff[]): void {
  if (isObj(value) && Object.keys(value).length) {
    for (const [k, v] of Object.entries(value)) collectCodexRemoves(prefix ? `${prefix}.${k}` : k, v, out);
    return;
  }
  const d = providerFieldDiff(prefix, { present: true, value }, { present: false });
  if (d) out.push(d);
}

/** Field-level diff for nested TOML tables (provider section / agents), redacting credentials by path. */
function diffCodexValues(
  prefix: string,
  before: { present: boolean; value?: unknown },
  after: { present: boolean; value?: unknown },
  out: ProviderApplyDiff[],
): void {
  const bObj = before.present && isObj(before.value);
  const aObj = after.present && isObj(after.value);
  if (bObj && aObj) {
    const b = before.value as Record<string, unknown>;
    const a = after.value as Record<string, unknown>;
    const aKeys = Object.keys(a);
    const keys = [...aKeys, ...Object.keys(b).filter((k) => !aKeys.includes(k))];
    for (const k of keys) {
      diffCodexValues(
        prefix ? `${prefix}.${k}` : k,
        { present: Object.hasOwn(b, k), value: b[k] },
        { present: Object.hasOwn(a, k), value: a[k] },
        out,
      );
    }
    return;
  }
  if (!before.present && aObj) return collectCodexAdds(prefix, after.value, out);
  if (!after.present && bObj) return collectCodexRemoves(prefix, before.value, out);
  const d = providerFieldDiff(prefix, before, after);
  if (d) out.push(d);
}

function serializeTomlRootKey(key: string, value: unknown): string[] {
  return stringifyToml({ [key]: value }).replace(/\n+$/, "").split("\n");
}

function tomlBlock(value: Record<string, unknown>): string[] {
  return stringifyToml(value).replace(/\n+$/, "").split("\n");
}

type RawLine = { text: string; eol: string };

type RootAssign = { start: number; end: number; path: string[]; trailingComment?: string };
type TomlSection = { start: number; end: number; path: string[]; array: boolean };
type LineEdit = { start: number; end: number; lines: string[]; order: number };

type LexState = { mode: "normal" | "basic" | "literal" | "multi-basic" | "multi-literal"; depth: number };

function splitRawLines(text: string): RawLine[] {
  const lines: RawLine[] = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl < 0) {
      lines.push({ text: text.slice(i), eol: "" });
      break;
    }
    const cr = nl > i && text[nl - 1] === "\r";
    lines.push({ text: text.slice(i, cr ? nl - 1 : nl), eol: cr ? "\r\n" : "\n" });
    i = nl + 1;
  }
  return lines;
}

/** Lexes one physical line, tracking strings/comments/array depth; returns a top-level trailing comment when seen. */
function scanTomlLine(content: string, state: LexState): { trailingComment?: string } {
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (state.mode === "basic") {
      if (ch === "\\") i += 2;
      else {
        if (ch === '"') state.mode = "normal";
        i++;
      }
      continue;
    }
    if (state.mode === "literal") {
      if (ch === "'") state.mode = "normal";
      i++;
      continue;
    }
    if (state.mode === "multi-basic") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        let n = 0;
        while (content[i + n] === '"') n++;
        if (n >= 3) state.mode = "normal";
        i += n;
        continue;
      }
      i++;
      continue;
    }
    if (state.mode === "multi-literal") {
      if (ch === "'") {
        let n = 0;
        while (content[i + n] === "'") n++;
        if (n >= 3) state.mode = "normal";
        i += n;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "#") return state.depth === 0 ? { trailingComment: content.slice(i) } : {};
    if (ch === '"') {
      if (content.startsWith('"""', i)) {
        state.mode = "multi-basic";
        i += 3;
      } else {
        state.mode = "basic";
        i++;
      }
      continue;
    }
    if (ch === "'") {
      if (content.startsWith("'''", i)) {
        state.mode = "multi-literal";
        i += 3;
      } else {
        state.mode = "literal";
        i++;
      }
      continue;
    }
    if (ch === "[" || ch === "{") state.depth++;
    else if (ch === "]" || ch === "}") state.depth = Math.max(0, state.depth - 1);
    i++;
  }
  if (state.mode === "basic" || state.mode === "literal") state.mode = "normal";
  return {};
}

function findTopLevelEquals(content: string): number {
  let i = 0;
  let mode: "normal" | "basic" | "literal" = "normal";
  while (i < content.length) {
    const ch = content[i]!;
    if (mode === "basic") {
      if (ch === "\\") i += 2;
      else {
        if (ch === '"') mode = "normal";
        i++;
      }
      continue;
    }
    if (mode === "literal") {
      if (ch === "'") mode = "normal";
      i++;
      continue;
    }
    if (ch === "#") return -1;
    if (ch === '"') {
      mode = "basic";
      i++;
      continue;
    }
    if (ch === "'") {
      mode = "literal";
      i++;
      continue;
    }
    if (ch === "=") return i;
    i++;
  }
  return -1;
}

function parseTomlHeaderPath(headerLine: string): { path: string[]; array: boolean } | undefined {
  try {
    const parsed = normalizeTomlValue(parseToml(`${headerLine}\n`));
    let cur: unknown = parsed;
    const path: string[] = [];
    let array = false;
    while (isObj(cur)) {
      const keys = Object.keys(cur);
      if (!keys.length) break;
      if (keys.length !== 1) return undefined;
      const key = keys[0]!;
      path.push(key);
      cur = cur[key];
      if (Array.isArray(cur)) {
        array = true;
        if (cur.length !== 1) return undefined;
        cur = cur[0];
      }
    }
    return path.length ? { path, array } : undefined;
  } catch {
    return undefined;
  }
}

function parseTomlKeyPathSnippet(keyPart: string): string[] | undefined {
  try {
    const parsed = normalizeTomlValue(parseToml(`${keyPart} = 0\n`));
    let cur: unknown = parsed;
    const path: string[] = [];
    while (isObj(cur)) {
      const keys = Object.keys(cur);
      if (keys.length !== 1) return undefined;
      const key = keys[0]!;
      path.push(key);
      cur = cur[key];
    }
    return path.length ? path : undefined;
  } catch {
    return undefined;
  }
}

function scanTomlLayout(lines: RawLine[]): { rootAssigns: RootAssign[]; sections: TomlSection[] } {
  const state: LexState = { mode: "normal", depth: 0 };
  const rootAssigns: RootAssign[] = [];
  const sections: TomlSection[] = [];
  const trivia: boolean[] = [];
  let pending: { start: number; path: string[] } | undefined;
  let afterFirstHeader = false;
  for (let index = 0; index < lines.length; index++) {
    const content = lines[index]!.text;
    const lineStartNormal = state.mode === "normal" && state.depth === 0;
    const trimmed = content.trimStart();
    const isTrivia = lineStartNormal && (trimmed === "" || trimmed.startsWith("#"));
    trivia.push(isTrivia);
    if (lineStartNormal && !trimmed.startsWith("#") && trimmed.startsWith("[")) {
      const header = parseTomlHeaderPath(trimmed);
      if (header) {
        sections.push({ start: index, end: lines.length, path: header.path, array: header.array });
        afterFirstHeader = true;
      }
      continue;
    }
    if (lineStartNormal && !afterFirstHeader && trimmed !== "" && !trimmed.startsWith("#")) {
      const eq = findTopLevelEquals(content);
      if (eq >= 0) {
        const path = parseTomlKeyPathSnippet(content.slice(0, eq));
        if (path) pending = { start: index, path };
      }
    }
    const scanned = scanTomlLine(content, state);
    if (pending && state.mode === "normal" && state.depth === 0) {
      rootAssigns.push({ start: pending.start, end: index + 1, path: pending.path, ...(scanned.trailingComment && { trailingComment: scanned.trailingComment }) });
      pending = undefined;
    }
  }
  if (pending) rootAssigns.push({ start: pending.start, end: lines.length, path: pending.path });
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    const rawEnd = i + 1 < sections.length ? sections[i + 1]!.start : lines.length;
    let end = rawEnd;
    while (end > s.start + 1 && trivia[end - 1]) end--;
    s.end = end;
  }
  return { rootAssigns, sections };
}

function applyLineEdits(lines: RawLine[], edits: LineEdit[], eol: string): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - a.start - (b.end - b.start) || a.order - b.order);
  const out: RawLine[] = [];
  let pos = 0;
  const originalLastNoEol = lines.length > 0 && lines[lines.length - 1]!.eol === "";
  for (const edit of sorted) {
    if (edit.start < pos) return fail("target_invalid", "Could not merge the Hub Codex config.toml");
    out.push(...lines.slice(pos, edit.start));
    for (const text of edit.lines) out.push({ text, eol });
    pos = Math.max(pos, edit.end);
  }
  out.push(...lines.slice(pos));
  for (let i = 0; i < out.length - 1; i++) if (out[i]!.eol === "") out[i] = { ...out[i]!, eol };
  if (originalLastNoEol && out.length) out[out.length - 1] = { ...out[out.length - 1]!, eol: "" };
  return out.map((l) => l.text + l.eol).join("");
}

/** Text-level merge of the Codex provider fields: keeps other tables, comments and formatting; validates the result. */
function mergeCodexConfig(target: CodexTarget, profile: CodexProfile): string {
  const original = target.text ?? "";
  const lines = splitRawLines(original);
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const { rootAssigns, sections } = scanTomlLayout(lines);
  const edits: LineEdit[] = [];
  let order = 0;
  const appendBlocks: string[][] = [];
  const appendBlock = (block: string[]) => appendBlocks.push(block);

  const topChanges = CODEX_PROVIDER_KEYS.filter((key) => Object.hasOwn(profile.top, key) && (!Object.hasOwn(target.root, key) || !isDeepStrictEqual(target.root[key], profile.top[key])));
  const rootInserts: string[] = [];
  for (const key of topChanges) {
    const serialized = serializeTomlRootKey(key, profile.top[key]);
    const existing = rootAssigns.find((a) => a.path.length === 1 && a.path[0] === key);
    if (existing) {
      if (existing.trailingComment && serialized.length) serialized[serialized.length - 1] = `${serialized[serialized.length - 1]} ${existing.trailingComment}`;
      edits.push({ start: existing.start, end: existing.end, lines: serialized, order: order++ });
    } else rootInserts.push(...serialized);
  }
  if (rootInserts.length) {
    const rootRegionEnd = sections.length ? sections[0]!.start : lines.length;
    const lastEnd = rootAssigns.reduce((max, a) => Math.max(max, a.end), 0);
    const insertAt = lastEnd > 0 ? lastEnd : rootRegionEnd;
    edits.push({ start: insertAt, end: insertAt, lines: rootInserts, order: order++ });
  }

  const targetProvider = profile.provider ? targetCodexProvider(target.root, profile.provider.id) : undefined;
  const providerChanged = !!profile.provider && (!targetProvider || !isDeepStrictEqual(targetProvider, profile.provider.value));
  if (providerChanged && profile.provider) {
    const id = profile.provider.id;
    const block = tomlBlock({ model_providers: { [id]: profile.provider.value } });
    const matchingSections = sections.filter((s) => s.path.length >= 2 && s.path[0] === "model_providers" && s.path[1] === id);
    const matchingRoot = rootAssigns.filter((a) => a.path.length >= 2 && a.path[0] === "model_providers" && a.path[1] === id);
    const rootWhole = rootAssigns.find((a) => a.path.length === 1 && a.path[0] === "model_providers");
    if (matchingSections.length) {
      const first = matchingSections[0]!;
      edits.push({ start: first.start, end: first.end, lines: block, order: order++ });
      for (const s of matchingSections.slice(1)) edits.push({ start: s.start, end: s.end, lines: [], order: order++ });
      for (const a of matchingRoot) edits.push({ start: a.start, end: a.end, lines: [], order: order++ });
      if (rootWhole) edits.push({ start: rootWhole.start, end: rootWhole.end, lines: [], order: order++ });
    } else if (rootWhole && isObj(target.root.model_providers)) {
      const mergedProviders = { ...(target.root.model_providers as Record<string, unknown>), [id]: profile.provider.value };
      edits.push({ start: rootWhole.start, end: rootWhole.end, lines: [], order: order++ });
      appendBlock(tomlBlock({ model_providers: mergedProviders }));
    } else {
      for (const a of matchingRoot) edits.push({ start: a.start, end: a.end, lines: [], order: order++ });
      appendBlock(block);
    }
  }

  const targetAgents = isObj(target.root.agents) ? target.root.agents : undefined;
  const agentsChanged = !!profile.agents && (!targetAgents || !isDeepStrictEqual(targetAgents, profile.agents));
  if (agentsChanged && profile.agents) {
    const block = tomlBlock({ agents: profile.agents });
    const matchingSections = sections.filter((s) => s.path.length >= 1 && s.path[0] === "agents");
    const matchingRoot = rootAssigns.filter((a) => a.path.length >= 1 && a.path[0] === "agents");
    if (matchingSections.length) {
      const first = matchingSections[0]!;
      edits.push({ start: first.start, end: first.end, lines: block, order: order++ });
      for (const s of matchingSections.slice(1)) edits.push({ start: s.start, end: s.end, lines: [], order: order++ });
      for (const a of matchingRoot) edits.push({ start: a.start, end: a.end, lines: [], order: order++ });
    } else {
      for (const a of matchingRoot) edits.push({ start: a.start, end: a.end, lines: [], order: order++ });
      appendBlock(block);
    }
  }

  if (appendBlocks.length) {
    const combined: string[] = [];
    for (const block of appendBlocks) {
      if (combined.length) combined.push("");
      combined.push(...block);
    }
    const needsBlank = lines.length > 0 && lines[lines.length - 1]!.text.trim() !== "";
    if (needsBlank) combined.unshift("");
    edits.push({ start: lines.length, end: lines.length, lines: combined, order: order++ });
  }

  const nextText = applyLineEdits(lines, edits, eol);
  const parsed = parseProviderTomlObject(nextText, "Could not merge the Hub Codex config.toml", "target_invalid");
  for (const key of topChanges) {
    if (!isDeepStrictEqual(parsed[key], profile.top[key])) return fail("target_invalid", "Could not merge the Hub Codex config.toml");
  }
  if (providerChanged && profile.provider) {
    const merged = targetCodexProvider(parsed, profile.provider.id);
    if (!merged || !isDeepStrictEqual(merged, profile.provider.value)) return fail("target_invalid", "Could not merge the Hub Codex config.toml");
  }
  if (agentsChanged && profile.agents && !isDeepStrictEqual(parsed.agents, profile.agents)) return fail("target_invalid", "Could not merge the Hub Codex config.toml");
  return nextText;
}

/** Codex: config.toml provider keys + pointed provider table + agents, plus optional model catalog file. */
function buildCodexPlan(dirs: ProviderApplyDirs, input: Extract<ProviderApplyInput, { cli: "codex" }>): ProviderPlan {
  const profile = extractCodexProfile(input.config);
  const targetFile = join(dirs.codexHome, "config.toml");
  const target = readCodexTarget(targetFile);
  if (profile.provider) {
    if (Object.hasOwn(target.root, "model_providers") && !isObj(target.root.model_providers)) return fail("target_invalid", "The Hub Codex config.toml has a model_providers that is not a table");
    const id = profile.provider.id;
    if (isObj(target.root.model_providers) && Object.hasOwn(target.root.model_providers, id) && !isObj(target.root.model_providers[id])) {
      return fail("target_invalid", "The Hub Codex config.toml has an invalid model_providers table");
    }
  }
  if (profile.agents && Object.hasOwn(target.root, "agents") && !isObj(target.root.agents)) return fail("target_invalid", "The Hub Codex config.toml has an agents that is not a table");

  const summaryItems: ProviderApplySummaryItem[] = [];
  for (const key of CODEX_PROVIDER_KEYS) {
    if (Object.hasOwn(profile.top, key)) summaryItems.push({ key, ...displayProviderValue([key], profile.top[key]) });
  }
  if (profile.provider) flattenCodexSummary(`model_providers.${profile.provider.id}`, profile.provider.value, summaryItems);
  if (profile.agents) flattenCodexSummary("agents", profile.agents, summaryItems);

  const configDiff: ProviderApplyDiff[] = [];
  for (const key of CODEX_PROVIDER_KEYS) {
    if (!Object.hasOwn(profile.top, key)) continue;
    const d = providerFieldDiff(key, { present: Object.hasOwn(target.root, key), value: target.root[key] }, { present: true, value: profile.top[key] });
    if (d) configDiff.push(d);
  }
  if (profile.provider) {
    const id = profile.provider.id;
    const targetSection = targetCodexProvider(target.root, id);
    const d: ProviderApplyDiff[] = [];
    diffCodexValues(`model_providers.${id}`, targetSection ? { present: true, value: targetSection } : { present: false }, { present: true, value: profile.provider.value }, d);
    configDiff.push(...d);
  }
  if (profile.agents) {
    const targetAgents = isObj(target.root.agents) ? target.root.agents : undefined;
    const d: ProviderApplyDiff[] = [];
    diffCodexValues("agents", targetAgents ? { present: true, value: targetAgents } : { present: false }, { present: true, value: profile.agents }, d);
    configDiff.push(...d);
  }

  const catalogName = typeof profile.top.model_catalog_json === "string" ? profile.top.model_catalog_json : undefined;
  if (catalogName && catalogName.toLowerCase() === "config.toml") return fail("bad_provider", "Codex config.toml model_catalog_json must not overwrite config.toml");
  let catalogFile: string | undefined;
  let catalogText: string | undefined;
  const catalogDiff: ProviderApplyDiff[] = [];
  if (input.catalog !== undefined) {
    if (!catalogName) return fail("bad_provider", "Codex config.toml must set model_catalog_json before uploading a model catalog");
    catalogFile = join(dirs.codexHome, catalogName);
    catalogText = input.catalog;
    let existing: string | undefined;
    try {
      existing = readFileSync(catalogFile, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail("target_invalid", "Could not read the Hub Codex model catalog");
    }
    if (existing !== catalogText) catalogDiff.push({ path: `catalog.${catalogName}`, change: existing === undefined ? "add" : "update" });
    summaryItems.push({ key: "catalog", value: catalogName });
  }

  const diff = [...configDiff, ...catalogDiff];
  const changed = diff.length > 0;
  const writes: ProviderWrite[] = [];
  if (configDiff.length > 0) writes.push({ file: targetFile, text: mergeCodexConfig(target, profile) });
  if (catalogFile !== undefined && catalogText !== undefined && catalogDiff.length > 0) writes.push({ file: catalogFile, text: catalogText });
  const summary: ProviderApplySummary = {
    cli: "codex",
    files: input.catalog !== undefined && catalogName ? ["config.toml", catalogName] : ["config.toml"],
    fields: summaryItems.length,
    items: summaryItems,
  };
  return { cli: "codex", changed, preview: { cli: "codex", summary, diff, changed }, writes };
}

/** Claude: upload must be a JSON object whose `env` is an object (empty allowed); writing replaces `env` and keeps other top-level keys. */
function buildClaudePlan(dirs: ProviderApplyDirs, input: Extract<ProviderApplyInput, { cli: "claude" }>): ProviderPlan {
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

const PI_SETTINGS_FIELDS = ["defaultProvider", "defaultModel", "enabledModels"] as const;

const isNonEmptyContainer = (value: unknown): value is Record<string, unknown> | unknown[] =>
  Array.isArray(value) ? value.length > 0 : isObj(value) && Object.keys(value).length > 0;
const containerKeys = (value: Record<string, unknown> | unknown[]): string[] => (Array.isArray(value) ? value.map((_, i) => String(i)) : Object.keys(value));
const containerHas = (value: Record<string, unknown> | unknown[], key: string): boolean =>
  Array.isArray(value) ? Number(key) < value.length : Object.hasOwn(value, key);
const containerGet = (value: Record<string, unknown> | unknown[], key: string): unknown => (Array.isArray(value) ? value[Number(key)] : value[key]);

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

function flattenPiSummary(displayPath: string[], secretPath: string[], value: unknown, out: ProviderApplySummaryItem[]): void {
  if (isNonEmptyContainer(value)) {
    for (const key of containerKeys(value)) flattenPiSummary([...displayPath, key], [...secretPath, key], containerGet(value, key), out);
    return;
  }
  out.push({ key: displayPath.join("."), ...displayProviderValue(secretPath, value, secretPath) });
}

function collectPiAdds(displayPrefix: string, secretPrefix: string[], value: unknown, out: ProviderApplyDiff[]): void {
  if (isNonEmptyContainer(value)) {
    for (const key of containerKeys(value)) {
      collectPiAdds(displayPrefix ? `${displayPrefix}.${key}` : key, [...secretPrefix, key], containerGet(value, key), out);
    }
    return;
  }
  const d = providerFieldDiff(displayPrefix, { present: false }, { present: true, value }, secretPrefix);
  if (d) out.push(d);
}

function collectPiRemoves(displayPrefix: string, secretPrefix: string[], value: unknown, out: ProviderApplyDiff[]): void {
  if (isNonEmptyContainer(value)) {
    for (const key of containerKeys(value)) {
      collectPiRemoves(displayPrefix ? `${displayPrefix}.${key}` : key, [...secretPrefix, key], containerGet(value, key), out);
    }
    return;
  }
  const d = providerFieldDiff(displayPrefix, { present: true, value }, { present: false }, secretPrefix);
  if (d) out.push(d);
}

function diffPiValues(
  displayPrefix: string,
  secretPrefix: string[],
  before: { present: boolean; value?: unknown },
  after: { present: boolean; value?: unknown },
  out: ProviderApplyDiff[],
): void {
  const bContainer = before.present && isNonEmptyContainer(before.value);
  const aContainer = after.present && isNonEmptyContainer(after.value);
  if (bContainer && aContainer) {
    const b = before.value as Record<string, unknown> | unknown[];
    const a = after.value as Record<string, unknown> | unknown[];
    const aKeys = containerKeys(a);
    const keys = [...aKeys, ...containerKeys(b).filter((k) => !aKeys.includes(k))];
    for (const k of keys) {
      diffPiValues(
        displayPrefix ? `${displayPrefix}.${k}` : k,
        [...secretPrefix, k],
        { present: containerHas(b, k), value: containerGet(b, k) },
        { present: containerHas(a, k), value: containerGet(a, k) },
        out,
      );
    }
    return;
  }
  if (!before.present && aContainer) return collectPiAdds(displayPrefix, secretPrefix, after.value, out);
  if (!after.present && bContainer) return collectPiRemoves(displayPrefix, secretPrefix, before.value, out);
  const d = providerFieldDiff(displayPrefix, before, after, secretPrefix);
  if (d) out.push(d);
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
function buildPiPlan(dirs: ProviderApplyDirs, input: Extract<ProviderApplyInput, { cli: "pi" }>): ProviderPlan {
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
  for (const [id, value] of Object.entries(uploadedProviders)) flattenPiSummary([`providers.${id}`], [], value, summaryItems);

  const modelsDiff: ProviderApplyDiff[] = [];
  for (const [id, value] of Object.entries(uploadedProviders)) {
    const existing = Object.hasOwn(targetProviders, id);
    diffPiValues(
      `providers.${id}`,
      [],
      existing ? { present: true, value: targetProviders[id] } : { present: false },
      { present: true, value },
      modelsDiff,
    );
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
