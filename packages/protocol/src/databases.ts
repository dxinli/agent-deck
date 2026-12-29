// Pure DSN and DBX deep-link construction for the Databases handoff (ADR-0036/ADR-0037).
// Passwords are included only when explicitly supplied.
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

export type DatabaseDbxLinkInput = Omit<DatabaseDsnInput, "kind"> & {
  kind: DatabaseSourceKind;
  name?: string;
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

function queryPart(key: string, value: string): string {
  return `${key}=${encodeDsnPart(value)}`;
}

/**
 * Build a DBX `dbx://connection/new` deep link for the five v1 engines.
 * Query parameter choices live here so only this adapter changes when DBX's
 * deep-link protocol does. Default links carry metadata only: no password and
 * no `one_time`; a password is included only when the caller explicitly passes
 * one for that single user action.
 */
export function dbxConnectionLink(input: DatabaseDbxLinkInput): string | undefined {
  if (input.kind === "other") return undefined;
  if (!input.host || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) return undefined;
  const params: string[] = [queryPart("type", input.kind), queryPart("host", input.host), queryPart("port", String(input.port))];
  const add = (key: string, value: string | undefined) => {
    if (value !== undefined && value.length > 0) params.push(queryPart(key, value));
  };
  add("user", input.user);
  add("password", input.password);
  add("database", input.kind === "rabbitmq" ? (input.vhost ?? "/") : input.database);
  add("name", input.name);
  if (input.kind === "mongodb" && input.user === "root") params.push(queryPart("url_params", "authSource=admin"));
  return `dbx://connection/new?${params.join("&")}`;
}
