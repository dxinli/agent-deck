// @module-tag user-visible
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LAST_WORKSPACE_KEY,
  TOOL_VIEWS,
  fallbackWorkspaceUrl,
  isLegacyDatabasesHash,
  isLegacyMachineHash,
  isToolPath,
  isWorkspaceUrl,
  loadLastWorkspaceUrl,
  parseToolQuery,
  routeFromPath,
  saveLastWorkspaceUrl,
  toolFromPath,
  toolHistoryState,
  toolPath,
  toolSourceOf,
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
  it("maps the three Tool view paths and their trailing slash; everything else is workspace", () => {
    expect(TOOL_VIEWS).toEqual(["filesystem", "home-terminal", "databases"]);
    expect(toolPath("filesystem")).toBe("/tools/filesystem");
    expect(toolPath("home-terminal")).toBe("/tools/home-terminal");
    expect(toolPath("databases")).toBe("/tools/databases");
    for (const tool of TOOL_VIEWS) {
      expect(toolFromPath(toolPath(tool)), tool).toBe(tool);
      expect(toolFromPath(`${toolPath(tool)}/`), tool).toBe(tool);
      expect(routeFromPath(toolPath(tool))).toEqual({ kind: "tool", tool });
    }
    expect(routeFromPath("/")).toEqual({ kind: "workspace" });
    expect(routeFromPath("/index.html")).toEqual({ kind: "workspace" });
    expect(routeFromPath("/visualize")).toEqual({ kind: "workspace" });
    expect(routeFromPath("/addon")).toEqual({ kind: "workspace" });
    expect(routeFromPath("/artifact")).toEqual({ kind: "workspace" });
    expect(toolFromPath("/")).toBeUndefined();
    expect(isToolPath("/")).toBe(false);
    expect(isToolPath("/visualize")).toBe(false);
    // A full Tool view URL with query/hash also resolves to its route.
    for (const tool of TOOL_VIEWS) {
      expect(toolFromPath(`${toolPath(tool)}?side=local&path=%2Fx#a`), tool).toBe(tool);
      expect(routeFromPath(`${toolPath(tool)}/?side=local`), tool).toEqual({ kind: "tool", tool });
      expect(isToolPath(`${toolPath(tool)}?side=local`), tool).toBe(true);
    }
  });

  it("unknown /tools/* paths are their own route so the app falls back to workspace", () => {
    for (const path of ["/tools", "/tools/", "/tools/unknown", "/tools/databases/extra", "/tools/Databases"]) {
      expect(isToolPath(path), path).toBe(true);
      expect(toolFromPath(path), path).toBeUndefined();
      expect(routeFromPath(path), path).toEqual({ kind: "unknown-tool" });
    }
  });

  it("builds Tool view URLs with optional query params for later pages", () => {
    expect(toolUrl("databases")).toBe("/tools/databases");
    expect(toolUrl("filesystem", { side: "wsl:Ubuntu", path: "/home/u/a.ts" })).toBe("/tools/filesystem?side=wsl%3AUbuntu&path=%2Fhome%2Fu%2Fa.ts");
    expect(toolUrl("filesystem", { side: undefined, path: "" })).toBe("/tools/filesystem");
  });

  it("parses the Side and path query parameters of a Tool view URL, ignoring empty or unknown keys", () => {
    expect(parseToolQuery("")).toEqual({});
    expect(parseToolQuery("?side=wsl%3AUbuntu&path=%2Fhome%2Fu%2Fa%20b.ts")).toEqual({ side: "wsl:Ubuntu", path: "/home/u/a b.ts" });
    expect(parseToolQuery("?path=%2Fx%2Fa.ts&side=local")).toEqual({ side: "local", path: "/x/a.ts" });
    expect(parseToolQuery("?side=&path=&x=1")).toEqual({});
    const url = toolUrl("filesystem", { side: "local", path: "/home/u/a b.ts" });
    expect(parseToolQuery(url.slice(url.indexOf("?")))).toEqual({ side: "local", path: "/home/u/a b.ts" });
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
    expect(toolSourceOf(toolHistoryState("/tools/databases"))).toBeUndefined();
    expect(toolSourceOf(toolHistoryState("https://example.com/#a"))).toBeUndefined();
  });

  it("fallback workspace URLs keep a stored workspace URL and otherwise use the empty workspace", () => {
    expect(fallbackWorkspaceUrl(undefined)).toBe("/");
    expect(fallbackWorkspaceUrl("/#session")).toBe("/#session");
    expect(fallbackWorkspaceUrl("/")).toBe("/");
    for (const bad of ["", "https://example.com/", "/tools/databases", "/tools/nope", "//evil"]) expect(fallbackWorkspaceUrl(bad), bad).toBe("/");
    expect(isWorkspaceUrl("/#a")).toBe(true);
    expect(isWorkspaceUrl("/tools/databases")).toBe(false);
    expect(isWorkspaceUrl("/tools")).toBe(false);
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
    saveLastWorkspaceUrl("/tools/databases");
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
