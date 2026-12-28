// Projects discovery (ADR-0035): bounded recursive compose scan of Hub-local added Projects,
// env interpolation from the compose directory's `.env`, declared `env_file`s and the Project root `.env`,
// and identity merging with running Docker compose services. Never executes compose or reads process.env.
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { DatabaseKind, DatabaseSource, DatabaseSourceKind, DatabaseScanState } from "@agent-deck/protocol";
import { DEFAULT_SERVICE_PORTS, KNOWN_PORTS, credentialHint, envKind, formatAddress, imageKind, sourceDetail, unsupportedEngineHint, type DatabaseSourceDetail } from "./databases-detect.ts";
import { parseComposeFile, type ComposeService, type ReadText } from "./databases-compose.ts";

export const PROJECT_SCAN_MAX_DEPTH = 4;
export const PROJECT_SCAN_MAX_FILES = 100;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "vendor", "dist", "build", ".cache"]);
const COMPOSE_FILE = /^(?:docker-)?compose.*\.ya?ml$/i;

/** Recursively discover compose files under `projectCwd` (depth 4, skip dirs, no symlink following, cap 100). */
export async function scanProjectCompose(projectCwd: string): Promise<{ composeRel: string; composePath: string }[]> {
  const found: { composeRel: string; composePath: string }[] = [];
  const canonicalRoot = await realpath(projectCwd).catch(() => projectCwd);
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (found.length >= PROJECT_SCAN_MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= PROJECT_SCAN_MAX_FILES) return;
      if (entry.isSymbolicLink()) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= PROJECT_SCAN_MAX_DEPTH || isSkippedDir(relPath, entry.name)) continue;
        await walk(full, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !COMPOSE_FILE.test(entry.name)) continue;
      // Never follow a compose file that is itself a link to a file outside the Project.
      const canonical = await realpath(full).catch(() => undefined);
      if (!canonical || !insideDir(canonical, canonicalRoot)) continue;
      found.push({ composeRel: relPath, composePath: full });
    }
  };
  await walk(projectCwd, "", 0);
  return found.sort((a, b) => Number(isOverride(a.composeRel)) - Number(isOverride(b.composeRel)) || a.composeRel.localeCompare(b.composeRel));
}

/** Override/extra compose files come after the primary file when both declare the same compose project and service. */
function isOverride(rel: string): boolean {
  return /(?:^|[-_.])(?:override|overrides|dev|local)(?:[-_.]|\.ya?ml$)/i.test(rel);
}

function isSkippedDir(relPath: string, name: string): boolean {
  if (SKIP_DIRS.has(name)) return true;
  const posix = relPath.replace(/\\/g, "/");
  return posix === ".claude/worktrees" || posix.endsWith("/.claude/worktrees");
}

function insideDir(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export type ProjectScanResult = {
  state: DatabaseScanState;
  /** Every Project config that mapped to a host kind/port signature: `${kind}:${port}` → configs. */
  projectConfigs: Map<string, DatabaseSource[]>;
  /** Structured credentials by source key for `databases.connection` (never persisted). */
  details: Map<string, DatabaseSourceDetail>;
};

/** The Projects section: compose services of the allowed Project cwds, merged with running compose containers. */
export async function scanProjects(projectCwds: string[], runningByComposeKey: Map<string, DatabaseSource>, readText: ReadText = defaultReadText): Promise<ProjectScanResult> {
  const sources: DatabaseSource[] = [];
  const configSources: DatabaseSource[] = [];
  const projectConfigs = new Map<string, DatabaseSource[]>();
  const details = new Map<string, DatabaseSourceDetail>();
  const seen = new Set<string>();

  for (const projectCwd of projectCwds) {
    const composeFiles = await scanProjectCompose(projectCwd);
    for (const file of composeFiles) {
      const parsed = await parseComposeFile(file.composePath, projectCwd, readText);
      if (!parsed) continue;
      for (const service of parsed.services) {
        const running = runningByComposeKey.get(`compose:${parsed.composeProject}:${service.name}`);
        const built = buildProjectSource(projectCwd, file.composeRel, service);
        if (built && built.kind !== "other") details.set(built.key, sourceDetail(built.kind, service.environment));
        if (built) configSources.push(built);
        if (!built && !running) continue;
        if (running) {
          if (built && built.kind !== "other") details.set(running.key, sourceDetail(built.kind, service.environment));
          // The running container owns the source identity: show it under the same key in Projects too.
          if (!seen.has(running.key)) {
            seen.add(running.key);
            sources.push({ ...running, projectCwd, composeRel: file.composeRel, service: service.name });
          }
          continue;
        }
        if (!built || seen.has(built.key)) continue;
        seen.add(built.key);
        sources.push(built);
      }
    }
  }

  for (const source of configSources) {
    if (source.kind === "other" || source.status !== "not_running") continue;
    const signature = `${source.kind}:${source.port}`;
    const list = projectConfigs.get(signature) ?? [];
    list.push(source);
    projectConfigs.set(signature, list);
  }
  return { state: { status: "ok", sources }, projectConfigs, details };
}

/** Build the config-only source for one compose service, or undefined when it is not a data/message service. */
export function buildProjectSource(projectCwd: string, composeRel: string, service: ComposeService): DatabaseSource | undefined {
  let kind: DatabaseSourceKind | undefined = imageKind(service.image) ?? envKind(service.environment) ?? imageKind(service.name) ?? knownPortHintFor(service);
  let engine: string | undefined;
  if (!kind) {
    const named = unsupportedEngineHint(service.image) ?? unsupportedEngineHint(service.name);
    if (!named) return undefined;
    kind = "other";
    engine = named;
  }

  const key = `project:${projectCwd}:${composeRel}:${service.name}`;
  const hint = kind === "other" ? {} : credentialHint(kind, service.environment);
  const base = {
    key,
    kind,
    ...(engine ? { engine } : {}),
    projectCwd,
    composeRel,
    service: service.name,
    ...hint,
  };

  if (kind === "other") {
    const published = service.ports.find((p) => p.published !== undefined);
    return {
      ...base,
      status: "unsupported",
      host: published?.host ?? "127.0.0.1",
      port: published?.published ?? 0,
      address: published ? formatAddress(published.host ?? "127.0.0.1", published.published!) : "unpublished",
      ...(published ? {} : { reason: "no_published_port" }),
    };
  }

  const selected = selectServicePort(kind, service);
  if (!selected || selected.published === undefined) {
    return {
      ...base,
      status: "unreachable",
      reason: "no_published_port",
      host: "127.0.0.1",
      port: DEFAULT_SERVICE_PORTS[kind],
      address: "unpublished",
    };
  }
  return {
    ...base,
    status: "not_running",
    host: selected.host ?? "127.0.0.1",
    port: selected.published!,
    address: formatAddress(selected.host ?? "127.0.0.1", selected.published!),
  };
}

function knownPortHintFor(service: ComposeService): DatabaseKind | undefined {
  for (const port of service.ports) {
    if (port.published === undefined) continue;
    const kind = KNOWN_PORTS[port.container ?? 0] ?? KNOWN_PORTS[port.published];
    if (kind) return kind;
  }
  return undefined;
}

function selectServicePort(kind: DatabaseKind, service: ComposeService) {
  const wanted = DEFAULT_SERVICE_PORTS[kind];
  const published = service.ports.filter((p) => p.published !== undefined);
  if (!published.length) return service.ports.find((p) => p.container === wanted) ?? service.ports[0];
  return (
    published.find((p) => p.container === wanted) ??
    published.find((p) => p.published === wanted) ??
    published.find((p) => KNOWN_PORTS[p.container ?? 0] === kind) ??
    published.find((p) => KNOWN_PORTS[p.published ?? 0] === kind) ??
    published[0]
  );
}

/** Default read: text files are read as UTF-8; anything unreadable is absent. */
export const defaultReadText: ReadText = async (path) => {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return undefined;
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
};

/** Host credentials: only when exactly one Project config matches the same kind + port. */
export function hostCredentialHint(configs: DatabaseSource[]): Pick<DatabaseSource, "hasPassword" | "credentialSource"> | undefined {
  if (configs.length !== 1) return undefined;
  const only = configs[0]!;
  if (!only.credentialSource) return undefined;
  return { hasPassword: only.hasPassword, credentialSource: only.credentialSource };
}
