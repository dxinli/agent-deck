// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { ControlClient } from "../src/config-control.ts";
import { createConfig } from "../src/config.ts";

const fakeControl = () => {
  const requests: { subtype: string; fields: Record<string, unknown> }[] = [];
  let closed = 0;
  const client = {
    ready: async () => {},
    request: async (subtype: string, fields: Record<string, unknown> = {}) => {
      requests.push({ subtype, fields });
      if (subtype === "mcp_status") return { mcpServers: [{ name: "remote", status: "needs-auth", config: { type: "http", url: "https://mcp.example.com/mcp" } }] };
      if (subtype === "mcp_authenticate") return { authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true };
      return {};
    },
    close: () => {
      closed++;
    },
  } as unknown as ControlClient;
  return { client, requests, closed: () => closed };
};

describe("Claude config MCP auth cancel", () => {
  it("mcp.cancelAuth closes the waiting flow's control query once and is a no-op without one", async () => {
    const control = fakeControl();
    const changes: [string, string][] = [];
    const config = createConfig({ control: () => control.client, onChanged: (kind, cwd) => changes.push([kind, cwd]), holdMs: 10_000 });
    await expect(config.mcp({ type: "mcp.cancelAuth", cwd: "/proj", name: "remote", reqId: "1" } as never, "/proj")).resolves.toEqual({});
    expect(control.closed()).toBe(0);
    const auth = await config.mcp({ type: "mcp.authenticate", cwd: "/proj", name: "remote", reqId: "1" } as never, "/proj");
    expect(auth).toEqual({ authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true });
    // A cancel for another server must not end the waiting flow.
    await expect(config.mcp({ type: "mcp.cancelAuth", cwd: "/proj", name: "other", reqId: "1" } as never, "/proj")).resolves.toEqual({});
    expect(control.closed()).toBe(0);
    await expect(config.mcp({ type: "mcp.cancelAuth", cwd: "/proj", name: "remote", reqId: "1" } as never, "/proj")).resolves.toEqual({});
    expect(control.closed()).toBe(1);
    expect(changes).toEqual([]);
  });
});
