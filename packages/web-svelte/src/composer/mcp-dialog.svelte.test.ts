// @module-tag user-visible
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { McpListResult, McpServerInfo } from "@claude-ui/protocol";
import type { Request } from "@web/client.ts";
import McpDialog from "./mcp-dialog.svelte";
import { click, q, settle, type } from "./dialog-test-utils.ts";

let app: ReturnType<typeof mount> | undefined;
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function open(request: (m: Request) => Promise<unknown>) {
  app = mount(McpDialog, { target: document.body, props: { open: true, cwd: "/proj", request: request as never, onClose: () => {} } });
  await settle();
}

const server = (status: string): McpServerInfo => ({
  name: "remote",
  status,
  scope: "user",
  source: "codex",
  config: { type: "http", url: "https://mcp.example.com/mcp" },
});

it("replaces the scope picker with a user-level note for a fixed-scope list and adds in that scope", async () => {
  const sent: Request[] = [];
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list") return { servers: [], fixedScope: "user" } satisfies McpListResult;
    return {};
  });
  await click(q("mcp-add"));
  expect(q("mcp-scope-fixed")?.textContent).toContain("User configuration");
  expect(q("mcp-scope-fixed")?.textContent).toContain("every project");
  expect(q("mcp-add-form")!.textContent).not.toContain("Only you, only this project");
  await type(document.getElementById("mcp-add-name")!, "tools");
  await type(document.getElementById("mcp-add-command")!, "npx");
  await click(q("mcp-add-submit"));
  await settle();
  expect(sent.find((m) => m.type === "mcp.add")).toEqual({ type: "mcp.add", cwd: "/proj", name: "tools", scope: "user", config: { transport: "stdio", command: "npx", args: [], env: [] } });
});

it("keeps the scope picker and its default local scope when the daemon sends no fixed scope", async () => {
  const sent: Request[] = [];
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list") return { servers: [] } satisfies McpListResult;
    return {};
  });
  await click(q("mcp-add"));
  expect(q("mcp-scope-fixed")).toBeNull();
  expect(q("mcp-add-form")!.textContent).toContain("Only you, only this project");
  await type(document.getElementById("mcp-add-name")!, "tools");
  await type(document.getElementById("mcp-add-command")!, "npx");
  await click(q("mcp-add-submit"));
  await settle();
  expect(sent.find((m) => m.type === "mcp.add")).toMatchObject({ cwd: "/proj", name: "tools", scope: "local" });
});

it("starts sign-in, opens the auth URL, accepts a pasted callback and refreshes the server state", async () => {
  let status = "needs-auth";
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list" || m.type === "mcp.reconnect") return { servers: [server(status)], fixedScope: "user" } satisfies McpListResult;
    if (m.type === "mcp.authenticate") return { authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true };
    if (m.type === "mcp.oauthCallback") {
      status = "connected";
      return {};
    }
    return {};
  });
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(tab.location.href).toBe("https://auth.example/authorize?state=1");
  expect(q("mcp-auth-wait")).not.toBeNull();
  await type(q("mcp-callback")!, "http://127.0.0.1:4321/callback?code=abc&state=1");
  const submit = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Submit");
  await click(submit);
  await settle();
  const afterCallback = sent.slice(sent.findIndex((m) => m.type === "mcp.oauthCallback"));
  expect(afterCallback[0]).toEqual({ type: "mcp.oauthCallback", cwd: "/proj", name: "remote", callbackUrl: "http://127.0.0.1:4321/callback?code=abc&state=1" });
  expect(afterCallback.some((m) => m.type === "mcp.reconnect")).toBe(true);
  expect(q("mcp-clearAuth")).not.toBeNull();
});

it("signs out through clearAuth and reloads the list", async () => {
  let status = "connected";
  const sent: Request[] = [];
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list") return { servers: [server(status)], fixedScope: "user" } satisfies McpListResult;
    if (m.type === "mcp.clearAuth") {
      status = "needs-auth";
      return {};
    }
    return {};
  });
  await click(q("mcp-row"));
  await click(q("mcp-clearAuth"));
  await settle();
  expect(sent.find((m) => m.type === "mcp.clearAuth")).toEqual({ type: "mcp.clearAuth", cwd: "/proj", name: "remote" });
  expect(q("mcp-authenticate")).not.toBeNull();
});