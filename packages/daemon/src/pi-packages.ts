// Read-only resolution of installed Pi packages from user/project settings entries (ADR-0014). Mirrors Pi's package-manager
// layout so the Plugins dialog can show package metadata and the Skills dialog can scan the same package directories:
// local paths resolve from the settings base dir; npm packages live under `<root>/npm/node_modules/<name>`; git packages
// under `<root>/git/<host>/<path>`, where `<root>` is `<agentDir>` for user scope and `<cwd>/.pi` for project scope.
// No writes, no network, no Pi CLI calls.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isObj } from "./pi-util.ts";

export type PiPackageScope = "user" | "project";
export type PiPackageKind = "local" | "npm" | "git";
export type PiPackageResourceType = "skills" | "prompts";

/** Object-form settings entry narrowing for a package (`skills`/`prompts` pattern arrays; `autoload: false` delta). */
export type PiPackageResourceFilter = {
  skills?: string[];
  prompts?: string[];
  autoload?: boolean;
};

export type PiPackageContext = {
  agentDir: string;
  cwd: string;
  /** Defaults to `$HOME` (then `homedir()`), matching Pi's `~/` expansion. */
  home?: string;
};

export type ParsedPiPackageSource =
  | { kind: "local"; raw: string; path: string }
  | { kind: "npm"; raw: string; spec: string; name: string; version?: string }
  | { kind: "git"; raw: string; host: string; path: string; ref?: string };

export type PiPackageManifest = {
  name?: string;
  version?: string;
  description?: string;
  /** Raw `pi` key of package.json (manifest resource fields: extensions, skills, prompts, themes). */
  pi?: Record<string, unknown>;
};

export type PiInstalledPackage = {
  /** Source string as written in settings.json (the installed package id). */
  source: string;
  scope: PiPackageScope;
  kind: PiPackageKind;
  /** Resolved package directory when the source maps to one; may not exist on disk. */
  dir?: string;
  /** Readable package.json metadata; absent when the manifest is missing or unreadable. */
  manifest?: PiPackageManifest;
  /** Resource narrowing from an object-form settings entry; absent for string entries. Malformed fields are ignored. */
  filter?: PiPackageResourceFilter;
};


const decodePart = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};

function hasUnsafeInstallPart(value: string, allowSlash: boolean): boolean {
  const decoded = decodePart(value);
  if (decoded === undefined) return true;
  for (const candidate of [value, decoded]) {
    if (candidate.includes("\0") || candidate.includes("\\") || candidate.startsWith("/")) return true;
    if (!allowSlash && candidate.includes("/")) return true;
    if (candidate.split("/").includes("..")) return true;
  }
  return false;
}

const safeNpmName = (name: string): boolean => {
  if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/")) return false;
  return !name.split("/").some((part) => !part || part === "." || part === "..");
};

function resolveWithin(root: string, ...parts: string[]): string | undefined {
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(resolvedRoot, ...parts);
  if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${sep}`)) return undefined;
  return resolvedPath;
}

/** Same split of a trailing `@ref` Pi applies to git sources. */
function splitGitRef(value: string): { repo: string; ref?: string } {
  const scp = /^git@([^:]+):(.+)$/.exec(value);
  if (scp) {
    const rest = scp[2]!;
    const at = rest.indexOf("@");
    if (at > 0 && at < rest.length - 1) return { repo: `git@${scp[1]!}:${rest.slice(0, at)}`, ref: rest.slice(at + 1) };
    return { repo: value };
  }
  if (value.includes("://")) {
    try {
      const url = new URL(value);
      const pathname = url.pathname.replace(/^\/+/, "");
      const at = pathname.indexOf("@");
      if (at > 0 && at < pathname.length - 1) {
        url.pathname = `/${pathname.slice(0, at)}`;
        return { repo: url.toString().replace(/\/$/, ""), ref: pathname.slice(at + 1) };
      }
    } catch {
      return { repo: value };
    }
    return { repo: value };
  }
  const slash = value.indexOf("/");
  if (slash > 0) {
    const rest = value.slice(slash + 1);
    const at = rest.indexOf("@");
    if (at > 0 && at < rest.length - 1) return { repo: `${value.slice(0, slash)}/${rest.slice(0, at)}`, ref: rest.slice(at + 1) };
  }
  return { repo: value };
}

/** hosted-git-info's GitHub shorthand rule (owner/repo, optional #ref), as Pi uses it. */
function isGitHubShorthand(arg: string): boolean {
  const firstHash = arg.indexOf("#");
  const firstSlash = arg.indexOf("/");
  const secondSlash = arg.indexOf("/", firstSlash + 1);
  const firstColon = arg.indexOf(":");
  const firstSpace = /\s/.exec(arg);
  const firstAt = arg.indexOf("@");
  const spaceOnlyAfterHash = !firstSpace || (firstHash > -1 && firstSpace.index > firstHash);
  const atOnlyAfterHash = firstAt === -1 || (firstHash > -1 && firstAt > firstHash);
  const colonOnlyAfterHash = firstColon === -1 || (firstHash > -1 && firstColon > firstHash);
  const secondSlashOnlyAfterHash = secondSlash === -1 || (firstHash > -1 && secondSlash > firstHash);
  const hasSlash = firstSlash > 0;
  const doesNotEndWithSlash = firstHash > -1 ? arg[firstHash - 1] !== "/" : !arg.endsWith("/");
  const doesNotStartWithDot = !arg.startsWith(".");
  return spaceOnlyAfterHash && hasSlash && doesNotEndWithSlash && doesNotStartWithDot && atOnlyAfterHash && colonOnlyAfterHash && secondSlashOnlyAfterHash;
}

type HostedGitInfo = { domain: string; user: string | null; project: string; committish?: string };

const HOSTED_SHORTCUT_DOMAINS: Record<string, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
  gist: "gist.github.com",
  sourcehut: "git.sr.ht",
};
const HOSTED_PROTOCOLS: Record<string, readonly string[]> = {
  "github.com": ["git:", "http:", "git+ssh:", "git+https:", "ssh:", "https:"],
  "bitbucket.org": ["git+ssh:", "git+https:", "ssh:", "https:"],
  "gitlab.com": ["git+ssh:", "git+https:", "ssh:", "https:"],
  "gist.github.com": ["git:", "git+ssh:", "git+https:", "ssh:", "https:"],
  "git.sr.ht": ["git+ssh:", "https:"],
};

const hostedCommittish = (hash: string): string | undefined => {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return undefined;
  return decodePart(raw);
};

function hostedShortcut(input: string): HostedGitInfo | undefined {
  const colon = input.indexOf(":");
  if (colon <= 0) return undefined;
  const type = input.slice(0, colon);
  const domain = HOSTED_SHORTCUT_DOMAINS[type];
  if (!domain) return undefined;
  let pathname = input.slice(colon + 1);
  let hash = "";
  const hashAt = pathname.indexOf("#");
  if (hashAt >= 0) {
    hash = pathname.slice(hashAt);
    pathname = pathname.slice(0, hashAt);
  }
  const queryAt = pathname.indexOf("?");
  if (queryAt >= 0) pathname = pathname.slice(0, queryAt);
  if (pathname.startsWith("/")) pathname = pathname.slice(1);
  const firstAt = pathname.indexOf("@");
  if (firstAt > -1) pathname = pathname.slice(firstAt + 1);
  const lastSlash = pathname.lastIndexOf("/");
  let user: string | null = null;
  let projectRaw: string;
  if (lastSlash > -1) {
    const decodedUser = decodePart(pathname.slice(0, lastSlash));
    if (decodedUser === undefined) return undefined;
    user = decodedUser || null;
    const decodedProject = decodePart(pathname.slice(lastSlash + 1));
    if (decodedProject === undefined) return undefined;
    projectRaw = decodedProject;
  } else {
    const decodedProject = decodePart(pathname);
    if (decodedProject === undefined) return undefined;
    projectRaw = decodedProject;
  }
  const project = projectRaw.endsWith(".git") ? projectRaw.slice(0, -4) : projectRaw;
  if (!project) return undefined;
  const committish = hostedCommittish(hash);
  if (hash && committish === undefined) return undefined;
  return { domain, user, project, ...(committish !== undefined && { committish }) };
}

function hostedUrl(input: string): HostedGitInfo | undefined {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  const hostname = url.hostname.replace(/^www\./, "");
  const protocols = HOSTED_PROTOCOLS[hostname];
  if (!protocols || !protocols.includes(url.protocol.toLowerCase())) return undefined;
  let user: string | null = null;
  let projectRaw = "";
  let committishRaw: string | undefined;
  if (hostname === "github.com") {
    let [, u, p, type, commit] = url.pathname.split("/", 5);
    if (type && type !== "tree") return undefined;
    if (!type) commit = url.hash.slice(1);
    if (p?.endsWith(".git")) p = p.slice(0, -4);
    if (!u || !p) return undefined;
    user = u;
    projectRaw = p;
    committishRaw = commit;
  } else if (hostname === "bitbucket.org") {
    let [, u, p, aux] = url.pathname.split("/", 4);
    if (aux === "get") return undefined;
    if (p?.endsWith(".git")) p = p.slice(0, -4);
    if (!u || !p) return undefined;
    user = u;
    projectRaw = p;
    committishRaw = url.hash.slice(1);
  } else if (hostname === "gitlab.com") {
    const path = url.pathname.slice(1);
    if (path.includes("/-/") || path.includes("/archive.tar.gz")) return undefined;
    const segments = path.split("/");
    let p = segments.pop() ?? "";
    if (p.endsWith(".git")) p = p.slice(0, -4);
    const u = segments.join("/");
    if (!u || !p) return undefined;
    user = u;
    projectRaw = p;
    committishRaw = url.hash.slice(1);
  } else if (hostname === "gist.github.com") {
    let [, u, p, aux] = url.pathname.split("/", 4);
    if (aux === "raw") return undefined;
    if (!p) {
      if (!u) return undefined;
      p = u;
      u = "";
    }
    if (p.endsWith(".git")) p = p.slice(0, -4);
    user = u ? (decodePart(u) ?? null) : null;
    projectRaw = p;
    committishRaw = url.hash.slice(1);
  } else if (hostname === "git.sr.ht") {
    let [, u, p, aux] = url.pathname.split("/", 4);
    if (aux === "archive") return undefined;
    if (p?.endsWith(".git")) p = p.slice(0, -4);
    if (!u || !p) return undefined;
    user = u;
    projectRaw = p;
    committishRaw = url.hash.slice(1);
  } else {
    return undefined;
  }
  const decodedUser = user === null ? null : decodePart(user);
  const decodedProject = decodePart(projectRaw);
  if (decodedUser === undefined || decodedProject === undefined) return undefined;
  const committish = committishRaw ? decodePart(committishRaw) : undefined;
  if (committishRaw && committish === undefined) return undefined;
  return { domain: hostname, user: decodedUser, project: decodedProject, ...(committish !== undefined && committish !== "" && { committish }) };
}

function hostedFromUrl(input: string): HostedGitInfo | undefined {
  const candidate = isGitHubShorthand(input) ? `github:${input}` : input;
  const shortcut = hostedShortcut(candidate);
  if (shortcut) return shortcut;
  const scp = /^git@([^:]+):(.+)$/.exec(input);
  if (scp && HOSTED_PROTOCOLS[scp[1]!.replace(/^www\./, "")]) {
    const normalized = `https://${scp[1]}/${scp[2]}`;
    return hostedUrl(normalized);
  }
  if (/^(?:https?|ssh|git|git\+ssh|git\+https):\/\//i.test(input)) return hostedUrl(input);
  return undefined;
}

function genericGitSource(source: string, url: string): Extract<ParsedPiPackageSource, { kind: "git" }> | undefined {
  const { repo: repoWithoutRef, ref } = splitGitRef(url);
  let host = "";
  let path = "";
  const scp = /^git@([^:]+):(.+)$/.exec(repoWithoutRef);
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else if (/^(https?|ssh|git):\/\//i.test(repoWithoutRef)) {
    try {
      const parsed = new URL(repoWithoutRef);
      host = parsed.hostname;
      path = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return undefined;
    }
  } else {
    const slash = repoWithoutRef.indexOf("/");
    if (slash < 0) return undefined;
    host = repoWithoutRef.slice(0, slash);
    path = repoWithoutRef.slice(slash + 1);
    if (!host.includes(".") && host !== "localhost") return undefined;
  }
  const normalizedPath = path.replace(/\.git$/, "").replace(/^\/+/, "");
  if (!host || !normalizedPath || normalizedPath.split("/").length < 2) return undefined;
  if (hasUnsafeInstallPart(host, false) || hasUnsafeInstallPart(normalizedPath, true)) return undefined;
  return { kind: "git", raw: source, host, path: normalizedPath, ...(ref ? { ref } : {}) };
}

function parsePiGitSource(source: string): Extract<ParsedPiPackageSource, { kind: "git" }> | undefined {
  const hasGitPrefix = source.startsWith("git:");
  const url = (hasGitPrefix ? source.slice("git:".length) : source).trim();
  if (!url) return undefined;
  // Pi only treats explicit protocol URLs as git without the `git:` prefix; bare host/path is a local path.
  if (!hasGitPrefix && !/^(https?|ssh|git):\/\//i.test(url)) return undefined;
  const split = splitGitRef(url);
  const hostedCandidate = (info: HostedGitInfo | undefined): Extract<ParsedPiPackageSource, { kind: "git" }> | undefined => {
    if (!info || (split.ref && info.project.includes("@"))) return undefined;
    const infoPath = `${info.user ?? "null"}/${info.project}`;
    const ref = info.committish || split.ref || undefined;
    const normalizedPath = infoPath.replace(/^\/+/, "");
    if (!info.domain || normalizedPath.split("/").length < 2 || hasUnsafeInstallPart(info.domain, false) || hasUnsafeInstallPart(normalizedPath, true)) return undefined;
    return { kind: "git", raw: source, host: info.domain, path: normalizedPath, ...(ref ? { ref } : {}) };
  };
  const hostedCandidates = [split.ref ? `${split.repo}#${split.ref}` : undefined, url].filter((v): v is string => !!v);
  for (const candidate of hostedCandidates) {
    const hit = hostedCandidate(hostedFromUrl(candidate));
    if (hit) return hit;
  }
  const httpsCandidates = [split.ref ? `https://${split.repo}#${split.ref}` : undefined, `https://${url}`].filter((v): v is string => !!v);
  for (const candidate of httpsCandidates) {
    const hit = hostedCandidate(hostedFromUrl(candidate));
    if (hit) return hit;
  }
  return genericGitSource(source, url);
}

const NON_LOCAL_SOURCE = /^(npm:|git:|github:|https?:|ssh:|builtin:)/;

/** Parse a Pi package source the way Pi's package manager does: npm, git/URL, or a local path. */
export function parsePiPackageSource(source: string): ParsedPiPackageSource | undefined {
  const raw = source.trim();
  if (!raw) return undefined;
  if (raw.startsWith("npm:")) {
    const spec = raw.slice("npm:".length).trim();
    const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
    const name = match?.[1] ?? spec;
    const version = match?.[2];
    return { kind: "npm", raw, spec, name, ...(version ? { version } : {}) };
  }
  if (!NON_LOCAL_SOURCE.test(raw)) return { kind: "local", raw, path: raw };
  const git = parsePiGitSource(raw);
  if (git) return git;
  // Pi falls back to a local path for sources that are neither npm nor a valid git source.
  return { kind: "local", raw, path: raw };
}

/** Base directory Pi resolves user/project package settings against: `<agentDir>` or `<cwd>/.pi`. */
export function piPackageRootDir(scope: PiPackageScope, ctx: PiPackageContext): string {
  return scope === "project" ? join(ctx.cwd, ".pi") : ctx.agentDir;
}

/** Resolve the directory of a parsed package source; undefined when the source cannot map safely. */
export function resolvePiPackageDir(parsed: ParsedPiPackageSource, scope: PiPackageScope, ctx: PiPackageContext): string | undefined {
  const root = piPackageRootDir(scope, ctx);
  if (parsed.kind === "local") {
    const home = ctx.home ?? process.env.HOME ?? homedir();
    let p = parsed.path;
    if (p === "~") p = home;
    else if (p.startsWith("~/") || p.startsWith("~\\")) p = join(home, p.slice(2));
    else if (/^file:\/\//i.test(p)) {
      try {
        p = fileURLToPath(p);
      } catch {
        return undefined;
      }
    }
    return isAbsolute(p) ? resolve(p) : resolve(root, p);
  }
  if (parsed.kind === "npm") {
    if (!safeNpmName(parsed.name)) return undefined;
    return resolveWithin(root, "npm", "node_modules", parsed.name);
  }
  return resolveWithin(root, "git", parsed.host, parsed.path);
}

/** Read the readable metadata of a package.json; unreadable or malformed manifests are ignored. */
export function readPiPackageManifest(dir: string): PiPackageManifest | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "package.json"), "utf8");
  } catch {
    return undefined;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isObj(doc)) return undefined;
  const manifest: PiPackageManifest = {};
  if (typeof doc.name === "string" && doc.name.trim()) manifest.name = doc.name.trim();
  if (typeof doc.version === "string" && doc.version.trim()) manifest.version = doc.version.trim();
  if (typeof doc.description === "string" && doc.description.trim()) manifest.description = doc.description.trim();
  if (isObj(doc.pi)) manifest.pi = doc.pi;
  return Object.keys(manifest).length > 0 ? manifest : undefined;
}

/** Resolve one installed package source: its kind, directory and readable manifest. */
export function resolvePiInstalledPackage(source: string, scope: PiPackageScope, ctx: PiPackageContext): PiInstalledPackage | undefined {
  const parsed = parsePiPackageSource(source);
  if (!parsed) return undefined;
  const dir = resolvePiPackageDir(parsed, scope, ctx);
  const manifest = dir ? readPiPackageManifest(dir) : undefined;
  return { source, scope, kind: parsed.kind, ...(dir ? { dir } : {}), ...(manifest ? { manifest } : {}) };
}

/** Source strings of the `packages` array in a parsed settings.json (string entries or `{ source }` objects). */
export function packageSourcesOf(settings: unknown): string[] {
  if (!isObj(settings) || !Array.isArray(settings.packages)) return [];
  const out: string[] = [];
  for (const entry of settings.packages) {
    const source = typeof entry === "string" ? entry : isObj(entry) && typeof entry.source === "string" ? entry.source : undefined;
    if (source && source.trim()) out.push(source);
  }
  return out;
}

function resourceFilterOf(entry: unknown): PiPackageResourceFilter | undefined {
  if (!isObj(entry)) return undefined;
  const filter: PiPackageResourceFilter = {};
  for (const key of ["skills", "prompts"] as const) {
    const value = entry[key];
    if (Array.isArray(value) && value.every((x) => typeof x === "string")) filter[key] = value;
  }
  if (typeof entry.autoload === "boolean") filter.autoload = entry.autoload;
  // Pi treats any object-form settings entry as a filter object, even when it sets no field.
  return filter;
}

/** Read a settings.json file and resolve every installed package entry in it, read-only. */
export function resolvePiSettingsPackages(file: string, scope: PiPackageScope, ctx: PiPackageContext): PiInstalledPackage[] {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  if (!isObj(doc) || !Array.isArray(doc.packages)) return [];
  const out: PiInstalledPackage[] = [];
  for (const entry of doc.packages) {
    const source = typeof entry === "string" ? entry : isObj(entry) && typeof entry.source === "string" ? entry.source : undefined;
    if (!source || !source.trim()) continue;
    const pkg = resolvePiInstalledPackage(source, scope, ctx);
    if (!pkg) continue;
    const filter = resourceFilterOf(entry);
    out.push(filter ? { ...pkg, filter } : pkg);
  }
  return out;
}

const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const uniqueSorted = (paths: string[]) => [...new Set(paths)].sort(compareStrings);
const toPosixPath = (p: string) => p.split(sep).join("/");
const hasGlobPattern = (s: string) => s.includes("*") || s.includes("?");
const isOverridePattern = (s: string) => s.startsWith("!") || s.startsWith("+") || s.startsWith("-");

function normalizePattern(pattern: string): string {
  let p = pattern.replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

function isUnsafeEntryPattern(pattern: string): boolean {
  return !pattern || pattern.includes("\0") || pattern.startsWith("/") || /^[A-Za-z]:\//.test(pattern) || pattern.split("/").includes("..");
}

function globToRegExp(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:[^/]+/)*";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end > i + 1) {
        let body = pattern.slice(i + 1, end);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        re += `[${body}]`;
        i = end;
      } else {
        re += "\\[";
      }
    } else if (ch === "{") {
      const end = pattern.indexOf("}", i + 1);
      const inner = end > i + 1 ? pattern.slice(i + 1, end) : "";
      if (inner.includes(",")) {
        re += `(?:${inner.split(",").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
        i = end;
      } else {
        re += "\\{";
      }
    } else {
      re += /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`${re}$`);
}

function matchesAnyPattern(filePath: string, patterns: string[], baseDir: string): boolean {
  const root = resolve(baseDir);
  const rel = toPosixPath(relative(root, filePath));
  const name = basename(filePath);
  const abs = toPosixPath(resolve(filePath));
  const isSkillFile = name === "SKILL.md";
  const parent = isSkillFile ? dirname(filePath) : undefined;
  const parentRel = parent ? toPosixPath(relative(root, parent)) : "";
  const parentName = parent ? basename(parent) : "";
  const parentAbs = parent ? toPosixPath(resolve(parent)) : "";
  return patterns.some((pattern) => {
    const normalized = normalizePattern(pattern);
    if (!normalized) return false;
    const re = globToRegExp(normalized);
    if (re.test(rel) || re.test(name) || re.test(abs)) return true;
    if (!isSkillFile) return false;
    return re.test(parentRel) || re.test(parentName) || re.test(parentAbs);
  });
}

function matchesAnyExactPattern(filePath: string, patterns: string[], baseDir: string): boolean {
  if (patterns.length === 0) return false;
  const root = resolve(baseDir);
  const rel = toPosixPath(relative(root, filePath));
  const abs = toPosixPath(resolve(filePath));
  const name = basename(filePath);
  const isSkillFile = name === "SKILL.md";
  const parent = isSkillFile ? dirname(filePath) : undefined;
  const parentRel = parent ? toPosixPath(relative(root, parent)) : "";
  const parentAbs = parent ? toPosixPath(resolve(parent)) : "";
  return patterns.some((pattern) => {
    const normalized = normalizePattern(pattern);
    if (!normalized) return false;
    if (normalized === rel || normalized === abs) return true;
    if (!isSkillFile) return false;
    return normalized === parentRel || normalized === parentAbs;
  });
}

function applyPatterns(allPaths: string[], patterns: string[], baseDir: string): Set<string> {
  const includes: string[] = [];
  const excludes: string[] = [];
  const forceIncludes: string[] = [];
  const forceExcludes: string[] = [];
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p.startsWith("+")) forceIncludes.push(p.slice(1));
    else if (p.startsWith("-")) forceExcludes.push(p.slice(1));
    else if (p.startsWith("!")) excludes.push(p.slice(1));
    else includes.push(p);
  }
  let result = includes.length === 0 ? [...allPaths] : allPaths.filter((filePath) => matchesAnyPattern(filePath, includes, baseDir));
  if (excludes.length > 0) result = result.filter((filePath) => !matchesAnyPattern(filePath, excludes, baseDir));
  if (forceIncludes.length > 0) {
    for (const filePath of allPaths) {
      if (!result.includes(filePath) && matchesAnyExactPattern(filePath, forceIncludes, baseDir)) result.push(filePath);
    }
  }
  if (forceExcludes.length > 0) result = result.filter((filePath) => !matchesAnyExactPattern(filePath, forceExcludes, baseDir));
  return new Set(result);
}

/** `autoload: false` project delta: each pattern sets matched files enabled/disabled (later patterns win). */
function applyAutoloadDisabledPatterns(allPaths: string[], patterns: string[], baseDir: string): Map<string, boolean> {
  const result = new Map<string, boolean>();
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    const exact = pattern.startsWith("+") || pattern.startsWith("-");
    const disabled = pattern.startsWith("-") || pattern.startsWith("!");
    const target = pattern.slice(exact || disabled ? 1 : 0);
    if (!target) continue;
    for (const filePath of allPaths) {
      if (exact ? matchesAnyExactPattern(filePath, [target], baseDir) : matchesAnyPattern(filePath, [target], baseDir)) {
        result.set(filePath, !disabled);
      }
    }
  }
  return result;
}

function readDirEntries(dir: string): { name: string; full: string; isDir: boolean; isFile: boolean }[] {
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { name: string; full: string; isDir: boolean; isFile: boolean }[] = [];
  for (const entry of names) {
    const full = join(dir, entry.name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    out.push({ name: entry.name, full, isDir: st.isDirectory(), isFile: st.isFile() });
  }
  return out.sort((a, b) => compareStrings(a.name, b.name));
}

function expandPackageGlob(root: string, pattern: string): string[] {
  const normalized = normalizePattern(pattern);
  if (isUnsafeEntryPattern(normalized)) return [];
  const segments = normalized.split("/");
  const firstGlob = segments.findIndex((segment) => hasGlobPattern(segment));
  const startRel = firstGlob === -1 ? normalized : segments.slice(0, firstGlob).join("/");
  const startDir = startRel ? resolveWithin(root, startRel) : resolve(root);
  if (!startDir) return [];
  let startIsDir = false;
  try {
    startIsDir = statSync(startDir).isDirectory();
  } catch {
    return [];
  }
  if (!startIsDir) return [];
  const re = globToRegExp(normalized);
  const matches: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > 32) return;
    for (const entry of readDirEntries(dir)) {
      if (entry.name.startsWith(".")) continue;
      const rel = toPosixPath(relative(root, entry.full));
      if (re.test(rel)) matches.push(entry.full);
      if (entry.isDir) visit(entry.full, depth + 1);
    }
  };
  visit(startDir, 0);
  return uniqueSorted(matches);
}

function collectSkillFilesFromDir(dir: string, root: string, depth = 0): string[] {
  if (depth > 32) return [];
  const skillFile = join(dir, "SKILL.md");
  try {
    if (statSync(skillFile).isFile()) return [skillFile];
  } catch {}
  const out: string[] = [];
  for (const entry of readDirEntries(dir)) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.isDir) out.push(...collectSkillFilesFromDir(entry.full, root, depth + 1));
    else if (entry.isFile && dir === root && entry.name.endsWith(".md")) out.push(entry.full);
  }
  return out;
}

function collectPromptFilesFromDir(dir: string, depth = 0): string[] {
  if (depth > 32) return [];
  const out: string[] = [];
  for (const entry of readDirEntries(dir)) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.isDir) out.push(...collectPromptFilesFromDir(entry.full, depth + 1));
    else if (entry.isFile && entry.name.endsWith(".md")) out.push(entry.full);
  }
  return out;
}

function collectResourceFilesAt(path: string, type: PiPackageResourceType): string[] {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return [];
  }
  if (st.isFile()) return path.endsWith(".md") ? [path] : [];
  if (!st.isDirectory()) return [];
  return type === "skills" ? collectSkillFilesFromDir(path, path) : collectPromptFilesFromDir(path);
}

const MANIFEST_RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"] as const;
type PiManifestResourceType = (typeof MANIFEST_RESOURCE_TYPES)[number];

/** Pi's readPiManifest rule: a resource field counts only when it is an array of strings (including an empty array). */
function manifestResourceEntries(manifest: PiPackageManifest | undefined, type: PiManifestResourceType): string[] | undefined {
  if (!isObj(manifest?.pi)) return undefined;
  const entries = manifest.pi[type];
  if (!Array.isArray(entries) || !entries.every((entry): entry is string => typeof entry === "string")) return undefined;
  return entries;
}

function hasManifestResourceFields(manifest: PiPackageManifest | undefined): boolean {
  return MANIFEST_RESOURCE_TYPES.some((type) => manifestResourceEntries(manifest, type) !== undefined);
}

function collectFilesFromManifestEntries(entries: string[], root: string, type: PiPackageResourceType): string[] {
  const collected: string[] = [];
  for (const raw of entries) {
    if (isOverridePattern(raw)) continue;
    const entry = raw.trim();
    if (!entry) continue;
    const normalized = normalizePattern(entry);
    if (isUnsafeEntryPattern(normalized)) continue;
    if (hasGlobPattern(normalized)) {
      for (const match of expandPackageGlob(root, normalized)) collected.push(...collectResourceFilesAt(match, type));
    } else {
      const target = resolveWithin(root, normalized);
      if (target) collected.push(...collectResourceFilesAt(target, type));
    }
  }
  return collected;
}

function manifestEnabledFiles(entries: string[], root: string, type: PiPackageResourceType): string[] {
  const allFiles = collectFilesFromManifestEntries(entries, root, type);
  const patterns = entries.filter(isOverridePattern);
  const enabled = patterns.length > 0 ? applyPatterns(allFiles, patterns, root) : new Set(allFiles);
  return uniqueSorted(allFiles.filter((filePath) => enabled.has(filePath)));
}

function conventionalResourceFiles(root: string, type: PiPackageResourceType): string[] {
  const dir = resolveWithin(root, type);
  return dir ? uniqueSorted(collectResourceFilesAt(dir, type)) : [];
}

/** Pi's collectDefaultResources: the manifest array when present (even []), else the conventional folder. */
function defaultResourceFiles(root: string, manifest: PiPackageManifest | undefined, type: PiPackageResourceType): string[] {
  const entries = manifestResourceEntries(manifest, type);
  if (entries !== undefined) return manifestEnabledFiles(entries, root, type);
  return conventionalResourceFiles(root, type);
}

/**
 * Pi's collectManifestFiles: manifest entries when non-empty (and enabled by their own override patterns),
 * else the conventional folder. Used by object-form filters and project deltas.
 */
function collectManifestFiles(root: string, manifest: PiPackageManifest | undefined, type: PiPackageResourceType): string[] {
  const entries = manifestResourceEntries(manifest, type);
  if (entries && entries.length > 0) return manifestEnabledFiles(entries, root, type);
  return conventionalResourceFiles(root, type);
}

type PackageResourceSet = { enabled: string[]; disabled: string[] };

/** Files Pi loads/ignores for one package resource type, including filter and delta semantics. */
function collectPackageResourceSet(
  root: string,
  manifest: PiPackageManifest | undefined,
  filter: PiPackageResourceFilter | undefined,
  type: PiPackageResourceType,
): PackageResourceSet {
  if (filter) {
    const patterns = filter[type];
    if (filter.autoload === false) {
      if (!patterns || patterns.length === 0) return { enabled: [], disabled: [] };
      const allFiles = collectManifestFiles(root, manifest, type);
      const delta = applyAutoloadDisabledPatterns(allFiles, patterns, root);
      const enabled: string[] = [];
      const disabled: string[] = [];
      for (const [filePath, on] of delta) (on ? enabled : disabled).push(filePath);
      return { enabled: uniqueSorted(enabled), disabled: uniqueSorted(disabled) };
    }
    if (patterns !== undefined) {
      const allFiles = collectManifestFiles(root, manifest, type);
      if (patterns.length === 0) return { enabled: [], disabled: uniqueSorted(allFiles) };
      const allowed = applyPatterns(allFiles, patterns, root);
      const enabled: string[] = [];
      const disabled: string[] = [];
      for (const filePath of allFiles) (allowed.has(filePath) ? enabled : disabled).push(filePath);
      return { enabled: uniqueSorted(enabled), disabled: uniqueSorted(disabled) };
    }
    return { enabled: defaultResourceFiles(root, manifest, type), disabled: [] };
  }
  if (hasManifestResourceFields(manifest)) {
    const entries = manifestResourceEntries(manifest, type);
    return { enabled: entries ? manifestEnabledFiles(entries, root, type) : [], disabled: [] };
  }
  return { enabled: conventionalResourceFiles(root, type), disabled: [] };
}

/**
 * Files that Pi loads as `skills` or `prompts` resources from one installed package, sorted and deduplicated.
 * Mirrors Pi 1.11's manifest precedence (any declared resource field skips conventional folders for every type),
 * manifest entries (paths, globs, `!`/`+`/`-` overrides) and object-form settings filters. Read-only.
 */
export function resolvePiPackageResourceFiles(pkg: PiInstalledPackage, type: PiPackageResourceType): string[] {
  if (!pkg.dir) return [];
  const root = resolve(pkg.dir);
  try {
    if (!statSync(root).isDirectory()) return [];
  } catch {
    return [];
  }
  return collectPackageResourceSet(root, pkg.manifest, pkg.filter, type).enabled;
}

function packageIdentity(parsed: ParsedPiPackageSource, scope: PiPackageScope, ctx: PiPackageContext): string | undefined {
  if (parsed.kind === "npm") return `npm:${parsed.name}`;
  if (parsed.kind === "git") return `git:${parsed.host}/${parsed.path}`;
  const dir = resolvePiPackageDir(parsed, scope, ctx);
  if (!dir) return undefined;
  const key = resolve(dir);
  return `local:${process.platform === "win32" ? key.toLowerCase() : key}`;
}

export type PiResolvedPackageResourceFile = { file: string; scope: PiPackageScope };
export type PiResolvedPackageResources = { skills: PiResolvedPackageResourceFile[]; prompts: PiResolvedPackageResourceFile[] };

type SettingsPackageEntry = { pkg: PiInstalledPackage; identity?: string };

/**
 * Resolves skills/prompts from Pi's user and project settings `packages` as `pi` does: project entries come first,
 * dedupe by package identity (project wins; a project `autoload: false` delta is kept next to its user base and
 * overrides enabled/disabled base rows), then each package's manifest/conventional/filter resources. Read-only.
 */
export function resolvePiSettingsPackageResources(files: { user: string; project: string }, ctx: PiPackageContext): PiResolvedPackageResources {
  const toEntry = (pkg: PiInstalledPackage): SettingsPackageEntry => {
    const parsed = parsePiPackageSource(pkg.source);
    return { pkg, ...(parsed && { identity: packageIdentity(parsed, pkg.scope, ctx) }) };
  };
  const all = [
    ...resolvePiSettingsPackages(files.project, "project", ctx).map(toEntry),
    ...resolvePiSettingsPackages(files.user, "user", ctx).map(toEntry),
  ];
  // Pi's dedupePackages: project wins over user for the same identity; a project autoload=false delta keeps both.
  const deduped: SettingsPackageEntry[] = [];
  const seen = new Map<string, number>();
  let fallback = 0;
  for (const entry of all) {
    const id = entry.identity ?? `unresolved:${fallback++}`;
    const index = seen.get(id);
    if (index === undefined) {
      seen.set(id, deduped.length);
      deduped.push(entry);
      continue;
    }
    const existing = deduped[index]!;
    if (existing.pkg.scope === "project" && entry.pkg.scope === "user") {
      if (existing.pkg.filter?.autoload === false) deduped.push(entry);
    } else if (entry.pkg.scope === "project") {
      deduped[index] = entry;
    }
  }
  const accum: Record<PiPackageResourceType, Map<string, { enabled: boolean; scope: PiPackageScope }>> = {
    skills: new Map(),
    prompts: new Map(),
  };
  const add = (type: PiPackageResourceType, file: string, enabled: boolean, scope: PiPackageScope) => {
    if (!accum[type].has(file)) accum[type].set(file, { enabled, scope });
  };
  for (const entry of deduped) {
    const pkg = entry.pkg;
    let target = pkg;
    let scope = pkg.scope;
    if (pkg.scope === "project" && pkg.filter?.autoload === false && entry.identity) {
      const base = deduped.find((other) => other.pkg.scope === "user" && other.identity === entry.identity);
      if (base) {
        target = base.pkg;
        // Metadata scope stays the project delta entry's scope, as in Pi.
        scope = "project";
      }
    }
    if (!target.dir) continue;
    const root = resolve(target.dir);
    try {
      if (!statSync(root).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const type of ["skills", "prompts"] as const) {
      const set = collectPackageResourceSet(root, target.manifest, pkg.filter, type);
      for (const file of set.enabled) add(type, file, true, scope);
      for (const file of set.disabled) add(type, file, false, scope);
    }
  }
  const list = (type: PiPackageResourceType): PiResolvedPackageResourceFile[] => {
    const out: PiResolvedPackageResourceFile[] = [];
    for (const [file, value] of accum[type]) if (value.enabled) out.push({ file, scope: value.scope });
    return out;
  };
  return { skills: list("skills"), prompts: list("prompts") };
}
