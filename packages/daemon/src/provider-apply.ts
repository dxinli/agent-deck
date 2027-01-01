// Provider apply (ADR-0049): the user-triggered narrow write layer that parses files picked in the browser and merges the
// Provider profile into the Hub's user-level CLI configs. No provider storage, no Side writes, no CLI calls, no logs of content.
// The skeleton is shared by Claude (settings.json env), Codex (config.toml + optional catalog) and Pi (models.json + settings.json).
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
  if (/(token|secret|password|passwd|credential|authorization|cookie|bearer)/.test(k)) return true;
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
export function displayProviderValue(path: string[], value: unknown): { value: string; secret?: true } {
  if (path.some((p) => isSecretProviderKey(p))) return { value: "***", secret: true };
  const text = typeof value === "string" ? value : typeof value === "undefined" ? "undefined" : JSON.stringify(value);
  return { value: redactProviderUrl(text ?? "null") };
}

/** One field-level diff when `before`/`after` differ; absent positions are `present: false`. */
export function providerFieldDiff(
  path: string,
  before: { present: boolean; value?: unknown },
  after: { present: boolean; value?: unknown },
): ProviderApplyDiff | undefined {
  if (before.present && after.present && isDeepStrictEqual(before.value, after.value)) return undefined;
  if (!before.present && !after.present) return undefined;
  const change: ProviderApplyDiff["change"] = !before.present ? "add" : !after.present ? "remove" : "update";
  const b = before.present ? displayProviderValue(path.split("."), before.value) : undefined;
  const a = after.present ? displayProviderValue(path.split("."), after.value) : undefined;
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
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) return fail("bad_provider", `${label} must be a plain file name`);
  if (/^[A-Za-z]:/.test(name) || /[\0-\x1f\x7f]/.test(name)) return fail("bad_provider", `${label} must be a plain file name`);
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
      return fail("write_failed", `Could not back up ${basename(file)}`);
    }
  }
  return fail("write_failed", `Could not back up ${basename(file)}`);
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
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail("write_failed", `Could not read ${basename(t.file)}`);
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

function buildPlan(dirs: ProviderApplyDirs, input: ProviderApplyInput): ProviderPlan {
  if (input.cli === "claude") return buildClaudePlan(dirs, input);
  return fail("not_supported", `${input.cli === "codex" ? "Codex" : "Pi"} Provider apply is not available yet`);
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
