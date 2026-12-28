// Compose file parsing and variable interpolation for Project discovery (ADR-0035).
// A small YAML subset (mappings, sequences, flow collections, quoted scalars, comments) keeps discovery
// self-contained: no compose execution and never the daemon's shell environment.
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

export type ParsedPort = { container?: number; published?: number; host?: string; protocol: "tcp" | "udp" };
export type ComposeService = { name: string; image?: string; ports: ParsedPort[]; environment: Map<string, string> };
export type ParsedCompose = { composeProject: string; services: ComposeService[] };
export type ReadText = (path: string) => Promise<string | undefined>;

type YamlValue = string | null | YamlValue[] | { [key: string]: YamlValue };
type YamlLine = { indent: number; text: string };

/** Parse a compose file into its project name and services, interpolating only from its own env files. */
export async function parseComposeFile(composePath: string, projectCwd: string, readText: ReadText): Promise<ParsedCompose | undefined> {
  const source = await readText(composePath);
  if (source === undefined) return undefined;
  const doc = parseYaml(source);
  if (!isRecord(doc)) return undefined;

  const composeDir = dirname(composePath);
  const rootEnv = await readEnvFile(resolve(projectCwd, ".env"), readText);
  const sameDirEnv = composeDir === projectCwd ? new Map<string, string>() : await readEnvFile(resolve(composeDir, ".env"), readText);
  const topEnvFiles = await readEnvFileDeclarations(doc.env_file, composeDir, projectCwd, mergeMaps(rootEnv, sameDirEnv), readText, new Map());
  const globalVars = mergeMaps(...[rootEnv, ...topEnvFiles, sameDirEnv]);

  const composeProjectRaw = scalarString(doc.name) ?? globalVars.get("COMPOSE_PROJECT_NAME");
  const composeProject = normalizeProjectName((composeProjectRaw ? interpolate(composeProjectRaw, globalVars) : "").trim() || basename(composeDir));

  const servicesRaw = doc.services;
  if (!isRecord(servicesRaw)) return { composeProject, services: [] };

  const envFileCache = new Map<string, Map<string, string>>();
  const services: ComposeService[] = [];
  for (const [name, raw] of Object.entries(servicesRaw)) {
    if (!isRecord(raw)) continue;
    const pathVars = mergeMaps(globalVars, sameDirEnv);
    const serviceEnvFiles = await readEnvFileDeclarations(raw.env_file, composeDir, projectCwd, pathVars, readText, envFileCache);
    const fileVars = new Map(globalVars);
    for (const vars of serviceEnvFiles) for (const [key, value] of vars) fileVars.set(key, value);
    for (const [key, value] of sameDirEnv) fileVars.set(key, value);

    const image = scalarString(raw.image);
    const ports = parsePorts(raw.ports, fileVars);
    const envFileVars = mergeMaps(...serviceEnvFiles.map((vars) => vars as Map<string, string>));
    const environment = mergeMaps(envFileVars, parseEnvironment(raw.environment, fileVars));
    services.push({
      name,
      image: image === undefined ? undefined : interpolate(image, fileVars),
      ports,
      environment,
    });
  }
  return { composeProject, services };
}

async function readEnvFile(filePath: string, readText: ReadText): Promise<Map<string, string>> {
  const text = await readText(filePath);
  return text === undefined ? new Map() : parseDotenv(text);
}

/** Read `env_file` (a string, a list of strings/maps, or a single map), resolving paths relative to the compose file. */
async function readEnvFileDeclarations(
  raw: YamlValue | undefined,
  composeDir: string,
  projectCwd: string,
  pathVars: Map<string, string>,
  readText: ReadText,
  cache: Map<string, Map<string, string>>,
): Promise<Map<string, string>[]> {
  const declarations = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  const maps: Map<string, string>[] = [];
  for (const declaration of declarations) {
    const rawPath = isRecord(declaration) ? scalarString(declaration.path) : scalarString(declaration);
    if (!rawPath) continue;
    const resolved = resolve(composeDir, interpolate(rawPath, pathVars));
    if (!insideDir(resolved, projectCwd)) continue;
    let parsed = cache.get(resolved);
    if (!parsed) {
      parsed = await readEnvFile(resolved, readText);
      cache.set(resolved, parsed);
    }
    maps.push(parsed);
  }
  return maps;
}

function insideDir(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Dotenv subset: `export`, comments, quoted values and escapes; later duplicate keys win. */
export function parseDotenv(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of source.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trimStart();
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (!key) continue;
    let value = line.slice(at + 1).trim();
    if (value.startsWith('"')) {
      const end = findClosingDoubleQuote(value);
      if (end >= 0) value = unescapeDoubleQuoted(value.slice(0, end + 1));
      else value = value.slice(1);
    } else if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      if (end >= 0) value = value.slice(1, end).replace(/''/g, "'");
      else value = value.slice(1);
    } else {
      value = stripInlineComment(value).trim();
    }
    out.set(key, value);
  }
  return out;
}

/** `${VAR}` / `${VAR:-fallback}` / `$VAR` substitution from the provided map only; `$$` is a literal `$`. */
export function interpolate(source: string, vars: Map<string, string>, depth = 0): string {
  if (depth > 8) return "";
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i]!;
    if (ch !== "$") {
      out += ch;
      i += 1;
      continue;
    }
    const next = source[i + 1];
    if (next === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (next === "{") {
      let depthBraces = 1;
      let j = i + 2;
      while (j < source.length && depthBraces > 0) {
        if (source[j] === "{") depthBraces += 1;
        else if (source[j] === "}") depthBraces -= 1;
        if (depthBraces > 0) j += 1;
      }
      if (depthBraces !== 0) {
        out += "$";
        i += 1;
        continue;
      }
      out += expandExpression(source.slice(i + 2, j), vars, depth);
      i = j + 1;
      continue;
    }
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i + 1));
    if (match) {
      out += vars.get(match[0]) ?? "";
      i += 1 + match[0].length;
      continue;
    }
    out += "$";
    i += 1;
  }
  return out;
}

function expandExpression(expr: string, vars: Map<string, string>, depth: number): string {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:\?|\?|:\+|\+)([\s\S]*))?$/.exec(expr);
  if (!match) return "";
  const name = match[1]!;
  const operator = match[2];
  const argument = match[3] ?? "";
  const value = vars.get(name);
  switch (operator) {
    case ":-":
      return value !== undefined && value !== "" ? value : interpolate(argument, vars, depth + 1);
    case "-":
      return value !== undefined ? value : interpolate(argument, vars, depth + 1);
    case ":+":
      return value !== undefined && value !== "" ? interpolate(argument, vars, depth + 1) : "";
    case "+":
      return value !== undefined ? interpolate(argument, vars, depth + 1) : "";
    case ":?":
    case "?":
    case undefined:
      return value ?? "";
    default:
      return value ?? "";
  }
}

function mergeMaps(...maps: Map<string, string>[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const map of maps) for (const [key, value] of map) out.set(key, value);
  return out;
}

function parseEnvironment(raw: YamlValue | undefined, vars: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  if (raw === undefined || raw === null) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isRecord(item)) {
        for (const [key, value] of Object.entries(item)) {
          const str = scalarString(value);
          out.set(key, str === undefined ? (vars.get(key) ?? "") : interpolate(str, vars));
        }
        continue;
      }
      const entry = scalarString(item);
      if (entry === undefined) continue;
      const at = entry.indexOf("=");
      if (at < 0) {
        out.set(entry, vars.get(entry) ?? "");
        continue;
      }
      const key = entry.slice(0, at).trim();
      if (!key) continue;
      out.set(key, interpolate(entry.slice(at + 1), vars));
    }
    return out;
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const str = scalarString(value);
      out.set(key, str === undefined ? (vars.get(key) ?? "") : interpolate(str, vars));
    }
  }
  return out;
}

function parsePorts(raw: YamlValue | undefined, vars: Map<string, string>): ParsedPort[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: ParsedPort[] = [];
  for (const item of items) {
    if (isRecord(item)) {
      const target = parsePortNumber(scalarString(item.target));
      const published = parsePortNumber(scalarString(item.published));
      const protocol = (scalarString(item.protocol) ?? "tcp").toLowerCase();
      if (protocol !== "tcp") continue;
      const host = normalizeHost(scalarString(item.host_ip));
      if (target === undefined && published === undefined) continue;
      out.push({ container: target, published, host, protocol: "tcp" });
      continue;
    }
    const text = scalarString(item);
    if (text === undefined) continue;
    const parsed = parseShortPort(interpolate(text, vars));
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseShortPort(raw: string): ParsedPort | undefined {
  let value = raw.trim();
  if (!value) return undefined;
  let protocol: "tcp" | "udp" = "tcp";
  const slash = value.lastIndexOf("/");
  if (slash >= 0) {
    const proto = value.slice(slash + 1).trim().toLowerCase();
    value = value.slice(0, slash).trim();
    if (proto === "udp" || proto === "sctp") return undefined;
    if (proto !== "tcp") return undefined;
  }
  const lastColon = value.lastIndexOf(":");
  if (lastColon < 0) {
    const container = parsePortNumber(value);
    return container === undefined ? undefined : { container, protocol };
  }
  const container = parsePortNumber(value.slice(lastColon + 1));
  if (container === undefined) return undefined;
  let left = value.slice(0, lastColon);
  if (!left) return { container, protocol };
  if (left.startsWith("[")) {
    const close = left.indexOf("]");
    if (close < 0) return undefined;
    const host = normalizeHost(left.slice(0, close + 1));
    const rest = left.slice(close + 1);
    if (!rest) return { container, protocol, host };
    if (!rest.startsWith(":")) return undefined;
    const publishedRaw = rest.slice(1);
    if (!publishedRaw) return { container, protocol, host };
    const published = parsePortNumber(publishedRaw);
    return published === undefined ? undefined : { container, published, protocol, host };
  }
  if (left.endsWith(":")) {
    return { container, protocol, host: normalizeHost(left.slice(0, -1)) };
  }
  // IPv4 host + published port (`127.0.0.1:15432:5432`): split at the last colon.
  const prevColon = left.lastIndexOf(":");
  if (prevColon >= 0) {
    const hostRaw = left.slice(0, prevColon);
    const publishedRaw = left.slice(prevColon + 1);
    if (!publishedRaw) return { container, protocol, host: normalizeHost(hostRaw) };
    const published = parsePortNumber(publishedRaw);
    return published === undefined ? undefined : { container, published, protocol, host: normalizeHost(hostRaw) };
  }
  const published = parsePortNumber(left);
  return published === undefined ? undefined : { container, published, protocol };
}

function parsePortNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const match = /^(\d+)(?:-\d+)?$/.exec(raw.trim());
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

function normalizeHost(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let host = raw.trim();
  if (!host) return undefined;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "0.0.0.0" || host === "::") return "127.0.0.1";
  return host;
}

function parseYaml(source: string): YamlValue {
  const lines = tokenizeYaml(source);
  if (!lines.length) return null;
  return parseBlock(lines, 0, lines[0]!.indent).value;
}

function tokenizeYaml(source: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const raw of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const expanded = raw.replace(/\t/g, "  ");
    const indent = /^ */.exec(expanded)![0].length;
    const text = stripInlineComment(expanded.slice(indent)).trimEnd();
    if (!text || text === "---" || text === "...") continue;
    lines.push({ indent, text });
  }
  return lines;
}

function stripInlineComment(line: string): string {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

function parseBlock(lines: YamlLine[], index: number, indent: number): { value: YamlValue; next: number } {
  const line = lines[index]!;
  if (line.text === "-" || line.text.startsWith("- ")) return parseSequence(lines, index, indent);
  return parseMapping(lines, index, indent);
}

function parseMapping(lines: YamlLine[], index: number, indent: number): { value: { [key: string]: YamlValue }; next: number } {
  const out: { [key: string]: YamlValue } = {};
  let i = index;
  while (i < lines.length && lines[i]!.indent === indent) {
    const line = lines[i]!;
    if (line.text === "-" || line.text.startsWith("- ")) break;
    const kv = splitKeyValue(line.text);
    i += 1;
    if (!kv) continue;
    const parsed = parseMappingValue(lines, i, indent, kv.rest);
    out[kv.key] = parsed.value;
    i = parsed.next;
  }
  return { value: out, next: i };
}

function parseMappingValue(lines: YamlLine[], index: number, indent: number, rest: string): { value: YamlValue; next: number } {
  if (!rest) {
    // A sequence value may sit at the same indent as its key (`ports:\n- "5432:5432"`), which Compose files commonly use.
    if (index < lines.length && (lines[index]!.indent > indent || (lines[index]!.indent === indent && (lines[index]!.text === "-" || lines[index]!.text.startsWith("- "))))) {
      return parseBlock(lines, index, lines[index]!.indent);
    }
    return { value: null, next: index };
  }
  if (/^[|>][+-]?\d*$/.test(rest)) {
    let i = index;
    const parts: string[] = [];
    while (i < lines.length && lines[i]!.indent > indent) {
      parts.push(lines[i]!.text);
      i += 1;
    }
    return { value: parts.join(rest.startsWith(">") ? " " : "\n"), next: i };
  }
  return { value: parseScalarOrFlow(rest), next: index };
}

function parseSequence(lines: YamlLine[], index: number, indent: number): { value: YamlValue[]; next: number } {
  const out: YamlValue[] = [];
  let i = index;
  while (i < lines.length && lines[i]!.indent === indent) {
    const line = lines[i]!;
    if (!(line.text === "-" || line.text.startsWith("- "))) break;
    const afterDash = line.text === "-" ? "" : line.text.slice(2);
    const leadingSpaces = afterDash.length - afterDash.trimStart().length;
    const itemText = afterDash.trimStart();
    i += 1;
    if (!itemText) {
      if (i < lines.length && lines[i]!.indent > indent) {
        const nested = parseBlock(lines, i, lines[i]!.indent);
        out.push(nested.value);
        i = nested.next;
      } else {
        out.push(null);
      }
      continue;
    }
    const kv = splitKeyValue(itemText);
    if (kv) {
      const mapIndent = indent + 2 + leadingSpaces;
      const obj: { [key: string]: YamlValue } = {};
      const parsed = parseMappingValue(lines, i, mapIndent, kv.rest);
      obj[kv.key] = parsed.value;
      i = parsed.next;
      if (i < lines.length && lines[i]!.indent === mapIndent) {
        const rest = parseMapping(lines, i, mapIndent);
        Object.assign(obj, rest.value);
        i = rest.next;
      }
      out.push(obj);
      continue;
    }
    out.push(parseScalarOrFlow(itemText));
  }
  return { value: out, next: i };
}

function splitKeyValue(text: string): { key: string; rest: string } | undefined {
  let quote: "'" | '"' | undefined;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ":" && depth === 0 && (i + 1 === text.length || /\s/.test(text[i + 1]!))) {
      return { key: unquote(text.slice(0, i).trim()), rest: text.slice(i + 1).trim() };
    }
  }
  return undefined;
}

function parseScalarOrFlow(text: string): YamlValue {
  const value = text.trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map((item) => parseScalarOrFlow(item)) : [];
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const inner = value.slice(1, -1).trim();
    const out: { [key: string]: YamlValue } = {};
    if (!inner) return out;
    for (const item of splitFlowItems(inner)) {
      const kv = splitKeyValue(item);
      if (kv) {
        out[kv.key] = kv.rest ? parseScalarOrFlow(kv.rest) : null;
        continue;
      }
      const at = findFlowColon(item);
      if (at >= 0) out[unquote(item.slice(0, at).trim())] = parseScalarOrFlow(item.slice(at + 1).trim());
    }
    return out;
  }
  return parseScalar(value);
}

function splitFlowItems(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote: "'" | '"' | undefined;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

function findFlowColon(text: string): number {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ":") return i;
  }
  return -1;
}

function parseScalar(text: string): YamlValue {
  const value = text.trim();
  if (!value) return null;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return unescapeDoubleQuoted(value);
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1).replace(/''/g, "'");
  if (value === "null" || value === "~") return null;
  return value;
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) return unescapeDoubleQuoted(value);
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function findClosingDoubleQuote(value: string): number {
  for (let i = 1; i < value.length; i++) {
    if (value[i] === "\\") {
      i += 1;
      continue;
    }
    if (value[i] === '"') return i;
  }
  return -1;
}

function unescapeDoubleQuoted(value: string): string {
  const inner = value.slice(1, value.endsWith('"') ? -1 : undefined);
  return inner.replace(/\\(["\\nrt$])/g, (_m, ch: string) => ({ '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t", $: "$" })[ch] ?? ch);
}

function isRecord(value: unknown): value is { [key: string]: YamlValue } {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Compose project names are lowercased and keep only `[a-z0-9_-]`. */
function normalizeProjectName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function scalarString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
