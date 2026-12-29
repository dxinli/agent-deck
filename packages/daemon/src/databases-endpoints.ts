// Data endpoint store and lifecycle (ADR-0035): stable loopback ports, relay targets and per-endpoint Tailscale watchers.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  DatabaseConnectionDescriptor,
  DatabaseConnectionErrorCode,
  DatabaseEndpointState,
  DatabaseForgetResult,
  DatabaseSource,
  DatabasesListResult,
} from "@agent-deck/protocol";
import { formatAddress } from "./databases-detect.ts";
import type { DatabasesEnvironment, LoopbackRelay, TailscaleTcpWatcher } from "./databases.ts";

export const ENDPOINT_PORT_START = 15432;
export const ENDPOINT_PORT_END = 16383;

export type DataEndpointRecord = { port: number };
export type DataEndpointStore = {
  version: 1;
  nextPort: number;
  endpoints: Record<string, DataEndpointRecord>;
  retired: number[];
};

export class EndpointStoreError extends Error {
  readonly code: DatabaseConnectionErrorCode;
  constructor(code: DatabaseConnectionErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** True for Machine sources and Project sources of a Project inside the connection's allowed roots. */
export function isVisibleProjectSource(sourceKey: string, allowedProjectCwds: readonly string[]): boolean {
  if (!sourceKey.startsWith("project:")) return true;
  return allowedProjectCwds.some((cwd) => sourceKey.startsWith(`project:${cwd}:`));
}

const emptyStore = (): DataEndpointStore => ({ version: 1, nextPort: ENDPOINT_PORT_START, endpoints: {}, retired: [] });

function parseStore(raw: unknown): DataEndpointStore {
  if (!raw || typeof raw !== "object") return emptyStore();
  const value = raw as Partial<DataEndpointStore>;
  const endpoints: Record<string, DataEndpointRecord> = {};
  if (value.endpoints && typeof value.endpoints === "object" && !Array.isArray(value.endpoints)) {
    for (const [key, entry] of Object.entries(value.endpoints)) {
      const port = (entry as { port?: unknown } | undefined)?.port;
      if (typeof port === "number" && Number.isInteger(port) && port >= ENDPOINT_PORT_START && port <= ENDPOINT_PORT_END) endpoints[key] = { port };
    }
  }
  const retired = Array.isArray(value.retired)
    ? [...new Set(value.retired.filter((port): port is number => Number.isInteger(port) && port >= ENDPOINT_PORT_START && port <= ENDPOINT_PORT_END))].sort((a, b) => a - b)
    : [];
  const highest = Math.max(ENDPOINT_PORT_START - 1, ...Object.values(endpoints).map((e) => e.port), ...retired);
  const next = Number.isInteger(value.nextPort) ? value.nextPort! : ENDPOINT_PORT_START;
  return { version: 1, nextPort: Math.max(ENDPOINT_PORT_START, next, highest + 1), endpoints, retired };
}

export function readEndpointStore(file: string): DataEndpointStore {
  try {
    return parseStore(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return emptyStore();
  }
}

export function writeEndpointStore(file: string, store: DataEndpointStore): void {
  let tmp: string | undefined;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    tmp = undefined;
    try {
      chmodSync(file, 0o600);
    } catch {}
  } catch (error) {
    if (tmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
    throw new EndpointStoreError("endpoint_allocation_failed", `Could not save Data endpoint mappings: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function allocateEndpointPort(store: DataEndpointStore): number | undefined {
  const used = new Set([...store.retired, ...Object.values(store.endpoints).map((e) => e.port)]);
  let port = Math.max(ENDPOINT_PORT_START, store.nextPort);
  while (port <= ENDPOINT_PORT_END && used.has(port)) port += 1;
  return port > ENDPOINT_PORT_END ? undefined : port;
}

export type EndpointRuntime = {
  sourceKey: string;
  port: number;
  relay?: LoopbackRelay;
  watcher?: TailscaleTcpWatcher;
  active: boolean;
  error?: string;
};

export type TargetResolver = (sourceKey: string) => Promise<{ host: string; port: number } | undefined>;

export type DatabasesEndpointManager = {
  connection(sourceKey: string, source: DatabaseSource | undefined, descriptor: Omit<DatabaseConnectionDescriptor, "endpoint">, includePassword: boolean): Promise<{ descriptor: DatabaseConnectionDescriptor }>;
  forget(sourceKey: string, knownSource: boolean): Promise<DatabaseForgetResult>;
  listResult(result: Pick<DatabasesListResult, "machine" | "projects">, sources: DatabaseSource[]): Promise<DatabasesListResult>;
  rebuildSaved(): Promise<void>;
  stopAll(): Promise<void>;
};

function isAllocatable(source: DatabaseSource | undefined): boolean {
  return !!source && (source.status === "reachable" || source.status === "missing_credentials");
}

export function createDatabasesEndpointManager(
  env: Pick<DatabasesEnvironment, "endpointFile" | "relay" | "tailscaleTcp">,
  options: { tailscaleEnabled: boolean; tailscaleHostname?: string; resolveTarget: TargetResolver; visibleSource?: (sourceKey: string) => boolean; log?: (line: string) => void },
): DatabasesEndpointManager {
  const runtime = new Map<string, EndpointRuntime>();
  const endpointHost = () => options.tailscaleHostname ?? "127.0.0.1";
  const log = options.log ?? ((line: string) => console.error(line));
  const visibleSource = options.visibleSource ?? (() => true);
  let chain: Promise<void> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(() => undefined, () => undefined);
    return next;
  };

  const store = readEndpointStore(env.endpointFile);
  const save = () => writeEndpointStore(env.endpointFile, store);

  const stopRuntime = async (entry: EndpointRuntime): Promise<void> => {
    const watcher = entry.watcher;
    const relay = entry.relay;
    entry.watcher = undefined;
    entry.relay = undefined;
    entry.active = false;
    await watcher?.stop().catch(() => {});
    await relay?.close().catch(() => {});
  };

  const startRuntime = async (sourceKey: string, port: number): Promise<EndpointRuntime> => {
    const existing = runtime.get(sourceKey);
    if (existing && existing.port === port && existing.relay && existing.watcher) return existing;
    if (existing) await stopRuntime(existing);
    const entry: EndpointRuntime = { sourceKey, port, active: false };
    runtime.set(sourceKey, entry);
    try {
      entry.relay = await env.relay(port, () => options.resolveTarget(sourceKey));
      entry.watcher = env.tailscaleTcp(port, port);
      entry.active = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.error = message;
      await stopRuntime(entry);
      runtime.set(sourceKey, { ...entry, error: message, active: false });
      log(`databases: endpoint ${port} for ${sourceKey} failed: ${message}`);
    }
    return runtime.get(sourceKey)!;
  };

  const stateFor = (sourceKey: string, source: DatabaseSource | undefined): DatabaseEndpointState => {
    const mapping = store.endpoints[sourceKey];
    const entry = runtime.get(sourceKey);
    if (mapping) {
      const host = endpointHost();
      return {
        status: "allocated",
        port: mapping.port,
        host,
        address: formatAddress(host, mapping.port),
        active: options.tailscaleEnabled && entry?.active === true,
        ...(entry?.error ? { error: entry.error } : {}),
      };
    }
    if (!options.tailscaleEnabled) return { status: "unavailable", reason: "tailscale_disabled", message: "Tailscale is not enabled on this Hub" };
    if (!source) return { status: "unallocated" };
    if (source.status === "unsupported" || source.kind === "other") return { status: "unavailable", reason: "unsupported", message: "This engine is not supported" };
    if (source.status === "not_running") return { status: "unavailable", reason: "unreachable", message: "The source is not running" };
    if (source.status === "unreachable") return { status: "unavailable", reason: "unreachable", message: "The source is unreachable" };
    if (allocateEndpointPort(store) === undefined) return { status: "unavailable", reason: "port_exhausted", message: "Data endpoint port range 15432–16383 is exhausted" };
    return { status: "unallocated" };
  };

  const ensureEndpoint = async (sourceKey: string, source: DatabaseSource): Promise<number> => {
    const existing = store.endpoints[sourceKey];
    if (existing) {
      const current = runtime.get(sourceKey);
      if (!current?.relay || !current.active) {
        const entry = await startRuntime(sourceKey, existing.port);
        if (!entry.active) throw new EndpointStoreError("endpoint_allocation_failed", entry.error ?? "Could not start the Data endpoint");
        entry.error = undefined;
      }
      return existing.port;
    }
    const port = allocateEndpointPort(store);
    if (port === undefined) throw new EndpointStoreError("port_range_exhausted", "Data endpoint port range 15432–16383 is exhausted");
    const previousNextPort = store.nextPort;
    const entry = await startRuntime(sourceKey, port);
    if (!entry.active) {
      store.nextPort = Math.max(previousNextPort, port + 1);
      try {
        save();
      } catch {}
      throw new EndpointStoreError("endpoint_allocation_failed", entry.error ?? "Could not start the Data endpoint");
    }
    store.endpoints[sourceKey] = { port };
    store.nextPort = port + 1;
    try {
      save();
    } catch (error) {
      delete store.endpoints[sourceKey];
      store.nextPort = previousNextPort;
      const current = runtime.get(sourceKey);
      if (current) await stopRuntime(current);
      runtime.delete(sourceKey);
      throw error;
    }
    entry.error = undefined;
    return port;
  };

  return {
    connection: async (sourceKey, source, descriptor, includePassword) => {
      return serialize(async () => {
        if (!visibleSource(sourceKey)) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
        if (!source) {
          if (!store.endpoints[sourceKey]) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
          if (!options.tailscaleEnabled) throw new EndpointStoreError("tailscale_disabled", "Tailscale is not enabled on this Hub");
          throw new EndpointStoreError("source_unreachable", "The Data source is not currently available");
        }
        if (!options.tailscaleEnabled) throw new EndpointStoreError("tailscale_disabled", "Tailscale is not enabled on this Hub");
        if (!isAllocatable(source)) throw new EndpointStoreError("source_unreachable", "The Data source is not reachable");
        const port = await ensureEndpoint(sourceKey, source!);
        const host = endpointHost();
        const endpoint = { port, host, address: formatAddress(host, port) };
        const { password, ...metadata } = descriptor;
        return {
          descriptor: {
            ...metadata,
            ...(includePassword === true && password ? { password } : {}),
            endpoint,
          },
        };
      });
    },
    forget: async (sourceKey, knownSource) =>
      serialize(async () => {
        if (!visibleSource(sourceKey)) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
        const mapping = store.endpoints[sourceKey];
        if (!mapping && !knownSource) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
        if (!mapping) return { sourceKey };
        const entry = runtime.get(sourceKey);
        if (entry) {
          await stopRuntime(entry);
          runtime.delete(sourceKey);
        }
        delete store.endpoints[sourceKey];
        if (!store.retired.includes(mapping.port)) store.retired.push(mapping.port);
        store.retired.sort((a, b) => a - b);
        save();
        return { sourceKey, retiredPort: mapping.port };
      }),
    listResult: async (result, sources) => {
      const byKey = new Map(sources.map((source) => [source.key, source]));
      const keys = new Set([...Object.keys(store.endpoints), ...sources.map((source) => source.key)]);
      const endpoints = [...keys]
        .filter((sourceKey) => visibleSource(sourceKey))
        .sort()
        .map((sourceKey) => ({ sourceKey, state: stateFor(sourceKey, byKey.get(sourceKey)) }));
      return {
        ...result,
        endpoints,
        tailscale: { enabled: options.tailscaleEnabled, ...(options.tailscaleHostname ? { hostname: options.tailscaleHostname } : {}) },
      };
    },
    rebuildSaved: async () =>
      serialize(async () => {
        if (!options.tailscaleEnabled) return;
        for (const [sourceKey, mapping] of Object.entries(store.endpoints)) {
          if (!visibleSource(sourceKey)) continue;
          await startRuntime(sourceKey, mapping.port);
        }
      }),
    stopAll: async () =>
      serialize(async () => {
        await Promise.all([...runtime.values()].map((entry) => stopRuntime(entry)));
        runtime.clear();
      }),
  };
}
