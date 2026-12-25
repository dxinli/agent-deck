// @module-tag user-visible
import { describe, expect, it } from "vitest";
import type { MachineInfoResult } from "@agent-deck/protocol";
import { editorKey } from "@web/pane-ref.ts";
import {
  breadcrumbs,
  deleteDescription,
  destinationProblem,
  errorInfo,
  expandedStorageKey,
  initialLocation,
  loadExpanded,
  loadRecent,
  MAX_RECENT,
  needsSideSuffix,
  parentLocation,
  pathsAfterDelete,
  pathsAfterMove,
  protectedPaths,
  pushRecent,
  recentStorageKey,
  rootFor,
  saveExpanded,
  saveRecent,
  topPath,
  treeAncestors,
  validName,
} from "./machine-fs-model";

const info = (o: Partial<MachineInfoResult> = {}): MachineInfoResult => ({
  side: "local",
  platform: "linux",
  home: "/home/me",
  roots: ["/home/me/project"],
  wholeMachine: true,
  homeUsable: true,
  terminalUsable: true,
  syntheticRoots: false,
  ...o,
});
const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), map: m };
};

describe("machine filesystem page model", () => {
  it("whole-machine starts at HOME, falls back to / when HOME is unusable", () => {
    expect(initialLocation(info(), "/")).toBe("/home/me");
    expect(initialLocation(info({ homeUsable: false, home: undefined }), "/")).toBe("/");
    expect(topPath(info(), "/")).toBe("/");
  });

  it("a remote view starts at its single root or the synthetic Roots list", () => {
    const single = info({ wholeMachine: false, roots: ["/srv"], syntheticRoots: false });
    expect(initialLocation(single, "/srv")).toBe("/srv");
    expect(topPath(single, "/srv")).toBe("/srv");
    const multi = info({ wholeMachine: false, roots: ["/a", "/b"], syntheticRoots: true });
    expect(initialLocation(multi, null)).toBeNull();
    expect(topPath(multi, null)).toBeNull();
  });

  it("breadcrumbs and Up never cross above the remote root", () => {
    const remote = info({ wholeMachine: false, roots: ["/srv", "/data"], syntheticRoots: true });
    expect(breadcrumbs("/srv/app/src", remote).map((c) => c.path)).toEqual(["/srv", "/srv/app", "/srv/app/src"]);
    expect(parentLocation("/srv", remote)).toBeNull();
    expect(parentLocation("/srv/app", remote)).toBe("/srv");
    expect(parentLocation(null, remote)).toBeUndefined();
    const one = info({ wholeMachine: false, roots: ["/srv"], syntheticRoots: false });
    expect(parentLocation("/srv", one)).toBeUndefined();
    expect(rootFor("/srv/a", one)).toBe("/srv");
  });

  it("whole-machine breadcrumbs omit the / root layer and Up stops at /", () => {
    const local = info();
    expect(breadcrumbs("/home", local)).toEqual([{ path: "/home", label: "home" }]);
    expect(breadcrumbs("/etc/nginx", local).map((c) => c.path)).toEqual(["/etc", "/etc/nginx"]);
    expect(breadcrumbs("/", local)).toEqual([{ path: "/", label: "/" }]);
    expect(parentLocation("/", local)).toBeUndefined();
    expect(parentLocation("/etc", local)).toBe("/");
    expect(breadcrumbs(null, local)).toEqual([{ path: null, label: "" }]);
  });

  it("treeAncestors reveals the current path within the tree view", () => {
    const local = info();
    expect(treeAncestors(local, "/", "/home/me/project/src")).toEqual(["/home", "/home/me", "/home/me/project"]);
    expect(treeAncestors(local, "/", "/")).toEqual([]);
    const single = info({ wholeMachine: false, roots: ["/srv"] });
    expect(treeAncestors(single, "/srv", "/srv/app/src")).toEqual(["/srv/app"]);
    expect(treeAncestors(single, "/srv", "/srv")).toEqual([]);
    const multi = info({ wholeMachine: false, roots: ["/srv", "/data"], syntheticRoots: true });
    expect(treeAncestors(multi, null, "/srv/app/src")).toEqual(["/srv", "/srv/app"]);
    expect(treeAncestors(multi, null, "/srv")).toEqual([]);
    expect(treeAncestors(multi, null, "/other")).toEqual([]);
  });

  it("protects /, every mount point and each ancestor directory", () => {
    const p = protectedPaths(info(), ["/mnt/data", "/home/me/project/vol"]);
    expect(p.has("/")).toBe(true);
    expect(p.has("/mnt")).toBe(true);
    expect(p.has("/mnt/data")).toBe(true);
    expect(p.has("/home/me/project")).toBe(true);
    expect(p.has("/etc")).toBe(false);
  });

  it("destinationProblem refuses same-folder move, into-itself copy and an existing target", () => {
    const dir = { name: "a", path: "/x/a", kind: "dir" as const, expandable: true };
    const file = { name: "f.txt", path: "/x/f.txt", kind: "file" as const, expandable: false };
    expect(destinationProblem(dir, "/x", "move")).toBe("same_folder");
    expect(destinationProblem(dir, "/x/a", "move")).toBe("into_itself");
    expect(destinationProblem(dir, "/x/a/sub", "copy")).toBe("into_itself");
    expect(destinationProblem(file, "/x", "copy", [file])).toBe("same_folder");
    expect(destinationProblem(file, "/x", "copy", [file], false)).toBe("target_exists");
    expect(destinationProblem(file, "/y", "copy", [])).toBeUndefined();
  });

  it("validName rejects empty names and separators", () => {
    expect(validName("ok.txt")).toBe(true);
    expect(validName("a/b")).toBe(false);
    expect(validName("a\\b")).toBe(false);
    expect(validName("")).toBe(false);
    expect(validName("..")).toBe(false);
  });

  it("rewrites paths under a moved directory and drops paths under a deleted one", () => {
    expect(pathsAfterMove(["/a/b/c", "/a/bc", "/z"], "/a/b", "/a/d")).toEqual(["/a/d/c", "/a/bc", "/z"]);
    expect(pathsAfterDelete(["/a/b/c", "/a/bc", "/z"], "/a/b")).toEqual(["/a/bc", "/z"]);
  });

  it("adds a Side suffix only when two Sides have tabs of the same basename", () => {
    const tabs = {
      [editorKey("local", "/a/readme.md")]: {
        path: "/a/readme.md",
        side: "local",
        transport: "fs" as const,
        disk: "",
        draft: "",
        mtime: 0,
      },
      [editorKey("wsl:Ubuntu", "/b/readme.md")]: {
        path: "/b/readme.md",
        side: "wsl:Ubuntu",
        transport: "machine" as const,
        disk: "",
        draft: "",
        mtime: 0,
      },
    };
    expect(needsSideSuffix(tabs, "local", "/a/readme.md")).toBe(true);
    expect(needsSideSuffix(tabs, "local", "/a/other.ts")).toBe(false);
  });

  it("deleteDescription reports counts, errors and 'more' entries", () => {
    const t = (k: string, vars?: Record<string, string | number>) => `${k}${vars ? JSON.stringify(vars) : ""}`;
    expect(deleteDescription(undefined, undefined, t)).toContain("files.tree.counting");
    expect(deleteDescription(undefined, "boom", t)).toContain("boom");
    expect(deleteDescription({ files: 2, folders: 1 }, undefined, t)).toContain("files.tree.deleteFolder");
    expect(deleteDescription({ files: 1, folders: 0, more: true }, undefined, t)).toContain("files.tree.deleteMore");
    expect(deleteDescription({ files: 0, folders: 0 }, undefined, t)).toContain("files.tree.deleteEmpty");
  });

  it("maps error codes to localized keys and keeps unknown codes", () => {
    expect(errorInfo({ code: "in_use", message: "busy" }).key).toBe("app.filesystem.err.in_use");
    expect(errorInfo({ code: "mystery", message: "??" }).vars).toEqual({ code: "mystery", message: "??" });
    expect(errorInfo("plain").key).toBe("app.filesystem.err.unknown_code");
  });

  it("recent folders and expanded folders persist per Side, bounded", () => {
    const s = mem();
    let recent: string[] = [];
    for (let i = 0; i < MAX_RECENT + 4; i++) recent = pushRecent(recent, `/d/${i}`);
    saveRecent("wsl:Ubuntu", recent, s);
    expect(loadRecent("wsl:Ubuntu", s)).toHaveLength(MAX_RECENT);
    expect(loadRecent("local", s)).toEqual([]);
    expect(recentStorageKey("wsl:Ubuntu")).toContain("wsl%3AUbuntu");
    saveExpanded("wsl:Ubuntu", ["/a", "/b", "/a"], s);
    expect(loadExpanded("wsl:Ubuntu", s)).toEqual(["/a", "/b"]);
    expect(expandedStorageKey("wsl:Ubuntu")).toContain("wsl%3AUbuntu");
  });
});
