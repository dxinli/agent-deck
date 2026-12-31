// Hub <-> Side Databases exchange (ADR-0046): a Side answers `databases.*` with its own raw discovery/descriptor and allowed
// Project scope; the Hub owns the Data endpoint store, allocation, Tailscale watchers and the Side-pipe byte relay.
// Side replies are untrusted input: the parsers below validate and rebuild the fields the Hub uses.
import { DATABASE_KINDS, type DatabaseKind, type DatabaseScanState, type DatabaseSource, type DataSourceDescriptor, type DockerScanState, type MachinePlatform } from "@agent-deck/protocol";

export type SideDatabasesListReply = { machine: DatabaseScanState; projects: DatabaseScanState; projectCwds: string[] };
export type SideDatabasesConnectionReply = { source: DatabaseSource | null; descriptor: Omit<DataSourceDescriptor, "endpoint"> | null; projectCwds: string[] };
export type SideDatabasesForgetReply = { known: boolean; projectCwds: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length <= max;
const KINDS = new Set<string>([...DATABASE_KINDS, "other"]);
const STATUSES = new Set(["reachable", "unreachable", "unsupported", "missing_credentials", "not_running"]);
const SCAN = new Set(["ok", "unsupported", "error"]);
const PLATFORMS = new Set(["linux", "darwin", "win32", "other"]);

function parseSource(v: unknown): DatabaseSource | undefined {
  if (!isRecord(v)) return undefined;
  if (!isText(v.key) || !v.key || !isText(v.kind) || !KINDS.has(v.kind) || !isText(v.status) || !STATUSES.has(v.status)) return undefined;
  if (!isText(v.host) || typeof v.port !== "number" || !Number.isInteger(v.port) || v.port < 0 || v.port > 65535 || !isText(v.address)) return undefined;
  const out: DatabaseSource = { key: v.key, kind: v.kind as DatabaseSource["kind"], status: v.status as DatabaseSource["status"], host: v.host, port: v.port, address: v.address };
  for (const key of ["engine", "name", "credentialSource", "projectCwd", "composeRel", "service"] as const) {
    if (v[key] === undefined) continue;
    if (!isText(v[key])) return undefined;
    out[key] = v[key] as string;
  }
  if (v.hasPassword !== undefined) {
    if (typeof v.hasPassword !== "boolean") return undefined;
    out.hasPassword = v.hasPassword;
  }
  if (v.reason !== undefined) {
    if (v.reason !== "no_published_port") return undefined;
    out.reason = v.reason;
  }
  return out;
}

function parseDocker(v: unknown): DockerScanState | undefined {
  if (!isRecord(v)) return undefined;
  if (v.status === "ok") {
    if (v.warnings === undefined) return { status: "ok" };
    if (!Array.isArray(v.warnings) || !v.warnings.every((w) => isText(w))) return undefined;
    return { status: "ok", warnings: v.warnings as string[] };
  }
  if (typeof v.status === "string" && ["not_installed", "not_running", "permission", "error"].includes(v.status) && isText(v.error)) return { status: v.status as "not_installed" | "not_running" | "permission" | "error", error: v.error };
  return undefined;
}

function parseScan(v: unknown): DatabaseScanState | undefined {
  if (!isRecord(v) || !isText(v.status) || !SCAN.has(v.status) || !Array.isArray(v.sources)) return undefined;
  const sources: DatabaseSource[] = [];
  for (const item of v.sources) {
    const source = parseSource(item);
    if (!source) return undefined;
    sources.push(source);
  }
  let platform: MachinePlatform | undefined;
  if (v.platform !== undefined) {
    if (!isText(v.platform) || !PLATFORMS.has(v.platform)) return undefined;
    platform = v.platform as MachinePlatform;
  }
  let docker: DockerScanState | undefined;
  if (v.docker !== undefined) {
    docker = parseDocker(v.docker);
    if (!docker) return undefined;
  }
  if (v.status === "error") {
    if (!isText(v.error)) return undefined;
    return { status: "error", error: v.error, sources, ...(platform && { platform }), ...(docker && { docker }) };
  }
  if (v.status === "unsupported") {
    if (!platform) return undefined;
    return { status: "unsupported", platform, sources, ...(docker && { docker }) };
  }
  return { status: "ok", ...(platform && { platform }), sources, ...(docker && { docker }) };
}

function parseProjectCwds(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const cwd of v) {
    if (!isText(cwd) || !cwd) return undefined;
    out.push(cwd);
  }
  return out;
}

/** Validates a Side's raw `databases.list` reply (sources + its allowed Project scope). */
export function parseSideDatabasesList(value: unknown): SideDatabasesListReply | undefined {
  if (!isRecord(value)) return undefined;
  const machine = parseScan(value.machine);
  const projects = parseScan(value.projects);
  const projectCwds = parseProjectCwds(value.projectCwds);
  if (!machine || !projects || !projectCwds) return undefined;
  return { machine, projects, projectCwds };
}

function parseDescriptor(v: unknown): Omit<DataSourceDescriptor, "endpoint"> | undefined {
  if (!isRecord(v)) return undefined;
  if (!isText(v.sourceKey) || !isText(v.kind) || !KINDS.has(v.kind) || !isText(v.host)) return undefined;
  if (typeof v.port !== "number" || !Number.isInteger(v.port) || v.port < 0 || v.port > 65535) return undefined;
  const out: Omit<DataSourceDescriptor, "endpoint"> = { sourceKey: v.sourceKey, kind: v.kind as DatabaseKind | "other", host: v.host, port: v.port };
  for (const key of ["engine", "name", "user", "password", "database", "vhost"] as const) {
    if (v[key] === undefined) continue;
    if (!isText(v[key])) return undefined;
    out[key] = v[key] as string;
  }
  return out;
}

/** Validates a Side's `databases.connection` reply (source + descriptor without a Hub endpoint + Project scope). */
export function parseSideDatabasesConnection(value: unknown): SideDatabasesConnectionReply | undefined {
  if (!isRecord(value)) return undefined;
  const projectCwds = parseProjectCwds(value.projectCwds);
  if (!projectCwds) return undefined;
  const rawSource = value.source;
  const rawDescriptor = value.descriptor;
  if (rawSource === null && rawDescriptor === null) return { source: null, descriptor: null, projectCwds };
  if (rawSource === null || rawSource === undefined || rawDescriptor === null || rawDescriptor === undefined) return undefined;
  const source = parseSource(rawSource);
  const descriptor = parseDescriptor(rawDescriptor);
  if (!source || !descriptor) return undefined;
  return { source, descriptor, projectCwds };
}

/** Validates a Side's `databases.forget` query reply (whether the source exists + its Project scope); the Side's own store is untouched. */
export function parseSideDatabasesForget(value: unknown): SideDatabasesForgetReply | undefined {
  if (!isRecord(value) || typeof value.known !== "boolean") return undefined;
  const projectCwds = parseProjectCwds(value.projectCwds);
  if (!projectCwds) return undefined;
  return { known: value.known, projectCwds };
}
