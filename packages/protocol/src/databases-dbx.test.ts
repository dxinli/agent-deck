// @module-tag contract
import { describe, expect, it } from "vitest";
import { dbxConnectionLink } from "./databases.ts";

describe("dbxConnectionLink", () => {
  it("builds field-mode deep links for all five supported kinds using the endpoint host and port", () => {
    const base = { host: "hub.example.ts.net", port: 15432, user: "alice" };

    expect(dbxConnectionLink({ kind: "postgres", ...base, database: "shop" })).toBe(
      "dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&database=shop",
    );
    expect(dbxConnectionLink({ kind: "mysql", ...base, database: "shop" })).toBe(
      "dbx://connection/new?type=mysql&host=hub.example.ts.net&port=15432&user=alice&database=shop",
    );
    expect(dbxConnectionLink({ kind: "redis", host: "hub.example.ts.net", port: 15433, database: "0" })).toBe(
      "dbx://connection/new?type=redis&host=hub.example.ts.net&port=15433&database=0",
    );
    expect(dbxConnectionLink({ kind: "mongodb", ...base, database: "shop" })).toBe(
      "dbx://connection/new?type=mongodb&host=hub.example.ts.net&port=15432&user=alice&database=shop",
    );
    expect(dbxConnectionLink({ kind: "rabbitmq", ...base, vhost: "/prod" })).toBe(
      "dbx://connection/new?type=rabbitmq&host=hub.example.ts.net&port=15432&user=alice&database=%2Fprod",
    );
    expect(dbxConnectionLink({ kind: "rabbitmq", ...base })).toBe(
      "dbx://connection/new?type=rabbitmq&host=hub.example.ts.net&port=15432&user=alice&database=%2F",
    );
  });

  it("does not add password, one_time or empty optional parameters by default", () => {
    const link = dbxConnectionLink({ kind: "postgres", host: "hub.example.ts.net", port: 15432, user: "", database: "" });
    expect(link).toBe("dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432");
    expect(link).not.toContain("password");
    expect(link).not.toContain("one_time");
    expect(link).not.toContain("user=");
    expect(link).not.toContain("database=");
  });

  it("includes an explicitly supplied password without one_time", () => {
    const link = dbxConnectionLink({
      kind: "postgres",
      host: "hub.example.ts.net",
      port: 15432,
      user: "alice",
      password: "p@ss word/+&",
      database: "shop",
    });
    expect(link).toBe(
      "dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&password=p%40ss%20word%2F%2B%26&database=shop",
    );
    expect(link).not.toContain("one_time");
  });

  it("URL-encodes credentials, database, name and MongoDB authSource parameters", () => {
    expect(
      dbxConnectionLink({
        kind: "mongodb",
        host: "mongo.example.ts.net",
        port: 15435,
        user: "root",
        password: "s3cr@t:/?&",
        database: "shop prod",
        name: "Mongo (prod) #1",
      }),
    ).toBe(
      "dbx://connection/new?type=mongodb&host=mongo.example.ts.net&port=15435&user=root&password=s3cr%40t%3A%2F%3F%26&database=shop%20prod&name=Mongo%20%28prod%29%20%231&url_params=authSource%3Dadmin",
    );
  });

  it("keeps IPv6 endpoint hosts intact in the host query parameter", () => {
    expect(dbxConnectionLink({ kind: "postgres", host: "2001:db8::1", port: 15432 })).toBe(
      "dbx://connection/new?type=postgres&host=2001%3Adb8%3A%3A1&port=15432",
    );
  });

  it("returns undefined for unsupported kinds", () => {
    expect(dbxConnectionLink({ kind: "other", host: "hub.example.ts.net", port: 15432 })).toBeUndefined();
  });

  it("returns undefined when the endpoint host or port is invalid", () => {
    expect(dbxConnectionLink({ kind: "postgres", host: "", port: 15432 })).toBeUndefined();
    expect(dbxConnectionLink({ kind: "postgres", host: "hub.example.ts.net", port: 0 })).toBeUndefined();
    expect(dbxConnectionLink({ kind: "postgres", host: "hub.example.ts.net", port: 70000 })).toBeUndefined();
  });
});
