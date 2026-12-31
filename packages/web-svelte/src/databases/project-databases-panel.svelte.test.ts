// @module-tag user-visible
// The workbench Project Databases pane (Bottom panel): only the current Project's Project-kind Data sources, activated on demand.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createRoot, settle } from "@/lib/test-root.svelte.ts";
import ProjectDatabasesPanel from "./project-databases-panel.svelte";
import type { Client } from "./databases.types.ts";

type Req = { type: string; sourceKey?: string; includePassword?: boolean; [k: string]: unknown };

const q = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const all = <T extends HTMLElement = HTMLElement>(id: string) => [...document.querySelectorAll<T>(`[data-testid="${id}"]`)];
const click = async (el: Element | null | undefined) => {
  (el as HTMLElement).click();
  await settle();
};

let sent: Req[] = [];
let replies: Record<string, unknown> = {};
const panelClient = {
  request: vi.fn(async (m: Req) => {
    sent.push(m);
    const r = replies[m.type];
    return typeof r === "function" ? (r as (m: Req) => unknown)(m) : (r ?? {});
  }),
  onMachineTerminal: () => () => {},
} as unknown as Client;

const roots: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];
const wait = async (ms: number) => {
  await new Promise((r) => setTimeout(r, ms));
  await settle();
};
async function mount(props: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const entry = {
    root,
    host,
    render: async (next: Record<string, unknown> = {}) => {
      act(() => root.render(ProjectDatabasesPanel, { client: panelClient, projectCwd: "/p/shop", visible: true, ...props, ...next }));
      await settle();
    },
  };
  roots.push(entry);
  await entry.render();
  return entry;
}

const listCalls = () => sent.filter((m) => m.type === "databases.list").length;
const source = (over: Record<string, unknown> = {}) => ({
  key: "project:/p/shop:docker-compose.yml:db",
  kind: "postgres",
  status: "reachable",
  host: "127.0.0.1",
  port: 5432,
  address: "127.0.0.1:5432",
  projectCwd: "/p/shop",
  composeRel: "docker-compose.yml",
  service: "db",
  ...over,
});
const otherSource = source({ key: "project:/p/other:compose.yaml:cache", kind: "redis", port: 6379, address: "127.0.0.1:6379", projectCwd: "/p/other", composeRel: "compose.yaml", service: "cache" });
const machineSource = { key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" };
const listOf = (sources: unknown[], extra: Record<string, unknown> = {}) => ({
  machine: { status: "ok", platform: "linux", sources: [machineSource] },
  projects: { status: "ok", sources },
  ...extra,
});

beforeEach(() => {
  sent = [];
  replies = {};
  document.body.innerHTML = "";
});
afterEach(() => {
  for (const r of roots.splice(0)) {
    act(() => r.root.unmount());
    r.host.remove();
  }
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Project Databases pane", () => {
  it("shows only the current Project's Project-kind sources and hides Machine and other Projects", async () => {
    replies["databases.list"] = listOf([otherSource, source()]);
    await mount();
    await vi.waitFor(() => expect(q("project-databases-source")).not.toBeNull());
    expect.soft(all("project-databases-source").map((row) => row.dataset.sourceKey), "all(\"project-databases-source\").map((row) => row.dataset.sourceKey)").toEqual([source().key]);
    const text = q("project-databases")!.textContent!;
    expect.soft(text, "text").toContain("PostgreSQL");
    expect.soft(text, "text").toContain("127.0.0.1:5432");
    expect.soft(text, "text").not.toContain("127.0.0.1:6379");
    expect.soft(text, "text").not.toContain("Redis");
    expect.soft(q("project-databases-project-name")!.textContent, "q(\"project-databases-project-name\")!.textContent").toBe("shop");
    expect.soft(q("project-databases-project")!.dataset.projectCwd, "q(\"project-databases-project\")!.dataset.projectCwd").toBe("/p/shop");
  });

  it("scans once on first activation for a Project, does not rescan on hide/show or switching back, scans a new Project, and rescans only on its own Refresh", async () => {
    replies["databases.list"] = listOf([source(), otherSource]);
    const m = await mount();
    await vi.waitFor(() => expect(q("project-databases-source")).not.toBeNull());
    expect.soft(listCalls(), "listCalls()").toBe(1);

    await m.render({ visible: false });
    await m.render({ visible: true });
    await wait(120);
    expect.soft(listCalls(), "listCalls()").toBe(1);

    await m.render({ projectCwd: "/p/other" });
    await vi.waitFor(() => expect(q("project-databases-source")?.dataset.sourceKey).toBe(otherSource.key));
    expect.soft(listCalls(), "listCalls()").toBe(2);
    expect.soft(q("project-databases")!.textContent, "q(\"project-databases\")!.textContent").not.toContain("127.0.0.1:5432");

    // Switching back to a Project already scanned shows its kept results; only its own Refresh scans again.
    await m.render({ projectCwd: "/p/shop" });
    await vi.waitFor(() => expect(q("project-databases-source")?.dataset.sourceKey).toBe(source().key));
    expect.soft(listCalls(), "listCalls()").toBe(2);

    await click(q("project-databases-refresh"));
    await vi.waitFor(() => expect(listCalls()).toBe(3));
    await wait(150);
    expect.soft(listCalls(), "listCalls()").toBe(3);
  });

  it("does not scan without a current Project", async () => {
    replies["databases.list"] = listOf([source()]);
    await mount({ projectCwd: undefined });
    await wait(120);
    expect.soft(listCalls(), "listCalls()").toBe(0);
  });

  it("shows the Project empty state with Refresh and no dead actions", async () => {
    let calls = 0;
    replies["databases.list"] = () => {
      calls += 1;
      return listOf([]);
    };
    await mount();
    await vi.waitFor(() => expect(q("project-databases-empty")).not.toBeNull());
    expect.soft(q("project-databases-empty")!.textContent, "q(\"project-databases-empty\")!.textContent").toContain("Refresh");
    expect.soft(q("project-databases")!.textContent, "q(\"project-databases\")!.textContent").not.toMatch(/Open in DBX|Copy DSN|Forget/);
    expect.soft(calls, "calls").toBe(1);
    await click(q("project-databases-refresh"));
    await vi.waitFor(() => expect(calls).toBe(2));
  });

  it("shows a load error with a Refresh next step and recovers when Refresh succeeds", async () => {
    let calls = 0;
    replies["databases.list"] = () => {
      calls += 1;
      if (calls === 1) throw new Error("daemon unavailable");
      return listOf([source()]);
    };
    await mount();
    await vi.waitFor(() => expect(q("project-databases-load-error")).not.toBeNull());
    expect.soft(q("project-databases-load-error")!.textContent, "q(\"project-databases-load-error\")!.textContent").toContain("daemon unavailable");
    expect.soft(q("project-databases-load-error")!.textContent, "q(\"project-databases-load-error\")!.textContent").toContain("Refresh");
    await click(q("project-databases-refresh"));
    await vi.waitFor(() => expect(q("project-databases-source")).not.toBeNull());
    expect.soft(q("project-databases-load-error"), "q(\"project-databases-load-error\")").toBeNull();
    expect.soft(calls, "calls").toBe(2);
  });

  it("shows scan error and unsupported states without rendering other data", async () => {
    replies["databases.list"] = { machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "error", error: "cannot read compose files", sources: [] } };
    const m = await mount();
    await vi.waitFor(() => expect(q("project-databases-error")).not.toBeNull());
    expect.soft(q("project-databases-error")!.textContent, "q(\"project-databases-error\")!.textContent").toContain("cannot read compose files");
    expect.soft(q("project-databases-error")!.textContent, "q(\"project-databases-error\")!.textContent").toContain("Refresh");

    replies["databases.list"] = { machine: { status: "ok", platform: "linux", sources: [] }, projects: { status: "unsupported", platform: "darwin", sources: [] } };
    await m.render({ projectCwd: "/p/other" });
    await vi.waitFor(() => expect(q("project-databases-unsupported")).not.toBeNull());
    expect.soft(q("project-databases-unsupported")!.textContent, "q(\"project-databases-unsupported\")!.textContent").toContain("macOS");
  });

  it("shows source statuses, disables blocked actions with reasons, and preserves Tailscale-off behavior", async () => {
    replies["databases.list"] = listOf(
      [
        source({ key: "project:/p/shop:compose.yaml:pg", status: "unreachable", address: "127.0.0.1:5432", port: 5432 }),
        source({ key: "project:/p/shop:compose.yaml:kafka", kind: "other", engine: "kafka", status: "unsupported", address: "127.0.0.1:9092", port: 9092, service: "kafka" }),
        source({ key: "project:/p/shop:compose.yaml:mongo", kind: "mongodb", status: "missing_credentials", address: "127.0.0.1:27017", port: 27017, service: "mongo" }),
      ],
      { endpoints: [], tailscale: { enabled: false } },
    );
    await mount();
    await vi.waitFor(() => expect(all("project-databases-source").length).toBe(3));
    expect.soft(q("project-databases-tailscale-off")!.textContent, "q(\"project-databases-tailscale-off\")!.textContent").toContain("--tailscale");
    const statuses = all("project-databases-source-status").map((el) => el.textContent);
    expect.soft(statuses, "statuses").toEqual(["Unreachable", "Unsupported", "Missing credentials"]);
    const rows = new Map(all("project-databases-source").map((row) => [row.dataset.sourceKey!, row]));
    const unreachable = rows.get("project:/p/shop:compose.yaml:pg")!;
    const kafka = rows.get("project:/p/shop:compose.yaml:kafka")!;
    expect.soft(unreachable.querySelector('[data-testid="project-databases-open-in-dbx"]'), "unreachable.querySelector('[data-testid=\"project-databases-open-in-dbx\"]')").toBeNull();
    expect.soft(unreachable.querySelector<HTMLButtonElement>('[data-testid="project-databases-copy-dsn"]')!.disabled, "unreachable.querySelector<HTMLButtonElement>('[data-testid=\"project-databases-copy-dsn\"]')!.disabl").toBe(true);
    expect.soft(unreachable.querySelector('[data-testid="project-databases-copy-reason"]')!.textContent, "unreachable.querySelector('[data-testid=\"project-databases-copy-reason\"]')!.textContent").toContain("not reachable");
    expect.soft(kafka.querySelector('[data-testid="project-databases-open-in-dbx"]'), "kafka.querySelector('[data-testid=\"project-databases-open-in-dbx\"]')").toBeNull();
    expect.soft(kafka.querySelector<HTMLButtonElement>('[data-testid="project-databases-copy-dsn"]')!.disabled, "kafka.querySelector<HTMLButtonElement>('[data-testid=\"project-databases-copy-dsn\"]')!.disabled").toBe(true);
    expect.soft(kafka.querySelector('[data-testid="project-databases-copy-reason"]')!.textContent, "kafka.querySelector('[data-testid=\"project-databases-copy-reason\"]')!.textContent").toContain("not supported");
    expect.soft(all("project-databases-forget"), "all(\"project-databases-forget\")").toHaveLength(0);
  });

  it("preserves Open in DBX and Copy DSN with password variants and Forget confirmation", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const navigated: string[] = [];
    vi.stubGlobal("location", { ...window.location, assign: (url: string) => void navigated.push(url) });
    const withPassword = source({ hasPassword: true, credentialSource: "POSTGRES_PASSWORD" });
    let allocated = false;
    let id = 0;
    const forgets: Req[] = [];
    replies["databases.list"] = () => {
      id += 1;
      return listOf([withPassword], {
        tailscale: { enabled: true, hostname: "hub.example.ts.net" },
        endpoints: [
          {
            sourceKey: withPassword.key,
            state: allocated
              ? { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }
              : { status: "unallocated" },
          },
        ],
      });
    };
    replies["databases.connection"] = (m: Req) => {
      allocated = true;
      const pw = m.includePassword === true;
      return {
        descriptor: {
          sourceKey: withPassword.key,
          kind: "postgres",
          name: "db",
          host: "127.0.0.1",
          port: 5432,
          user: "alice",
          ...(pw ? { password: "s3cr@t: pass/+&" } : {}),
          database: "shop",
          endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
        },
      };
    };
    replies["databases.forget"] = (m: Req) => {
      forgets.push(m);
      allocated = false;
      return { sourceKey: m.sourceKey, retiredPort: 15432 };
    };

    await mount();
    await vi.waitFor(() => expect(q("project-databases-copy-dsn")).not.toBeNull());
    expect.soft(q("project-databases-endpoint-status")?.textContent, "q(\"project-databases-endpoint-status\")?.textContent").toBe("Not allocated yet");
    expect.soft(q("project-databases-open-in-dbx-password"), "q(\"project-databases-open-in-dbx-password\")").not.toBeNull();
    expect.soft(q("project-databases-copy-dsn-password"), "q(\"project-databases-copy-dsn-password\")").not.toBeNull();

    // Copy DSN allocates once and does not include the password by default.
    await click(q("project-databases-copy-dsn"));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("postgresql://alice@hub.example.ts.net:15432/shop"));
    await vi.waitFor(() => expect(q("project-databases-endpoint-address")?.textContent).toBe("hub.example.ts.net:15432"));
    await vi.waitFor(() => expect(q("project-databases-copy-dsn-password")).not.toBeNull());
    expect.soft(q("project-databases-copy-notice")!.textContent, "q(\"project-databases-copy-notice\")!.textContent").toContain("copied");
    expect.soft(sent.filter((m) => m.type === "databases.connection").every((m) => m.includePassword === undefined), "sent.filter((m) => m.type === \"databases.connection\").every((m) => m.includePassword === undefined").toBe(true);

    // Password variants fetch the password only on explicit action and never write it into the page.
    await click(q("project-databases-copy-dsn-password"));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("postgresql://alice:s3cr%40t%3A%20pass%2F%2B%26@hub.example.ts.net:15432/shop"));
    expect.soft(sent.filter((m) => m.type === "databases.connection").at(-1), "sent.filter((m) => m.type === \"databases.connection\").at(-1)").toMatchObject({ includePassword: true });
    expect.soft(q("project-databases")!.textContent, "q(\"project-databases\")!.textContent").not.toContain("s3cr");

    // Open in DBX without password, then with password.
    await vi.waitFor(() => expect(q("project-databases-open-in-dbx-password")).not.toBeNull());
    await click(q("project-databases-open-in-dbx"));
    await vi.waitFor(() => expect(navigated).toHaveLength(1));
    expect.soft(navigated[0], "navigated[0]").toBe("dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&database=shop&name=db");
    expect.soft(navigated[0], "navigated[0]").not.toContain("password=");
    await click(q("project-databases-open-in-dbx-password"));
    await vi.waitFor(() => expect(navigated).toHaveLength(2));
    expect.soft(navigated[1], "navigated[1]").toContain("password=s3cr%40t%3A%20pass%2F%2B%26");
    expect.soft(q("project-databases")!.textContent, "q(\"project-databases\")!.textContent").not.toContain("s3cr");

    // Forget asks for confirmation and retires the endpoint.
    await vi.waitFor(() => expect(q("project-databases-forget")).not.toBeNull());
    await click(q("project-databases-forget"));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="project-databases-forget-dialog"]')).not.toBeNull());
    const dialog = document.querySelector('[data-testid="project-databases-forget-dialog"]')!;
    expect.soft(dialog.textContent, "dialog.textContent").toContain("db");
    expect.soft(dialog.textContent, "dialog.textContent").toContain("15432");
    await click(document.querySelector('[data-testid="project-databases-forget-cancel"]'));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="project-databases-forget-dialog"]')).toBeNull());
    expect.soft(forgets, "forgets").toEqual([]);

    await click(q("project-databases-forget"));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="project-databases-forget-confirm"]')).not.toBeNull());
    await click(document.querySelector('[data-testid="project-databases-forget-confirm"]'));
    await vi.waitFor(() => expect(forgets).toHaveLength(1));
    expect.soft(forgets[0], "forgets[0]").toMatchObject({ type: "databases.forget", sourceKey: withPassword.key });
    await vi.waitFor(() => expect(q("project-databases-endpoint-address")).toBeNull());
  });

  it("follows its current Side: Side requests carry side, switching Side uses that Side's Project sources, and connection/forget carry the Side", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const sideSource = source({ key: "project:/p/shop:compose.yaml:side-db", service: "side-db", port: 5433, address: "127.0.0.1:5433" });
    const lists: Req[] = [];
    const connections: Req[] = [];
    const forgets: Req[] = [];
    replies["databases.list"] = (m: Req) => {
      lists.push(m);
      return m.side === "wsl:Ubuntu"
        ? listOf([sideSource], { tailscale: { enabled: true, hostname: "hub.example.ts.net" }, endpoints: [{ sourceKey: sideSource.key, state: { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true } }] })
        : listOf([source()]);
    };
    replies["databases.connection"] = (m: Req) => {
      connections.push(m);
      return {
        descriptor: {
          sourceKey: m.sourceKey,
          kind: "postgres",
          host: "127.0.0.1",
          port: 5433,
          user: "alice",
          database: "shop",
          endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
        },
      };
    };
    replies["databases.forget"] = (m: Req) => {
      forgets.push(m);
      return { sourceKey: m.sourceKey, retiredPort: 15432 };
    };
    const m = await mount({ side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(q("project-databases-source")).not.toBeNull());
    expect.soft(lists[0], "Side list carries its side").toMatchObject({ type: "databases.list", side: "wsl:Ubuntu" });
    expect.soft(q("project-databases")!.textContent, "Side source shown").toContain("127.0.0.1:5433");
    expect.soft(q("project-databases")!.textContent, "Hub source not mixed in").not.toContain("127.0.0.1:5432");

    await m.render({ side: "local" });
    await vi.waitFor(() => expect(q("project-databases-source")?.dataset.sourceKey).toBe(source().key));
    expect.soft(lists.at(-1), "Hub list has no side field").not.toHaveProperty("side");
    expect.soft(q("project-databases")!.textContent, "Hub source shown").toContain("127.0.0.1:5432");

    await m.render({ side: "wsl:Ubuntu" });
    await vi.waitFor(() => expect(q("project-databases-source")?.dataset.sourceKey).toBe(sideSource.key));
    await click(q("project-databases-copy-dsn"));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
    expect.soft(connections.at(-1), "connection carries the Side").toMatchObject({ type: "databases.connection", side: "wsl:Ubuntu", sourceKey: sideSource.key });
    await vi.waitFor(() => expect(q("project-databases-forget")).not.toBeNull());
    await click(q("project-databases-forget"));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="project-databases-forget-confirm"]')).not.toBeNull());
    await click(document.querySelector('[data-testid="project-databases-forget-confirm"]'));
    await vi.waitFor(() => expect(forgets).toHaveLength(1));
    expect.soft(forgets[0], "forget carries the Side").toMatchObject({ type: "databases.forget", side: "wsl:Ubuntu", sourceKey: sideSource.key });
  });
});
