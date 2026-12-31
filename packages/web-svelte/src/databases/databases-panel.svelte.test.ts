// @module-tag user-visible
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount as mountComponent, unmount } from "svelte";
import { clearDrafts } from "@web/drafts.ts";
import { press, renderApp, replies, resetFakeDaemon, screen, sent, settle, tabIds } from "../shell/app-test-utils.svelte.ts";
import DatabasesPanel from "./databases-panel.svelte";
import type { Client } from "./databases.types.ts";

vi.mock("@web/client.ts", async (orig) => {
  const { fakeConnect } = await import("../shell/app-fake-daemon.ts");
  return {
    ...(await orig<typeof import("@web/client.ts")>()),
    connect: (opts: Parameters<typeof fakeConnect>[0]) => ({ ...fakeConnect(opts), onMachineTerminal: () => () => {} }),
  };
});

let page: { el: HTMLElement; unmount(): void };

const q = <T extends Element = HTMLElement>(sel: string) => page.el.querySelector<T>(sel);
const row = (id: string) => document.querySelector(`[data-id="${id}"]`);
const click = async (el: Element) => {
  (el as HTMLElement).click();
  await settle();
};

const emptyList = () => ({ machine: { status: "ok", sources: [] }, projects: { status: "ok", sources: [] } });

/** The Databases panel is mounted directly for its own behavior (the unified Tool view wires its region in a later slice). */
const panelClient = {
  request: async (m: { type: string }) => {
    sent.push(m);
    const r = replies[m.type];
    return typeof r === "function" ? (r as (m: unknown) => unknown)(m) : (r ?? {});
  },
  onMachineTerminal: () => () => {},
} as unknown as Client;

async function mount(extra: Record<string, unknown> = {}, opts: { active?: boolean; projectTarget?: { cwd: string; seq: number } } = {}) {
  Object.assign(replies, {
    "session.list": { sessions: [], projects: [] },
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "databases.list": emptyList(),
    ...extra,
  });
  const el = document.body.appendChild(document.createElement("div"));
  const app = mountComponent(DatabasesPanel, { target: el, props: { client: panelClient, active: opts.active ?? true, projectTarget: opts.projectTarget } });
  flushSync();
  await settle();
  page = {
    el,
    unmount() {
      void unmount(app);
      el.remove();
    },
  };
}

/** Whole-shell mount for entry points and the Project menu deep link. */
async function mountShell(extra: Record<string, unknown> = {}, opts: { width?: number; url?: string } = {}) {
  if (opts.width) screen.width = opts.width;
  Object.assign(replies, {
    "session.list": { sessions: [], projects: [] },
    "models.list": { models: [] },
    "git.repos": { repos: [] },
    "terminal.list": { terminals: [] },
    "databases.list": emptyList(),
    "machine.info": (m: { side?: string }) => ({ side: m.side ?? "local", platform: "linux", home: "/home/u", roots: ["/home/u"], wholeMachine: true, homeUsable: true, terminalUsable: true, syntheticRoots: false }),
    "machine.list": (m: { path?: string | null }) => ({ path: m.path ?? "/home/u", entries: [] }),
    ...extra,
  });
  history.replaceState(null, "", opts.url ?? "/");
  page = renderApp();
  await settle();
}

const toolToggle = () => q('[data-testid="tool-view-databases-toggle"]');
const dbPanel = () => q('[data-testid="tool-view-databases-panel"]');
const dbPanelShown = () => {
  const panel = dbPanel();
  return !!panel && !panel.classList.contains("hidden");
};
const dbListCalls = () => sent.filter((m) => m.type === "databases.list");

beforeEach(() => {
  resetFakeDaemon();
  clearDrafts();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  page?.unmount();
  window.dispatchEvent(new Event("pagehide"));
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

describe("Databases entry points", () => {
  it("the left sidebar has no Databases text button and stays in the workbench", async () => {
    screen.width = 390;
    await mountShell();
    await click(q('[data-testid="open-drawer"]')!);
    expect(q('[data-testid="sidebar"]')!.classList.contains("translate-x-0")).toBe(true);
    expect(q('[data-testid="sidebar-databases"]'), "sidebar Databases button removed").toBeNull();
    expect(q('[data-testid="tool-view"]'), "no Tool view navigation").toBeNull();
    expect(location.pathname).toBe("/");
    expect(q('[data-testid="databases"]'), "no Tool view Databases panel in the workspace").toBeNull();
  });

  it("replaces the old Open databases command with Open tools in the command palette", async () => {
    await mountShell();
    await press({ key: "k", code: "KeyK", ctrlKey: true });
    expect(row("databases.open"), "removed databases.open row").toBeNull();
    expect(row("filesystem.open"), "removed filesystem.open row").toBeNull();
    expect(row("homeTerminal.open"), "removed homeTerminal.open row").toBeNull();
    const item = row("tools.open")!;
    expect(item, "tools.open row").not.toBeNull();
    expect(item.querySelector('[data-testid="palette-title"]')!.textContent).toBe("Open tools");
  });

  it("has no topbar Databases entry; the Tools entry is hidden on narrow screens and no sidebar Databases button remains", async () => {
    await mountShell({}, { width: 390 });
    expect(q('[data-testid="databases-toggle"]'), "old topbar Databases entry removed").toBeNull();
    expect(q('[data-testid="tools-toggle"]')!.classList.contains("max-sm:hidden"), "Tools header entry hidden on narrow").toBe(true);
    expect(q('[data-testid="sidebar-databases"]'), "sidebar Databases button removed").toBeNull();
  });

  it("opens the workbench Project Databases pane from the Project menu Databases jump, not the Tool view", async () => {
    await mountShell({
      "session.list": { sessions: [], projects: ["/p/shop", "/p/other"] },
      "databases.list": {
        machine: { status: "ok", platform: "linux", sources: [{ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" }] },
        projects: {
          status: "ok",
          sources: [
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
            {
              key: "project:/p/other:compose.yaml:cache",
              kind: "redis",
              status: "reachable",
              host: "127.0.0.1",
              port: 5433,
              address: "127.0.0.1:5433",
              projectCwd: "/p/other",
              composeRel: "compose.yaml",
              service: "cache",
            },
          ],
        },
      },
    });
    page.el.querySelector<HTMLElement>('[data-cwd="/p/shop"] h3')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[data-testid="group-menu-databases"]')].at(-1)!;
    expect(item, "group-menu-databases").not.toBeNull();
    await click(item);
    expect(location.pathname, "stays in the workbench").toBe("/");
    expect(q('[data-testid="tool-view"]'), "unified Tool view not opened").toBeNull();
    expect(q('[data-testid="titlebar"]'), "workspace stays mounted").not.toBeNull();
    expect(q('[data-testid="sidebar"]'), "workspace sidebar stays mounted").not.toBeNull();
    await vi.waitFor(() => expect(q('[data-testid="project-databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="bottom-panel"]')!.contains(q('[data-testid="project-databases"]')), "Project Databases in the bottom panel").toBe(true);
    expect.soft(sent.filter((m) => m.type === "databases.list"), "pane scans once on opening").toHaveLength(1);
    const project = q('[data-testid="project-databases-project"]')!;
    expect.soft(project.dataset.projectCwd, "current Project rendered").toBe("/p/shop");
    const text = q('[data-testid="project-databases"]')!.textContent!;
    expect.soft(text, "other Projects hidden").not.toContain("127.0.0.1:5433");
    expect.soft(text, "Machine hidden").not.toContain("127.0.0.1:6379");
  });
});

describe("unified Tool view Databases right panel", () => {
  const listWith = (machineSources: unknown[], projectsSources: unknown[] = []) => ({
    machine: { status: "ok", platform: "linux", sources: machineSources },
    projects: { status: "ok", sources: projectsSources },
  });

  it("is collapsed by default and scans only on first expansion, keeping results mounted while collapsed", async () => {
    let calls = 0;
    await mountShell(
      {
        "databases.list": () => {
          calls += 1;
          return listWith([
            { key: "host:postgres:5432", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" },
          ]);
        },
      },
      { url: "/tools?side=local" },
    );
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "Databases collapsed by default").toBe(false);
    expect.soft(dbPanel(), "Databases not mounted before first expansion").toBeNull();
    expect.soft(toolToggle()?.getAttribute("aria-expanded"), "toggle reports collapsed").toBe("false");
    expect.soft(calls, "no scan on entering the Tool view or browsing Filesystem").toBe(0);

    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "Databases expanded from the header toggle").toBe(true);
    expect.soft(toolToggle()?.getAttribute("aria-expanded"), "toggle reports expanded").toBe("true");
    expect.soft(calls, "first expansion scans once").toBe(1);
    expect.soft(q('[data-testid="databases-machine"]')?.textContent, "Machine section rendered").toContain("Machine");

    await click(toolToggle()!);
    expect.soft(dbPanelShown(), "collapsed again").toBe(false);
    expect.soft(q('[data-testid="databases-source"]'), "scan results stay mounted while collapsed").not.toBeNull();
    expect.soft(calls, "collapsing does not rescan").toBe(1);

    await click(toolToggle()!);
    expect.soft(dbPanelShown(), "expanded again").toBe(true);
    expect.soft(q('[data-testid="databases-source"]'), "previous results kept").not.toBeNull();
    expect.soft(calls, "reopening does not rescan").toBe(1);

    await click(q('[data-testid="databases-refresh"]')!);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
    expect.soft(calls, "Refresh rescans").toBe(2);
  });

  it("unmounts on leaving the Tool view and remembers the open state per browser", async () => {
    let calls = 0;
    await mountShell(
      {
        "databases.list": () => {
          calls += 1;
          return listWith([]);
        },
      },
      { url: "/tools?side=local" },
    );
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await click(toolToggle()!);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "open state stored separately").toBe("1");
    expect.soft(localStorage.getItem("agent-deck.sidePanelOpen"), "workbench side panel storage untouched").toBeNull();

    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanel(), "Databases unmounted with the Tool view").toBeNull();
    expect.soft(q('[data-testid="databases"]'), "no Databases panel left in the workspace").toBeNull();

    // Re-entering the Tool view restores the remembered expanded state and scans afresh.
    await click(q('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "remembered open state restored").toBe(true);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
    expect.soft(calls, "fresh mount scans again").toBe(2);

    // Collapsing persists the closed state; the next visit stays collapsed without scanning.
    await click(toolToggle()!);
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "closed state remembered").toBeNull();
    await click(q('[data-testid="tool-view-back"]')!);
    await vi.waitFor(() => expect(q('[data-testid="titlebar"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tools-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await settle(100);
    expect.soft(dbPanelShown(), "collapsed on re-entry").toBe(false);
    expect.soft(dbPanel(), "not mounted when remembered collapsed").toBeNull();
    expect.soft(calls, "no scan when remembered collapsed").toBe(2);
  });

  it("resizes like the workbench Side panel and remembers the width separately", async () => {
    await mountShell({}, { url: "/tools?side=local" });
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    const resizer = q('[role="separator"][aria-orientation="vertical"]')!;
    expect.soft(resizer, "side panel resizer present").not.toBeNull();
    expect.soft(resizer.getAttribute("aria-valuenow"), "default width matches workbench").toBe("480");
    const workbenchLayout = { terminalHeight: localStorage.getItem("agent-deck.terminalHeight"), sidePanelOpen: localStorage.getItem("agent-deck.sidePanelOpen") };
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    await settle();
    expect.soft(resizer.getAttribute("aria-valuenow"), "ArrowLeft widens the right panel").toBe("512");
    expect.soft(dbPanel()?.style.getPropertyValue("--db-panel-w"), "panel width applied").toBe("512px");
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesWidth"), "width stored in its own key").toBe("512");
    expect.soft(localStorage.getItem("agent-deck.terminalHeight"), "workbench height untouched").toBe(workbenchLayout.terminalHeight);
    expect.soft(localStorage.getItem("agent-deck.sidePanelOpen"), "workbench side panel untouched").toBe(workbenchLayout.sidePanelOpen);

    page.unmount();
    history.replaceState(null, "", "/tools?side=local");
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(q('[role="separator"][aria-orientation="vertical"]')?.getAttribute("aria-valuenow"), "remembered width restored").toBe("512");
  });

  it("opens as a full-screen sheet below lg and closing returns to Filesystem", async () => {
    let calls = 0;
    await mountShell(
      {
        "databases.list": () => {
          calls += 1;
          return listWith([{ key: "host:redis:6379", kind: "redis", status: "reachable", host: "127.0.0.1", port: 6379, address: "127.0.0.1:6379" }]);
        },
      },
      { width: 800, url: "/tools?side=local" },
    );
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    const fs = () => q('[data-testid="tool-view-filesystem"]')!;
    expect.soft(fs().classList.contains("hidden"), "main area shows Filesystem below lg").toBe(false);
    expect.soft(dbPanel(), "Databases not mounted yet").toBeNull();

    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "full-screen Databases sheet shown").toBe(true);
    expect.soft(fs().classList.contains("hidden"), "Filesystem hidden behind the sheet").toBe(true);
    expect.soft(q('[data-testid="tool-view-databases-sheet-back"]'), "sheet back button").not.toBeNull();
    expect.soft(q('[data-testid="tool-view-databases-sheet-close"]'), "sheet close button").not.toBeNull();
    expect.soft(calls, "first expansion scans").toBe(1);

    await click(q('[data-testid="tool-view-databases-sheet-back"]')!);
    expect.soft(dbPanelShown(), "sheet closed").toBe(false);
    expect.soft(fs().classList.contains("hidden"), "back to Filesystem").toBe(false);
    expect.soft(q('[data-testid="databases-source"]'), "results stay mounted and hidden").not.toBeNull();
    expect.soft(calls, "closing the sheet does not rescan").toBe(1);

    await click(toolToggle()!);
    expect.soft(dbPanelShown(), "reopened from the header toggle").toBe(true);
    expect.soft(calls, "reopening does not rescan").toBe(1);
    await click(q('[data-testid="tool-view-databases-sheet-close"]')!);
    expect.soft(dbPanelShown(), "closed from the sheet close button").toBe(false);
    expect.soft(fs().classList.contains("hidden"), "Filesystem visible again").toBe(false);
  });

  it("narrow Databases open and close leave the remembered wide open state untouched", async () => {
    localStorage.setItem("agent-deck.toolDatabasesOpen", "1");
    await mountShell({}, { width: 800, url: "/tools?side=local" });
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "narrow sheet opened").toBe(true);
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "remembered open survives narrow open").toBe("1");

    await click(q('[data-testid="tool-view-databases-sheet-back"]')!);
    expect.soft(dbPanelShown(), "narrow sheet closed").toBe(false);
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "remembered open survives narrow close").toBe("1");
  });

  it("narrow Databases open and close leave the remembered closed state untouched", async () => {
    await mountShell({}, { width: 800, url: "/tools?side=local" });
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "starts remembered closed").toBeNull();
    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "narrow sheet opened").toBe(true);
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "narrow open does not write the desktop key").toBeNull();

    await click(q('[data-testid="tool-view-databases-sheet-close"]')!);
    expect.soft(dbPanelShown(), "narrow sheet closed").toBe(false);
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "narrow close keeps the remembered closed state").toBeNull();
  });

  it("narrow Terminal open does not alter the Databases remembered state and replaces the Databases sheet", async () => {
    localStorage.setItem("agent-deck.toolDatabasesOpen", "1");
    await mountShell(
      {
        "machine.terminal.list": { terminals: [{ id: "home-1", title: "HOME shell" }] },
        "machine.terminal.attach": { buffer: "", cols: 80, rows: 24 },
      },
      { width: 800, url: "/tools?side=local" },
    );
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="tool-view-terminal-toggle"]')!);
    await vi.waitFor(() => expect(q('[data-testid="home-terminal"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "Terminal open leaves Databases remembered state").toBe("1");

    // Opening the Databases sheet replaces the Terminal sheet without touching the remembered open key.
    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbPanelShown(), "Databases sheet replaces the Terminal sheet").toBe(true);
    expect.soft(q('[data-testid="tool-view-terminal-dock"]')?.classList.contains("hidden"), "Terminal sheet hidden").toBe(true);
    expect.soft(localStorage.getItem("agent-deck.toolDatabasesOpen"), "remembered Database state still intact").toBe("1");
  });

  it("a /tools/databases deep link expands the panel on wide screens and opens the sheet below lg", async () => {
    let calls = 0;
    await mountShell(
      {
        "databases.list": () => {
          calls += 1;
          return listWith([]);
        },
      },
      { url: "/tools/databases" },
    );
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname").toBe("/tools");
    expect.soft(dbPanelShown(), "deep link expands the panel").toBe(true);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
    expect.soft(q('[data-testid="databases-machine-empty"]'), "scan ran").not.toBeNull();

    page.unmount();
    calls = 0;
    screen.width = 800;
    history.replaceState(null, "", "/tools/databases");
    page = renderApp();
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(location.pathname, "canonical pathname on narrow").toBe("/tools");
    expect.soft(dbPanelShown(), "deep link opens the full-screen sheet below lg").toBe(true);
    expect.soft(q('[data-testid="tool-view-filesystem"]')?.classList.contains("hidden"), "Filesystem hidden behind the deep-linked sheet").toBe(true);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
  });

  it("follows the page-level Side selector: Hub requests stay local and Side requests carry that Side", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const localSide = { id: "local", label: "Linux", state: "ready", machine: { platform: "linux", home: "/home/u", roots: ["/home/u"] } };
    const wslSide = { id: "wsl:Ubuntu", label: "WSL: Ubuntu", state: "ready", machine: { platform: "linux", home: "/wsl-home", roots: ["/wsl-home"] } };
    const localSource = { key: "host:postgres:5432", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5432, address: "127.0.0.1:5432" };
    const sideSource = { key: "docker:side-pg", kind: "postgres", status: "reachable", host: "127.0.0.1", port: 5433, address: "127.0.0.1:5433" };
    const lists: { side?: string }[] = [];
    await mountShell(
      {
        "session.list": { sessions: [], projects: [] },
        "side.list": { sides: [localSide, wslSide] },
        "databases.list": (m: { side?: string }) => {
          lists.push(m);
          const side = m.side === "wsl:Ubuntu";
          return {
            machine: { status: "ok", platform: "linux", sources: [side ? sideSource : localSource] },
            projects: { status: "ok", sources: [] },
            tailscale: { enabled: true, hostname: "hub.example.ts.net" },
            endpoints: side ? [{ sourceKey: sideSource.key, state: { status: "allocated", port: 15432, host: "hub.example.ts.net", address: "hub.example.ts.net:15432", active: true } }] : [],
          };
        },
        "databases.connection": (m: { side?: string; sourceKey: string }) => ({
          descriptor: {
            sourceKey: m.sourceKey,
            kind: "postgres",
            host: "127.0.0.1",
            port: m.side === "wsl:Ubuntu" ? 5433 : 5432,
            user: "alice",
            database: "shop",
            endpoint: { host: "hub.example.ts.net", port: 15432, address: "hub.example.ts.net:15432" },
          },
        }),
        "databases.forget": (m: { sourceKey: string }) => ({ sourceKey: m.sourceKey, retiredPort: 15432 }),
      },
      { url: "/tools?side=local" },
    );
    await vi.waitFor(() => expect(q('[data-testid="machine-fs"]')).not.toBeNull(), { timeout: 3000 });
    await click(toolToggle()!);
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
    expect.soft(dbListCalls()[0], "Hub path sends no side field").not.toHaveProperty("side");
    expect.soft(q('[data-testid="databases-source"]')?.textContent, "Hub source shown").toContain("127.0.0.1:5432");
    expect.soft(lists.length, "scanned once").toBe(1);

    const select = q<HTMLSelectElement>('[data-testid="tool-view-side-select"]')!;
    select.value = "wsl:Ubuntu";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="tool-view-side"][data-side="wsl:Ubuntu"]')?.classList.contains("hidden")).toBe(false), { timeout: 3000 });
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')?.textContent).toContain("127.0.0.1:5433"), { timeout: 3000 });
    expect.soft(dbPanelShown(), "Databases panel stays open across Side switches").toBe(true);
    expect.soft(dbListCalls().some((m) => m.side === "wsl:Ubuntu"), "Side switch rescans that Side").toBe(true);
    expect.soft(page.el.querySelectorAll('[data-testid="databases"]').length, "single Databases panel follows the selector").toBe(1);
    expect.soft(q('[data-testid="databases"]')!.textContent, "Hub source hidden on Side").not.toContain("127.0.0.1:5432");

    await click(q('[data-testid="databases-copy-dsn"]')!);
    await vi.waitFor(() => expect(sent.some((m) => m.type === "databases.connection")).toBe(true), { timeout: 3000 });
    expect.soft(sent.filter((m) => m.type === "databases.connection").at(-1), "connection carries the selected Side").toMatchObject({ side: "wsl:Ubuntu", sourceKey: sideSource.key });
    await vi.waitFor(() => expect(q('[data-testid="databases-forget"]')).not.toBeNull(), { timeout: 3000 });
    await click(q('[data-testid="databases-forget"]')!);
    await vi.waitFor(() => expect(document.querySelector('[data-testid="databases-forget-confirm"]')).not.toBeNull(), { timeout: 3000 });
    await click(document.querySelector('[data-testid="databases-forget-confirm"]')!);
    await vi.waitFor(() => expect(sent.some((m) => m.type === "databases.forget")).toBe(true), { timeout: 3000 });
    expect.soft(sent.filter((m) => m.type === "databases.forget").at(-1), "forget carries the selected Side").toMatchObject({ side: "wsl:Ubuntu", sourceKey: sideSource.key });

    select.value = "local";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await vi.waitFor(() => expect(q('[data-testid="databases-source"]')?.textContent).toContain("127.0.0.1:5432"), { timeout: 3000 });
    expect.soft(dbListCalls().at(-1), "back to Hub sends no side field").not.toHaveProperty("side");
    expect.soft(dbListCalls().filter((m) => m.side === undefined).length, "Hub rescanned locally").toBeGreaterThan(1);
  });

  it("repeated project deep links rescan and scroll to the Project block again", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    let calls = 0;
    try {
      await mountShell(
        {
          "databases.list": () => {
            calls += 1;
            return listWith(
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
            );
          },
        },
        { url: "/tools?project=%2Fp%2Fshop" },
      );
      await vi.waitFor(() => expect(q('[data-testid="databases-project"]')).not.toBeNull(), { timeout: 3000 });
      await vi.waitFor(() => expect(scroll).toHaveBeenCalledTimes(1), { timeout: 3000 });
      expect.soft(calls, "first deep link scans once").toBe(1);

      window.history.pushState(null, "", "/tools?project=%2Fp%2Fshop");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await settle();
      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
      await vi.waitFor(() => expect(scroll).toHaveBeenCalledTimes(2), { timeout: 3000 });
      expect.soft(dbPanelShown(), "panel remains expanded").toBe(true);
      expect.soft(document.activeElement, "Project block focused again").toBe(q('[data-testid="databases-project"]'));
    } finally {
      scroll.mockRestore();
    }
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

  it("scans on mount and again after the panel is reopened", async () => {
    let calls = 0;
    const extra = {
      "databases.list": () => {
        calls += 1;
        return emptyList();
      },
    };
    await mount(extra);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 3000 });
    page.unmount();
    await mount(extra);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
  });

  it("shows readable empty, error and unsupported states without dead actions", async () => {
    await mount();
    await vi.waitFor(() => expect(q('[data-testid="databases-machine-empty"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-machine-empty"]')!.textContent).toContain("No database services found");
    expect(q('[data-testid="databases-machine-empty"]')!.textContent).toContain("Refresh");
    expect(q('[data-testid="databases-projects-empty"]')!.textContent).toContain("Refresh");
    expect(page.el.querySelector('[data-testid="databases"]')!.textContent).not.toMatch(/Open in DBX|Copy DSN|Forget/);
    page.unmount();

    resetFakeDaemon();
    await mount({ "databases.list": { machine: { status: "unsupported", platform: "darwin", sources: [] }, projects: { status: "ok", sources: [] } } });
    await vi.waitFor(() => expect(q('[data-testid="databases-unsupported"]')).not.toBeNull(), { timeout: 3000 });
    expect(q('[data-testid="databases-unsupported"]')!.textContent).toContain("macOS");
    page.unmount();

    resetFakeDaemon();
    await mount({ "databases.list": { machine: { status: "error", error: "cannot read listening sockets", sources: [] }, projects: { status: "ok", sources: [] } } });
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
        await vi.waitFor(() => expect(q('[data-testid="databases-source"]')).not.toBeNull(), { timeout: 3000 });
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
      await vi.waitFor(() => expect(q('[data-testid="databases-copy-dsn"]')).not.toBeNull(), { timeout: 3000 });
      await click(q('[data-testid="databases-copy-dsn"]')!);
      await vi.waitFor(() => expect(q('[data-testid="databases-action-error"]')).not.toBeNull(), { timeout: 3000 });
      expect(q('[data-testid="databases-action-error"]')?.textContent).toContain("exhausted");
    });

    it("disables Copy DSN and explains port exhaustion before clicking", async () => {
      await mount({
        "databases.list": endpointList({ status: "unavailable", reason: "port_exhausted", message: "Data endpoint port range 15432–16383 is exhausted" }),
      });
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

  it("focuses and scrolls to the target Project block when opened from a Project deep link", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await mount(
      {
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
      },
      { projectTarget: { cwd: "/p/shop", seq: 1 } },
    );
    await vi.waitFor(() => expect(q('[data-testid="databases-project"]')).not.toBeNull(), { timeout: 3000 });
    const project = q('[data-testid="databases-project"]')!;
    expect(project.dataset.projectCwd).toBe("/p/shop");
    await vi.waitFor(() => expect(scroll).toHaveBeenCalled(), { timeout: 3000 });
    expect(document.activeElement).toBe(project);
    scroll.mockRestore();
  });
});
