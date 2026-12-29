// @module-tag contract
import { describe, expect, it } from "vitest";
import { databaseDsn } from "./databases.ts";

describe("databaseDsn", () => {
  it("builds postgres and mysql DSNs without a password by default and URL-encodes credentials", () => {
    expect(databaseDsn({ kind: "postgres", host: "example.ts.net", port: 15432, user: "alice", database: "app db" })).toBe("postgresql://alice@example.ts.net:15432/app%20db");
    expect(databaseDsn({ kind: "postgres", host: "example.ts.net", port: 15432, user: "alice", password: "p@ss:/?", database: "app" })).toBe("postgresql://alice:p%40ss%3A%2F%3F@example.ts.net:15432/app");
    expect(databaseDsn({ kind: "mysql", host: "db.example.ts.net", port: 15433, user: "root", password: "p@ss word", database: "shop" })).toBe("mysql://root:p%40ss%20word@db.example.ts.net:15433/shop");
  });

  it("builds redis DSNs with optional user, password and db", () => {
    expect(databaseDsn({ kind: "redis", host: "redis.example.ts.net", port: 15434 })).toBe("redis://redis.example.ts.net:15434");
    expect(databaseDsn({ kind: "redis", host: "redis.example.ts.net", port: 15434, password: "a/b:c@" })).toBe("redis://:a%2Fb%3Ac%40@redis.example.ts.net:15434");
    expect(databaseDsn({ kind: "redis", host: "redis.example.ts.net", port: 15434, user: "default", password: "secret", database: "2" })).toBe("redis://default:secret@redis.example.ts.net:15434/2");
  });

  it("builds mongodb DSNs and adds authSource=admin for root", () => {
    expect(databaseDsn({ kind: "mongodb", host: "mongo.example.ts.net", port: 15435, user: "app", password: "s3cr@t", database: "shop" })).toBe("mongodb://app:s3cr%40t@mongo.example.ts.net:15435/shop");
    expect(databaseDsn({ kind: "mongodb", host: "mongo.example.ts.net", port: 15435, user: "root", password: "secret", database: "admin" })).toBe("mongodb://root:secret@mongo.example.ts.net:15435/admin?authSource=admin");
  });

  it("builds rabbitmq amqp DSNs with the vhost encoded in the path", () => {
    expect(databaseDsn({ kind: "rabbitmq", host: "mq.example.ts.net", port: 15436, user: "alice", password: "p@ss/word", vhost: "/prod" })).toBe("amqp://alice:p%40ss%2Fword@mq.example.ts.net:15436/%2Fprod");
    expect(databaseDsn({ kind: "rabbitmq", host: "mq.example.ts.net", port: 15436, user: "guest", vhost: "/" })).toBe("amqp://guest@mq.example.ts.net:15436/%2F");
  });

  it("returns the fallback when an unsupported kind is passed", () => {
    expect(databaseDsn({ kind: "other", host: "h", port: 1 })).toBeUndefined();
  });
});
