// @module-tag user-visible
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ROUTES, routeOf } from "./side-routes.ts";

/** The `type` literals of the `ClientMessage` union in wire.ts (comments stripped; one member may name several types). */
function clientTypes(): string[] {
  const src = readFileSync(new URL("../../protocol/src/wire.ts", import.meta.url), "utf8");
  const start = src.indexOf("export type ClientMessage =");
  const body = src.slice(start, src.indexOf("\n);", start)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...body.matchAll(/\{\s*type:\s*((?:"[^"]+"\s*\|?\s*)+)[;}]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!));
}

describe("Hub routing table", () => {
  it("every ClientMessage type has a routing class", () => {
    expect(clientTypes().sort()).toEqual(Object.keys(ROUTES).sort());
  });
  it("mcp.cancelAuth routes to the project's Side like the other MCP dialog messages", () => {
    expect(routeOf("mcp.cancelAuth")).toEqual({ by: "path" });
  });
  it("fs.outside stays on the Hub: a forwarded request would look local to a Side (GH-1112)", () => {
    expect(routeOf("fs.outside")).toEqual({ by: "hub" });
  });
  it("workflow.action stays on the Hub: Workflow runs create/reuse Hub TUI Sessions", () => {
    expect(routeOf("workflow.action")).toEqual({ by: "hub" });
  });
  it("daemon.stop and daemon.restart stay on the Hub that owns the daemon", () => {
    expect(routeOf("daemon.stop")).toEqual({ by: "hub" });
    expect(routeOf("daemon.restart")).toEqual({ by: "hub" });
  });
  it("databases.list, databases.connection and databases.forget stay on the Hub when a Side has the same source", () => {
    for (const t of ["databases.list", "databases.connection", "databases.forget"]) expect(routeOf(t)).toEqual({ by: "hub" });
  });
  it("an unknown or malformed type is routed by `side` only", () => {
    for (const t of ["nope", undefined, 7, "__proto__", "constructor", "toString"]) expect(routeOf(t)).toEqual({ by: "named" });
  });
});
