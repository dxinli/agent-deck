// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDrafts } from "@web/drafts.ts";
import { press, renderApp, replies, resetFakeDaemon, screen, sent, settle, tabIds } from "../shell/app-test-utils.svelte.ts";

const browserContext = vi.hoisted(() => ({ hostLocal: true }));

vi.mock("@web/open-external-menu.ts", async (orig) => ({
  ...(await orig<typeof import("@web/open-external-menu.ts")>()),
  onDaemonMachine: () => browserContext.hostLocal,
}));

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

async function mount(extra: Record<string, unknown> = {}, opts: { width?: number; path?: string } = {}) {
  if (opts.width) screen.width = opts.width;
  Object.assign(replies, {
    "session.list": { sessions: [], projects: [] },
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "databases.list": emptyList(),
    ...extra,
  });
  history.replaceState(null, "", opts.path ?? "/");
  page = renderApp();
  await settle();
}

beforeEach(() => {
  resetFakeDaemon();
  browserContext.hostLocal = true;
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
  it("opens the Databases Tool view from the topbar without an active Session and adds no workspace tab", async () => {
    await mount();
    const button = q('[data-testid="databases-toggle"]')!;
    expect(button).not.toBeNull();
    await click(button);
    expect(location.pathname).toBe("/tools/databases");
    expect(q('[data-testid="tool-view"]')?.dataset.tool).toBe("databases");
    expect(q('[data-testid="tool-view-title"]')?.textContent).toBe("Databases");
    expect(q('[data-testid="tool-view-back"]')).not.toBeNull();
    expect(tabIds(page.el)).toEqual([]);
    expect(localStorage.getItem("agent-deck.tabs") ?? "[]").not.toContain("databases");
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("opens the Databases Tool view from the sidebar and leaves the workspace drawer behind", async () => {
    screen.width = 390;
    await mount();
    await click(q('[data-testid="open-drawer"]')!);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(true);
    const entry = q('[data-testid="sidebar-databases"]')!;
    expect(entry, "sidebar-databases entry").not.toBeNull();
    await click(entry);
    expect(location.pathname).toBe("/tools/databases");
    expect(q('[data-testid="sidebar"]')).toBeNull();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
  });

  it("offers Open databases in the command palette and opens the Tool view", async () => {
    await mount();
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    const item = row("databases.open")!;
    expect(item, "databases.open row").not.toBeNull();
    expect(item.querySelector('[data-testid="palette-title"]')!.textContent).toBe("Open databases");
    (item as HTMLElement).click();
    await settle();
    expect(location.pathname).toBe("/tools/databases");
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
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

  it("scans again when the Tool view is reopened from the workspace", async () => {
    let calls = 0;
    await mount({
      "databases.list": () => {
        calls += 1;
        return emptyList();
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(location.pathname).toBe("/"), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="databases-toggle"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
  });

  it("shows readable empty, error and unsupported states without dead actions", async () => {
    await mount();
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-machine-empty"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-machine-empty"]')!.textContent).toContain("No database services found");
    expect(q('[data-testid="databases-machine-empty"]')!.textContent).toContain("Refresh");
    expect(q('[data-testid="databases-projects-empty"]')!.textContent).toContain("Refresh");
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
    expect(q('[data-testid="databases-error"]')!.textContent).toContain("Refresh");
  });

  it("shows a list load error with a Refresh next step and recovers when Refresh succeeds", async () => {
    let calls = 0;
    await mount({
      "databases.list": () => {
        calls += 1;
        if (calls === 1) throw new Error("daemon unavailable");
        return listWith([{ key: "host:postgres:5432", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" }]);
      },
    });
    await click(q('[data-testid="databases-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-load-error"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-load-error"]')!.textContent).toContain("daemon unavailable");
    expect(q('[data-testid="databases-load-error"]')!.textContent).toContain("Refresh to retry");
    await click(q('[data-testid="databases-refresh"]')!);
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-load-error"]')).toBeNull();
    expect(calls).toBe(2);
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

  it("shows the status of unreachable and unsupported sources without enabled actions", async () => {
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
    const copyButtons = [...page.el.querySelectorAll<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')];
    expect(copyButtons.every((button) => button.disabled)).toBe(true);
    expect(page.el.querySelector('[data-testid="databases-copy-reason"]')?.textContent).toContain("not reachable");
  });

  describe("Data endpoints", () => {
    const source = {
      key: "docker:app-pg",
      kind: "postgres",
      status: "reachable",
      host: "127.0.0.1",
      port: 5432,
      address: "127.0.0.1:5432",
      name: "app-pg",
    };
    const endpointList = (state: unknown, extra: Record<string, unknown> = {}) => ({
      machine: { status: "ok", platform: "linux", sources: [source] },
      projects: { status: "ok", sources: [] },
      tailscale: { enabled: true, hostname: "hub.example.ts.net" },
      endpoints: [{ sourceKey: "docker:app-pg", state }],
      ...extra,
    });

    it("copies a password-free DSN, allocates once and keeps the same endpoint across refreshes", async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      let allocated = false;
      let listCalls = 0;
      await mount({
        "databases.list": () => {
          listCalls += 1;
          return endpointList(
            allocated
              ? { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }
              : { status: "unallocated" },
          );
        },
        "databases.connection": (m: { sourceKey: string; includePassword?: boolean }) => {
          expect(m).toMatchObject({ type: "databases.connection", sourceKey: "docker:app-pg" });
          expect(m.includePassword).toBeUndefined();
          allocated = true;
          return {
            descriptor: {
              sourceKey: "docker:app-pg",
              kind: "postgres",
              name: "app-pg",
              host: "127.0.0.1",
              port: 5432,
              user: "alice",
              database: "shop",
              endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
            },
          };
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-endpoint-status"]')?.textContent).toBe("Not allocated yet");
      const button = q<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!;
      expect(button.disabled).toBe(false);
      await click(button);
      await vi.waitFor(() => expect(writeText).toHaveBeenCalled(), { timeout: 3000 });
      expect(writeText).toHaveBeenCalledWith("postgresql://alice@hub.example.ts.net:15432/shop");
      expect(sent.filter((m) => m.type === "databases.connection")).toHaveLength(1);
      await vi.waitFor(() => expect(q('[data-testid="databases-endpoint-address"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-endpoint-address"]')?.textContent).toBe("hub.example.ts.net:15432");
      expect(q('[data-testid="databases-endpoint-status"]')?.textContent).toBe("Allocated");
      expect(q('[data-testid="databases-copy-notice"]')?.textContent).toContain("copied");
      expect(listCalls).toBe(2);

      await click(q('[data-testid="databases-refresh"]')!);
      await vi.waitFor(() => expect(listCalls).toBe(3), { timeout: 3000 });
      expect(q('[data-testid="databases-endpoint-address"]')?.textContent).toBe("hub.example.ts.net:15432");
      expect(sent.filter((m) => m.type === "databases.connection")).toHaveLength(1);
    });

    it("disables Copy DSN and explains why when Tailscale is off", async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      await mount({
        "databases.list": endpointList(
          { status: "unavailable", reason: "tailscale_disabled", message: "Tailscale is not enabled on this Hub" },
          { tailscale: { enabled: false } },
        ),
        "databases.connection": () => {
          throw new Error("should not be called");
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-tailscale-off"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-tailscale-off"]')?.textContent).toContain("--tailscale");
      const button = q<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!;
      expect(button.disabled).toBe(true);
      expect(q('[data-testid="databases-copy-reason"]')?.textContent).toContain("Tailscale");
      expect(q('[data-testid="open-in-dbx"]')).toBeNull();
      expect(q('[data-testid="open-in-dbx-password"]')).toBeNull();
      expect(q('[data-testid="databases-copy-dsn-password"]')).toBeNull();
      await click(button);
      expect(sent.some((m) => m.type === "databases.connection")).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(q('[data-testid="databases-forget"]')).toBeNull();
    });

    it("opens DBX from the browser with the allocated endpoint host and port, without sending password", async () => {
      const navigated: string[] = [];
      vi.stubGlobal("location", { ...window.location, assign: (url: string) => void navigated.push(url) });
      try {
        await mount({
          "databases.list": endpointList({ status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }),
          "databases.connection": (m: { sourceKey: string; includePassword?: boolean }) => {
            expect(m).toMatchObject({ type: "databases.connection", sourceKey: "docker:app-pg" });
            expect(m.includePassword).toBeUndefined();
            return {
              descriptor: {
                sourceKey: "docker:app-pg",
                kind: "postgres",
                name: "app-pg",
                host: "127.0.0.1",
                port: 5432,
                user: "alice",
                database: "shop",
                endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
              },
            };
          },
        });
        await click(q('[data-testid="databases-toggle"]')!);
        expect(q('[data-testid="databases-context"]')!.dataset.browserContext).toBe("host-local");
        expect(q('[data-testid="databases-context"]')!.textContent).toContain("Host-local browser");
        await vi.waitFor(() => expect(q('[data-testid="open-in-dbx"]')).not.toBeNull(), { timeout: 3000 });
        await click(q('[data-testid="open-in-dbx"]')!);
        await vi.waitFor(() => expect(navigated).toHaveLength(1), { timeout: 3000 });
        expect(navigated[0]).toBe("dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&database=shop&name=app-pg");
        expect(navigated[0]).not.toContain("password=");
        expect(navigated[0]).not.toContain("one_time");
        expect(sent.some((m) => m.type === "fs.openExternal" || m.type === "machine.openExternal")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("gives a Remote desktop browser the same DBX and DSN actions without sending daemon openExternal", async () => {
      browserContext.hostLocal = false;
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      const navigated: string[] = [];
      vi.stubGlobal("location", { ...window.location, assign: (url: string) => void navigated.push(url) });
      try {
        await mount({
          "databases.list": endpointList({ status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }),
          "databases.connection": (m: { sourceKey: string; includePassword?: boolean }) => {
            expect(m).toMatchObject({ type: "databases.connection", sourceKey: "docker:app-pg" });
            expect(m.includePassword).toBeUndefined();
            return {
              descriptor: {
                sourceKey: "docker:app-pg",
                kind: "postgres",
                name: "app-pg",
                host: "127.0.0.1",
                port: 5432,
                user: "alice",
                database: "shop",
                endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
              },
            };
          },
        });
        await click(q('[data-testid="databases-toggle"]')!);
        expect(q('[data-testid="databases-context"]')!.dataset.browserContext).toBe("remote");
        expect(q('[data-testid="databases-context"]')!.textContent).toContain("Remote browser");
        await vi.waitFor(() => expect(q('[data-testid="open-in-dbx"]')).not.toBeNull(), { timeout: 3000 });
        await click(q('[data-testid="databases-copy-dsn"]')!);
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("postgresql://alice@hub.example.ts.net:15432/shop"), { timeout: 3000 });
        await click(q('[data-testid="open-in-dbx"]')!);
        await vi.waitFor(() => expect(navigated).toHaveLength(1), { timeout: 3000 });
        expect(navigated[0]).toBe("dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&database=shop&name=app-pg");
        expect(sent.some((m) => m.type === "fs.openExternal" || m.type === "machine.openExternal")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("allocates on the first Open in DBX and keeps Copy DSN as the fallback when DBX cannot be confirmed", async () => {
      const navigated: string[] = [];
      vi.stubGlobal("location", { ...window.location, assign: (url: string) => void navigated.push(url) });
      let allocated = false;
      try {
        await mount({
          "databases.list": () => {
            return endpointList(
              allocated
                ? { status: "allocated", port: 15433, host: "hub.example.ts.net", address: "hub.example.ts.net:15433", active: true }
                : { status: "unallocated" },
            );
          },
          "databases.connection": () => {
            allocated = true;
            return {
              descriptor: {
                sourceKey: "docker:app-pg",
                kind: "postgres",
                host: "127.0.0.1",
                port: 5432,
                user: "alice",
                endpoint: { host: "hub.example.ts.net", port: 15433, address: "hub.example.ts.net:15433" },
              },
            };
          },
        });
        await click(q('[data-testid="databases-toggle"]')!);
        await vi.waitFor(() => expect(q('[data-testid="open-in-dbx"]')).not.toBeNull(), { timeout: 3000 });
        expect(q('[data-testid="databases-endpoint-status"]')?.textContent).toBe("Not allocated yet");
        expect(q('[data-testid="databases-endpoint-hint"]')?.textContent).toContain("stable endpoint");
        await click(q('[data-testid="open-in-dbx"]')!);
        await vi.waitFor(() => expect(navigated).toHaveLength(1), { timeout: 3000 });
        expect(navigated[0]).toBe("dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15433&user=alice");
        expect(q('[data-testid="databases-dbx-notice"]')?.textContent).toContain("Copy DSN");
        expect(q<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("shows password variants only for a discovered password and fetches it only on explicit action", async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      const navigated: string[] = [];
      vi.stubGlobal("location", { ...window.location, assign: (url: string) => void navigated.push(url) });
      const requests: { sourceKey?: string; includePassword?: boolean }[] = [];
      const sourceWithPassword = {
        ...source,
        status: "reachable",
        hasPassword: true,
        credentialSource: "POSTGRES_PASSWORD",
      };
      let passwordDiscovered = false;
      const list = (withHint: boolean) =>
        endpointList(
          { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true },
          {
            machine: { status: "ok", platform: "linux", sources: [withHint ? sourceWithPassword : { ...source, hasPassword: false }] },
          },
        );
      try {
        await mount({
          "databases.list": () => list(passwordDiscovered),
          "databases.connection": (m: { sourceKey?: string; includePassword?: boolean }) => {
            requests.push(m);
            const withPassword = m.includePassword === true;
            return {
              descriptor: {
                sourceKey: "docker:app-pg",
                kind: "postgres",
                name: "app-pg",
                host: "127.0.0.1",
                port: 5432,
                user: "alice",
                ...(withPassword ? { password: "s3cr@t: pass/+&" } : {}),
                database: "shop",
                endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
              },
            };
          },
        });
        await click(q('[data-testid="databases-toggle"]')!);
        await vi.waitFor(() => expect(q('[data-testid="open-in-dbx"]')).not.toBeNull(), { timeout: 3000 });
        expect(q('[data-testid="open-in-dbx-password"]')).toBeNull();
        expect(q('[data-testid="databases-copy-dsn-password"]')).toBeNull();
        passwordDiscovered = true;
        await click(q('[data-testid="open-in-dbx"]')!);
        await vi.waitFor(() => expect(navigated).toHaveLength(1), { timeout: 3000 });
        expect(navigated[0]).toBe("dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&database=shop&name=app-pg");
        expect(navigated[0]).not.toContain("s3cr");
        expect(requests.every((m) => m.includePassword === undefined)).toBe(true);
        expect(page.el.textContent).not.toContain("s3cr@t");
        expect(page.el.textContent).not.toContain("s3cr%40t");
        await settle();
        await vi.waitFor(() => expect(q('[data-testid="open-in-dbx-password"]')).not.toBeNull(), { timeout: 3000 });
        expect(q('[data-testid="databases-copy-dsn-password"]')).not.toBeNull();

        await click(q('[data-testid="open-in-dbx-password"]')!);
        await vi.waitFor(() => expect(navigated).toHaveLength(2), { timeout: 3000 });
        expect(requests.at(-1)).toMatchObject({ type: "databases.connection", sourceKey: "docker:app-pg", includePassword: true });
        expect(navigated[1]).toBe(
          "dbx://connection/new?type=postgres&host=hub.example.ts.net&port=15432&user=alice&password=s3cr%40t%3A%20pass%2F%2B%26&database=shop&name=app-pg",
        );
        expect(navigated[1]).not.toContain("one_time");
        expect(page.el.textContent).not.toContain("s3cr@t");
        expect(page.el.textContent).not.toContain("s3cr%40t");
        expect(JSON.stringify(document.documentElement.outerHTML)).not.toContain("s3cr");
        for (const node of document.querySelectorAll("*")) {
          for (const attr of [...node.attributes]) expect(attr.value, `${node.tagName} ${attr.name}`).not.toContain("s3cr");
        }

        await click(q('[data-testid="databases-copy-dsn-password"]')!);
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("postgresql://alice:s3cr%40t%3A%20pass%2F%2B%26@hub.example.ts.net:15432/shop"), { timeout: 3000 });
        expect(page.el.textContent).not.toContain("s3cr");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps password variants absent for a missing password and never includes password in default Copy DSN", async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      const requests: { sourceKey?: string; includePassword?: boolean }[] = [];
      await mount({
        "databases.list": endpointList(
          { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true },
          { machine: { status: "ok", platform: "linux", sources: [{ ...source, status: "missing_credentials", hasPassword: false }] } },
        ),
        "databases.connection": (m: { sourceKey?: string; includePassword?: boolean }) => {
          requests.push(m);
          return {
            descriptor: {
              sourceKey: "docker:app-pg",
              kind: "postgres",
              user: "alice",
              host: "127.0.0.1",
              port: 5432,
              endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
            },
          };
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-copy-dsn"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="open-in-dbx"]')).not.toBeNull();
      expect(q('[data-testid="open-in-dbx-password"]')).toBeNull();
      expect(q('[data-testid="databases-copy-dsn-password"]')).toBeNull();
      await click(q('[data-testid="databases-copy-dsn"]')!);
      await vi.waitFor(() => expect(writeText).toHaveBeenCalled(), { timeout: 3000 });
      expect(writeText).toHaveBeenCalledWith("postgresql://alice@hub.example.ts.net:15432");
      expect(requests).toEqual([{ type: "databases.connection", sourceKey: "docker:app-pg" }]);
    });

    it("shows a clear failure and keeps Copy DSN available when the deep link cannot be launched", async () => {
      vi.stubGlobal("location", {
        ...window.location,
        assign: () => {
          throw new Error("custom protocol blocked");
        },
      });
      try {
        await mount({
          "databases.list": endpointList({ status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }),
          "databases.connection": () => ({
            descriptor: {
              sourceKey: "docker:app-pg",
              kind: "postgres",
              host: "127.0.0.1",
              port: 5432,
              user: "alice",
              endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
            },
          }),
        });
        await click(q('[data-testid="databases-toggle"]')!);
        await vi.waitFor(() => expect(q('[data-testid="open-in-dbx"]')).not.toBeNull(), { timeout: 3000 });
        await click(q('[data-testid="open-in-dbx"]')!);
        await vi.waitFor(() => expect(q('[data-testid="databases-action-error"]')).not.toBeNull(), { timeout: 3000 });
        expect(q('[data-testid="databases-action-error"]')?.textContent).toContain("custom protocol blocked");
        expect(q('[data-testid="databases-action-error"]')?.textContent).toContain("Copy DSN");
        expect(q<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("shows a clear failure and keeps Copy DSN available when connection allocation fails", async () => {
      await mount({
        "databases.list": endpointList({ status: "unallocated" }),
        "databases.connection": () => {
          throw Object.assign(new Error("Data endpoint port range 15432–16383 is exhausted"), { code: "port_range_exhausted" });
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="open-in-dbx"]')).not.toBeNull(), { timeout: 3000 });
      await click(q('[data-testid="open-in-dbx"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-action-error"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-action-error"]')?.textContent).toContain("exhausted");
      expect(q('[data-testid="databases-action-error"]')?.textContent).toContain("Copy DSN");
      expect(q<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(false);
    });

    it("hides DBX entry points on mobile browsers while keeping Copy DSN", async () => {
      const original = navigator.userAgent;
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36",
        configurable: true,
      });
      try {
        await mount({
          "databases.list": endpointList(
            { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true },
            {
              machine: {
                status: "ok",
                platform: "linux",
                sources: [{ ...source, hasPassword: true, credentialSource: "POSTGRES_PASSWORD" }],
              },
            },
          ),
        });
        await click(q('[data-testid="databases-toggle"]')!);
        await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
        expect(q('[data-testid="databases-context"]')!.dataset.browserContext).toBe("mobile");
        expect(q('[data-testid="databases-context"]')!.textContent).toContain("Mobile browser");
        expect(q('[data-testid="open-in-dbx"]')).toBeNull();
        expect(q('[data-testid="open-in-dbx-password"]')).toBeNull();
        expect(q('[data-testid="databases-copy-dsn"]')).not.toBeNull();
        expect(q('[data-testid="databases-copy-dsn-password"]')).not.toBeNull();
        expect(page.el.textContent).not.toContain("Open in DBX");
      } finally {
        Object.defineProperty(navigator, "userAgent", { value: original, configurable: true });
      }
    });

    it("disables unreachable and unsupported sources with a reason and keeps missing-password sources usable", async () => {
      await mount({
        "databases.list": {
          machine: {
            status: "ok",
            platform: "linux",
            sources: [
              { key: "host:postgres:5432", kind: "postgres", status: "unreachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" },
              { key: "docker:app-mongo", kind: "mongodb", status: "missing_credentials", host: "127.0.0.1", port: 27017, address: "127.0.0.1:27017", name: "app-mongo", hasPassword: false },
            ],
          },
          projects: {
            status: "ok",
            sources: [
              { key: "project:/p/shop:compose.yaml:events", kind: "other", engine: "kafka", status: "unsupported", host: "127.0.0.1", port: 9092, address: "127.0.0.1:9092", projectCwd: "/p/shop", composeRel: "compose.yaml", service: "events" },
            ],
          },
          tailscale: { enabled: true, hostname: "hub.example.ts.net" },
          endpoints: [
            { sourceKey: "host:postgres:5432", state: { status: "unavailable", reason: "unreachable", message: "The source is unreachable" } },
            { sourceKey: "docker:app-mongo", state: { status: "unallocated" } },
            { sourceKey: "project:/p/shop:compose.yaml:events", state: { status: "unavailable", reason: "unsupported", message: "This engine is not supported" } },
          ],
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(page.el.querySelectorAll('[data-testid="databases-source"]').length).toBe(3), { timeout: 3000 });
      const rows = [...page.el.querySelectorAll<HTMLElement>('[data-testid="databases-source"]')];
      const byKey = new Map(rows.map((row) => [row.dataset.sourceKey!, row]));
      const unreachable = byKey.get("host:postgres:5432")!;
      const missingPassword = byKey.get("docker:app-mongo")!;
      const unsupported = byKey.get("project:/p/shop:compose.yaml:events")!;
      expect(unreachable.querySelector<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(true);
      expect(unreachable.querySelector('[data-testid="databases-copy-reason"]')?.textContent).toContain("not reachable");
      expect(unsupported.querySelector<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(true);
      expect(unsupported.querySelector('[data-testid="databases-copy-reason"]')?.textContent).toContain("not supported");
      expect(missingPassword.querySelector<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(false);
      expect(page.el.querySelector('[data-testid="databases-endpoint-address"]')).toBeNull();
      expect(unreachable.querySelector('[data-testid="open-in-dbx"]')).toBeNull();
      expect(unsupported.querySelector('[data-testid="open-in-dbx"]')).toBeNull();
      expect(missingPassword.querySelector('[data-testid="open-in-dbx"]')).not.toBeNull();
      expect(missingPassword.querySelector('[data-testid="open-in-dbx-password"]')).toBeNull();
      expect(missingPassword.querySelector('[data-testid="databases-copy-dsn-password"]')).toBeNull();
    });

    it("asks for confirmation before forgetting and retires the endpoint on confirm", async () => {
      let allocated = true;
      let listCalls = 0;
      const forgets: { sourceKey?: string }[] = [];
      await mount({
        "databases.list": () => {
          listCalls += 1;
          return endpointList(
            allocated
              ? { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }
              : { status: "unallocated" },
          );
        },
        "databases.forget": (m: { sourceKey: string }) => {
          forgets.push(m);
          allocated = false;
          return { sourceKey: m.sourceKey, retiredPort: 15432 };
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-forget"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-endpoint-address"]')?.textContent).toBe("hub.example.ts.net:15432");
      await click(q('[data-testid="databases-forget"]')!);
      await vi.waitFor(() => expect(document.querySelector('[data-testid="databases-forget-dialog"]')).not.toBeNull(), { timeout: 3000 });
      const dialog = document.querySelector('[data-testid="databases-forget-dialog"]')!;
      expect(dialog.textContent).toContain("app-pg");
      expect(dialog.textContent).toContain("15432");
      await click(document.querySelector('[data-testid="databases-forget-cancel"]')!);
      await vi.waitFor(() => expect(document.querySelector('[data-testid="databases-forget-dialog"]')).toBeNull(), { timeout: 3000 });
      expect(forgets).toEqual([]);
      expect(sent.some((m) => m.type === "databases.forget")).toBe(false);

      await click(q('[data-testid="databases-forget"]')!);
      await vi.waitFor(() => expect(document.querySelector('[data-testid="databases-forget-confirm"]')).not.toBeNull(), { timeout: 3000 });
      await click(document.querySelector('[data-testid="databases-forget-confirm"]')!);
      await vi.waitFor(() => expect(forgets).toHaveLength(1), { timeout: 3000 });
      expect(forgets[0]).toMatchObject({ type: "databases.forget", sourceKey: "docker:app-pg" });
      expect(listCalls).toBe(2);
      await vi.waitFor(() => expect(q('[data-testid="databases-forget"]')).toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-endpoint-address"]')).toBeNull();
    });

    it("explains a connection error such as an exhausted port range inline", async () => {
      await mount({
        "databases.list": endpointList({ status: "unallocated" }),
        "databases.connection": () => {
          throw Object.assign(new Error("Data endpoint port range 15432–16383 is exhausted"), { code: "port_range_exhausted" });
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-copy-dsn"]')).not.toBeNull(), { timeout: 3000 });
      await click(q('[data-testid="databases-copy-dsn"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-action-error"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-action-error"]')?.textContent).toContain("exhausted");
    });

    it("disables Copy DSN and explains port exhaustion before clicking", async () => {
      await mount({
        "databases.list": endpointList({ status: "unavailable", reason: "port_exhausted", message: "Data endpoint port range 15432–16383 is exhausted" }),
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
      expect(q<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(true);
      expect(q('[data-testid="databases-copy-reason"]')?.textContent).toContain("15432–16383");
      expect(q('[data-testid="databases-endpoint-status"]')?.textContent).toContain("exhausted");
    });

    it("keeps the source list visible while a refresh is in flight", async () => {
      let release: (() => void) | undefined;
      let calls = 0;
      await mount({
        "databases.list": () => {
          calls += 1;
          if (calls === 1) return endpointList({ status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true });
          return new Promise((resolve) => {
            release = () => resolve(endpointList({ status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true }));
          });
        },
      });
      await click(q('[data-testid="databases-toggle"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-endpoint-address"]')).not.toBeNull(), { timeout: 3000 });
      await click(q('[data-testid="databases-refresh"]')!);
      expect(q('[data-testid="databases-source"]')).not.toBeNull();
      expect(q('[data-testid="databases-endpoint-address"]')?.textContent).toBe("hub.example.ts.net:15432");
      release?.();
      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
      await settle();
      expect(q('[data-testid="databases-endpoint-address"]')?.textContent).toBe("hub.example.ts.net:15432");
    });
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
    expect(rows[2]!.querySelector('[data-testid="open-in-dbx"]')).toBeNull();
    expect(rows[2]!.querySelector<HTMLButtonElement>('[data-testid="databases-copy-dsn"]')!.disabled).toBe(true);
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
    expect(location.pathname).toBe("/tools/databases");
    expect(q('[data-testid="tool-view"]')?.dataset.tool).toBe("databases");
    await vi.waitFor(() => expect(q('[data-testid="databases-project"]')).not.toBeNull(), { timeout: 3000 });
    const project = q('[data-testid="databases-project"]')!;
    expect(project.dataset.projectCwd).toBe("/p/shop");
    await vi.waitFor(() => expect(scroll).toHaveBeenCalled(), { timeout: 3000 });
    expect(document.activeElement).toBe(project);
    scroll.mockRestore();
  });

  it("unmounts the workspace (sidebar, tab strip and docks) while the Databases Tool view is active", async () => {
    await mount();
    await click(q('[data-testid="databases-toggle"]')!);
    expect(q('[data-testid="tool-view"]')).not.toBeNull();
    expect(q('[data-testid="titlebar"]')).toBeNull();
    expect(q('[data-testid="sidebar"]')).toBeNull();
    expect(q('[data-testid="tab-strip"]')).toBeNull();
    expect(q('[data-testid="side-panel"]')).toBeNull();
    expect(q('[data-testid="bottom-panel"]')).toBeNull();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
  });
});
