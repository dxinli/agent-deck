// Read-only resolution of installed Pi packages from user/project settings entries (ADR-0014). Mirrors Pi's package-manager
// layout so the Plugins dialog can show package metadata and the Skills dialog can scan the same package directories:
// local paths resolve from the settings base dir; npm packages live under `<root>/npm/node_modules/<name>`; git packages
// under `<root>/git/<host>/<path>`, where `<root>` is `<agentDir>` for user scope and `<cwd>/.pi` for project scope.
// No writes, no network, no Pi CLI calls.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type PiPackageScope = "user" | "project";
export type PiPackageKind = "local" | "npm" | "git";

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
};

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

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
        url.search = "";
        url.hash = "";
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

function parsePiGitSource(source: string): Extract<ParsedPiPackageSource, { kind: "git" }> | undefined {
  const hasGitPrefix = source.startsWith("git:");
  const candidate = (hasGitPrefix ? source.slice("git:".length) : source).trim();
  if (!candidate) return undefined;
  // Pi only treats explicit protocol URLs as git without the `git:` prefix; bare host/path is a local path.
  if (!hasGitPrefix && !/^(https?|ssh|git):\/\//i.test(candidate)) return undefined;
  const { repo: repoWithoutRef, ref } = splitGitRef(candidate);
  let host: string;
  let path: string;
  const scp = /^git@([^:]+):(.+)$/.exec(repoWithoutRef);
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else if (/^(https?|ssh|git):\/\//i.test(repoWithoutRef)) {
    try {
      const url = new URL(repoWithoutRef);
      host = url.hostname;
      path = url.pathname.replace(/^\/+/, "");
    } catch {
      return undefined;
    }
  } else if (hasGitPrefix) {
    const slash = repoWithoutRef.indexOf("/");
    if (slash <= 0) return undefined;
    host = repoWithoutRef.slice(0, slash);
    path = repoWithoutRef.slice(slash + 1);
    if (!host.includes(".") && host !== "localhost") return undefined;
  } else {
    return undefined;
  }
  const normalizedPath = path.replace(/\.git$/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!host || hasUnsafeInstallPart(host, false)) return undefined;
  if (normalizedPath.split("/").length < 2 || hasUnsafeInstallPart(normalizedPath, true)) return undefined;
  return { kind: "git", raw: source, host, path: normalizedPath, ...(ref ? { ref } : {}) };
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

/** Read a settings.json file and resolve every installed package entry in it, read-only. */
export function resolvePiSettingsPackages(file: string, scope: PiPackageScope, ctx: PiPackageContext): PiInstalledPackage[] {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  return packageSourcesOf(doc).flatMap((source) => {
    const pkg = resolvePiInstalledPackage(source, scope, ctx);
    return pkg ? [pkg] : [];
  });
}