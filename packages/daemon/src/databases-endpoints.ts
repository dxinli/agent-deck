// Data endpoint store and lifecycle (ADR-0036): stable loopback ports, relay targets and per-endpoint Tailscale watchers.
// ADR-0048 keeps ownership on the Hub: Side sources are scoped in the same store and relayed through the Side pipe.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LOCAL_SIDE } from "@agent-deck/protocol";
import type {
  DatabaseEndpointState,
  DatabaseForgetResult,
  DatabaseSource,
  DatabasesListResult,
  DataEndpointErrorCode,
  DataSourceDescriptor,
} from "@agent-deck/protocol";
import { formatAddress } from "./databases-detect.ts";
import type { DatabasesEnvironment, LoopbackRelay, RelaySideConnect, RelayTarget, TailscaleTcpWatcher } from "./databases.ts";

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
  readonly code: DataEndpointErrorCode;
  constructor(code: DataEndpointErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** True for Machine sources and Project sources of a Project inside the connection's allowed roots. */
export function isVisibleProjectSource(sourceKey: string, allowedProjectCwds: readonly string[]): boolean {
  if (!sourceKey.startsWith("project:")) return true;
  return allowedProjectCwds.some((cwd) => sourceKey.startsWith(`project:${cwd}:`));
}

/** The source key under which a target's Data endpoint is persisted: Hub-local mappings stay bare (existing `data-endpoints.json` unchanged); Side mappings are namespaced so equal source keys on the Hub and on a Side never collide. */
export function endpointStoreKey(side: string | undefined, sourceKey: string): string {
  return side && side !== LOCAL_SIDE ? `side:${encodeURIComponent(side)}:${sourceKey}` : sourceKey;
}

export function parseEndpointStoreKey(key: string): { side?: string; sourceKey: string } {
  if (!key.startsWith("side:")) return { sourceKey: key };
  const rest = key.slice("side:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return { sourceKey: key };
  try {
    const side = decodeURIComponent(rest.slice(0, sep));
    return side ? { side, sourceKey: rest.slice(sep + 1) } : { sourceKey: key };
  } catch {
    return { sourceKey: key };
  }
}

/** The target scope of a Databases operation: absent / local is the Hub's own sources; a Side carries its allowed Project cwds for visibility filtering. */
export type EndpointScope = { side?: string; projectCwds?: readonly string[] };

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

export type TargetResolver = (storeKey: string) => Promise<RelayTarget | undefined>;

export type DatabasesEndpointManager = {
  connection(sourceKey: string, source: DatabaseSource | undefined, descriptor: Omit<DataSourceDescriptor, "endpoint">, includePassword: boolean, scope?: EndpointScope): Promise<{ descriptor: DataSourceDescriptor }>;
  forget(sourceKey: string, knownSource: boolean, scope?: EndpointScope): Promise<DatabaseForgetResult>;
  listResult(result: Pick<DatabasesListResult, "machine" | "projects">, sources: DatabaseSource[], scope?: EndpointScope): Promise<DatabasesListResult>;
  rebuildSaved(): Promise<void>;
  /** Remove every Hub endpoint mapping of one Side (side.remove): stops its relays/watchers, retires the ports and saves; Hub-local and other Sides' mappings stay. */
  removeSide(side: string): Promise<void>;
  stopAll(): Promise<void>;
};

function isAllocatable(source: DatabaseSource | undefined): boolean {
  return !!source && (source.status === "reachable" || source.status === "missing_credentials");
}

export function createDatabasesEndpointManager(
  env: Pick<DatabasesEnvironment, "endpointFile" | "relay" | "tailscaleTcp">,
  options: { tailscaleEnabled: boolean; tailscaleHostname?: string; resolveTarget: TargetResolver; connectSide?: RelaySideConnect; visibleSource?: (sourceKey: string) => boolean; log?: (line: string) => void },
): DatabasesEndpointManager {
  const runtime = new Map<string, EndpointRuntime>();
  const endpointHost = () => options.tailscaleHostname ?? "127.0.0.1";
  const log = options.log ?? ((line: string) => console.error(line));
  const visibleSource = options.visibleSource ?? (() => true);
  const scopeSide = (scope?: EndpointScope): string | undefined => (scope?.side && scope.side !== LOCAL_SIDE ? scope.side : undefined);
  const scopeStoreKey = (sourceKey: string, scope?: EndpointScope): string => endpointStoreKey(scopeSide(scope), sourceKey);
  const scopeVisible = (sourceKey: string, scope?: EndpointScope): boolean => {
    const side = scopeSide(scope);
    if (side) return isVisibleProjectSource(sourceKey, scope?.projectCwds ?? []);
    return visibleSource(sourceKey);
  };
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

  const startRuntime = async (storeKey: string, port: number): Promise<EndpointRuntime> => {
    const existing = runtime.get(storeKey);
    if (existing && existing.port === port && existing.relay && existing.watcher) return existing;
    if (existing) await stopRuntime(existing);
    const entry: EndpointRuntime = { sourceKey: storeKey, port, active: false };
    runtime.set(storeKey, entry);
    try {
      entry.relay = await env.relay(port, () => options.resolveTarget(storeKey), options.connectSide);
      entry.watcher = env.tailscaleTcp(port, port);
      entry.active = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      entry.error = message;
      await stopRuntime(entry);
      runtime.set(storeKey, { ...entry, error: message, active: false });
      log(`databases: endpoint ${port} for ${storeKey} failed: ${message}`);
    }
    return runtime.get(storeKey)!;
  };

  const stateFor = (storeKey: string, source: DatabaseSource | undefined): DatabaseEndpointState => {
    const mapping = store.endpoints[storeKey];
    const entry = runtime.get(storeKey);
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

  const ensureEndpoint = async (storeKey: string, source: DatabaseSource): Promise<number> => {
    const existing = store.endpoints[storeKey];
    if (existing) {
      const current = runtime.get(storeKey);
      if (!current?.relay || !current.active) {
        const entry = await startRuntime(storeKey, existing.port);
        if (!entry.active) throw new EndpointStoreError("endpoint_allocation_failed", entry.error ?? "Could not start the Data endpoint");
        entry.error = undefined;
      }
      return existing.port;
    }
    const port = allocateEndpointPort(store);
    if (port === undefined) throw new EndpointStoreError("port_range_exhausted", "Data endpoint port range 15432–16383 is exhausted");
    const previousNextPort = store.nextPort;
    const entry = await startRuntime(storeKey, port);
    if (!entry.active) {
      store.nextPort = Math.max(previousNextPort, port + 1);
      try {
        save();
      } catch {}
      throw new EndpointStoreError("endpoint_allocation_failed", entry.error ?? "Could not start the Data endpoint");
    }
    store.endpoints[storeKey] = { port };
    store.nextPort = port + 1;
    try {
      save();
    } catch (error) {
      delete store.endpoints[storeKey];
      store.nextPort = previousNextPort;
      const current = runtime.get(storeKey);
      if (current) await stopRuntime(current);
      runtime.delete(storeKey);
      throw error;
    }
    entry.error = undefined;
    return port;
  };

  return {
    connection: async (sourceKey, source, descriptor, includePassword, scope) => {
      return serialize(async () => {
        const storeKey = scopeStoreKey(sourceKey, scope);
        if (!scopeVisible(sourceKey, scope)) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
        if (!source) {
          if (!store.endpoints[storeKey]) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
          if (!options.tailscaleEnabled) throw new EndpointStoreError("tailscale_disabled", "Tailscale is not enabled on this Hub");
          throw new EndpointStoreError("source_unreachable", "The Data source is not currently available");
        }
        if (!options.tailscaleEnabled) throw new EndpointStoreError("tailscale_disabled", "Tailscale is not enabled on this Hub");
        if (!isAllocatable(source)) throw new EndpointStoreError("source_unreachable", "The Data source is not reachable");
        const port = await ensureEndpoint(storeKey, source!);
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
    forget: async (sourceKey, knownSource, scope) =>
      serialize(async () => {
        const storeKey = scopeStoreKey(sourceKey, scope);
        if (!scopeVisible(sourceKey, scope)) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
        const mapping = store.endpoints[storeKey];
        if (!mapping && !knownSource) throw new EndpointStoreError("unknown_source", `Unknown Data source: ${sourceKey}`);
        if (!mapping) return { sourceKey };
        const entry = runtime.get(storeKey);
        if (entry) {
          await stopRuntime(entry);
          runtime.delete(storeKey);
        }
        delete store.endpoints[storeKey];
        if (!store.retired.includes(mapping.port)) store.retired.push(mapping.port);
        store.retired.sort((a, b) => a - b);
        save();
        return { sourceKey, retiredPort: mapping.port };
      }),
    listResult: async (result, sources, scope) => {
      const side = scopeSide(scope);
      const byKey = new Map(sources.map((source) => [source.key, source]));
      const keys = new Set<string>();
      for (const storeKey of Object.keys(store.endpoints)) {
        const parsed = parseEndpointStoreKey(storeKey);
        if ((parsed.side ?? undefined) === side) keys.add(parsed.sourceKey);
      }
      for (const source of sources) keys.add(source.key);
      const endpoints = [...keys]
        .filter((sourceKey) => scopeVisible(sourceKey, scope))
        .sort()
        .map((sourceKey) => ({ sourceKey, state: stateFor(endpointStoreKey(side, sourceKey), byKey.get(sourceKey)) }));
      return {
        ...result,
        endpoints,
        tailscale: { enabled: options.tailscaleEnabled, ...(options.tailscaleHostname ? { hostname: options.tailscaleHostname } : {}) },
      };
    },
    rebuildSaved: async () =>
      serialize(async () => {
        if (!options.tailscaleEnabled) return;
        for (const [storeKey, mapping] of Object.entries(store.endpoints)) {
          const parsed = parseEndpointStoreKey(storeKey);
          // Hub-local out-of-roots Project mappings stay hidden and unstarted; Side mappings start now and validate on each connection.
          if (!parsed.side && !visibleSource(storeKey)) continue;
          await startRuntime(storeKey, mapping.port);
        }
      }),
    removeSide: async (side) =>
      serialize(async () => {
        if (!side || side === LOCAL_SIDE) return;
        let changed = false;
        for (const [storeKey, mapping] of Object.entries(store.endpoints)) {
          const parsed = parseEndpointStoreKey(storeKey);
          if (parsed.side !== side) continue;
          const entry = runtime.get(storeKey);
          if (entry) {
            await stopRuntime(entry);
            runtime.delete(storeKey);
          }
          delete store.endpoints[storeKey];
          if (!store.retired.includes(mapping.port)) store.retired.push(mapping.port);
          changed = true;
        }
        if (!changed) return;
        store.retired.sort((a, b) => a - b);
        save();
      }),
    stopAll: async () =>
      serialize(async () => {
        await Promise.all([...runtime.values()].map((entry) => stopRuntime(entry)));
        runtime.clear();
      }),
  };
}
