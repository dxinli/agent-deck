// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LAST_WORKSPACE_KEY,
  TOOL_PATH,
  fallbackWorkspaceUrl,
  isLegacyDatabasesHash,
  isLegacyMachineHash,
  isToolPath,
  isWorkspaceUrl,
  legacyRegionFromPath,
  legacyToolRedirect,
  loadLastWorkspaceUrl,
  parseToolQuery,
  routeFromPath,
  saveLastWorkspaceUrl,
  toolHistoryState,
  toolSourceOf,
  toolTrigger,
  toolUrl,
  unknownToolFallbackUrl,
  workspaceUrl,
} from "./tool-routes.ts";

afterEach(() => vi.unstubAllGlobals());

const store = () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  } as Storage;
  vi.stubGlobal("localStorage", storage);
  return map;
};

describe("Tool view pathname routes", () => {
  it("maps the canonical /tools path, its trailing slash and query/hash, and everything else to workspace", () => {
    expect(TOOL_PATH).toBe("/tools");
    for (const path of ["/tools", "/tools/", "/tools?side=local&path=%2Fx", "/tools/#a"]) {
      expect(routeFromPath(path), path).toEqual({ kind: "tool" });
      expect(isToolPath(path), path).toBe(true);
      expect(legacyRegionFromPath(path), path).toBeUndefined();
    }
    for (const path of ["/", "/index.html", "/visualize", "/addon", "/artifact"]) {
      expect(routeFromPath(path), path).toEqual({ kind: "workspace" });
      expect(isToolPath(path), path).toBe(false);
    }
  });

  it("maps the old single-tool paths to legacy redirects with their region", () => {
    for (const [path, region] of [
      ["/tools/filesystem", "filesystem"],
      ["/tools/home-terminal", "terminal"],
      ["/tools/databases", "databases"],
      ["/tools/home-terminal/", "terminal"],
    ] as const) {
      expect(legacyRegionFromPath(path), path).toBe(region);
      expect(routeFromPath(path), path).toEqual({ kind: "legacy-tool", region });
      expect(isToolPath(path), path).toBe(true);
    }
    const fs = legacyToolRedirect("/tools/filesystem", "?side=wsl%3AUbuntu&path=%2Fhome%2Fu%2Fa.ts");
    expect(fs).toEqual({ region: "filesystem", url: "/tools?side=wsl%3AUbuntu&path=%2Fhome%2Fu%2Fa.ts", query: { side: "wsl:Ubuntu", path: "/home/u/a.ts" } });
    const term = legacyToolRedirect("/tools/home-terminal", "?side=local");
    expect(term).toEqual({ region: "terminal", url: "/tools?side=local", query: { side: "local" } });
    const dbs = legacyToolRedirect("/tools/databases", "?project=%2Fp%2Fshop");
    expect(dbs).toEqual({ region: "databases", url: "/tools?project=%2Fp%2Fshop", query: { project: "/p/shop" } });
    expect(legacyToolRedirect("/tools", "?side=local")).toBeUndefined();
    expect(legacyToolRedirect("/tools/unknown", "?side=local")).toBeUndefined();
  });

  it("unknown /tools/* paths are their own route so the app falls back to workspace", () => {
    for (const path of ["/tools/unknown", "/tools/databases/extra", "/tools/Databases", "/tools/filesystem/extra"]) {
      expect(isToolPath(path), path).toBe(true);
      expect(legacyRegionFromPath(path), path).toBeUndefined();
      expect(routeFromPath(path), path).toEqual({ kind: "unknown-tool" });
    }
  });

  it("builds canonical /tools URLs with optional query params", () => {
    expect(toolUrl()).toBe("/tools");
    expect(toolUrl({})).toBe("/tools");
    expect(toolUrl({ side: "wsl:Ubuntu", path: "/home/u/a.ts" })).toBe("/tools?side=wsl%3AUbuntu&path=%2Fhome%2Fu%2Fa.ts");
    expect(toolUrl({ project: "/p/shop" })).toBe("/tools?project=%2Fp%2Fshop");
    expect(toolUrl({ side: undefined, path: "", project: undefined })).toBe("/tools");
  });

  it("parses the Side, path and project query parameters, ignoring empty or unknown keys", () => {
    expect(parseToolQuery("")).toEqual({});
    expect(parseToolQuery("?side=wsl%3AUbuntu&path=%2Fhome%2Fu%2Fa%20b.ts")).toEqual({ side: "wsl:Ubuntu", path: "/home/u/a b.ts" });
    expect(parseToolQuery("?path=%2Fx%2Fa.ts&side=local")).toEqual({ side: "local", path: "/x/a.ts" });
    expect(parseToolQuery("?project=%2Fp%2Fshop")).toEqual({ project: "/p/shop" });
    expect(parseToolQuery("?projectCwd=%2Fp%2Fshop")).toEqual({ project: "/p/shop" });
    expect(parseToolQuery("?side=%20&path=&project=%20&x=1")).toEqual({});
    const url = toolUrl({ side: "local", path: "/home/u/a b.ts", project: "/p/shop" });
    expect(parseToolQuery(url.slice(url.indexOf("?")))).toEqual({ side: "local", path: "/home/u/a b.ts", project: "/p/shop" });
  });

  it("derives a one-shot region trigger with the project target for legacy paths and project deep links", () => {
    expect(toolTrigger("terminal", { side: "local" }, 1)).toEqual({ region: "terminal", seq: 1 });
    expect(toolTrigger("databases", { project: "/p/shop" }, 2)).toEqual({ region: "databases", project: "/p/shop", seq: 2 });
    expect(toolTrigger(undefined, { project: "/p/shop" }, 3)).toEqual({ region: "databases", project: "/p/shop", seq: 3 });
    expect(toolTrigger("filesystem", { path: "/x/a.ts" }, 4)).toEqual({ region: "filesystem", seq: 4 });
    expect(toolTrigger(undefined, { side: "local" }, 5)).toBeUndefined();
    expect(toolTrigger(undefined, {}, 6)).toBeUndefined();
  });
});

describe("Tool view history source", () => {
  it("records and reads the workspace URL of the history entry, including its session hash", () => {
    const state = toolHistoryState("/#11111111-2222-3333-4444-555555555555");
    expect(toolSourceOf(state)).toBe("/#11111111-2222-3333-4444-555555555555");
    expect(toolSourceOf(toolHistoryState("/?x=1#new"))).toBe("/?x=1#new");
    expect(toolSourceOf(null)).toBeUndefined();
    expect(toolSourceOf(undefined)).toBeUndefined();
    expect(toolSourceOf("x")).toBeUndefined();
    expect(toolSourceOf({ agentDeckToolSource: 3 })).toBeUndefined();
    // A Tool view path is never a workspace source.
    expect(toolSourceOf(toolHistoryState("/tools"))).toBeUndefined();
    expect(toolSourceOf(toolHistoryState("/tools/databases"))).toBeUndefined();
    expect(toolSourceOf(toolHistoryState("https://example.com/#a"))).toBeUndefined();
  });

  it("fallback workspace URLs keep a stored workspace URL and otherwise use the empty workspace", () => {
    expect(fallbackWorkspaceUrl(undefined)).toBe("/");
    expect(fallbackWorkspaceUrl("/#session")).toBe("/#session");
    expect(fallbackWorkspaceUrl("/")).toBe("/");
    for (const bad of ["", "https://example.com/", "/tools", "/tools/databases", "/tools/nope", "//evil"]) expect(fallbackWorkspaceUrl(bad), bad).toBe("/");
    expect(isWorkspaceUrl("/#a")).toBe(true);
    expect(isWorkspaceUrl("/tools")).toBe(false);
    expect(isWorkspaceUrl("/tools/databases")).toBe(false);
    expect(isWorkspaceUrl("relative")).toBe(false);
    expect(workspaceUrl({ pathname: "/", search: "?a=1", hash: "#s" })).toBe("/?a=1#s");
  });

  it("unknown /tools/* keeps an explicit session hash, else uses the stored workspace URL or the empty workspace", () => {
    expect(unknownToolFallbackUrl({ search: "", hash: "" }, "/#stored")).toBe("/#stored");
    expect(unknownToolFallbackUrl({ search: "", hash: "" }, undefined)).toBe("/");
    expect(unknownToolFallbackUrl({ search: "", hash: "#linked" }, "/#stored")).toBe("/#linked");
    expect(unknownToolFallbackUrl({ search: "?q=1", hash: "#linked" }, undefined)).toBe("/?q=1#linked");
    expect(unknownToolFallbackUrl({ search: "", hash: "" }, "/tools/nope")).toBe("/");
  });

  it("stores only workspace URLs as the last workspace fallback", () => {
    const map = store();
    saveLastWorkspaceUrl("/#11111111-2222-3333-4444-555555555555");
    expect(map.get(LAST_WORKSPACE_KEY)).toBe("/#11111111-2222-3333-4444-555555555555");
    expect(loadLastWorkspaceUrl()).toBe("/#11111111-2222-3333-4444-555555555555");
    saveLastWorkspaceUrl("/tools");
    expect(map.get(LAST_WORKSPACE_KEY)).toBe("/#11111111-2222-3333-4444-555555555555");
    map.set(LAST_WORKSPACE_KEY, "/tools/filesystem");
    expect(loadLastWorkspaceUrl()).toBeUndefined();
  });

  it("tolerates blocked storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {},
    });
    expect(loadLastWorkspaceUrl()).toBeUndefined();
    expect(() => saveLastWorkspaceUrl("/#a")).not.toThrow();
  });
});

describe("legacy machine page and standalone file hashes", () => {
  it("recognizes the removed Filesystem / HOME Terminal / file:@<side> hashes for cleanup", () => {
    for (const hash of [
      "#filesystem%3A%40local",
      "#filesystem:@local",
      "#home-terminal%3A%40wsl%253AUbuntu",
      "#" + encodeURIComponent("file:@local:/home/u/a.ts"),
      "#file:@wsl%3AUbuntu:/x/a b.ts",
    ]) {
      expect(isLegacyMachineHash(hash), hash).toBe(true);
    }
    for (const hash of ["", "#", "#new", "#databases", "#open-file=%2Fx", "#file%3A0f8e7d6c-1234-4abc-8def-0123456789ab%3A%2Fp%2Fa.ts", "#files", "#file:@", "#filesystem:@", "#home-terminal:"]) {
      expect(isLegacyMachineHash(hash), hash).toBe(false);
    }
  });
});

describe("legacy Databases hash", () => {
  it("recognizes the removed standalone Databases hash for cleanup, and leaves other hashes alone", () => {
    for (const hash of ["#databases", "#databases", `#${encodeURIComponent("databases")}`]) expect(isLegacyDatabasesHash(hash), hash).toBe(true);
    for (const hash of ["", "#", "#new", "#filesystem%3A%40local", "#databases2", "#%E0%A4%A"]) expect(isLegacyDatabasesHash(hash), hash).toBe(false);
  });
});
