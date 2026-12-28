// Pure DSN construction for the Databases handoff (ADR-0035/ADR-0036). Passwords are included only when supplied.
import type { DatabaseSourceKind } from "./wire.ts";

/** Standard URL encoding (RFC 3986): encodeURIComponent plus the sub-delimiters reserved in userinfo/path literals. */
export function encodeDsnPart(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export type DatabaseDsnInput = {
  kind: DatabaseSourceKind;
  host: string;
  port: number;
  user?: string;
  password?: string;
  database?: string;
  vhost?: string;
};

function hostPort(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

function userInfo(user: string | undefined, password: string | undefined): string {
  const hasUser = typeof user === "string" && user.length > 0;
  const hasPassword = typeof password === "string" && password.length > 0;
  if (!hasUser && !hasPassword) return "";
  const u = hasUser ? encodeDsnPart(user) : "";
  const p = hasPassword ? `:${encodeDsnPart(password)}` : "";
  return `${u}${p}@`;
}

function pathSegment(value: string | undefined): string {
  return value === undefined || value === "" ? "" : `/${encodeDsnPart(value)}`;
}

/** Build a DSN for the five v1 engines; undefined for unsupported engines. */
export function databaseDsn(input: DatabaseDsnInput): string | undefined {
  const host = hostPort(input.host, input.port);
  const user = userInfo(input.user, input.password);
  switch (input.kind) {
    case "postgres":
      return `postgresql://${user}${host}${pathSegment(input.database)}`;
    case "mysql":
      return `mysql://${user}${host}${pathSegment(input.database)}`;
    case "redis":
      return `redis://${user}${host}${pathSegment(input.database)}`;
    case "mongodb": {
      const query = input.user === "root" ? "?authSource=admin" : "";
      return `mongodb://${user}${host}${pathSegment(input.database)}${query}`;
    }
    case "rabbitmq": {
      const vhost = input.vhost ?? "/";
      return `amqp://${user}${host}/${encodeDsnPart(vhost)}`;
    }
    default:
      return undefined;
  }
}
