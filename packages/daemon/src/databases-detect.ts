// Shared database / message-service detection heuristics for Machine and Project discovery (ADR-0036).
import type { DatabaseKind, DatabaseSource } from "@agent-deck/protocol";

/** Connection details read from known env variables: never persisted and only returned when explicitly requested. */
export type DatabaseSourceDetail = {
  user?: string;
  password?: string;
  database?: string;
  vhost?: string;
};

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

/** Extract structured connection details from a container/service's known env variables. */
export function sourceDetail(kind: DatabaseKind, env: Map<string, string>): DatabaseSourceDetail {
  const pick = (...names: string[]) => names.map((name) => env.get(name)).find((value) => value !== undefined && value !== "");
  const hasFile = (...names: string[]) => names.some((name) => env.get(name));
  switch (kind) {
    case "postgres": {
      const user = pick("POSTGRES_USER") ?? "postgres";
      const password = hasFile("POSTGRES_PASSWORD_FILE") ? undefined : pick("POSTGRES_PASSWORD");
      const database = pick("POSTGRES_DB") ?? user;
      return { user, ...(password !== undefined && { password }), ...(database && { database }) };
    }
    case "mysql": {
      const user = pick("MYSQL_USER", "MARIADB_USER") ?? "root";
      const password = hasFile("MYSQL_ROOT_PASSWORD_FILE", "MYSQL_PASSWORD_FILE", "MARIADB_ROOT_PASSWORD_FILE", "MARIADB_PASSWORD_FILE")
        ? undefined
        : pick(user === "root" ? "MYSQL_ROOT_PASSWORD" : "MYSQL_PASSWORD", user === "root" ? "MARIADB_ROOT_PASSWORD" : "MARIADB_PASSWORD");
      const database = pick("MYSQL_DATABASE", "MARIADB_DATABASE");
      return { user, ...(password !== undefined && { password }), ...(database && { database }) };
    }
    case "redis": {
      const user = pick("REDIS_USER");
      const password = hasFile("REDIS_PASSWORD_FILE") ? undefined : pick("REDIS_PASSWORD");
      const database = pick("REDIS_DB", "REDIS_DATABASE");
      return { ...(user && { user }), ...(password !== undefined && { password }), ...(database && { database }) };
    }
    case "mongodb": {
      const user = pick("MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_USERNAME");
      const password = hasFile("MONGO_INITDB_ROOT_PASSWORD_FILE", "MONGO_INITDB_PASSWORD_FILE")
        ? undefined
        : pick("MONGO_INITDB_ROOT_PASSWORD", "MONGO_INITDB_PASSWORD");
      const database = pick("MONGO_INITDB_DATABASE");
      return { ...(user && { user }), ...(password !== undefined && { password }), ...(database && { database }) };
    }
    case "rabbitmq": {
      const user = pick("RABBITMQ_DEFAULT_USER");
      const password = hasFile("RABBITMQ_DEFAULT_PASS_FILE") ? undefined : pick("RABBITMQ_DEFAULT_PASS");
      const vhost = pick("RABBITMQ_DEFAULT_VHOST");
      return { ...(user && { user }), ...(password !== undefined && { password }), ...(vhost && { vhost }) };
    }
  }
}

