// Shared database / message-service detection heuristics for Machine and Project discovery (ADR-0035).
import type { DatabaseKind, DatabaseSource } from "@agent-deck/protocol";

export const DEFAULT_SERVICE_PORTS: Record<DatabaseKind, number> = {
  postgres: 5432,
  mysql: 3306,
  redis: 6379,
  mongodb: 27017,
  rabbitmq: 5672,
};

export const KNOWN_PORTS: Partial<Record<number, DatabaseKind>> = {
  5432: "postgres",
  3306: "mysql",
  6379: "redis",
  27017: "mongodb",
  5672: "rabbitmq",
};

export const IMAGE_HINTS: [RegExp, DatabaseKind][] = [
  [/postgres(?:ql)?/i, "postgres"],
  [/(?:mysql|mariadb)/i, "mysql"],
  [/redis/i, "redis"],
  [/mongo(?:db)?/i, "mongodb"],
  [/rabbitmq/i, "rabbitmq"],
];

export const KNOWN_ENV_PREFIXES: Record<DatabaseKind, RegExp> = {
  postgres: /^POSTGRES_/,
  mysql: /^(?:MYSQL|MARIADB)_/,
  redis: /^REDIS_/,
  mongodb: /^MONGO_INITDB_/,
  rabbitmq: /^RABBITMQ_DEFAULT_/,
};

export const PASSWORD_ENV: Record<DatabaseKind, string[]> = {
  postgres: ["POSTGRES_PASSWORD"],
  mysql: ["MYSQL_PASSWORD", "MYSQL_ROOT_PASSWORD", "MARIADB_PASSWORD", "MARIADB_ROOT_PASSWORD"],
  redis: ["REDIS_PASSWORD"],
  mongodb: ["MONGO_INITDB_ROOT_PASSWORD"],
  rabbitmq: ["RABBITMQ_DEFAULT_PASS"],
};

export const PASSWORD_FILE_HINT: Record<DatabaseKind, RegExp> = {
  postgres: /^POSTGRES_.*PASSWORD_FILE$/,
  mysql: /^(?:MYSQL|MARIADB)_(?:ROOT_)?PASSWORD_FILE$/,
  redis: /^REDIS_.*PASSWORD_FILE$/,
  mongodb: /^MONGO_INITDB_.*PASSWORD_FILE$/,
  rabbitmq: /^RABBITMQ_DEFAULT_.*PASS_FILE$/,
};

/** Engines the v1 Databases page deliberately does not support, matched by image/service name. */
export const UNSUPPORTED_IMAGE_HINTS: [RegExp, string][] = [
  [/kafka/i, "kafka"],
  [/(?:^|[-_/])nats(?:$|[-_/:@])/i, "nats"],
  [/rocketmq/i, "rocketmq"],
  [/mssql|sqlserver|sql-server/i, "mssql"],
  [/elasticsearch|opensearch/i, "elasticsearch"],
  [/clickhouse/i, "clickhouse"],
  [/cassandra/i, "cassandra"],
  [/couchdb/i, "couchdb"],
  [/influxdb/i, "influxdb"],
  [/neo4j/i, "neo4j"],
];

export function formatAddress(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

export function envMap(env: string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of env ?? []) {
    const at = entry.indexOf("=");
    if (at <= 0) continue;
    map.set(entry.slice(0, at), entry.slice(at + 1));
  }
  return map;
}

export function imageKind(image: string | undefined): DatabaseKind | undefined {
  return IMAGE_HINTS.find(([re]) => re.test(image ?? ""))?.[1];
}

export function envKind(env: Map<string, string>): DatabaseKind | undefined {
  for (const [kind, prefixes] of Object.entries(KNOWN_ENV_PREFIXES) as [DatabaseKind, RegExp][]) {
    if ([...env.keys()].some((key) => prefixes.test(key))) return kind;
  }
  return undefined;
}

export function unsupportedEngineHint(value: string | undefined): string | undefined {
  return UNSUPPORTED_IMAGE_HINTS.find(([re]) => re.test(value ?? ""))?.[1];
}

export function credentialHint(kind: DatabaseKind, env: Map<string, string>): Pick<DatabaseSource, "hasPassword" | "credentialSource"> {
  for (const name of env.keys()) {
    if (PASSWORD_FILE_HINT[kind].test(name)) return { hasPassword: false, credentialSource: name };
  }
  for (const name of env.keys()) {
    if (PASSWORD_ENV[kind].includes(name) && env.get(name)) return { hasPassword: true, credentialSource: name };
  }
  return {};
}

