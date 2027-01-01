// Provider apply for Codex (ADR-0049): parse the uploaded config.toml, extract the provider top-level keys, pointed
// [model_providers.<id>] table and [agents], diff them, merge them textually into the Hub config.toml keeping other
// tables and comments, and write an optional model catalog beside it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { type ProviderApplyDiff, type ProviderApplyInput, type ProviderApplySummary, type ProviderApplySummaryItem } from "@agent-deck/protocol";
import {
  absent,
  diffNestedValues,
  displayProviderValue,
  fail,
  flattenNestedSummary,
  isObj,
  present,
  providerFieldDiff,
  safeProviderFileName,
  type ProviderApplyDirs,
  type ProviderPlan,
  type ProviderPresence,
  type ProviderWrite,
} from "./provider-apply-core.ts";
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


function serializeTomlRootKey(key: string, value: unknown): string[] {
  return stringifyToml({ [key]: value }).replace(/\n+$/, "").split("\n");
}


type RawLine = { text: string; eol: string };

type TomlAssign = { start: number; end: number; path: string[]; trailingComment?: string };
type RootAssign = TomlAssign;
type TomlSection = { start: number; end: number; path: string[]; array: boolean; assigns: TomlAssign[] };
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
  let current: TomlSection | undefined;
  let pending: { start: number; path: string[]; section?: TomlSection } | undefined;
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
        current = { start: index, end: lines.length, path: header.path, array: header.array, assigns: [] };
        sections.push(current);
        afterFirstHeader = true;
      }
      continue;
    }
    if (lineStartNormal && trimmed !== "" && !trimmed.startsWith("#")) {
      const section = afterFirstHeader ? current : undefined;
      if (!afterFirstHeader || section) {
        const eq = findTopLevelEquals(content);
        if (eq >= 0) {
          const path = parseTomlKeyPathSnippet(content.slice(0, eq));
          if (path) pending = { start: index, path, ...(section && { section }) };
        }
      }
    }
    const scanned = scanTomlLine(content, state);
    if (pending && state.mode === "normal" && state.depth === 0) {
      const assign: TomlAssign = { start: pending.start, end: index + 1, path: pending.path, ...(scanned.trailingComment && { trailingComment: scanned.trailingComment }) };
      if (pending.section) pending.section.assigns.push(assign);
      else rootAssigns.push(assign);
      pending = undefined;
    }
  }
  if (pending) {
    const assign: TomlAssign = { start: pending.start, end: lines.length, path: pending.path };
    if (pending.section) pending.section.assigns.push(assign);
    else rootAssigns.push(assign);
  }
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

type LocatedAssign = TomlAssign & { absPath: string[] };

type CodexMergeContext = {
  lines: RawLine[];
  root: Record<string, unknown>;
  assigns: LocatedAssign[];
  sections: TomlSection[];
  edits: LineEdit[];
  order: number;
  appendBlocks: string[][];
  removedSections: TomlSection[];
  removedAssigns: Set<LocatedAssign>;
};

const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key));
const tomlKeyPath = (path: string[]): string => path.map(tomlKey).join(".");
const isPlainTable = (value: unknown): value is Record<string, unknown> => {
  if (!isObj(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
};

/** Serializes any TOML value (including tables) on one line as an inline value; used for in-place edits. */
function tomlInlineValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.length ? `[ ${value.map(tomlInlineValue).join(", ")} ]` : "[]";
  if (isPlainTable(value)) {
    const entries = Object.entries(value);
    return entries.length ? `{ ${entries.map(([key, item]) => `${tomlKey(key)} = ${tomlInlineValue(item)}`).join(", ")} }` : "{}";
  }
  // Dates and other smol-toml scalar types: reuse the library's scalar output.
  const serialized = stringifyToml({ x: value }).replace(/\n+$/, "");
  return serialized.startsWith("x = ") ? serialized.slice(4) : serialized;
}

const serializeTomlAssignment = (path: string[], value: unknown): string[] => [`${tomlKeyPath(path)} = ${tomlInlineValue(value)}`];

/** Serializes a nested table as section blocks (parent leaves first, subtables after). */
function serializeTomlTableBlock(path: string[], table: Record<string, unknown>): string[] {
  const keys = Object.keys(table);
  const leafKeys = keys.filter((key) => !isPlainTable(table[key]) || Object.keys(table[key] as Record<string, unknown>).length === 0);
  const childKeys = keys.filter((key) => isPlainTable(table[key]) && Object.keys(table[key] as Record<string, unknown>).length > 0);
  const blocks: string[][] = [];
  if (leafKeys.length || childKeys.length === 0) {
    const leafLines: string[] = [`[${tomlKeyPath(path)}]`];
    for (const key of leafKeys) leafLines.push(...serializeTomlAssignment([key], table[key]));
    blocks.push(leafLines);
  }
  for (const key of childKeys) blocks.push(serializeTomlTableBlock([...path, key], table[key] as Record<string, unknown>));
  const out: string[] = [];
  for (const block of blocks) {
    if (out.length) out.push("");
    out.push(...block);
  }
  return out;
}

const pathsEqual = (a: string[], b: string[]): boolean => a.length === b.length && a.every((segment, index) => segment === b[index]);
const pathStartsWith = (path: string[], prefix: string[]): boolean => path.length >= prefix.length && prefix.every((segment, index) => path[index] === segment);

function tomValueAtPath(root: unknown, path: string[]): ProviderPresence {
  let current: unknown = root;
  for (const key of path) {
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return absent;
      current = current[index];
    } else if (isObj(current) && Object.hasOwn(current, key)) current = current[key];
    else return absent;
  }
  return present(current);
}

function setTomlAtPath(table: Record<string, unknown>, path: string[], value: unknown): Record<string, unknown> {
  if (!path.length) return value as Record<string, unknown>;
  const [head, ...rest] = path;
  const child = table[head!];
  const next = rest.length ? setTomlAtPath(isPlainTable(child) ? child : {}, rest, value) : value;
  return { ...table, [head!]: next };
}

function allLocatedAssigns(rootAssigns: RootAssign[], sections: TomlSection[]): LocatedAssign[] {
  const out: LocatedAssign[] = rootAssigns.map((assign) => ({ ...assign, absPath: assign.path }));
  for (const section of sections) for (const assign of section.assigns) out.push({ ...assign, absPath: [...section.path, ...assign.path] });
  return out;
}

const insideRemovedSection = (ctx: CodexMergeContext, line: number): boolean => ctx.removedSections.some((section) => line >= section.start && line < section.end);

const headerTrailingComment = (text: string): string | undefined => scanTomlLine(text, { mode: "normal", depth: 0 }).trailingComment;

/** Keeps comment lines and comments of removed keys/sections so merging never drops user comments. */
function removeSectionLines(section: TomlSection, lines: RawLine[]): string[] {
  const assignStarts = new Map<number, TomlAssign>();
  const inAssign = new Set<number>();
  for (const assign of section.assigns) {
    assignStarts.set(assign.start, assign);
    for (let i = assign.start; i < assign.end; i++) inAssign.add(i);
  }
  const kept: string[] = [];
  for (let i = section.start; i < section.end; i++) {
    if (i === section.start) {
      const comment = headerTrailingComment(lines[i]!.text);
      if (comment) kept.push(comment);
      continue;
    }
    if (inAssign.has(i)) {
      const assign = assignStarts.get(i);
      if (assign?.trailingComment) kept.push(assign.trailingComment);
      continue;
    }
    const text = lines[i]!.text;
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) kept.push(text);
  }
  return kept;
}

const removeAssignLines = (assign: LocatedAssign): string[] => (assign.trailingComment ? [assign.trailingComment] : []);

function rewriteAssignLines(assign: LocatedAssign, value: unknown): string[] {
  const lines = serializeTomlAssignment(assign.path, value);
  if (assign.trailingComment && lines.length) lines[lines.length - 1] = `${lines[lines.length - 1]} ${assign.trailingComment}`;
  return lines;
}

const nextOrder = (ctx: CodexMergeContext): number => ctx.order++;

function scheduleSectionRemoval(ctx: CodexMergeContext, section: TomlSection): void {
  if (ctx.removedSections.includes(section)) return;
  ctx.removedSections.push(section);
  ctx.edits.push({ start: section.start, end: section.end, lines: removeSectionLines(section, ctx.lines), order: nextOrder(ctx) });
}

function scheduleAssignRemoval(ctx: CodexMergeContext, assign: LocatedAssign): void {
  if (ctx.removedAssigns.has(assign) || insideRemovedSection(ctx, assign.start)) return;
  ctx.removedAssigns.add(assign);
  ctx.edits.push({ start: assign.start, end: assign.end, lines: removeAssignLines(assign), order: nextOrder(ctx) });
}

/** Removes every section and strict descendant assignment under `prefix` (used when a table becomes a leaf). */
function removeTomlSubtree(ctx: CodexMergeContext, prefix: string[]): void {
  for (const section of ctx.sections) if (pathStartsWith(section.path, prefix)) scheduleSectionRemoval(ctx, section);
  for (const assign of ctx.assigns) {
    if (pathStartsWith(assign.absPath, prefix) && assign.absPath.length > prefix.length) scheduleAssignRemoval(ctx, assign);
  }
}

/**
 * Merges a TOML table at `path` so its parsed value becomes `desired` while preserving unrelated tables, comment lines,
 * blank lines and trailing comments. Updates existing keys in place, inserts new keys into their section (or appends a
 * section block), removes keys no longer present and keeps subtables as sections.
 */
function mergeTomlTable(ctx: CodexMergeContext, path: string[], desired: Record<string, unknown>): void {
  const current = tomValueAtPath(ctx.root, path);
  if (current.present && isDeepStrictEqual(current.value, desired)) return;

  const exactAssign = ctx.assigns.find((assign) => pathsEqual(assign.absPath, path));
  const underSections = ctx.sections.filter((section) => pathStartsWith(section.path, path));
  const strictAssigns = ctx.assigns.filter((assign) => pathStartsWith(assign.absPath, path) && assign.absPath.length > path.length);

  // Whole table is stored as one inline value assignment (e.g. `model_providers = { ... }` or `http_headers = { ... }`).
  if (exactAssign && !underSections.length && !strictAssigns.length) {
    ctx.edits.push({ start: exactAssign.start, end: exactAssign.end, lines: rewriteAssignLines(exactAssign, desired), order: nextOrder(ctx) });
    return;
  }

  // No content at this path: either an ancestor inline table contains it (update that assignment) or append a new block.
  if (!underSections.length && !strictAssigns.length) {
    const ancestor = ctx.assigns
      .filter((assign) => assign.absPath.length < path.length && pathStartsWith(path, assign.absPath))
      .sort((a, b) => b.absPath.length - a.absPath.length)[0];
    if (ancestor) {
      const ancestorValue = tomValueAtPath(ctx.root, ancestor.absPath);
      if (ancestorValue.present && isPlainTable(ancestorValue.value)) {
        const updated = setTomlAtPath(ancestorValue.value, path.slice(ancestor.absPath.length), desired);
        ctx.edits.push({ start: ancestor.start, end: ancestor.end, lines: rewriteAssignLines(ancestor, updated), order: nextOrder(ctx) });
        return;
      }
    }
    ctx.appendBlocks.push(serializeTomlTableBlock(path, desired));
    return;
  }

  // Only dotted/root assignments under this path and no sections: replace them with a real section block.
  if (!underSections.length) {
    for (const assign of strictAssigns) scheduleAssignRemoval(ctx, assign);
    ctx.appendBlocks.push(serializeTomlTableBlock(path, desired));
    return;
  }

  // Section-based merge: keep existing sections and comments, update/insert/remove keys and subtables.
  if (exactAssign) scheduleAssignRemoval(ctx, exactAssign);
  const exactSection = underSections.find((section) => pathsEqual(section.path, path));
  const desiredKeys = new Set(Object.keys(desired));
  const newLeafValues: [string, unknown][] = [];

  for (const key of Object.keys(desired)) {
    const value = desired[key]!;
    const fullPath = [...path, key];
    const target = tomValueAtPath(ctx.root, fullPath);
    if (target.present && isDeepStrictEqual(target.value, value)) continue;
    if (isPlainTable(value) && Object.keys(value).length > 0) {
      mergeTomlTable(ctx, fullPath, value);
      continue;
    }
    const existing = ctx.assigns.find((assign) => pathsEqual(assign.absPath, fullPath));
    removeTomlSubtree(ctx, fullPath);
    if (existing) {
      ctx.edits.push({ start: existing.start, end: existing.end, lines: rewriteAssignLines(existing, value), order: nextOrder(ctx) });
    } else {
      newLeafValues.push([key, value]);
    }
  }

  // Remove keys and child tables that are no longer part of the uploaded profile.
  for (const section of ctx.sections) {
    if (!pathStartsWith(section.path, path) || section.path.length <= path.length) continue;
    const childKey = section.path[path.length]!;
    if (!desiredKeys.has(childKey)) scheduleSectionRemoval(ctx, section);
  }
  for (const assign of ctx.assigns) {
    if (!pathStartsWith(assign.absPath, path) || assign.absPath.length <= path.length) continue;
    const childKey = assign.absPath[path.length]!;
    if (!desiredKeys.has(childKey)) scheduleAssignRemoval(ctx, assign);
  }

  if (newLeafValues.length) {
    if (exactSection) {
      const lines = newLeafValues.flatMap(([key, value]) => serializeTomlAssignment([key], value));
      ctx.edits.push({ start: exactSection.end, end: exactSection.end, lines, order: nextOrder(ctx) });
    } else {
      ctx.appendBlocks.push(serializeTomlTableBlock(path, Object.fromEntries(newLeafValues)));
    }
  }
}

/** Text-level merge of the Codex provider fields: keeps other tables, comments and formatting; validates the result. */
function mergeCodexConfig(target: CodexTarget, profile: CodexProfile): string {
  const original = target.text ?? "";
  const lines = splitRawLines(original);
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const { rootAssigns, sections } = scanTomlLayout(lines);
  const ctx: CodexMergeContext = {
    lines,
    root: target.root,
    assigns: allLocatedAssigns(rootAssigns, sections),
    sections,
    edits: [],
    order: 0,
    appendBlocks: [],
    removedSections: [],
    removedAssigns: new Set(),
  };

  const topChanges = CODEX_PROVIDER_KEYS.filter((key) => Object.hasOwn(profile.top, key) && (!Object.hasOwn(target.root, key) || !isDeepStrictEqual(target.root[key], profile.top[key])));
  const rootInserts: string[] = [];
  for (const key of topChanges) {
    const serialized = serializeTomlRootKey(key, profile.top[key]);
    const existing = rootAssigns.find((assign) => assign.path.length === 1 && assign.path[0] === key);
    if (existing) {
      if (existing.trailingComment && serialized.length) serialized[serialized.length - 1] = `${serialized[serialized.length - 1]} ${existing.trailingComment}`;
      ctx.edits.push({ start: existing.start, end: existing.end, lines: serialized, order: nextOrder(ctx) });
    } else rootInserts.push(...serialized);
  }
  if (rootInserts.length) {
    const rootRegionEnd = sections.length ? sections[0]!.start : lines.length;
    const lastEnd = rootAssigns.reduce((max, assign) => Math.max(max, assign.end), 0);
    const insertAt = lastEnd > 0 ? lastEnd : rootRegionEnd;
    ctx.edits.push({ start: insertAt, end: insertAt, lines: rootInserts, order: nextOrder(ctx) });
  }

  const targetProvider = profile.provider ? targetCodexProvider(target.root, profile.provider.id) : undefined;
  const providerChanged = !!profile.provider && (!targetProvider || !isDeepStrictEqual(targetProvider, profile.provider.value));
  if (providerChanged && profile.provider) mergeTomlTable(ctx, ["model_providers", profile.provider.id], profile.provider.value);

  const targetAgents = isObj(target.root.agents) ? target.root.agents : undefined;
  const agentsChanged = !!profile.agents && (!targetAgents || !isDeepStrictEqual(targetAgents, profile.agents));
  if (agentsChanged && profile.agents) mergeTomlTable(ctx, ["agents"], profile.agents);

  if (ctx.appendBlocks.length) {
    const combined: string[] = [];
    for (const block of ctx.appendBlocks) {
      if (combined.length) combined.push("");
      combined.push(...block);
    }
    const needsBlank = lines.length > 0 && lines[lines.length - 1]!.text.trim() !== "";
    if (needsBlank) combined.unshift("");
    ctx.edits.push({ start: lines.length, end: lines.length, lines: combined, order: nextOrder(ctx) });
  }

  const nextText = applyLineEdits(lines, ctx.edits, eol);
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
export function buildCodexPlan(dirs: ProviderApplyDirs, input: Extract<ProviderApplyInput, { cli: "codex" }>): ProviderPlan {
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
  if (profile.provider) flattenNestedSummary(["model_providers", profile.provider.id], [], profile.provider.value, summaryItems);
  if (profile.agents) flattenNestedSummary(["agents"], [], profile.agents, summaryItems);

  const configDiff: ProviderApplyDiff[] = [];
  for (const key of CODEX_PROVIDER_KEYS) {
    if (!Object.hasOwn(profile.top, key)) continue;
    const d = providerFieldDiff(key, { present: Object.hasOwn(target.root, key), value: target.root[key] }, present(profile.top[key]));
    if (d) configDiff.push(d);
  }
  if (profile.provider) {
    const id = profile.provider.id;
    const targetSection = targetCodexProvider(target.root, id);
    diffNestedValues(["model_providers", id], [], targetSection ? present(targetSection) : absent, present(profile.provider.value), configDiff);
  }
  if (profile.agents) {
    const targetAgents = isObj(target.root.agents) ? target.root.agents : undefined;
    diffNestedValues(["agents"], [], targetAgents ? present(targetAgents) : absent, present(profile.agents), configDiff);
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