// @module-tag user-visible
import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { McpListResult, McpServerInfo } from "@agent-deck/protocol";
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

async function open(request: (m: Request) => Promise<unknown>, opts: { onClose?: () => void } = {}) {
  const props = $state({ open: true, cwd: "/proj", changed: 0, request: request as never, onClose: opts.onClose ?? (() => {}) });
  app = mount(McpDialog, { target: document.body, props });
  await settle();
  return props;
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

const piScopes = [
  { value: "user", description: "All projects, in Pi's agent mcp.json" },
  { value: "project", description: "This project only, in .pi/mcp.json" },
] as const;
const piNotes = { project: "Pi ignores this project's MCP servers until you trust the project in Pi. Trust it in Pi itself; agent-deck does not approve project trust." };
const piList = (servers: McpServerInfo[] = []): McpListResult => ({ servers, scopes: [...piScopes], scopeNotes: piNotes });
const scopeGroup = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Scope"]');

it("offers only the CLI's user and project scopes and adds in the first one by default", async () => {
  const sent: Request[] = [];
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list") return piList();
    return {};
  });
  await click(q("mcp-add"));
  const formText = q("mcp-add-form")!.textContent ?? "";
  expect(formText).toContain("All projects, in Pi's agent mcp.json");
  expect(formText).toContain("This project only, in .pi/mcp.json");
  expect(formText).not.toContain("Only you, only this project");
  const buttons = [...scopeGroup()!.querySelectorAll("button")].map((b) => b.textContent ?? "");
  expect(buttons.some((t) => t.startsWith("Local"))).toBe(false);
  expect(buttons.filter((t) => t.startsWith("User") || t.startsWith("Project"))).toHaveLength(2);
  expect(q("mcp-scope-note")).toBeNull();
  await type(document.getElementById("mcp-add-name")!, "tools");
  await type(document.getElementById("mcp-add-command")!, "npx");
  await click(q("mcp-add-submit"));
  await settle();
  expect(sent.find((m) => m.type === "mcp.add")).toEqual({ type: "mcp.add", cwd: "/proj", name: "tools", scope: "user", config: { transport: "stdio", command: "npx", args: [], env: [] } });
});

it("shows the project trust note when project scope is selected in the add form and adds to that scope", async () => {
  const sent: Request[] = [];
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list") return piList();
    return {};
  });
  await click(q("mcp-add"));
  const project = [...scopeGroup()!.querySelectorAll("button")].find((b) => b.textContent?.includes("This project only"));
  await click(project);
  expect(q("mcp-scope-note")?.textContent).toContain("until you trust the project in Pi");
  expect(q("mcp-add-form")!.textContent).not.toContain("Written to .mcp.json");
  await type(document.getElementById("mcp-add-name")!, "tools");
  await type(document.getElementById("mcp-add-command")!, "npx");
  await click(q("mcp-add-submit"));
  await settle();
  expect(sent.find((m) => m.type === "mcp.add")).toMatchObject({ cwd: "/proj", name: "tools", scope: "project" });
});

it("shows the project trust note for project-scope servers and sends the server's scope on toggle and remove", async () => {
  let status = "connected";
  const sent: Request[] = [];
  const projectServer: McpServerInfo = { name: "remote", status, scope: "project", source: "pi", config: { type: "http", url: "https://mcp.example.com/mcp" } };
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list" || m.type === "mcp.reconnect") return piList([{ ...projectServer, status }]);
    if (m.type === "mcp.toggle") {
      status = m.enabled ? "connected" : "disabled";
      return {};
    }
    return {};
  });
  expect(q("mcp-scope-note")?.textContent).toContain("until you trust the project in Pi");
  await click(q("mcp-row"));
  expect(q("mcp-scope-note")?.textContent).toContain("does not approve project trust");
  expect(q("mcp-detail")!.textContent).not.toContain("Written to .mcp.json");
  await click(q("mcp-disable"));
  expect(sent.find((m) => m.type === "mcp.toggle")).toEqual({ type: "mcp.toggle", cwd: "/proj", name: "remote", enabled: false, scope: "project" });
  expect(sent.filter((m) => m.type === "mcp.list").length).toBeGreaterThanOrEqual(2);
  await click(q("mcp-row"));
  await click(q("mcp-enable"));
  expect(sent.filter((m) => m.type === "mcp.toggle").at(-1)).toEqual({ type: "mcp.toggle", cwd: "/proj", name: "remote", enabled: true, scope: "project" });
  await click(q("mcp-remove"));
  const confirm = q("mcp-remove-confirm")!;
  await click([...confirm.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Confirm remove"));
  expect(sent.find((m) => m.type === "mcp.remove")).toEqual({ type: "mcp.remove", cwd: "/proj", name: "remote", scope: "project" });
  expect(sent.some((m) => !m.type.startsWith("mcp."))).toBe(false);
});

it("shows no scope note on Claude servers and omits the scope on toggle when the daemon sends no scope metadata", async () => {
  const sent: Request[] = [];
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list")
      return { servers: [{ name: "remote", status: "connected", scope: "project", source: "claude", config: { type: "http", url: "https://mcp.example.com/mcp" } }] } satisfies McpListResult;
    return {};
  });
  expect(q("mcp-scope-note")).toBeNull();
  await click(q("mcp-row"));
  expect(q("mcp-scope-note")).toBeNull();
  await click(q("mcp-disable"));
  expect(sent.find((m) => m.type === "mcp.toggle")).toEqual({ type: "mcp.toggle", cwd: "/proj", name: "remote", enabled: false });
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

it("sends the Pi server's scope on authenticate and clearAuth and refreshes after sign-out", async () => {
  let status = "connected";
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const serverOf = (): McpServerInfo => ({ name: "remote", status, scope: "project", source: "pi", config: { type: "http", url: "https://mcp.example.com/mcp" } });
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list" || m.type === "mcp.reconnect") return piList([serverOf()]);
    if (m.type === "mcp.authenticate") return { authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true };
    if (m.type === "mcp.clearAuth") {
      status = "needs-auth";
      return {};
    }
    return {};
  });
  await click(q("mcp-row"));
  await click(q("mcp-clearAuth"));
  await settle();
  expect(sent.find((m) => m.type === "mcp.clearAuth")).toEqual({ type: "mcp.clearAuth", cwd: "/proj", name: "remote", scope: "project" });
  await click(q("mcp-authenticate"));
  expect(sent.find((m) => m.type === "mcp.authenticate")).toEqual({ type: "mcp.authenticate", cwd: "/proj", name: "remote", scope: "project" });
  expect(q("mcp-auth-wait")).not.toBeNull();
});

it("cancels a waiting Pi sign-in on Back and through Check connection", async () => {
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  let status = "needs-auth";
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list" || m.type === "mcp.reconnect") return piList([{ name: "remote", status, scope: "user", source: "pi", config: { type: "http", url: "https://mcp.example.com/mcp" } }]);
    if (m.type === "mcp.authenticate") return { authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true };
    if (m.type === "mcp.cancelAuth") {
      status = "needs-auth";
      return {};
    }
    return {};
  });
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(q("mcp-auth-wait")).not.toBeNull();
  const back = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Back to list"));
  await click(back);
  expect(sent.filter((m) => m.type === "mcp.cancelAuth")).toEqual([{ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" }]);
  expect(q("mcp-auth-wait")).toBeNull();

  // A second flow: Check connection abandons the waiting block and must cancel its flow first.
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(q("mcp-auth-wait")).not.toBeNull();
  const check = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Check connection");
  await click(check);
  const cancels = sent.filter((m) => m.type === "mcp.cancelAuth");
  expect(cancels).toHaveLength(2);
  expect(cancels[1]).toEqual({ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" });
  const afterCancel = sent.slice(sent.lastIndexOf(cancels[1] as Request));
  expect(afterCancel.some((m) => m.type === "mcp.reconnect")).toBe(true);
});

const waitRequest = (sent: Request[]) => async (m: Request) => {
  sent.push(m);
  if (m.type === "mcp.list" || m.type === "mcp.reconnect") return piList([{ name: "remote", status: "needs-auth", scope: "user", source: "pi", config: { type: "http", url: "https://mcp.example.com/mcp" } }]);
  if (m.type === "mcp.authenticate") return { authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true };
  return {};
};

it("cancels a waiting Pi sign-in when the dialog's close control calls onClose", async () => {
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const onClose = vi.fn();
  await open(waitRequest(sent), { onClose });
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(q("mcp-auth-wait")).not.toBeNull();
  await click(document.querySelector('[aria-label="Close dialog"]'));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(sent.filter((m) => m.type === "mcp.cancelAuth")).toEqual([{ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" }]);
});

it("cancels a waiting Pi sign-in when open becomes false", async () => {
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const props = await open(waitRequest(sent));
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(q("mcp-auth-wait")).not.toBeNull();
  props.open = false;
  flushSync();
  await settle();
  expect(sent.filter((m) => m.type === "mcp.cancelAuth")).toEqual([{ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" }]);
});

it("cancels a waiting Pi sign-in when the dialog unmounts", async () => {
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  await open(waitRequest(sent));
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(q("mcp-auth-wait")).not.toBeNull();
  unmount(app!);
  app = undefined;
  await settle();
  expect(sent.filter((m) => m.type === "mcp.cancelAuth")).toEqual([{ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" }]);
});

it("cancels a sign-in that is still starting when the dialog closes", async () => {
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list") return piList([{ name: "remote", status: "needs-auth", scope: "user", source: "pi", config: { type: "http", url: "https://mcp.example.com/mcp" } }]);
    if (m.type === "mcp.authenticate") return new Promise(() => {});
    return {};
  }, { onClose: () => {} });
  await click(q("mcp-row"));
  await click(q("mcp-authenticate"));
  expect(sent.some((m) => m.type === "mcp.authenticate")).toBe(true);
  await click(document.querySelector('[aria-label="Close dialog"]'));
  expect(sent.filter((m) => m.type === "mcp.cancelAuth")).toEqual([{ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" }]);
});

it("cancels a waiting sign-in when its server disappears from a refreshed list", async () => {
  const sent: Request[] = [];
  const tab = { opener: null as Window | null, location: { href: "" }, close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  let present = true;
  const props = await open(async (m) => {
    sent.push(m);
    if (m.type === "mcp.list" || m.type === "mcp.reconnect")
      return piList([
        ...(present ? [{ name: "remote", status: "needs-auth", scope: "user", source: "pi", config: { type: "http", url: "https://mcp.example.com/mcp" } }] : []),
        { name: "other", status: "connected", scope: "user", source: "pi", config: { type: "http", url: "https://other.example.com/mcp" } },
      ]);
    if (m.type === "mcp.authenticate") return { authUrl: "https://auth.example/authorize?state=1", requiresUserAction: true };
    return {};
  });
  await click([...document.querySelectorAll<HTMLElement>('[data-testid="mcp-row"]')].find((r) => r.textContent?.includes("remote")));
  await click(q("mcp-authenticate"));
  expect(q("mcp-auth-wait")).not.toBeNull();
  present = false;
  props.changed = 1;
  flushSync();
  await settle();
  expect(sent.filter((m) => m.type === "mcp.cancelAuth")).toEqual([{ type: "mcp.cancelAuth", cwd: "/proj", name: "remote" }]);
  expect(q("mcp-auth-wait")).toBeNull();
});
