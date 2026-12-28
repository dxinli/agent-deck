// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDrafts } from "@web/drafts.ts";
import { press, renderApp, replies, resetFakeDaemon, screen, sent, settle, tabIds } from "../shell/app-test-utils.svelte.ts";

vi.mock("@web/client.ts", async (orig) => {
  const { fakeConnect } = await import("../shell/app-fake-daemon.ts");
  return {
    ...(await orig<typeof import("@web/client.ts")>()),
    connect: (opts: Parameters<typeof fakeConnect>[0]) => ({ ...fakeConnect(opts), onMachineTerminal: () => () => {} }),
  };
});

let page: ReturnType<typeof renderApp>;

const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const row = (id: string) => document.querySelector(`[data-id="${id}"]`);
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};

const emptyList = () => ({ machine: { status: "ok", sources: [] }, projects: { status: "ok", sources: [] } });

async function mount(extra: Record<string, unknown> = {}, opts: { width?: number } = {}) {
  if (opts.width) screen.width = opts.width;
  Object.assign(replies, {
    "session.list": { sessions: [], projects: [] },
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "databases.list": emptyList(),
    ...extra,
  });
  page = renderApp();
  await settle();
}

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  page.unmount();
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  sessionStorage.clear();
});

describe("Databases entry points", () => {
  it("opens and focuses one Databases tab from the topbar without an active Session", async () => {
    await mount();
    const button = q('[data-testid="databases-toggle"]')!;
    expect(button).not.toBeNull();
    await click(button);
    expect(tabIds(page.el)).toEqual(["databases"]);
    await click(button);
    expect(tabIds(page.el)).toEqual(["databases"]);
    expect(q('[data-tab-id="databases"] [role="tab"]')!.textContent?.trim()).toBe("Databases");
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("opens the Databases page from the sidebar and closes the drawer", async () => {
    screen.width = 390;
    await mount();
    await click(q('[data-testid="open-drawer"]')!);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(true);
    const entry = q('[data-testid="sidebar-databases"]')!;
    expect(entry, "sidebar-databases entry").not.toBeNull();
    await click(entry);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(false);
    expect(tabIds(page.el)).toEqual(["databases"]);
  });

  it("offers Open databases in the command palette and opens the tab", async () => {
    await mount();
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const item = row("databases.open")!;
    expect(item, "databases.open row").not.toBeNull();
    expect(item.querySelector('[data-testid="palette-title"]')!.textContent).toBe("Open databases");
    (item as HTMLElement).click();
    await settle();
    expect(tabIds(page.el)).toEqual(["databases"]);
  });

  it("hides the topbar entry on narrow screens while the sidebar carries it", async () => {
    await mount({}, { width: 390 });
    expect(q('[data-testid="databases-toggle"]')!.classList.contains("max-sm:hidden")).toBe(true);
    expect(q('[data-testid="sidebar-databases"]')).not.toBeNull();
  });
});

describe("Databases page", () => {
  const listWith = (machineSources: unknown[], projectsSources: unknown[] = []) => ({
    machine: { status: "ok", platform: "linux", sources: machineSources },
    projects: { status: "ok", sources: projectsSources },
  });

  it("scans when opened and on Refresh, showing Machine and Projects sections", async () => {
    let calls = 0;
    await mount({
      "databases.list": () => {
        calls += 1;
        return listWith(
          [
            { key: "host:postgres:5432", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" },
            { key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" },
          ],
        );
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect(calls).toBe(1);
    expect(q('[data-testid="databases-machine"]')!.textContent).toContain("Machine");
    expect(q('[data-testid="databases-projects"]')!.textContent).toContain("Projects");
    const rows = [...page.el.querySelectorAll('[data-testid="databases-source"]')].map((r) => r.textContent ?? "");
    expect(rows.some((r) => r.includes("PostgreSQL") && r.includes("127.0.0.1:5432") && r.includes("Reachable"))).toBe(true);
    expect(rows.some((r) => r.includes("Redis") && r.includes("127.0.0.1:6379"))).toBe(true);
    expect(q('[data-testid="databases-projects-empty"]')!.textContent).toContain("No project database configs");

    await click(q('[data-testid="databases-refresh"]')!);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
  });

  it("rescans when the tab becomes active again", async () => {
    let calls = 0;
    await mount({
      "databases.list": () => {
        calls += 1;
        return emptyList();
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
    // Open another main-area page, then return to Databases.
    await click(q('[data-testid="filesystem-toggle"]')!);
    await click(q('[data-tab-id="databases"] [role="tab"]')!);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
  });

  it("shows readable empty, error and unsupported states without dead actions", async () => {
    await mount();
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-machine-empty"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-machine-empty"]')!.textContent).toContain("No database services found");
    expect(page.el.querySelector('[data-testid="databases"]')!.textContent).not.toMatch(/Open in DBX|Copy DSN|Forget/);
    page.unmount();

    resetFakeDaemon();
    await mount({ "databases.list": { machine: { status: "unsupported", platform: "darwin", sources: [] }, projects: { status: "ok", sources: [] } } });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-unsupported"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-unsupported"]')!.textContent).toContain("macOS");
    page.unmount();

    resetFakeDaemon();
    await mount({ "databases.list": { machine: { status: "error", error: "cannot read listening sockets", sources: [] }, projects: { status: "ok", sources: [] } } });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-error"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-error"]')!.textContent).toContain("cannot read listening sockets");
  });

  it("does not run a background watcher after the page mounts", async () => {
    let calls = 0;
    await mount({
      "databases.list": () => {
        calls += 1;
        return emptyList();
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
    await settle(150);
    expect(calls).toBe(1);
    expect(sent.some((m) => m.type === "databases.list")).toBe(true);
  });

  it("shows the status of unreachable and unsupported sources without action buttons", async () => {
    await mount({
      "databases.list": listWith([
        { key: "host:postgres:5432", kind: "postgres", status: "unreachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" },
        { key: "host:mongo:27017", kind: "mongodb", status: "missing_credentials", host: "127.0.0.1", port: 27017, address: "127.0.0.1:27017" },
      ]),
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(page.el.querySelectorAll('[data-testid="databases-source"]').length).toBe(2), { timeout: 3000 });
    const statuses = [...page.el.querySelectorAll('[data-testid="databases-source-status"]')].map((el) => el.textContent);
    expect(statuses).toEqual(["Unreachable", "Missing credentials"]);
    expect(page.el.querySelector('[data-testid="databases"] button[data-testid="open-in-dbx"]')).toBeNull();
  });

  it("groups Docker containers separately from host services and shows password hints and unpublished ports", async () => {
    await mount({
      "databases.list": {
        machine: {
          status: "ok",
          platform: "linux",
          docker: { status: "ok" },
          sources: [
            {
              key: "docker:app-pg",
              kind: "postgres",
              status: "reachable",
              host: "127.0.0.1",
              port: 15432,
              address: "127.0.0.1:15432",
              name: "app-pg",
              hasPassword: true,
              credentialSource: "POSTGRES_PASSWORD",
            },
            {
              key: "compose:shop:queue",
              kind: "rabbitmq",
              status: "unreachable",
              reason: "no_published_port",
              host: "127.0.0.1",
              port: 5672,
              address: "unpublished",
              name: "shop-queue-1",
              hasPassword: false,
              credentialSource: "RABBITMQ_DEFAULT_PASS_FILE",
            },
            { key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" },
          ],
        },
        projects: { status: "ok", sources: [] },
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    const dockerGroup = q('[data-testid="databases-docker-group"]');
    const hostGroup = q('[data-testid="databases-host-group"]');
    expect(dockerGroup, "docker group").not.toBeNull();
    expect(hostGroup, "host group").not.toBeNull();
    expect(dockerGroup!.textContent).toContain("Docker containers");
    expect(dockerGroup!.textContent).toContain("PostgreSQL");
    expect(dockerGroup!.textContent).toContain("RabbitMQ");
    expect(dockerGroup!.textContent).not.toContain("Redis");
    expect(hostGroup!.textContent).toContain("Host services");
    expect(hostGroup!.textContent).toContain("Redis");
    expect(hostGroup!.textContent).not.toContain("PostgreSQL");
    expect(dockerGroup!.textContent).toContain("Password available");
    expect(dockerGroup!.textContent).toContain("Missing password");
    expect(dockerGroup!.textContent).toContain("No published host port");
  });

  it("shows a Docker error with the next step while host services remain visible", async () => {
    await mount({
      "databases.list": {
        machine: {
          status: "ok",
          platform: "linux",
          docker: { status: "permission", error: "Permission denied for Docker. Add your user to the docker group, then Refresh." },
          sources: [{ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" }],
        },
        projects: { status: "ok", sources: [] },
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-host-group"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-docker-status"]')!.textContent).toContain("Permission denied for Docker");
    expect(q('[data-testid="databases-host-group"]')!.textContent).toContain("Redis");
  });

  it("groups Projects by Project → compose file → service and shows not-running and unsupported states", async () => {
    await mount({
      "databases.list": listWith(
        [],
        [
          {
            key: "compose:shop:db",
            kind: "postgres",
            status: "reachable",
            host: "127.0.0.1",
            port: 15432,
            address: "127.0.0.1:15432",
            name: "shop-db-1",
            projectCwd: "/p/shop",
            composeRel: "docker-compose.yml",
            service: "db",
          },
          {
            key: "project:/p/shop:docker-compose.yml:cache",
            kind: "redis",
            status: "not_running",
            reason: "no_published_port",
            host: "127.0.0.1",
            port: 6379,
            address: "unpublished",
            projectCwd: "/p/shop",
            composeRel: "docker-compose.yml",
            service: "cache",
          },
          {
            key: "project:/p/shop:deploy/compose.yaml:events",
            kind: "other",
            engine: "kafka",
            status: "unsupported",
            host: "127.0.0.1",
            port: 9092,
            address: "127.0.0.1:9092",
            projectCwd: "/p/shop",
            composeRel: "deploy/compose.yaml",
            service: "events",
          },
        ],
      ),
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-project"]')).not.toBeNull(), { timeout: 3000 });
    const project = q('[data-testid="databases-project"]')!;
    expect(project.dataset.projectCwd).toBe("/p/shop");
    expect(project.textContent).toContain("shop");
    const files = [...project.querySelectorAll<HTMLElement>('[data-testid="databases-project-compose"]')];
    expect(files.map((f) => f.dataset.composeRel)).toEqual(["deploy/compose.yaml", "docker-compose.yml"]);
    const rows = [...project.querySelectorAll<HTMLElement>('[data-testid="databases-source"]')];
    expect(rows.map((r) => r.dataset.sourceKey)).toEqual(["project:/p/shop:deploy/compose.yaml:events", "compose:shop:db", "project:/p/shop:docker-compose.yml:cache"]);
    expect(rows[0]!.textContent).toContain("kafka");
    expect(rows[0]!.textContent).toContain("Unsupported");
    expect(rows[1]!.textContent).toContain("Reachable");
    expect(rows[2]!.textContent).toContain("Not running");
    expect(rows[2]!.textContent).toContain("No published host port");
  });

  it("opens Databases focused on a Project from the Project menu and scrolls to its block", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await mount({
      "session.list": { sessions: [], projects: ["/p/shop"] },
      "databases.list": listWith(
        [],
        [
          {
            key: "project:/p/shop:docker-compose.yml:db",
            kind: "postgres",
            status: "not_running",
            host: "127.0.0.1",
            port: 5432,
            address: "127.0.0.1:5432",
            projectCwd: "/p/shop",
            composeRel: "docker-compose.yml",
            service: "db",
          },
        ],
      ),
    });
    page.el.querySelector<HTMLElement>('[data-cwd="/p/shop"] h3')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-databases"]')].at(-1)!;
    expect(item, "group-menu-databases").not.toBeNull();
    await click(item);
    expect(tabIds(page.el)).toEqual(["databases"]);
    await vi.waitFor(() => expect(q('[data-testid="databases-project"]')).not.toBeNull(), { timeout: 3000 });
    const project = q('[data-testid="databases-project"]')!;
    expect(project.dataset.projectCwd).toBe("/p/shop");
    await vi.waitFor(() => expect(scroll).toHaveBeenCalled(), { timeout: 3000 });
    expect(document.activeElement).toBe(project);
    scroll.mockRestore();
  });

  it("hides the docks while the Databases page is active and keeps the sidebar", async () => {
    await mount();
    await click(q('[data-testid="databases-toggle"]')!);
    expect(q('[data-testid="sidebar"]')!.classList.contains("md:hidden")).toBe(false);
    const sidePanel = q('[data-testid="side-panel"]');
    expect(sidePanel?.parentElement?.classList.contains("hidden") ?? true).toBe(true);
  });
});
