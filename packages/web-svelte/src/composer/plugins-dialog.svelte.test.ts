// @module-tag user-visible
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AvailablePlugin, ConfigScope, InstalledPlugin, MarketplaceInfo, McpScopeOption, PluginUpdateResult } from "@agent-deck/protocol";
import type { Request } from "@web/client.ts";
import { createRoot, type Root } from "@/lib/test-root.svelte.ts";
import { all, click, q, settle } from "./dialog-test-utils.ts";
import PluginsDialog from "./plugins-dialog.svelte";

type State = {
  installed: InstalledPlugin[];
  available: AvailablePlugin[];
  marketplaces: MarketplaceInfo[];
  fixedScope?: ConfigScope;
  sourceInstall?: true;
  marketplacesSupported?: boolean;
  scopes?: McpScopeOption[];
  scopeNotes?: Partial<Record<ConfigScope, string>>;
  updateResult?: PluginUpdateResult;
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
});

const plugin = (over: Partial<InstalledPlugin> = {}): InstalledPlugin => ({ id: "sample@debug", version: "1.0.0", scope: "user", enabled: true, updatable: true, toggleable: true, ...over });

async function open(state: State) {
  const calls: Request[] = [];
  const request = vi.fn(async (msg: Request) => {
    calls.push(msg);
    if (msg.type === "mcp.list") return { servers: [] };
    if (msg.type === "plugins.list")
      return {
        installed: state.installed,
        available: state.available,
        marketplaces: state.marketplaces,
        ...(state.fixedScope && { fixedScope: state.fixedScope }),
        ...(state.sourceInstall && { sourceInstall: true }),
        ...(state.marketplacesSupported !== undefined && { marketplacesSupported: state.marketplacesSupported }),
        ...(state.scopes && { scopes: state.scopes }),
        ...(state.scopeNotes && { scopeNotes: state.scopeNotes }),
      };
    if (msg.type === "plugins.setEnabled") {
      state.installed = state.installed.map((p) => (p.id === msg.pluginId ? { ...p, enabled: msg.enabled } : p));
      return { reload: { reloaded: 0, failed: [], errorCount: 0 } };
    }
    if (msg.type === "plugins.install") {
      const a = state.available.find((p) => p.pluginId === msg.pluginId);
      if (a) {
        state.available = state.available.filter((p) => p.pluginId !== msg.pluginId);
        state.installed = [...state.installed, plugin({ id: a.pluginId, enabled: true, updatable: false })];
      } else if (state.sourceInstall && typeof msg.pluginId === "string") {
        state.installed = [
          ...state.installed,
          plugin({
            id: msg.pluginId,
            scope: msg.scope,
            enabled: true,
            updatable: /^(npm:|git:|https?:|ssh:)/.test(msg.pluginId),
            toggleable: state.marketplacesSupported !== false,
          }),
        ];
      }
      return { reload: { reloaded: 0, failed: [], errorCount: 0 } };
    }
    if (msg.type === "plugins.uninstall") {
      state.installed = state.installed.filter((p) => p.id !== msg.pluginId);
      return { reload: { reloaded: 0, failed: [], errorCount: 0 } };
    }
    if (msg.type === "plugins.update") return state.updateResult ?? { outcome: "ok" };
    return {};
  });
  root.render(PluginsDialog, { open: true, cwd: "/p", changed: 0, request: request as unknown as <T>(msg: Request) => Promise<T>, onClose: vi.fn() });
  await settle();
  return { calls };
}

const buttonWithText = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
const buttonContaining = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(text));

it("a fixed-scope CLI replaces the install scope picker with a user-level note and installs/uninstalls at that scope", async () => {
  const state: State = {
    installed: [],
    available: [{ pluginId: "sample@debug", name: "sample", description: "Sample plugin", marketplaceName: "debug", official: false, installCount: 0 }],
    marketplaces: [],
    fixedScope: "user",
  };
  const { calls } = await open(state);
  await click(buttonWithText("Install"));
  expect(q("plugin-scopes")).toBeNull();
  expect(q("plugin-fixed-scope")?.textContent).toContain("user account");
  expect(q("plugin-fixed-scope")?.textContent).toContain("every project");
  expect(buttonContaining("Install for this project")).toBeUndefined();
  expect(buttonContaining("Install locally")).toBeUndefined();
  await click(buttonContaining("Install for you"));
  expect(calls.filter((c) => c.type === "plugins.install")).toEqual([{ type: "plugins.install", cwd: "/p", pluginId: "sample@debug", scope: "user" }]);
  expect(q("plugin-installed")?.textContent).toContain("sample@debug");
  const uninstall = document.querySelector<HTMLButtonElement>('button[aria-label="Uninstall sample@debug"]');
  expect(uninstall).not.toBeNull();
  await click(uninstall);
  expect(calls.filter((c) => c.type === "plugins.uninstall")).toEqual([{ type: "plugins.uninstall", cwd: "/p", pluginId: "sample@debug", scope: "user" }]);
  expect(q("plugin-installed")).toBeNull();
});

it("without a fixed scope the install picker still offers all three scopes", async () => {
  const state: State = {
    installed: [],
    available: [{ pluginId: "sample@debug", name: "sample", marketplaceName: "debug", official: false, installCount: 0 }],
    marketplaces: [],
  };
  const { calls } = await open(state);
  await click(buttonWithText("Install"));
  expect(q("plugin-scopes")).not.toBeNull();
  expect(q("plugin-fixed-scope")).toBeNull();
  expect(buttonContaining("Install for you")).toBeTruthy();
  expect(buttonContaining("Install for this project")).toBeTruthy();
  expect(buttonContaining("Install locally")).toBeTruthy();
  await click(buttonContaining("Install for this project"));
  expect(calls.filter((c) => c.type === "plugins.install")).toEqual([{ type: "plugins.install", cwd: "/p", pluginId: "sample@debug", scope: "project" }]);
});

it("toggles a toggleable plugin, keeps a non-toggleable switch hidden with its reason, and updates through its marketplace", async () => {
  const state: State = {
    installed: [plugin(), plugin({ id: "locked@debug", enabled: false, toggleable: false, updatable: false })],
    available: [],
    marketplaces: [],
    fixedScope: "user",
    updateResult: { outcome: "ok", marketplace: "debug" },
  };
  const { calls } = await open(state);
  const rows = all("plugin-installed");
  expect(rows).toHaveLength(2);
  const sw = rows[0]!.querySelector<HTMLButtonElement>('[data-testid="plugin-switch"]');
  expect(sw?.getAttribute("aria-checked")).toBe("true");
  expect(rows[0]!.querySelector('[data-testid="plugin-toggle-unavailable"]')).toBeNull();
  await click(sw);
  expect(calls.filter((c) => c.type === "plugins.setEnabled")).toEqual([{ type: "plugins.setEnabled", cwd: "/p", pluginId: "sample@debug", enabled: false }]);
  expect(all("plugin-installed")[0]!.querySelector('[data-testid="plugin-switch"]')?.getAttribute("aria-checked")).toBe("false");

  const locked = all("plugin-installed")[1]!;
  expect(locked.querySelector('[data-testid="plugin-switch"]')).toBeNull();
  expect(locked.querySelector('[data-testid="plugin-toggle-unavailable"]')?.textContent?.trim()).toBe("Off");
  expect(locked.querySelector('[data-testid="plugin-toggle-unavailable"]')?.getAttribute("title")).toBe("This CLI manages plugin enablement; use its TUI or config.toml.");

  const updateButtons = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Update plugin"]')];
  expect(updateButtons).toHaveLength(1);
  const listsBefore = calls.filter((c) => c.type === "plugins.list").length;
  await click(updateButtons[0]);
  expect(calls.filter((c) => c.type === "plugins.update")).toEqual([{ type: "plugins.update", cwd: "/p", pluginId: "sample@debug", scope: "user" }]);
  expect(q("banner-success")?.textContent).toContain("sample");
  expect(q("banner-success")?.textContent).toContain("debug");
  expect(calls.filter((c) => c.type === "plugins.list").length).toBeGreaterThan(listsBefore);
});

it("shows the update failure dialog when the marketplace upgrade fails", async () => {
  const state: State = {
    installed: [plugin()],
    available: [],
    marketplaces: [],
    fixedScope: "user",
    updateResult: { outcome: "failed", kind: "network", message: "Could not resolve host: example.com" },
  };
  await open(state);
  const update = document.querySelector<HTMLButtonElement>('button[aria-label="Update plugin"]');
  expect(update).not.toBeNull();
  await click(update);
  const dialog = q("plugins-update-failure");
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain("Could not update sample");
  expect(dialog?.textContent).toContain("The marketplace is unreachable.");
});

it("hides marketplaces and marketplace-only controls for a CLI without them, showing package metadata, source install, update and uninstall without an enable switch", async () => {
  const state: State = {
    installed: [
      plugin({ id: "npm:@example/pi-tools@1.2.3", name: "pi-tools", version: "1.2.3", description: "Tools for Pi", toggleable: false, updatable: true }),
      plugin({ id: "./broken-pkg", scope: "project", version: undefined, description: undefined, toggleable: false, updatable: false }),
    ],
    available: [],
    marketplaces: [],
    sourceInstall: true,
    marketplacesSupported: false,
    scopes: [
      { value: "user", description: "All projects, in Pi's agent settings.json" },
      { value: "project", description: "This project only, in .pi/settings.json" },
    ],
    scopeNotes: { project: "Pi ignores this project's packages and package settings until you trust the project in Pi." },
  };
  const { calls } = await open(state);
  expect(q("plugins-tab-plugins")).not.toBeNull();
  expect(q("plugins-tab-marketplaces")).toBeNull();
  expect(q("plugins-search")).toBeNull();
  expect(q("marketplace-source")).toBeNull();
  expect(q("plugins-install-source")).not.toBeNull();

  const rows = all("plugin-installed");
  expect(rows).toHaveLength(2);
  expect(rows[0]!.textContent).toContain("pi-tools");
  expect(rows[0]!.textContent).toContain("1.2.3");
  expect(rows[0]!.textContent).toContain("Tools for Pi");
  expect(rows[0]!.textContent).toContain("npm:@example/pi-tools@1.2.3");
  expect(rows[0]!.querySelector('[data-testid="plugin-switch"]')).toBeNull();
  expect(rows[0]!.querySelector('[data-testid="plugin-toggle-unavailable"]')?.textContent?.trim()).toBe("On");
  expect(rows[1]!.textContent).toContain("./broken-pkg");
  expect(rows[1]!.querySelector('[data-testid="plugin-switch"]')).toBeNull();
  // Project-scoped installed packages carry the backend's project-trust note.
  expect(rows[1]!.querySelector('[data-testid="plugin-project-note"]')?.textContent).toContain("trust the project");
  expect(rows[0]!.querySelector('[data-testid="plugin-project-note"]')).toBeNull();
  // The source-install scope picker is driven by the backend scopes (user and project, default user).
  const select = q("plugins-package-scope") as HTMLSelectElement;
  expect([...select.options].map((o) => o.value)).toEqual(["user", "project"]);
  expect(select.value).toBe("user");
  expect(q("plugins-scope-note")).toBeNull();

  const listsBefore = calls.filter((c) => c.type === "plugins.list").length;
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="Update plugin"]'));
  expect(calls.filter((c) => c.type === "plugins.update")).toEqual([{ type: "plugins.update", cwd: "/p", pluginId: "npm:@example/pi-tools@1.2.3", scope: "user" }]);
  expect(calls.filter((c) => c.type === "plugins.list").length).toBeGreaterThan(listsBefore);

  await click(document.querySelector<HTMLButtonElement>('button[aria-label="Uninstall npm:@example/pi-tools@1.2.3"]'));
  expect(calls.filter((c) => c.type === "plugins.uninstall")).toEqual([{ type: "plugins.uninstall", cwd: "/p", pluginId: "npm:@example/pi-tools@1.2.3", scope: "user" }]);
  expect(all("plugin-installed").some((row) => row.textContent?.includes("npm:@example/pi-tools@1.2.3"))).toBe(false);

  const input = q("plugins-package-source") as HTMLInputElement;
  input.value = "git:github.com/example/tools";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  select.value = "project";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(q("plugins-scope-note")?.textContent).toContain("trust the project");
  await click(q("plugins-package-install"));
  await settle();
  expect(calls.filter((c) => c.type === "plugins.install")).toEqual([{ type: "plugins.install", cwd: "/p", pluginId: "git:github.com/example/tools", scope: "project" }]);
  expect(all("plugin-installed").some((row) => row.textContent?.includes("git:github.com/example/tools"))).toBe(true);
});

it("keeps the Marketplaces tab and search for CLIs that have marketplaces", async () => {
  const state: State = { installed: [plugin()], available: [], marketplaces: [] };
  await open(state);
  expect(q("plugins-tab-marketplaces")).not.toBeNull();
  expect(q("plugins-search")).not.toBeNull();
  await click(q("plugins-tab-marketplaces"));
  expect(q("marketplace-source")).not.toBeNull();
});

it("a source-install CLI shows the package source form and installs with the chosen scope", async () => {
  const state: State = { installed: [], available: [], marketplaces: [], sourceInstall: true };
  const { calls } = await open(state);
  expect(q("plugins-install-source")).not.toBeNull();
  const input = q("plugins-package-source") as HTMLInputElement;
  input.value = "npm:@example/pi-tools@1.0.0";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const select = q("plugins-package-scope") as HTMLSelectElement;
  select.value = "project";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  await click(q("plugins-package-install"));
  await settle();
  expect(calls.filter((c) => c.type === "plugins.install")).toEqual([{ type: "plugins.install", cwd: "/p", pluginId: "npm:@example/pi-tools@1.0.0", scope: "project" }]);
});
