// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { AvailablePlugin, McpScopeOption } from "@agent-deck/protocol";
import { chipOf, failureDialog, filterAvailable, formatInstalls, marketplaceLink, marketplaceText, nextReloadFailed, pluginLabel, pluginScopeNote, pluginScopeOptions, showsMarketplaces, updateNotice } from "./plugins.ts";

const avail = (name: string, installCount: number, extra: Partial<AvailablePlugin> = {}): AvailablePlugin => ({ pluginId: `${name}@m`, name, marketplaceName: "m", official: false, installCount, ...extra });

describe("plugins", () => {
  it("a config.changed that reloaded replaces the failed sessions: a successful reload clears the banner, no reload keeps it", () => {
    const failed = new Set(["s1", "s2"]);
    expect([...nextReloadFailed(failed, ["s2", "s3"])].sort()).toEqual(["s2", "s3"]);
    expect([...nextReloadFailed(failed, [])]).toEqual([]);
    expect(nextReloadFailed(failed, undefined)).toBe(failed);
  });

  it("keeps marketplaces for older/Claude/Codex results and hides them for a no-marketplace CLI, preferring a package name over its source id", () => {
    expect(showsMarketplaces(undefined)).toBe(true);
    expect(showsMarketplaces({})).toBe(true);
    expect(showsMarketplaces({ marketplacesSupported: true })).toBe(true);
    expect(showsMarketplaces({ marketplacesSupported: false })).toBe(false);
    expect(pluginLabel({ id: "sample@debug" })).toBe("sample@debug");
    expect(pluginLabel({ id: "npm:@example/pi-tools@1.2.3", name: "pi-tools" })).toBe("pi-tools");
  });

  it("derives plugin source scopes and project notes from backend metadata, keeping the default user/project scopes and no note when absent", () => {
    expect(pluginScopeOptions()).toEqual([
      { scope: "user", label: "Install for you" },
      { scope: "project", label: "Install for this project" },
    ]);
    const scopes: McpScopeOption[] = [
      { value: "user", description: "All projects, in Pi's agent settings.json" },
      { value: "project", description: "This project only, in .pi/settings.json" },
    ];
    expect(pluginScopeOptions(scopes)).toEqual([
      { scope: "user", label: "Install for you", description: "All projects, in Pi's agent settings.json" },
      { scope: "project", label: "Install for this project", description: "This project only, in .pi/settings.json" },
    ]);
    expect(pluginScopeOptions([{ value: "project", label: "Project only" }]).map((s) => [s.scope, s.label])).toEqual([["project", "Project only"]]);
    // Unknown metadata values are ignored; an empty result falls back to the default scopes.
    expect(pluginScopeOptions([{ value: "bogus" as never }]).map((s) => s.scope)).toEqual(["user", "project"]);
    expect(pluginScopeNote("project", { project: "Pi ignores project packages until trusted." })).toBe("Pi ignores project packages until trusted.");
    expect(pluginScopeNote("user", { project: "Pi ignores project packages until trusted." })).toBeUndefined();
    expect(pluginScopeNote("project")).toBeUndefined();
  });

  it("formats install counts like the extension", () => {
    expect([formatInstalls(999), formatInstalls(1000), formatInstalls(1234), formatInstalls(3_000_000), formatInstalls(2_450_000)]).toEqual(["999", "1k", "1.2k", "3m", "2.5m"]);
  });

  it("searches name, description and marketplace, most installed first", () => {
    const list = [avail("a", 1), avail("b", 50, { description: "Git helper" }), avail("c", 7, { marketplaceName: "gitstuff" })];
    expect(filterAvailable(list, "").map((p) => p.name)).toEqual(["b", "c", "a"]);
    expect(filterAvailable(list, " GIT ").map((p) => p.name)).toEqual(["b", "c"]);
  });

  it("shows marketplace sources and links", () => {
    expect(marketplaceText({ name: "x", source: "github", repo: "o/r", official: false })).toBe("GitHub: o/r");
    expect(marketplaceText({ name: "x", source: "directory", path: "/m", official: false })).toBe("Directory: /m");
    expect(marketplaceText({ name: "x", source: "npm", package: "p", official: false })).toBe("npm: p");
    expect(marketplaceLink({ name: "x", source: "github", repo: "o/r", official: false })).toBe("https://github.com/o/r");
    expect(marketplaceLink({ name: "x", source: "git", url: "git@github.com:o/r.git", official: false })).toBeUndefined();
    expect(marketplaceLink({ name: "x", source: "directory", path: "/m", official: false })).toBeUndefined();
  });

  it("matches MCP chips by name or plugin:<plugin>:<server>", () => {
    const servers = [{ name: "plugin:tools:db", status: "failed", error: "boom" }, { name: "web", status: "connected" }];
    expect(chipOf("tools@m", "db", servers)).toEqual({ status: "failed", title: "db: failed - boom" });
    expect(chipOf("tools@m", "web", servers)).toEqual({ status: "connected", title: "web: connected" });
    expect(chipOf("tools@m", "gone", servers)).toEqual({ status: "unknown", title: "gone: not loaded" });
  });

  it("words the update notices and failure dialogs", () => {
    expect(updateNotice("p@m", "p is already at the latest version (1.0.0).")).toBe("p is up to date.");
    expect(updateNotice("p@m", "Skipped — q needs 1.0")).toBe("p kept its version: another plugin depends on it.");
    expect(updateNotice("p@m", "p is at 1.0 — version shown may be stale.")).toBe("p looks up to date, but the marketplace could not be reached to confirm.");
    expect(failureDialog("not_found", "p@market")).toMatchObject({ title: "market (local copy) has no p", actions: [{ label: "Update marketplace and retry" }] });
    expect(failureDialog("policy", "p@m")).toMatchObject({ title: "Updating p is not allowed", actions: [], close: "OK" });
    expect(failureDialog("network", "p@m").actions.map((a) => a.label)).toEqual(["Try again", "Copy error"]);
    expect(failureDialog("disabled", "p@m")).toMatchObject({ title: "p is disabled", actions: [{ label: "Enable and update" }] });
  });
});
